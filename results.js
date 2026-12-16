const path = require('path');
const fs = require('fs');

// Hook cài vào mọi frame (trang chính flow.google.com + iframe applet):
//  - Ghi lại link tải (thẻ <a download>, blob:, data:, window.open) và CHẶN lượt tải của Chrome:
//    Chrome bị sập khi tự tải file blob video của Flow -> bot tự đọc blob rồi lưu file.
//  - Giữ blob không bị xoá (Flow gọi URL.revokeObjectURL ngay sau khi bấm tải -> fetch lại sẽ "Failed to fetch").
//  - Ghi lại text được COPY (nút COPY caption).
function installCaptureHooks() {
  if (window.__bot) return;
  window.__bot = { downloads: [], copied: [], blobs: {} };
  const record = (href, name) => {
    if (href) window.__bot.downloads.push({ href: String(href), name: name || '', ts: Date.now() });
  };
  const isDownloadLink = (a) => a.hasAttribute('download') || /^(blob|data):/.test(a.href);

  URL.revokeObjectURL = () => {};

  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...args) {
    if (isDownloadLink(this)) {
      record(this.href, this.download);
      return undefined; // không cho Chrome tự tải
    }
    return origClick.apply(this, args);
  };
  // Trang có thể kích hoạt tải bằng a.dispatchEvent(new MouseEvent('click')) với thẻ <a> không gắn vào trang
  const origDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (ev) {
    if (this instanceof HTMLAnchorElement && ev && ev.type === 'click' && isDownloadLink(this)) {
      record(this.href, this.download);
      return false;
    }
    return origDispatch.call(this, ev);
  };
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a');
    if (a && isDownloadLink(a)) {
      record(a.href, a.download);
      e.preventDefault();
    }
  }, true);

  // Một số trang gọi window.close() sau khi bấm tải -> với trang do Playwright mở, lệnh này đóng thật cả tab bot đang dùng
  window.close = () => { window.__bot.closeAttempts = (window.__bot.closeAttempts || 0) + 1; };

  const origOpen = window.open;
  window.open = function (url, ...rest) {
    if (/^(blob|data):/.test(String(url))) {
      record(url, '');
      return null; // mở blob ở tab mới cũng là 1 kiểu tải -> tự xử lý
    }
    record(url, '');
    return origOpen.call(this, url, ...rest);
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (text) => {
      window.__bot.copied.push({ text: String(text), ts: Date.now() });
      return origWrite(text).catch(() => {});
    };
  }
  document.addEventListener('copy', (e) => {
    const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || String(window.getSelection() || '');
    if (text) window.__bot.copied.push({ text, ts: Date.now() });
  }, true);
}

async function installHooksAllFrames(page) {
  await Promise.all(page.frames().map((f) => f.evaluate(installCaptureHooks).catch(() => {})));
}

// Gom các mục (downloads / copied) mà hook ghi được SAU thời điểm since, từ tất cả frame
async function collectHooked(page, key, since) {
  const all = [];
  for (const frame of page.frames()) {
    const items = await frame.evaluate(([k, t]) => (window.__bot ? window.__bot[k].filter((x) => x.ts >= t) : []), [key, since]).catch(() => []);
    for (const it of items) all.push({ ...it, frame });
  }
  return all.sort((x, y) => x.ts - y.ts);
}

// blob:https://flow.google.com/... chỉ đọc được từ frame cùng origin (trang chính), không đọc được từ iframe applet
function frameForBlob(page, href, preferred) {
  const m = String(href).match(/^blob:(https?:\/\/[^/]+)/);
  if (!m) return preferred || page.mainFrame();
  const sameOrigin = page.frames().find((f) => {
    try { return new URL(f.url()).origin === m[1]; } catch (_) { return false; }
  });
  return sameOrigin || preferred || page.mainFrame();
}

// Tìm frame chứa phần tử có text khớp regex (ưu tiên iframe applet)
async function findFrameWith(page, regex) {
  const frames = [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()];
  for (const frame of frames) {
    try {
      if (await frame.getByText(regex).first().isVisible()) return frame;
    } catch (_) {}
  }
  return null;
}

