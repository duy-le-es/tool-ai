// Flow 5 "Giày" — applet "Ghép Sản Phẩm" (link FLOW_TOOL_5_URL / FLOW_TOOL_5__N trong .env).
// Applet có 3 ô ảnh (01 Ảnh mẫu / 02 Sản phẩm / 03 Chi tiết), ô "Ghi chú ghép sản phẩm", nút "Tạo ảnh 9:16"
// (Nano Banana thay sản phẩm vào ảnh mẫu) và "Quét chi tiết" (viết hook + caption + hashtag TikTok theo tab giọng văn).
// Bot làm:
//   1. Ô 01 = ảnh mẫu theo loại giày (shoe_presets.json: modelImage), ô 02 = sản phẩm, ô 03 = chi tiết
//      (không gửi ảnh chi tiết thì dùng lại ảnh sản phẩm để quét)
//   2. Xóa trắng ô ghi chú ghép (SHOE_NOTE), chọn giọng văn (SHOE_TONE, mặc định "Review thật")
//   3. Bấm "Tạo ảnh 9:16", đợi xong rồi "Quét chi tiết" (đúng thứ tự như làm tay), đọc content, tải ảnh 9:16
// Bước tạo video từ ảnh này làm riêng trên trang project Flow (flow_video.js), prompt theo preset (shoe_prompt.js).
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { installCaptureHooks, clickAndCaptureFile, saveHref } = require('./results');
const { trimProfileCache } = require('./profile_cache');
const { helpers: h } = require('./automation');
const { SHOE_PRESETS, shoePresetKeys } = require('./shoe_prompt');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

// Applet ghép ảnh mở Chrome có cửa sổ (Chrome ẩn dễ bị Flow từ chối "unusual activity"), chạy trên màn hình ảo
// VIRTUAL_DISPLAY nếu có nên không nhảy lên che màn hình. SHOE_HEADLESS=true để chạy ẩn như trước.
const HEADLESS = process.env.SHOE_HEADLESS === 'true';
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const IMAGE_TIMEOUT_MS = (Number(process.env.SHOE_IMAGE_TIMEOUT_MIN) || 5) * 60000;
const SCAN_TIMEOUT_MS = 3 * 60000;

// Loại giày = khóa preset trong shoe_presets.json
const CATEGORIES = Object.fromEntries(shoePresetKeys().map((k) => [k, SHOE_PRESETS[k].button || SHOE_PRESETS[k].label]));
const DEFAULT_CATEGORY = shoePresetKeys()[0];

// Tab giọng văn của applet (Chốt đơn / Review thật / Bắt trend / Sang trọng)
const TONES = ['Chốt đơn', 'Review thật', 'Bắt trend', 'Sang trọng'];
// Ô "Ghi chú ghép sản phẩm": mặc định (off) bot XÓA TRẮNG ô này như lúc làm tay (chỉ bỏ 3 ảnh) — câu ghi chú cố định
// làm applet ghép sai mẫu giày, và Chrome của bot có thể còn ghi chú cũ từ lần trước.
// SHOE_NOTE=preset -> điền swapNote của loại giày (shoe_presets.json); SHOE_NOTE=keep -> không đụng vào ô.
const NOTE_MODE = (process.env.SHOE_NOTE || 'off').trim().toLowerCase();
// Mô hình ảnh của applet (VD "Nano Banana 3" / "Nano Banana 2.1"); để trống = giữ mô hình applet đang chọn
const IMAGE_MODEL = (process.env.SHOE_IMAGE_MODEL || '').trim();
const DEFAULT_TONE = TONES.includes((process.env.SHOE_TONE || '').trim()) ? process.env.SHOE_TONE.trim() : 'Review thật';

const SLOTS = [
  { title: 'Ảnh mẫu', label: 'Ô 01: Ảnh mẫu' },
  { title: 'Sản phẩm', label: 'Ô 02: Sản phẩm' },
  { title: 'Chi tiết', label: 'Ô 03: Chi tiết' }
];

function shoeModelImage(category = DEFAULT_CATEGORY) {
  const p = SHOE_PRESETS[category]?.modelImage;
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.join(__dirname, p);
}

