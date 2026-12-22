// Flow 4 "Thời trang 1 người" (link FLOW_TOOL_4_URL / FLOW_TOOL_4__N trong .env): video nhảy 1 người mẫu khoe đồ.
// Khung "1. SẢN PHẨM CẦN QUAY" có 3 ô ảnh:
//   1. Mẫu      <- SOLO_MODEL_IMAGE trong .env, mặc định image/ref_start.png (đặt SOLO_MODEL_IMAGE=none để người dùng tự gửi)
//   2. Sản phẩm <- ảnh sản phẩm
//   3. Chi tiết <- ảnh cận chi tiết (không bắt buộc)
// Sau đó bấm "AI QUÉT ẢNH", chọn độ phân giải, dựng prompt nhảy (dance_prompt.js) từ mô tả AI quét được
// rồi điền vào ô prompt của applet, dừng cho người dùng duyệt.
// Người dùng bấm Sản xuất -> "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" tạo ảnh cảnh; bấm Tạo video -> render, tải về.
// Hậu kỳ (tăng tốc, chỉnh màu, làm nét) do bot gọi dance_post.js sau khi tải.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { installCaptureHooks, waitAndCollectResults } = require('./results');
const { trimProfileCache } = require('./profile_cache');
const { helpers: h, snapshotVideosTab, downloadRecentVideosFromTab } = require('./automation');
const { buildDancePrompt } = require('./dance_prompt');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

const HEADLESS = process.env.HEADLESS === 'true';
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const SECONDS = 12;
// Prompt yêu cầu video tự sinh nhạc nền sôi động (SOLO_MUSIC=false để tắt)
const SOLO_MUSIC = process.env.SOLO_MUSIC !== 'false';
// Không gửi lời kèm ảnh -> người mẫu tự hát lời tiếng Anh bot chọn từ lyrics_bank.json (SOLO_AUTO_SING=false: nhạc không lời)
const SOLO_AUTO_SING = process.env.SOLO_AUTO_SING !== 'false';
// Vũ đạo cố định chép từ video mẫu (tên trong dance_presets.json). Mặc định "mo_loi_cho_em";
// SOLO_DANCE_PRESET=random để quay về chọn động tác ngẫu nhiên từ dance_moves.json.
const SOLO_DANCE_PRESET = (() => {
  const v = (process.env.SOLO_DANCE_PRESET || '').trim() || 'mo_loi_cho_em';
  return /^(random|none|off|false|0)$/i.test(v) ? null : v;
})();

// Ảnh người mẫu cố định cho ô 1. Mặc định image/ref_start.png; SOLO_MODEL_IMAGE=none để tắt
// (khi đó người dùng gửi ảnh mẫu làm ảnh đầu tiên). Đường dẫn tương đối tính từ thư mục project.
const DEFAULT_MODEL_IMAGE = 'image/ref_start.png';
function fixedModelImage() {
  const raw = (process.env.SOLO_MODEL_IMAGE || '').trim() || DEFAULT_MODEL_IMAGE;
  if (/^(none|off|false|0)$/i.test(raw)) return null;
  return path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
}

// Mỗi ô: ưu tiên chữ phụ bên trong ô trống ("Chọn ảnh mẫu"...), sau đó tới tiêu đề ô ("1. Mẫu").
const SLOTS = [
  { key: 'model', re: [/Chọn\s*ảnh\s*mẫu/i, /^\s*1\.\s*Mẫu\s*$/i], label: 'Ô 1: Mẫu' },
  { key: 'product', re: [/^\s*Ảnh\s*sản\s*phẩm\s*$/i, /^\s*2\.\s*Sản\s*phẩm\s*$/i], label: 'Ô 2: Sản phẩm' },
  { key: 'details', re: [/Ảnh\s*cận\s*cảnh/i, /^\s*3\.\s*Chi\s*tiết\s*$/i], label: 'Ô 3: Chi tiết' }
];

// Cách có prompt: 'bot' = bot dựng prompt nhảy và điền vào ô prompt; 'auto' = để Flow tự prompt, bot không đụng ô prompt.
const PROMPT_MODES = {
  bot: { label: 'Bot viết prompt' },
  auto: { label: 'Flow tự prompt' }
};