// Trình duyệt bị đóng giữa chừng (đóng tay cửa sổ Chrome hoặc Chrome crash) -> dừng ngay, báo rõ
function browserClosedError(page) {
  const reason = page.__closeReason || 'cửa sổ Chrome bị đóng hoặc Chrome bị crash';
  return new Error(`Trình duyệt đã bị đóng giữa chừng (${reason}). Đừng đóng cửa sổ Chrome khi bot đang chạy.`);
}

function assertAlive(page) {
  if (page.isClosed()) throw browserClosedError(page);
}

const EXT_BY_MIME = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

// Nhận loại file từ vài byte đầu (blob của Flow không ghi MIME type -> trước đây bị lưu thành .bin)
function sniffExt(buf) {
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return '.mp4';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return '.webm';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 8 && buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return '.png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.length >= 6 && buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  return '';
}

// Tải nội dung 1 link bị bắt được: blob:/data: thì đọc trong frame cùng origin, http(s) thì dùng request của context (có cookie).
// Blob đọc theo từng phần 4MB để video lớn không làm nghẽn kết nối tới trình duyệt.
const CHUNK = 4 * 1024 * 1024;
async function saveHref(page, frame, href, destNoExt, suggestedName = '') {
  let buffer;
  let mime = '';
  if (/^(blob|data):/.test(href)) {
    const f = frameForBlob(page, href, frame);
    const key = `k${Date.now()}`;
    const info = await f.evaluate(async ([u, k]) => {
      const blob = await (await fetch(u)).blob();
      window.__bot = window.__bot || { downloads: [], copied: [], blobs: {} };
      window.__bot.blobs[k] = blob;
      return { size: blob.size, type: blob.type };
    }, [href, key]);
    const parts = [];
    for (let off = 0; off < info.size; off += CHUNK) {
      const b64 = await f.evaluate(async ([k, start, end]) => {
        const part = window.__bot.blobs[k].slice(start, end);
        return new Promise((resolve) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(',')[1] || '');
          r.readAsDataURL(part);
        });
      }, [key, off, off + CHUNK]);
      parts.push(Buffer.from(b64, 'base64'));
    }
    await f.evaluate((k) => { delete window.__bot.blobs[k]; }, key).catch(() => {});
    buffer = Buffer.concat(parts);
    mime = info.type;
  } else {
    const resp = await page.context().request.get(href);
    if (!resp.ok()) throw new Error(`Tải ${href.slice(0, 80)} lỗi HTTP ${resp.status()}`);
    buffer = await resp.body();
    mime = (resp.headers()['content-type'] || '').split(';')[0];
  }
  if (!buffer || buffer.length === 0) throw new Error('File tải về rỗng');
  const extFromUrl = /^https?:/.test(href) ? path.extname(new URL(href).pathname) : '';
  // Ưu tiên: byte đầu file -> MIME -> đuôi tên file gợi ý (vd tiktok-pro-xxx.mp4) -> đuôi trong URL
  const ext = sniffExt(buffer) || EXT_BY_MIME[mime] || path.extname(suggestedName).toLowerCase() || extFromUrl || '.bin';
  const dest = destNoExt + ext;
  fs.writeFileSync(dest, buffer);
  console.error(`💾 Đã lưu ${path.basename(dest)} (${(buffer.length / 1024 / 1024).toFixed(1)}MB)`);
  return dest;
}

// Bấm 1 nút tải và bắt file bằng mọi đường: sự kiện download của Playwright, popup, hoặc link bị hook bắt được
// Ép mọi <video> trên trang nạp dữ liệu (preload=auto, muted play rồi pause) và đợi readyState >= 2.
async function primeResultVideos(page, timeoutMs = 30000) {
  for (const frame of page.frames()) {
    const states = await frame.evaluate(async (timeoutMs) => {
      const vids = [...document.querySelectorAll('video')];
      return Promise.all(vids.map(async (v) => {
        const before = v.readyState;
        if (v.readyState < 2) {
          v.preload = 'auto';
          v.muted = true;
          if (v.networkState === 0 || v.readyState === 0) v.load();
          await v.play().then(() => v.pause()).catch(() => {});
          await new Promise((resolve) => {
            if (v.readyState >= 2) return resolve();
            const done = () => resolve();
            v.addEventListener('loadeddata', done, { once: true });
            v.addEventListener('canplay', done, { once: true });
            setTimeout(done, timeoutMs);
          });
        }
        return `${before}->${v.readyState} ${Number.isFinite(v.duration) ? v.duration.toFixed(1) + 's' : '?s'} ${(v.currentSrc || v.src || '').slice(0, 40)}`;
      }));
    }, timeoutMs).catch(() => []);
    if (states.length) console.error(`🎥 Trình phát video (readyState trước->sau): ${states.join(' | ')}`);
  }
}

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv']);