async function shot(page, prefix) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const p = path.join(SCREENSHOTS_DIR, `shoe_${prefix}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return fs.existsSync(p) ? p : null;
}

// Applet chạy trong iframe riêng (blob:...usercontent.goog). Khung chat Tool Builder ở trang chính cũng có chữ
// "Tạo ảnh 9:16" nên chỉ tìm trong iframe, và đòi có ô "Ghi chú ghép sản phẩm" (#custom-note).
async function findAppletFrame(page) {
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    if (await f.locator('#custom-note').count().catch(() => 0)) return f;
  }
  return null;
}

// Nút bấm chọn ảnh của ô = div[role=button] trong khung có tiêu đề ô (span "Ảnh mẫu" / "Sản phẩm" / "Chi tiết")
async function slotButton(frame, slot) {
  const tag = `bot-shoe-slot-${Date.now()}`;
  const ok = await frame.evaluate(([title, tag]) => {
    const span = [...document.querySelectorAll('span')].find((s) => (s.textContent || '').trim() === title && !s.children.length);
    for (let el = span?.parentElement; el && el !== document.body; el = el.parentElement) {
      const btn = el.querySelector('[role="button"]');
      if (btn) { btn.setAttribute('data-bot-shoe-slot', tag); return true; }
    }
    return false;
  }, [slot.title, tag]).catch(() => false);
  if (!ok) throw new Error(`Không tìm thấy "${slot.label}" trên applet Ghép Sản Phẩm`);
  return frame.locator(`[data-bot-shoe-slot="${tag}"]`).first();
}

async function slotHasImage(frame, slot) {
  const btn = await slotButton(frame, slot).catch(() => null);
  return btn ? btn.evaluate((el) => !!el.querySelector('img')).catch(() => false) : false;
}

async function uploadToSlot(page, frame, slot, imagePath) {
  console.error(`📤 Đang tải ${slot.label}: ${imagePath}`);
  const shortCopy = h.makeShortUploadCopy(imagePath);
  try {
    const opener = await slotButton(frame, slot);
    await h.uploadViaAssetPicker(page, shortCopy, SCREENSHOTS_DIR, { opener });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (await slotHasImage(frame, slot)) {
        console.error(`✅ Đã gắn ${slot.label}`);
        return;
      }
      await page.waitForTimeout(500);
    }
    const p = await shot(page, 'slot_not_filled');
    throw new Error(`Chưa thấy ảnh hiện trong ${slot.label} sau 60s${p ? ` (xem ${p})` : ''}`);
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
}

const appletButton = (frame, re) => frame.locator('button').filter({ hasText: re }).filter({ visible: true }).first();

async function clickEnabled(page, frame, re, label, timeout = 15000) {
  const btn = appletButton(frame, re);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await btn.isVisible().catch(() => false) && await btn.isEnabled().catch(() => false)) {
      await btn.click();
      console.error(`🖱️ Đã bấm "${label}"`);
      return;
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Nút "${label}" không bấm được (chưa đủ ảnh hoặc applet đang bận)`);
}

// Đợi tới khi check() trả giá trị khác null, hoặc applet báo lỗi (dòng "Lỗi tạo ảnh: ..." / "Lỗi quét ảnh: ...").
async function waitFor(page, frame, check, errorRe, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (page.isClosed()) throw h.flowPageClosedError(page);
    const value = await check().catch(() => null);
    if (value) return value;
    const err = await frame.getByText(errorRe).first().innerText({ timeout: 300 }).catch(() => null);
    if (err) throw new Error(err.trim().slice(0, 500));
    await page.waitForTimeout(1000);
  }
  throw new Error(`Quá ${Math.round(timeout / 1000)}s mà applet chưa ${label}`);
}

async function readContent(frame) {
  const hook = await frame.locator('input[aria-label="Câu mở đầu"]').inputValue({ timeout: 300 }).catch(() => null);
  if (hook === null) return null;
  const caption = await frame.locator('textarea[aria-label="Nội dung bài đăng"]').inputValue({ timeout: 1000 }).catch(() => '');
  const hashtags = (await frame.locator('button[title="Bấm để sao chép hashtag này"]').allInnerTexts().catch(() => []))
    .map((t) => t.trim()).filter(Boolean);
  return { hook: hook.trim(), caption: caption.trim(), hashtags, highlights: await readHighlights(frame), overlays: await readOverlays(frame) };
}