// Mục "2. CẤU TRÚC THỜI LƯỢNG VIDEO": 3 lựa chọn 12s (mặc định, cận trung cảnh), 10s (nhanh gọn), 15s (chi tiết).
// Thời lượng chọn cũng là số giây dùng để dựng timeline động tác trong prompt nhảy.
const DURATIONS = {
  '12': { re: [/12\s*S\s*MẶC\s*ĐỊNH/i, /^\s*12\s*GIÂY\s*$/i], label: '12s mặc định', seconds: 12 },
  '10': { re: [/10\s*S\s*NHANH\s*GỌN/i, /^\s*10\s*GIÂY\s*$/i], label: '10s nhanh gọn', seconds: 10 },
  '15': { re: [/15\s*S\s*CHI\s*TIẾT/i, /^\s*15\s*GIÂY\s*$/i], label: '15s chi tiết', seconds: 15 }
};
// Hiện chỉ dùng kịch bản 10s (video được lặp 2 lần cho dài ra, prompt kết bằng thả tay về tư thế ảnh gốc)
const DEFAULT_DURATION = '10';

// Độ phân giải luôn 720P HD (bot tự chọn, người dùng không cần chọn)
const RESOLUTIONS = {
  '720p': { re: /720\s*P\s*HD/i, label: '720P HD' },
  '360p': { re: /360\s*P\s*DRAFT/i, label: '360P Draft' }
};

// Nhãn ô nhập prompt (đổi được qua SOLO_PROMPT_LABEL nếu đặt tên khác trên applet).
const PROMPT_LABEL_RE = new RegExp(process.env.SOLO_PROMPT_LABEL || 'PROMPT|KỊCH\\s*BẢN|LỆNH\\s*VIDEO', 'i');
// Ô mô tả do AI quét điền (không được ghi đè)
const DESCRIPTION_LABEL_RE = /KẾT\s*QUẢ\s*AI\s*QUÉT|MÔ\s*TẢ\s*CHI\s*TIẾT|AI\s*TRÍCH\s*XUẤT|MÔ\s*TẢ\s*SẢN\s*PHẨM/i;