// expect='video': bỏ qua mọi file không phải video (vd applet trích frame JPEG cùng lúc bấm tải)
// và tiếp tục chờ link video thật. Video ghép bằng FFmpeg trong trình duyệt có thể mất cả phút.
async function clickAndCaptureFile(page, frame, button, destNoExt, waitMs = 20000, { expect = null } = {}) {
  const tried = new Set();
  const acceptSaved = (dest) => {
    if (!dest || expect !== 'video') return dest;
    const ext = path.extname(dest).toLowerCase();
    if (VIDEO_EXTS.has(ext)) return dest;
    console.error(`⏭️ Bỏ qua ${path.basename(dest)}: không phải video (${ext}), tiếp tục đợi link video...`);
    fs.rmSync(dest, { force: true });
    return null;
  };
  await installHooksAllFrames(page);
  const since = Date.now();

  let download = null;
  let popup = null;
  const onDownload = (d) => { download = d; };
  const onPage = (p) => { popup = p; };
  page.on('download', onDownload);
  try { page.context().on('download', onDownload); } catch (_) {}
  try { page.context().on('page', onPage); } catch (_) {}
  // Ghi lại lỗi console / exception của applet trong lúc bấm tải để biết vì sao không ra mp4.
  const consoleLines = [];
  const onConsole = (msg) => {
    if (['error', 'warning'].includes(msg.type())) consoleLines.push(`[${msg.type()}] ${msg.text().slice(0, 200)}`);
  };
  const onPageError = (err) => consoleLines.push(`[exception] ${String(err.message || err).slice(0, 200)}`);
  if (expect === 'video') {
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
  }

  try {
    await button.scrollIntoViewIfNeeded().catch(() => {});
    await button.click().catch(() => button.click({ force: true }));

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      // Ưu tiên link bắt được bằng hook (blob:/data:/http) -> tự tải, không phụ thuộc trình tải xuống của Chrome
      const hooked = (await collectHooked(page, 'downloads', since)).filter((h) => !tried.has(h.href));
      // Ưu tiên link có tên file video, sau đó tới link mới nhất.
      hooked.sort((x, y) => (VIDEO_EXTS.has(path.extname(y.name || '').toLowerCase()) - VIDEO_EXTS.has(path.extname(x.name || '').toLowerCase())) || (y.ts - x.ts));
      for (const item of hooked) {
        tried.add(item.href);
        if (expect === 'video' && /^data:image\//.test(item.href)) {
          console.error(`⏭️ Bỏ qua link ảnh: ${item.name || item.href.slice(0, 40)}`);
          continue;
        }
        console.error(`⬇️ Bắt được link tải: ${item.name || ''} (${item.href.slice(0, 80)})`);
        const saved = acceptSaved(await saveHref(page, item.frame, item.href, destNoExt, item.name));
        if (saved) return saved;
      }
      if (download) {
        const url = download.url();
        console.error(`⬇️ Chrome bắt đầu tải: ${download.suggestedFilename()} (${url.slice(0, 80)})`);
        const dest = destNoExt + (path.extname(download.suggestedFilename()) || '.bin');
        // Huỷ NGAY lượt tải của Chrome (Chrome từng bị sập khi tải blob video), rồi tự tải thẳng từ link
        if (/^(https?|blob|data):/.test(url)) {
          await download.cancel().catch(() => {});
          const suggested = download.suggestedFilename();
          download = null;
          if (tried.has(url)) continue;
          tried.add(url);
          try {
            const saved = acceptSaved(await saveHref(page, frame, url, destNoExt, suggested));
            if (saved) return saved;
            continue;
          } catch (e) {
            if (page.isClosed()) throw browserClosedError(page);
            console.error('⚠️ Tự tải từ link lỗi:', e.message.split('\n')[0]);
            throw e;
          }
        }
        try {
          await download.saveAs(dest);
          return dest;
        } catch (e) {
          if (page.isClosed()) throw browserClosedError(page);
          throw e;
        }
      }
      if (popup) {
        await popup.waitForLoadState('domcontentloaded').catch(() => {});
        const url = popup.url();
        console.error(`🪟 Nút tải mở tab mới: ${url.slice(0, 80)}`);
        if (url && url !== 'about:blank') {
          await popup.close().catch(() => {});
          return await saveHref(page, frame, url, destNoExt);
        }
      }
      assertAlive(page);
      await page.waitForTimeout(500);
    }
    return null;
  } finally {
    if (expect === 'video') {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      if (consoleLines.length) console.error(`🧾 Console applet khi bấm tải:\n  ${consoleLines.slice(-8).join('\n  ')}`);
    }
    page.off('download', onDownload);
    try { page.context().off('download', onDownload); } catch (_) {}
    try { page.context().off('page', onPage); } catch (_) {}
  }
}