// Các ý dưới "Điểm nổi bật đã quét" (danh sách li ngay sau tiêu đề đó).
async function readHighlights(frame) {
  return frame.evaluate(() => {
    const head = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,div,label,strong')]
      .find((e) => /Điểm\s*nổi\s*bật/i.test(e.textContent || '') && (e.textContent || '').length < 60);
    if (!head) return [];
    for (let box = head.parentElement; box && box !== document.body; box = box.parentElement) {
      const li = [...box.querySelectorAll('li')].map((x) => x.innerText.trim()).filter(Boolean);
      if (li.length) return li.slice(0, 6);
    }
    return [];
  }).catch(() => []);
}

// Chữ giới thiệu theo cảnh do "Quét chi tiết" trả về. Applet hiện mỗi cụm bằng 1 phần tử có
// data-overlay-head / data-overlay-sub (thứ tự = thứ tự cảnh). Applet chưa có thì trả [] → hậu kỳ dùng thẻ slogan.
const cleanOverlay = (t, max) => String(t || '')
  .replace(/[^\p{L}\p{N}\s.,!?%&+\-–'"/:]/gu, '') // bỏ emoji/ký hiệu font không có
  .replace(/\s+/g, ' ').trim().slice(0, max).trim();

// Không có overlays thì tự rút chữ theo cảnh từ chính content đã quét: cảnh 1 = câu mở đầu,
// các cảnh sau = điểm nổi bật (thiếu thì lấy câu trong nội dung bài đăng). Mỗi câu tách 2 dòng:
// phần trước dấu phẩy/hai chấm làm dòng đậm, phần sau làm dòng viết tay; không có thì tách theo từ.
const DANGLING = /\s+(cực|siêu|rất|và|với|cho|của|để|khi|nhưng|mà|thì|là|cùng|các|những|một|được|nên)$/i;
const cutWords = (t, max) => {
  let r = t;
  if (r.length > max) {
    const c = r.slice(0, max + 1);
    r = c.lastIndexOf(' ') > max * 0.5 ? c.slice(0, c.lastIndexOf(' ')) : r.slice(0, max);
  }
  r = r.replace(/[,.;:–-]+$/, '').trim();
  while (DANGLING.test(r)) r = r.replace(DANGLING, '').trim();
  return r;
};
// Có dấu phẩy/hai chấm sớm → dòng đậm + dòng viết tay. Không có: câu ngắn làm dòng đậm,
// câu dài để nguyên làm chữ viết tay (khi vẽ tự xuống tối đa 2 dòng) để không cắt giữa từ ghép.
function splitCaption(text) {
  const t = cleanOverlay(text, 200).replace(/^[-–•\d.)\s]+/, '').replace(/[.!?…]+$/, '').trim();
  if (!t) return null;
  const m = t.match(/^(.{3,20}?)\s*[,:–-]\s+(.+)$/);
  if (m) return { head: cutWords(m[1], 18), sub: cutWords(m[2], 32) };
  if (t.length <= 16) return { head: t, sub: '' };
  return { head: '', sub: cutWords(t, 44) };
}
function captionsFromScan(c, n = 4) {
  if (!c) return [];
  const sentences = String(c.caption || '').replace(/#\S+/g, ' ').split(/[.!?\n]+/).map((x) => x.trim()).filter((x) => x.length >= 8);
  const src = [c.hook, ...(c.highlights || []), ...sentences].filter((x) => x && x.trim());
  const out = [];
  for (const x of src) {
    const o = splitCaption(x);
    if (o && (o.head || o.sub) && !out.some((y) => y.head === o.head && y.sub === o.sub)) out.push(o);
    if (out.length >= n) break;
  }
  return out;
}

async function readOverlays(frame) {
  const raw = await frame.locator('[data-overlay-head]').evaluateAll((els) => els.map((e) => ({
    head: e.getAttribute('data-overlay-head'), sub: e.getAttribute('data-overlay-sub')
  }))).catch(() => []);
  return raw.map((o) => ({ head: cleanOverlay(o.head, 18), sub: cleanOverlay(o.sub, 30) }))
    .filter((o) => o.head || o.sub).slice(0, 6);
}

const resultImage = (frame) => frame.locator('img[alt="Kết quả ghép sản phẩm 9:16"]').first();
const resultSrc = (frame) => resultImage(frame).getAttribute('src', { timeout: 300 }).catch(() => null);
const downloadButton = (frame) => appletButton(frame, /Tải\s*ảnh\s*chất\s*lượng/i);

const postTextOf = (c) => (c ? [c.hook, c.caption, c.hashtags.join(' ')].filter(Boolean).join('\n\n') : '');

// Tải ảnh kết quả bằng nút "Tải ảnh chất lượng nhất (9:16)"; không bắt được file thì lấy thẳng ảnh đang hiện.
async function downloadResult(page, frame, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, `anh_9x16_${Date.now()}`);
  const btn = downloadButton(frame);
  const saved = await clickAndCaptureFile(page, frame, btn, dest, 60000).catch((e) => {
    console.warn(`⚠️ Nút tải ảnh không ra file: ${e.message}`);
    return null;
  });
  if (saved && fs.existsSync(saved)) return saved;
  const src = await resultImage(frame).getAttribute('src', { timeout: 5000 }).catch(() => null);
  if (!src) throw new Error('Không tải được ảnh 9:16 (không bắt được file và không đọc được ảnh xem trước)');
  console.error('⬇️ Lấy ảnh 9:16 từ ảnh đang hiện trên applet');
  const file = await saveHref(page, frame, src, dest, 'anh_san_pham_9x16.png');
  if (!file || !fs.existsSync(file)) throw new Error('Không lưu được ảnh 9:16 từ applet');
  return file;
}

/**
 * Tạo ảnh 9:16 (giày của khách ghép vào ảnh mẫu theo loại) + content TikTok.
 * @param {string[]} imagePaths [sản phẩm, (chi tiết)]
 * @returns {Promise<{success, imagePath?, content?, postText?, scanError?, screenshotPath?, message?}>}
 */
// dryRun=true: tải ảnh + điền ghi chú rồi dừng, KHÔNG bấm Tạo ảnh / Quét (không tốn credit) — để kiểm tra applet.
// keepOpen=true: thành công thì giữ Chrome mở, trả thêm session { regenerate({ onProgress }), close() } để bấm
// nút "Tạo lại" của applet (ghép lại ảnh với cùng 3 ô + ghi chú, content đã quét giữ nguyên). Người gọi phải close().
async function makeShoeImage(imagePaths, { category = DEFAULT_CATEGORY, tone = DEFAULT_TONE, note, userDataDir, flowUrl, onProgress = () => {}, dryRun = false, keepOpen = false } = {}) {
  const preset = SHOE_PRESETS[category];
  if (!preset || category.startsWith('_')) throw new Error(`Loại giày không hợp lệ: ${category}`);
  if (!flowUrl) throw new Error('Tài khoản này chưa có link applet Ghép Sản Phẩm (FLOW_TOOL_5_URL / FLOW_TOOL_5__N trong .env)');
  const [product, detail] = imagePaths;
  const model = shoeModelImage(category);
  const files = [model, product, detail || product];
  if (!product) throw new Error('Cần ít nhất 1 ảnh sản phẩm');
  for (const p of files) if (!fs.existsSync(p)) throw new Error(`Không tìm thấy file ảnh: ${p}`);
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  console.error(`🚀 [Giày • ${category}] Mở Chrome hồ sơ ${userDataDir}`);
  trimProfileCache(userDataDir);
  const vdisplay = HEADLESS ? {} : await virtualDisplayLaunchOptions();
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...vdisplay,
    headless: HEADLESS,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'
    ],
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true
  });
  const stale = context.pages();
  const page = await context.newPage();
  await Promise.all(stale.map((p) => p.close().catch(() => {})));
  await context.addInitScript(installCaptureHooks);
  let keep = false;

  try {
    console.error(`🌐 [Giày] Truy cập ${flowUrl}`);
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    const deadline = Date.now() + h.FLOW_LOAD_TIMEOUT_MS;
    let frame = null;
    while (Date.now() < deadline && !frame) {
      if (/accounts\.google\.com/.test(page.url())) throw new Error('Tài khoản chưa đăng nhập Google. Chạy "node login.js <số tài khoản>" để đăng nhập lại.');
      if (await page.getByText('Project not found').first().isVisible().catch(() => false)) {
        throw new Error('Tài khoản này không mở được applet Ghép Sản Phẩm ("Project not found"). Cần link riêng của tài khoản này trong .env.');
      }
      frame = await findAppletFrame(page);
      if (!frame) await page.waitForTimeout(1000);
    }
    if (!frame) throw new Error(`Sau ${h.FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy applet Ghép Sản Phẩm (ô "Ghi chú ghép sản phẩm")`);
    console.error('✅ [Giày] Applet đã sẵn sàng');
    onProgress('📤 Đang tải ảnh mẫu, sản phẩm và chi tiết lên applet...');

    for (const [i, file] of files.entries()) await uploadToSlot(page, frame, SLOTS[i], file);

    const swapNote = note ?? (NOTE_MODE === 'preset' ? preset.swapNote ?? '' : NOTE_MODE === 'keep' ? null : '');
    if (swapNote !== null) await frame.locator('#custom-note').fill(swapNote);
    if (IMAGE_MODEL) {
      const esc = IMAGE_MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
      const modelBtn = appletButton(frame, new RegExp(`^\\W*${esc}\\s*$`, 'i'));
      if (await modelBtn.isVisible().catch(() => false)) {
        await modelBtn.click();
        console.error(`🍌 [Giày] Chọn mô hình ảnh "${IMAGE_MODEL}"`);
      } else console.warn(`⚠️ [Giày] Không thấy nút mô hình "${IMAGE_MODEL}" trên applet, giữ mô hình đang chọn`);
    }
    const toneBtn = appletButton(frame, new RegExp(`^\\s*${tone}\\s*$`, 'i'));
    if (await toneBtn.isVisible().catch(() => false)) await toneBtn.click();
    if (dryRun) {
      const ready = await appletButton(frame, /Tạo\s*ảnh\s*9\s*:\s*16/i).isEnabled().catch(() => false);
      console.error(`🧪 [Giày] Chạy thử: đã gắn đủ 3 ô, ghi chú "${(swapNote === null ? '(giữ nguyên)' : swapNote || '(trống)').slice(0, 60)}...", nút Tạo ảnh ${ready ? 'đã bật' : 'CHƯA bật'}; dừng, không bấm tạo`);
      return { success: ready, dryRun: true, message: ready ? 'Chạy thử OK' : 'Nút Tạo ảnh 9:16 chưa bật', screenshotPath: await shot(page, 'dryrun') };
    }

    // Làm đúng thứ tự như làm tay: Tạo ảnh 9:16, đợi ảnh xong rồi mới Quét chi tiết
    // (trước đây bấm Quét ngay khi applet đang ghép ảnh -> ảnh ghép hay sai mẫu giày)
    await clickEnabled(page, frame, /Tạo\s*ảnh\s*9\s*:\s*16/i, 'Tạo ảnh 9:16');
    onProgress('🎨 Applet đang ghép giày vào ảnh mẫu (Tạo ảnh 9:16)...');
    await waitFor(page, frame, async () => (await downloadButton(frame).isVisible() ? true : null),
      /^\s*Lỗi\s*tạo\s*ảnh/i, IMAGE_TIMEOUT_MS, 'tạo xong ảnh 9:16');
    onProgress('📝 Đã có ảnh 9:16, đang quét chi tiết ra content & hashtag...');
    let content = null;
    let scanError = null;
    try {
      await clickEnabled(page, frame, /Quét\s*chi\s*tiết/i, 'Quét chi tiết');
      content = await waitFor(page, frame, () => readContent(frame), /^\s*Lỗi\s*quét\s*ảnh/i, SCAN_TIMEOUT_MS, 'quét xong ảnh chi tiết');
      console.error(`📝 [Giày] Đã quét: ${postTextOf(content).length} ký tự, ${content.hashtags.length} hashtag`);
    } catch (e) {
      scanError = h.cleanErrorMessage(e.message);
      console.warn(`⚠️ [Giày] Quét chi tiết lỗi: ${scanError}`);
    }
    onProgress('⬇️ Đang tải ảnh 9:16 bản chất lượng gốc...');
    const outDir = path.join(__dirname, 'results', `shoe_${category}_${Date.now()}`);
    const imagePath = await downloadResult(page, frame, outDir);
    console.error(`✅ [Giày] Ảnh 9:16: ${imagePath}`);
    const screenshotPath = await shot(page, 'done');
    const result = { success: true, imagePath, content, postText: postTextOf(content), scanError, screenshotPath, tone, category };
    if (keepOpen) {
      keep = true;
      result.session = {
        regenerate: (opts) => regenerateImage(page, frame, outDir, opts),
        close: () => context.close().catch(() => {})
      };
    }
    return result;
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error('❌ [Giày] Lỗi:', actual);
    return { success: false, message: `Lỗi: ${h.cleanErrorMessage(actual.message)}`, screenshotPath: await shot(page, 'error') };
  } finally {
    if (!keep) await context.close().catch(() => {});
  }
}