async function shot(page, prefix) {
  const p = path.join(SCREENSHOTS_DIR, `solo_${prefix}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return fs.existsSync(p) ? p : null;
}

// Trước khi AI quét, khung sản phẩm chưa có ô mô tả (textarea) nên không dùng được h.findProductCard:
// lấy tổ tiên gần nhất của tiêu đề có chứa cả 3 ô ảnh.
async function findCard(page, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const tag = `bot-solo-card-${Date.now()}`;
      const ok = await frame.evaluate((tag) => {
        // Tiêu đề có icon lồng bên trong (<span><span>inventory_2</span>1. Sản Phẩm Cần Quay</span>) nên không
        // phải phần tử lá: lấy phần tử sâu nhất chứa chữ (không có con nào cũng chứa chữ đó).
        const re = /SẢN\s*PHẨM\s*CẦN\s*QUAY/i;
        const titles = [...document.querySelectorAll('body *')].filter((el) => re.test((el.textContent || '').normalize('NFC'))
          && ![...el.children].some((c) => re.test((c.textContent || '').normalize('NFC')))
          && el.getBoundingClientRect().width > 0);
        for (const title of titles) {
          for (let el = title.parentElement; el && el !== document.body; el = el.parentElement) {
            if (/3\.\s*CHI\s*TIẾT/i.test(el.innerText || '')) {
              el.setAttribute('data-bot-solo-card', tag);
              return true;
            }
          }
        }
        return false;
      }, tag).catch(() => false);
      if (ok) return frame.locator(`[data-bot-solo-card="${tag}"]`).first();
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Không tìm thấy khung "1. SẢN PHẨM CẦN QUAY" có 3 ô Mẫu / Sản phẩm / Chi tiết');
}

async function cardImageCount(page) {
  const card = await findCard(page, 5000).catch(() => null);
  if (!card) return null;
  return card.evaluate((el) => [...el.querySelectorAll('img')]
    .filter((img) => img.getBoundingClientRect().width > 0 && (img.currentSrc || img.src)).length).catch(() => null);
}

async function waitCardImage(page, before, label, timeout = 60000) {
  if (before === null) return;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const now = await cardImageCount(page);
    if (now !== null && now > before) {
      console.error(`✅ Đã gắn ${label} (${now} ảnh trong khung)`);
      return;
    }
    await page.waitForTimeout(500);
  }
  const p = await shot(page, 'slot_not_filled');
  throw new Error(`Chưa thấy ${label} hiện trong khung "Sản phẩm cần quay" sau ${timeout / 1000}s${p ? ` (xem ${p})` : ''}`);
}

async function findSlotControl(page, slot) {
  const card = await findCard(page);
  for (const re of slot.re) {
    const text = card.getByText(re).first();
    if (!await text.isVisible().catch(() => false)) continue;
    const control = await h.actionControl(text);
    return (await h.isClickable(control)) ? control : text;
  }
  throw new Error(`Không tìm thấy "${slot.label}" trong khung Sản phẩm cần quay`);
}

async function uploadToSlot(page, slot, imagePath) {
  console.error(`📤 Đang tải ${slot.label}: ${imagePath}`);
  const shortCopy = h.makeShortUploadCopy(imagePath);
  try {
    const before = await cardImageCount(page);
    const opener = await findSlotControl(page, slot);
    await h.uploadViaAssetPicker(page, shortCopy, SCREENSHOTS_DIR, { opener });
    await waitCardImage(page, before, slot.label);
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
}

// Bấm "Làm mới" trong khung Sản phẩm cần quay để xoá sạch ảnh / mô tả / cảnh của lần trước rồi mới thêm ảnh.
// Có thể hiện hộp xác nhận (window.confirm hoặc modal "Xác nhận / Đồng ý / OK") -> tự chấp nhận.
async function resetApplet(page) {
  const onDialog = (d) => d.accept().catch(() => {});
  page.on('dialog', onDialog);
  try {
    const card = await findCard(page, 10000).catch(() => null);
    let btn = null;
    if (card) {
      // Nút: <button title="Xóa nhanh để chọn sản phẩm mới"><span>restart_alt</span>Làm mới</button>
      const b = card.locator('button, [role="button"]').filter({ hasText: /Làm\s*mới/i }).first();
      if (await b.isVisible().catch(() => false)) btn = b;
    }
    if (!btn) {
      btn = await h.findInFrames(page, [/Làm\s*mới/i, /Xóa\s*nhanh/i], { timeout: 5000, buttonsOnly: true });
    }
    if (!btn) {
      console.warn('⚠️ Không thấy nút "Làm mới", bỏ qua bước reset');
      return false;
    }
    await btn.click().catch(() => btn.click({ force: true }));
    await page.waitForTimeout(800);
    // Modal xác nhận tự dựng (nếu có)
    const confirm = await h.findInFrames(page, [/^\s*(Xác\s*nhận|Đồng\s*ý|Làm\s*mới\s*ngay|Xoá|Xóa|OK|Có)\s*$/i], { timeout: 1500, buttonsOnly: true });
    if (confirm) await confirm.click().catch(() => {});
    // Đợi khung sẵn sàng lại (applet có thể dựng lại giao diện)
    await findCard(page, 15000);
    await page.waitForTimeout(1000);
    console.error(`🔄 Đã bấm "Làm mới" (còn ${await cardImageCount(page) ?? '?'} ảnh trong khung)`);
    return true;
  } finally {
    page.off('dialog', onDialog);
  }
}

async function selectDuration(page, key = DEFAULT_DURATION, variant = SOLO_VARIANT) {
  const d = variant.durations[key] || variant.durations[variant.defaultDuration];
  const text = await h.findInFrames(page, d.re, { timeout: 10000 });
  if (!text) {
    console.warn(`⚠️ Không tìm thấy lựa chọn thời lượng "${d.label}", giữ mặc định của Flow`);
    return false;
  }
  await (await h.actionControl(text)).click().catch(() => text.click({ force: true }));
  await page.waitForTimeout(800);
  console.error(`⏱️ Đã chọn thời lượng: ${d.label}`);
  return true;
}

async function selectResolution(page, key = '720p') {
  const res = RESOLUTIONS[key] || RESOLUTIONS['720p'];
  const text = await h.findInFrames(page, [res.re], { timeout: 10000 });
  if (!text) {
    console.warn(`⚠️ Không tìm thấy lựa chọn độ phân giải "${res.label}", giữ mặc định của Flow`);
    return;
  }
  await (await h.actionControl(text)).click().catch(() => text.click({ force: true }));
  await page.waitForTimeout(800);
  console.error(`🖥️ Đã chọn độ phân giải: ${res.label}`);
}

// Tìm ô nhập prompt: textarea / contenteditable có nhãn gần nhất khớp PROMPT_LABEL_RE và KHÔNG phải ô mô tả AI.
// Nhãn = chữ của khung cha gần nhất sau khi bỏ nút bấm và ô nhập (để nút "Chèn vào Prompt" không bị tính).
async function findPromptField(page) {
  const found = [];
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const tag = `bot-prompt-${Date.now()}`;
    const res = await frame.evaluate(({ tag, promptSrc, descSrc }) => {
      const promptRe = new RegExp(promptSrc, 'i');
      const descRe = new RegExp(descSrc, 'i');
      const labelOf = (field) => {
        let el = field.parentElement;
        for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
          const clone = el.cloneNode(true);
          clone.querySelectorAll('button, [role="button"], textarea, input, select, [contenteditable="true"]').forEach((n) => n.remove());
          const t = (clone.textContent || '').replace(/\s+/g, ' ').trim();
          if (t) return t.slice(0, 300);
        }
        return '';
      };
      const fields = [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        // Bỏ ô chat "Tool Builder" ở trang chính
        return r.width > 0 && r.height > 0 && !el.closest('flow-applet-chat-sidebar, .applet-chat-sidebar');
      });
      const labels = fields.map(labelOf);
      const idx = fields.findIndex((_, i) => promptRe.test(labels[i]) && !descRe.test(labels[i]));
      if (idx < 0) return { labels };
      fields[idx].setAttribute('data-bot-prompt', tag);
      return { ok: true, label: labels[idx], labels };
    }, { tag, promptSrc: PROMPT_LABEL_RE.source, descSrc: DESCRIPTION_LABEL_RE.source }).catch(() => null);
    if (res?.ok) return { field: frame.locator(`[data-bot-prompt="${tag}"]`).first(), label: res.label };
    if (res?.labels) found.push(...res.labels);
  }
  return { field: null, labels: found };
}

async function writePrompt(page, prompt) {
  const { field, label, labels } = await findPromptField(page);
  if (!field) {
    const seen = labels?.length ? labels.map((l) => `"${l.slice(0, 60)}"`).join(', ') : 'không có ô nhập nào';
    const err = new Error(`Không tìm thấy ô nhập prompt trên applet (ô đang có: ${seen}). Đặt nhãn ô có chữ "PROMPT" hoặc khai SOLO_PROMPT_LABEL trong .env`);
    err.code = 'NO_PROMPT_FIELD';
    throw err;
  }
  await field.scrollIntoViewIfNeeded().catch(() => {});
  await field.click().catch(() => {});
  await field.fill(prompt, { timeout: 10000 });
  await field.press('Tab').catch(() => {});
  await page.waitForTimeout(600);
  const typed = await field.inputValue().catch(async () => field.innerText().catch(() => ''));
  if (String(typed).replace(/\s+/g, ' ').trim() !== prompt.replace(/\s+/g, ' ').trim()) {
    throw new Error('Đã điền nhưng ô prompt trên Flow chưa nhận đúng nội dung');
  }
  console.error(`📝 Đã điền prompt (${prompt.length} ký tự) vào ô "${String(label).slice(0, 60)}"`);
}

// UI mới: ô "Ô NHẬP PROMPT TẠO VIDEO" chỉ hiện SAU khi bấm Sản xuất (đã có ảnh cảnh). Vì vậy prompt nhảy được
// dựng ngay sau khi quét, còn việc điền vào ô thì làm sau khi tạo ảnh cảnh và kiểm tra lại trước khi bấm TẠO VIDEO.
// Kết quả AI quét (UI mới) gồm 3 phần trong 1 khung:
//   📌 1. CHI TIẾT SẢN PHẨM: ...  📝 2. CONTENT ĐĂNG BÀI (CAPTION BÁN HÀNG): ...  🏷️ 3. BỘ HASHTAG TRENDING: #a #b
// Tách ra để: chi tiết -> dựng prompt nhảy; content + hashtag -> gửi Telegram để đăng bài.
function splitScanText(text) {
  const src = String(text || '').normalize('NFC');
  const marks = [
    ['details', /CHI\s*TIẾT\s*SẢN\s*PHẨM\s*(\([^)]*\))?\s*:/i],
    ['content', /CONTENT\s*(ĐĂNG\s*BÀI)?\s*(\([^)]*\))?\s*:/i],
    ['hashtags', /(BỘ\s*)?HASHTAGS?[^:\n]{0,30}:/i]
  ].map(([key, re]) => { const m = re.exec(src); return m && { key, start: m.index, body: m.index + m[0].length }; })
    .filter(Boolean).sort((a, b) => a.start - b.start);
  const out = { details: '', content: '', hashtags: [] };
  // Bỏ phần đầu mục của mục kế tiếp còn dính cuối đoạn ("📝 2.") và gạch đầu dòng
  const tidy = (t) => t.replace(/[\s\p{Extended_Pictographic}\uFE0F]*\d+\s*\.\s*$/u, '')
    .replace(/[\s\p{Extended_Pictographic}\uFE0F]+$/u, '').replace(/^\s*[-–•]\s*/, '').trim();
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].start : src.length;
    const body = tidy(src.slice(m.body, end));
    if (m.key === 'hashtags') out.hashtags = [...new Set(body.match(/#[\p{L}\p{N}_]+/gu) || [])];
    else out[m.key] = body;
  });
  if (!marks.length) out.details = src.trim();
  if (!out.hashtags.length) out.hashtags = [...new Set(src.match(/#[\p{L}\p{N}_]+/gu) || [])];
  return out;
}

function buildDance(scan, { bpm, seed, duration = DEFAULT_DURATION, lipSync = false, lyrics = [] } = {}) {
  const seconds = (DURATIONS[duration] || DURATIONS[DEFAULT_DURATION]).seconds;
  // Chỉ đưa phần chi tiết sản phẩm vào prompt (content / hashtag dễ làm nhận nhầm loại đồ)
  const details = splitScanText(scan.productInfo).details || scan.productInfo;
  return buildDancePrompt({ productInfo: details, productType: scan.productType, seconds, bpm, seed, music: SOLO_MUSIC, lipSync, lyrics, autoSing: SOLO_AUTO_SING, preset: SOLO_DANCE_PRESET });
}

// Biến thể dùng chung bộ điều khiển applet này. Flow 4 là mặc định; Flow 5 "Giày và Áo quần" (automation_shoe.js)
// truyền biến thể riêng: bảng thời lượng 6s/10s, ảnh mẫu giày, prompt ngắm giày.
const SOLO_VARIANT = {
  name: 'Thời trang 1 người',
  prefix: 'solo',
  flowEnv: 'FLOW_TOOL_4_URL / FLOW_TOOL_4__N',
  durations: DURATIONS,
  defaultDuration: DEFAULT_DURATION,
  modelImage: fixedModelImage,
  buildPrompt: buildDance
};

// Điền prompt nếu ô đã có (đợi tối đa waitMs). Không ném lỗi: ô chưa có -> promptPending.
async function fillPrompt(page, dance, { waitMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await writePrompt(page, dance.prompt);
      return { promptFilled: true, promptPending: false };
    } catch (error) {
      if (error.code === 'NO_PROMPT_FIELD' && Date.now() < deadline) {
        await page.waitForTimeout(1000);
        continue;
      }
      if (error.code === 'NO_PROMPT_FIELD' && !waitMs) {
        console.error('⏳ Ô prompt tạo video chưa hiện (chỉ có sau khi tạo ảnh cảnh), sẽ điền sau');
        return { promptFilled: false, promptPending: true };
      }
      console.warn(`⚠️ ${error.message}`);
      return { promptFilled: false, promptPending: false, promptError: h.cleanErrorMessage(error.message) };
    }
  }
}

// Chụp màn hình vùng ô prompt tạo video (để người dùng xem prompt đã vào đúng chưa trước khi Tạo video)
async function promptShot(page, prefix = 'prompt') {
  const { field } = await findPromptField(page);
  if (field) {
    await field.evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
    // Ô có thể cuộn bên trong: đưa về đầu để thấy phần mở đầu prompt
    await field.evaluate((el) => { el.scrollTop = 0; }).catch(() => {});
    await page.waitForTimeout(400);
  }
  return shot(page, prefix);
}

// Đọc nội dung ô prompt hiện tại (để báo cho người dùng ở chế độ Flow tự prompt)
async function readPrompt(page) {
  const { field } = await findPromptField(page);
  if (!field) return null;
  return String(await field.inputValue().catch(async () => field.innerText().catch(() => '')) || '').trim();
}

async function cardShot(page, prefix) {
  const card = await findCard(page, 5000).catch(() => null);
  if (card) await card.evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => {});
  await page.waitForTimeout(300);
  return shot(page, prefix);
}

/**
 * @param {string[]} imagePaths ảnh người dùng gửi: [sản phẩm, (chi tiết)] nếu có SOLO_MODEL_IMAGE,
 *                              ngược lại [mẫu, sản phẩm, (chi tiết)]
 */
async function startSolo(imagePaths, { duration, lipSync = false, lyrics = [], resolution = '720p', promptMode = 'bot', userDataDir, flowUrl, onProgress = () => {}, variant = SOLO_VARIANT } = {}) {
  const V = variant;
  duration = duration || V.defaultDuration;
  if (!flowUrl) throw new Error(`Tài khoản này chưa có link Flow ${V.name} (${V.flowEnv} trong .env)`);
  const model = V.modelImage();
  const all = model ? [model, ...imagePaths] : [...imagePaths];
  if (all.length < 2 || all.length > 3) {
    throw new Error(model ? 'Cần 1-2 ảnh: sản phẩm, (chi tiết)' : 'Cần 2-3 ảnh: mẫu, sản phẩm, (chi tiết)');
  }
  for (const p of all) if (!fs.existsSync(p)) throw new Error(`Không tìm thấy file ảnh: ${p}`);
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  console.error(`🚀 [${V.name}] Mở Chrome hồ sơ ${userDataDir}`);
  trimProfileCache(userDataDir);
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(await virtualDisplayLaunchOptions()), // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY)
    headless: HEADLESS,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
      '--disk-cache-size=157286400', '--media-cache-size=33554432'
    ],
    viewport: { width: 1440, height: 900 }
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await context.close().catch(() => {});
  };

  const stalePages = context.pages();
  const page = await context.newPage();
  await Promise.all(stalePages.map((p) => p.close().catch(() => {})));
  await context.addInitScript(installCaptureHooks);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

  try {
    console.error(`🌐 [${V.name}] Truy cập ${flowUrl}`);
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

    const deadline = Date.now() + h.FLOW_LOAD_TIMEOUT_MS;
    let state = 'timeout';
    while (Date.now() < deadline) {
      if (/accounts\.google\.com/.test(page.url()) || await page.getByText(/^(Sign in|Đăng nhập)$/).first().isVisible().catch(() => false)) { state = 'login'; break; }
      if (await page.getByText('Project not found').first().isVisible().catch(() => false)) { state = 'notfound'; break; }
      if (await h.findInFrames(page, [/SẢN\s*PHẨM\s*CẦN\s*QUAY/i], { timeout: 1000 })) { state = 'ready'; break; }
      await page.waitForTimeout(1000);
    }
    if (state === 'login') throw new Error('Tài khoản chưa đăng nhập Google. Chạy "node login.js <số tài khoản>" để đăng nhập lại.');
    if (state === 'notfound') throw new Error(`Tài khoản này không mở được project Flow ${V.name} ("Project not found"). Cần link project riêng của tài khoản này trong .env.`);
    if (state !== 'ready') {
      console.error('🔍 Chẩn đoán:\n' + await h.describeSearch(page, ['SẢN PHẨM CẦN QUAY', 'AI QUÉT ẢNH']));
      throw new Error(`Sau ${h.FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy khung "1. Sản phẩm cần quay"`);
    }
    console.error(`✅ [${V.name}] Applet đã sẵn sàng`);
    await resetApplet(page);

    for (const [i, imagePath] of all.entries()) await uploadToSlot(page, SLOTS[i], imagePath);

    const scan = await h.runProductScan(page, SCREENSHOTS_DIR, { onProgress });
    await selectDuration(page, duration, V);
    await selectResolution(page, resolution);
    const dance = promptMode === 'bot' ? V.buildPrompt(scan, { duration, lipSync, lyrics }) : null;
    const filled = dance ? await fillPrompt(page, dance) : {};
    const screenshotPath = await cardShot(page, 'scan');
    return {
      success: true, ...scan, dance, promptMode, ...filled, screenshotPath,
      session: createSession({ page, close, flowUrl, scan, promptMode, dance, duration, lipSync, lyrics, variant: V })
    };
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error(`❌ [${V.name}] Lỗi:`, actual);
    const screenshotPath = await shot(page, 'error');
    await close();
    return { success: false, message: `Lỗi: ${h.cleanErrorMessage(actual.message)}`, screenshotPath };
  }
}

function createSession({ page, close, flowUrl, scan: firstScan, promptMode = 'bot', dance = null, duration = DEFAULT_DURATION, lipSync = false, lyrics = [], variant = SOLO_VARIANT }) {
  const V = variant;
  const buildDance = V.buildPrompt;
  let lastOutDir = null;
  let lastCardKeys = null;
  let lastSceneSrcs = [];
  let scan = firstScan;
  const isClosed = () => page.isClosed();
  const guard = () => { if (page.isClosed()) throw h.flowPageClosedError(page); };

  async function rescan() {
    try {
      guard();
      scan = await h.runProductScan(page, SCREENSHOTS_DIR);
      await selectDuration(page, duration, V);
      await selectResolution(page, '720p');
      dance = promptMode === 'bot' ? buildDance(scan, { duration, lipSync, lyrics }) : null;
      const filled = dance ? await fillPrompt(page, dance) : {};
      return { success: true, ...scan, dance, promptMode, ...filled, screenshotPath: await cardShot(page, 'rescan') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'rescan_error') };
    }
  }

  // Đổi bộ động tác (giữ nguyên mô tả đã quét) và điền lại ô prompt. Ở chế độ Flow tự prompt,
  // bấm nút này nghĩa là chuyển sang Bot viết prompt.
  async function reshuffle() {
    try {
      guard();
      promptMode = 'bot';
      dance = buildDance(scan, { duration, lipSync, lyrics });
      const filled = await fillPrompt(page, dance);
      return { success: true, dance, promptMode, ...filled };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}` };
    }
  }

  // Đặt / xóa lời nhép (mảng câu). Có lời thì chuyển sang Bot viết prompt + bật nhép, dựng lại prompt và điền nếu ô prompt đã có.
  async function setLyrics(lines = []) {
    try {
      guard();
      lyrics = lines;
      if (lines.length) { lipSync = true; promptMode = 'bot'; }
      if (promptMode !== 'bot') return { success: true, dance: null, promptMode };
      dance = buildDance(scan, { duration, lipSync, lyrics });
      const filled = await fillPrompt(page, dance);
      return { success: true, dance, promptMode, ...filled };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}` };
    }
  }

  // Đổi thời lượng: chọn lại trên Flow và dựng lại prompt nhảy theo số giây mới (giữ chế độ prompt hiện tại).
  async function setOptions({ duration: next }) {
    try {
      guard();
      if (!V.durations[next]) throw new Error(`Thời lượng không hợp lệ: ${next}`);
      if (!await selectDuration(page, next, V)) throw new Error(`Không tìm thấy lựa chọn "${V.durations[next].label}" trên Flow`);
      duration = next;
      let filled = {};
      if (promptMode === 'bot') {
        dance = buildDance(scan, { duration, lipSync, lyrics });
        filled = await fillPrompt(page, dance);
      }
      return { success: true, dance, promptMode, ...filled, screenshotPath: await cardShot(page, 'options') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'options_error') };
    }
  }

  async function produceScenes({ onProgress = () => {} } = {}) {
    let clicked = false;
    try {
      guard();
      const btn = await h.findProduceCta(page, 'scenes', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)"');
      const beforeSources = new Set((await h.storyboardImageSources(page)).map(({ src }) => src));
      const baseline = await h.appletTextLines(page);
      clicked = true;
      await h.clickAndConfirmProduction(page, btn, SCREENSHOTS_DIR);
      console.error(`🎬 [${V.name}] Đang tạo ảnh cảnh...`);
      onProgress('🎬 Flow đang tạo ảnh cảnh...');
      const fresh = await h.waitForSceneImages(page, beforeSources, baseline, SCREENSHOTS_DIR, { expected: 1 });
      lastSceneSrcs = fresh.map((item) => item.src).filter(Boolean);
      const imagePaths = await h.saveImageItems(fresh, path.join(__dirname, 'results', `${V.prefix}_scenes_${Date.now()}`));
      await page.waitForTimeout(1000);
      const filled = dance ? await fillPrompt(page, dance, { waitMs: 30000 }) : {};
      const currentPrompt = await readPrompt(page).catch(() => null);
      return {
        success: true, imagePaths, dance, promptMode, ...filled, currentPrompt,
        screenshotPath: await shot(page, 'scenes'), promptShotPath: await promptShot(page, 'prompt_filled')
      };
    } catch (error) {
      return { success: false, clicked, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'scenes_error') };
    }
  }

  // Tải ảnh cảnh vừa tạo ở chế độ 1K (Original size) từ trang project, trong tab riêng (applet giữ nguyên).
  async function downloadSceneImage1K() {
    try {
      guard();
      const outDir = path.join(__dirname, 'results', `${V.prefix}_scenes_1k_${Date.now()}`);
      const file = await h.downloadNewestImage1K(page, outDir, { flowUrl, screenshotsDir: SCREENSHOTS_DIR, preferSrcs: lastSceneSrcs });
      return { success: true, path: file };
    } catch (error) {
      return { success: false, message: `Lỗi tải ảnh 1K: ${h.cleanErrorMessage(error.message)}` };
    }
  }

  async function finalize({ onProgress = () => {}, onScreenshot = async () => {} } = {}) {
    let clicked = false;
    try {
      guard();
      const btn = await h.findProduceCta(page, 'video', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "TẠO VIDEO" (cần sản xuất cảnh trước)');
      if (dance) {
        // Điền lại cho chắc (Flow có thể đã ghi đè ô prompt sau khi tạo cảnh). Không điền được thì dừng, không render sai prompt.
        const filled = await fillPrompt(page, dance, { waitMs: 15000 });
        if (!filled.promptFilled) throw new Error(`Chưa điền được prompt nhảy vào ô "Ô nhập prompt tạo video": ${filled.promptError || 'không thấy ô'}`);
      }
      clicked = true;
      const { checkError } = await h.clickAndConfirmProduction(page, btn, SCREENSHOTS_DIR);
      onProgress(`🎬 Đã bấm TẠO VIDEO, đang đợi render (tối đa ${h.RENDER_TIMEOUT_MIN} phút)...`);
      const outDir = path.join(__dirname, 'results', `${V.prefix}_${Date.now()}`);
      lastOutDir = outDir;
      const files = await waitAndCollectResults(page, outDir, {
        timeoutMs: h.RENDER_TIMEOUT_MIN * 60000, onProgress, onScreenshot, checkError
      });
      return { success: true, files, outDir, scan, screenshotPath: await shot(page, 'result') };
    } catch (error) {
      return { success: false, clicked, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'produce_error') };
    }
  }

  async function listVideos() {
    try {
      guard();
      const snap = await snapshotVideosTab(page, SCREENSHOTS_DIR, { flowUrl });
      lastCardKeys = snap.cardKeys;
      return { success: true, ...snap };
    } catch (error) {
      return { success: false, message: `Lỗi mở tab Videos: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'videos_tab_error') };
    }
  }

  // prefer1080p=false: tải bản "Original size" (không nâng cấp, không tốn credit) để bot tự chuẩn hóa / nối.
  async function downloadUpscaled({ indexes, cardKeys = lastCardKeys, onProgress = () => {}, prefer1080p = true } = {}) {
    try {
      guard();
      const outDir = lastOutDir || path.join(__dirname, 'results', `${V.prefix}_${Date.now()}`);
      const videos = await downloadRecentVideosFromTab(page, outDir, {
        count: indexes.length, indexes, cardKeys, onProgress, screenshotsDir: SCREENSHOTS_DIR, flowUrl, prefer1080p
      });
      return { success: true, paths: videos.map((v) => v.path).filter(Boolean), is1080p: videos.every((v) => v.is1080p), outDir };
    } catch (error) {
      return { success: false, message: `Lỗi ${prefer1080p ? 'nâng cấp 1080p' : 'tải video'}: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'upscale_error') };
    }
  }

  return { rescan, reshuffle, setLyrics, setOptions, produceScenes, downloadSceneImage1K, finalize, listVideos, downloadUpscaled, close, isClosed, flowUrl };
}

module.exports = { startSolo, SOLO_VARIANT, splitScanText, fixedModelImage, DURATIONS, DEFAULT_DURATION, RESOLUTIONS, PROMPT_MODES, SLOTS, SECONDS, __test: { findCard, findSlotControl, resetApplet, SLOTS, writePrompt, readPrompt } };

// Chạy thử không qua Telegram, DỪNG TRƯỚC khi bấm Sản xuất:
//   node automation_solo.js <số tài khoản> [mẫu] <sản phẩm> [chi tiết]
if (require.main === module) {
  const { getGoogleAccount, soloFlowUrlFor } = require('./accounts');
  const [id, ...images] = process.argv.slice(2);
  const account = getGoogleAccount(id);
  if (!account || !images.length) {
    console.log('Cách dùng: node automation_solo.js <số tài khoản> [mẫu nếu chưa đặt SOLO_MODEL_IMAGE] <sản phẩm> [chi tiết]');
    process.exit(1);
  }
  startSolo(images, { userDataDir: account.dir, flowUrl: soloFlowUrlFor(id), promptMode: process.env.SOLO_PROMPT_MODE || 'bot' }).then(async (r) => {
    console.log(JSON.stringify({ ...r, session: undefined, dance: r.dance && { moves: r.dance.moves.map((m) => m.id), prompt: r.dance.prompt } }, null, 2));
    await r.session?.close();
    process.exit(r.success ? 0 : 1);
  });
}