async function clickAndCaptureCopy(page, frame, button) {
  await installHooksAllFrames(page);
  const since = Date.now();
  await button.scrollIntoViewIfNeeded();
  await button.click();
  for (let i = 0; i < 20; i++) {
    const copied = await collectHooked(page, 'copied', since);
    if (copied.length > 0) return copied[copied.length - 1].text;
    await page.waitForTimeout(250);
  }
  // Phương án cuối: đọc clipboard hệ thống (đã cấp quyền clipboard-read khi mở trình duyệt)
  return page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
}

// Tool UI mới không nhất thiết còn dòng "Checklist đăng TikTok Shop". Dò trực
// tiếp nút tải video, còn marker cũ chỉ giữ làm tín hiệu bổ sung.
const RESULT_MARKER = /checklist đăng tiktok shop/i;
// UI mới: chỉ cần chứa "TẢI VIDEO HOÀN CHỈNH" (phần sau như "(20S MP4)", "(16S MP4)" thay đổi theo thời lượng).
// UI Omni: "TẢI VIDEO (720P MP4)" -> nhận "TẢI VIDEO" kèm phần trong ngoặc tùy ý.
// Các nhãn cũ phải khớp nguyên văn để không bắt nhầm nút khác (vd "Tải ảnh", "TẢI TRỌN BỘ ẢNH").
const BTN_VIDEO = /tải\s*video\s*hoàn\s*chỉnh|^\s*tải\s*video\s*(\([^)]*\))?\s*$|^\s*(tải ngay|download video|download)\s*$/i;
// UI mới: "COPY TOÀN BỘ" = caption + hashtags; UI cũ: "COPY".
const BTN_CAPTION = /^\s*copy(\s+toàn\s+bộ)?\s*$/i;
const BTN_THUMB = /^\s*lưu ảnh\s*$/i;

// Lấy video hoàn chỉnh từ trình phát <video> của màn hình kết quả. Chỉ nhận video có thời lượng
// khớp dòng "THỜI LƯỢNG: 13.9S" / "Thời lượng video: 13.9 giây" (sai lệch <= 1s) để không lấy
// nhầm clip xem trước của từng cảnh. Không đọc được thời lượng trên UI thì KHÔNG lấy.
async function captureFromVideoPlayer(page, destNoExt) {
  let expected = 0;
  for (const frame of page.frames()) {
    const text = await frame.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    const m = String(text).match(/Thời\s*lượng(?:\s*video)?\s*:\s*([\d.]+)\s*(?:s\b|giây)/i);
    if (m) { expected = Number(m[1]); break; }
  }
  if (!expected) {
    console.error('⚠️ Không đọc được thời lượng video hoàn chỉnh trên UI, không lấy từ trình phát');
    return null;
  }
  const candidates = [];
  for (const frame of page.frames()) {
    const items = await frame.evaluate(() => [...document.querySelectorAll('video')].map((v) => ({
      src: v.currentSrc || v.src || '',
      duration: Number.isFinite(v.duration) ? v.duration : 0
    }))).catch(() => []);
    for (const it of items) if (it.src) candidates.push({ ...it, frame });
  }
  const best = candidates.find((c) => Math.abs(c.duration - expected) <= 1);
  if (!best) {
    console.error(`⚠️ Không có trình phát nào dài ~${expected}s (có: ${candidates.map((c) => c.duration.toFixed(1) + 's').join(', ') || 'không có'})`);
    return null;
  }
  console.error(`⬇️ Lấy video hoàn chỉnh từ trình phát (${best.duration.toFixed(1)}s): ${best.src.slice(0, 80)}`);
  const dest = await saveHref(page, best.frame, best.src, destNoExt, 'video.mp4');
  if (!VIDEO_EXTS.has(path.extname(dest).toLowerCase())) {
    console.error(`⏭️ File từ trình phát không phải video (${path.basename(dest)}), bỏ qua`);
    fs.rmSync(dest, { force: true });
    return null;
  }
  return dest;
}