// Bấm "Tạo lại" dưới ảnh kết quả (applet chạy lại đúng bước Tạo ảnh 9:16 với 3 ô + ghi chú đang có),
// đợi ảnh mới (src khác ảnh cũ) rồi tải về. Lỗi thì ảnh cũ vẫn còn trên applet, có thể bấm lại.
async function regenerateImage(page, frame, outDir, { onProgress = () => {} } = {}) {
  try {
    if (page.isClosed()) throw h.flowPageClosedError(page);
    const oldSrc = await resultSrc(frame);
    await clickEnabled(page, frame, /^\s*Tạo\s*lại\s*$/i, 'Tạo lại');
    onProgress('🎨 Applet đang ghép lại giày vào ảnh mẫu (Tạo lại)...');
    await waitFor(page, frame, async () => {
      if (!(await downloadButton(frame).isVisible())) return null;
      const src = await resultSrc(frame);
      return src && src !== oldSrc ? true : null;
    }, /^\s*Lỗi\s*tạo\s*ảnh/i, IMAGE_TIMEOUT_MS, 'tạo lại xong ảnh 9:16');
    onProgress('⬇️ Đã có ảnh mới, đang tải bản chất lượng gốc...');
    const imagePath = await downloadResult(page, frame, outDir);
    console.error(`✅ [Giày] Ảnh 9:16 (tạo lại): ${imagePath}`);
    return { success: true, imagePath };
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error('❌ [Giày] Lỗi tạo lại:', actual);
    return { success: false, closed: page.isClosed(), message: `Lỗi: ${h.cleanErrorMessage(actual.message)}`, screenshotPath: page.isClosed() ? null : await shot(page, 'regen_error') };
  }
}

module.exports = { makeShoeImage, shoeModelImage, captionsFromScan, CATEGORIES, DEFAULT_CATEGORY, TONES, DEFAULT_TONE };

// Chạy thử không qua Telegram (có tốn credit tạo ảnh):
//   node automation_shoe.js <số tài khoản> <loại: giay_cao_got|giay_bup_be|giay_the_thao_vay> <sản phẩm> [chi tiết] [--dry]
//   --dry: tải ảnh + điền ghi chú rồi dừng, không bấm Tạo ảnh (không tốn credit)
if (require.main === module) {
  const { getGoogleAccount, shoeFlowUrlFor } = require('./accounts');
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry');
  const [id, category, ...images] = argv.filter((a) => a !== '--dry');
  const account = getGoogleAccount(id);
  if (!account || !CATEGORIES[category] || !images.length) {
    console.log(`Cách dùng: node automation_shoe.js <số tài khoản> <${Object.keys(CATEGORIES).join('|')}> <sản phẩm> [chi tiết]`);
    process.exit(1);
  }
  makeShoeImage(images, { category, dryRun, userDataDir: account.dir, flowUrl: shoeFlowUrlFor(id), onProgress: (m) => console.error(m) })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.success ? 0 : 1); });
}