// Dự phòng khi không bắt được clipboard: đọc câu caption (trong ngoặc kép) và các chip #hashtag
// trong khung "CAPTION ĐĂNG VIDEO" của màn hình kết quả.
async function readCaptionFromUi(frame) {
  return frame.evaluate(() => {
    const heading = [...document.querySelectorAll('body *')]
      .find((el) => el.children.length === 0 && /caption\s*đăng\s*video/i.test(el.textContent || ''));
    let card = heading;
    while (card && !/#\S/.test(card.innerText || '')) card = card.parentElement;
    if (!card) return '';
    const lines = (card.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const caption = lines
      .filter((l) => !/^#/.test(l) && (/^["“]/.test(l) || (l.length > 30 && !/caption|chép|copy/i.test(l))))
      .map((l) => l.replace(/^["“]|["”]$/g, '')).join('\n');
    const tags = [...new Set(lines.join(' ').match(/#[\p{L}\p{N}_]+/gu) || [])].join(' ');
    return [caption, tags].filter(Boolean).join('\n\n');
  }).catch(() => '');
}

async function findResultFrame(page) {
  const byLegacyMarker = await findFrameWith(page, RESULT_MARKER);
  if (byLegacyMarker) return byLegacyMarker;

  // Sau khi render, UI cũ và mới đều có CTA tải video. Không phụ thuộc vào
  // một đoạn chữ mô tả cố định vốn rất dễ đổi theo phiên bản Flow.
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const button = frame.getByText(BTN_VIDEO).first();
    if (await button.isVisible().catch(() => false)) return frame;
  }
  return null;
}

// Đợi trang kết quả, rồi tải video + thumbnail + caption về outDir.
// Nút "TẢI NGAY" có thể hiện sẵn trước khi video render xong, nên cứ thử tải lại định kỳ tới khi được file.
// Cứ mỗi STUCK_SHOT_MIN phút (mặc định 10) chưa ra màn hình kết quả thì chụp màn hình hiện tại gửi về.
const STUCK_SHOT_MIN = Number(process.env.STUCK_SHOT_MIN) || 10;

async function waitAndCollectResults(page, outDir, { timeoutMs, onProgress = () => {}, onScreenshot = async () => {}, checkError = async () => {}, onTick = async () => {} }) {
  fs.mkdirSync(outDir, { recursive: true });
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const minutes = () => Math.round((Date.now() - startedAt) / 60000);
  let lastReport = 0;
  let nextStuckShot = startedAt + STUCK_SHOT_MIN * 60000;

  const files = { video: null, thumbnail: null, caption: null, captionText: null };
  let frame = null;

  while (Date.now() < deadline && !files.video) {
    assertAlive(page);
    frame = await findResultFrame(page);
    // Lỗi render (khung đỏ trên applet) -> dừng ngay, không chờ hết timeout.
    // Đã có trang kết quả thì bỏ qua: chữ trên checklist dễ bị bắt nhầm là lỗi.
    if (!frame) await checkError();
    // Bước trung gian (duyệt kịch bản, bấm "TẠO VIDEO" sau storyboard...). Chạy cả khi đã "thấy"
    // nút tải, vì nút tải có thể nằm sẵn (ẩn/cuộn khuất) trong applet trước khi video được tạo.
    if (await onTick()) frame = await findResultFrame(page);
    if (frame) {
      const btn = frame.getByText(BTN_VIDEO).first();
      if (await btn.isVisible().catch(() => false)) {
        // Nút tải của applet đọc dữ liệu từ trình phát <video> (trích frame cuối + xuất mp4).
        // Trình phát chưa nạp dữ liệu -> frame đen 0.0MB và không ra mp4 -> nạp trước khi bấm.
        await primeResultVideos(page);
        const btnText = (await btn.textContent().catch(() => '') || '').replace(/\s+/g, ' ').trim();
        console.error(`📥 Đã thấy nút tải video ("${btnText.slice(0, 60)}"), đang tải...`);
        files.video = await clickAndCaptureFile(page, frame, btn, path.join(outDir, 'video'), 60000, { expect: 'video' }).catch((e) => {
          if (page.isClosed()) throw browserClosedError(page);
          console.error('⚠️ Tải video chưa được:', e.message.split('\n')[0]);
          return null;
        });
        if (files.video) break;
        // Dự phòng: nút tải đôi khi chỉ xuất ảnh khung cuối mà không ra mp4 -> lấy thẳng
        // video hoàn chỉnh từ trình phát <video> (blob trong applet), có kiểm tra thời lượng.
        files.video = await captureFromVideoPlayer(page, path.join(outDir, 'video')).catch((e) => {
          if (page.isClosed()) throw browserClosedError(page);
          console.error('⚠️ Lấy video từ trình phát lỗi:', e.message.split('\n')[0]);
          return null;
        });
        if (files.video) break;
      }
    }
    if (!frame && Date.now() >= nextStuckShot) {
      nextStuckShot += STUCK_SHOT_MIN * 60000;
      const shot = path.join(outDir, `waiting_${minutes()}m_${Date.now()}.png`);
      await page.screenshot({ path: shot }).catch(() => {});
      if (fs.existsSync(shot)) {
        console.error(`📸 Sau ${minutes()} phút chưa có màn hình kết quả, gửi ảnh màn hình hiện tại`);
        await onScreenshot(shot, `⏳ Đã ${minutes()} phút sau khi bấm TẠO VIDEO mà chưa ra màn hình kết quả. Đây là màn hình hiện tại, bot vẫn đang tiếp tục đợi.`)
          .catch((e) => console.error('⚠️ Không gửi được ảnh chờ render:', e.message));
      }
    }
    if (Date.now() - lastReport > 60000) {
      lastReport = Date.now();
      console.error(`⏳ Đang đợi video render... (${minutes()} phút)`);
      if (minutes() > 0) onProgress(`⏳ Đang đợi video render... (${minutes()} phút)`);
    }
    assertAlive(page);
    await page.waitForTimeout(15000).catch(() => assertAlive(page));
  }

  if (!files.video) {
    const screenshotPath = path.join(outDir, 'render_timeout.png');
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new Error(`Hết ${Math.round(timeoutMs / 60000)} phút mà chưa tải được video (đã lưu trạng thái tại ${screenshotPath})`);
  }
  console.error(`🎞️ Đã tải video: ${files.video}`);

  // Ưu tiên "COPY TOÀN BỘ"; nếu hook không bắt được nội dung copy thì đọc thẳng khung caption trên UI.
  const captionBtn = frame.getByText(/^\s*copy\s+toàn\s+bộ\s*$/i).first()
    .or(frame.getByText(BTN_CAPTION).first()).first();
  if (await captionBtn.isVisible().catch(() => false)) {
    files.captionText = await clickAndCaptureCopy(page, frame, captionBtn).catch(() => null);
  }
  const uiCaption = await readCaptionFromUi(frame);
  if (!files.captionText || !files.captionText.trim()) files.captionText = uiCaption;
  // Bản copy thiếu hashtag thì bổ sung các chip #hashtag đọc trên UI.
  if (files.captionText && !/#[\p{L}\p{N}_]+/u.test(files.captionText)) {
    const tags = (uiCaption.match(/#[\p{L}\p{N}_]+/gu) || []).join(' ');
    if (tags) files.captionText = `${files.captionText.trim()}\n\n${tags}`;
  }
  if (files.captionText) {
    files.caption = path.join(outDir, 'caption.txt');
    fs.writeFileSync(files.caption, files.captionText, 'utf8');
    console.error('📝 Đã lưu caption & hashtags');
  } else {
    console.error('⚠️ Không lấy được caption & hashtags');
  }

  const thumbBtn = frame.getByText(BTN_THUMB).first();
  if (await thumbBtn.isVisible().catch(() => false)) {
    files.thumbnail = await clickAndCaptureFile(page, frame, thumbBtn, path.join(outDir, 'thumbnail')).catch((e) => {
      console.error('⚠️ Tải thumbnail lỗi:', e.message);
      return null;
    });
    if (files.thumbnail) console.error(`🖼️ Đã tải thumbnail: ${files.thumbnail}`);
  }

  return files;
}

module.exports = { installCaptureHooks, waitAndCollectResults, clickAndCaptureFile, saveHref };
