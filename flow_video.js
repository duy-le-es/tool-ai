// Tạo video trực tiếp trên trang project Google Flow (không qua applet) từ 1 ảnh khung đầu + prompt:
//   1. Mở project, tắt "Tác nhân Flow" (bật thì ô nhập là trợ lý AI, không có nút cài đặt video)
//   2. Cài đặt: Video • Khung hình • 9:16 • 720p • x1 • Độ dài N giây (thanh trượt: giá trị = số giây - 3)
//   3. Ô "Bắt đầu" (khung đầu) -> Tải nội dung nghe nhìn lên -> chọn ảnh vừa tải -> Thêm vào câu lệnh
//   4. Điền prompt, bấm "Bắt đầu tạo", đợi thẻ video mới render xong
//   5. Tải bản 1080p (Đã tăng độ phân giải); không được thì tải 720p (Kích thước gốc)
// Nhận cả giao diện tiếng Việt lẫn tiếng Anh. dryRun=true: làm tới bước 4 nhưng KHÔNG bấm tạo (không tốn credit).
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

const { downloadOriginalVideoFromTab } = require('./automation');

const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const RENDER_TIMEOUT_MIN = Number(process.env.RENDER_TIMEOUT_MIN) || 20;
const KEEP_BROWSER_OPEN = process.env.KEEP_BROWSER_OPEN === 'true';

const RE = {
  agent: /^(Tác nhân Flow|Flow agent)$/i,
  settingsChip: /\bx[1-4]\b/,
  video: /Video\s*$/i,
  frames: /Khung\s*hình|Frames/i,
  portrait: /9\s*:\s*16/,
  res720: /^\s*720p\s*$/i,
  count1: /^\s*x1\s*$/i,
  startSlot: /^\s*(Bắt\s*đầu|Start)\s*$/i,
  // Không dùng /Upload/ trơn: khớp nhầm nút "drive_folder_upload" (Tệp tải lên) trên thanh công cụ trên cùng
  upload: /Tải\s*nội\s*dung\s*nghe\s*nhìn\s*lên|Upload\s*media|Tải\s*phương\s*tiện\s*lên/i,
  addToPrompt: /Thêm\s*vào\s*câu\s*lệnh|Add\s*to\s*prompt/i,
  swap: /Hoán\s*đổi|Swap/i,
  prompt: /Bạn\s*muốn\s*tạo|What\s*do\s*you\s*want|Mô\s*tả\s*mục\s*tiêu|Describe/i,
  submit: /^(Bắt\s*đầu\s*tạo|Start\s*generation|Create|Generate|Start\s*creating)$/i,
  failed: /Không\s*(thành\s*công|thể\s*tạo)|thất\s*bại|Failed|couldn.t\s*generate|Something\s*went\s*wrong/i
};

function projectUrlOf(url) {
  const m = String(url || '').match(/https:\/\/flow\.google\.com\/project\/[^/?#]+/);
  if (!m) throw new Error(`Link không phải project Flow: ${url}`);
  return m[0];
}

async function shot(page, name) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const file = path.join(SCREENSHOTS_DIR, `flowvideo_${name}_${Date.now()}.png`);
  await page.screenshot({ path: file }).catch(() => {});
  return file;
}

// Tìm nút theo aria-label (đúng regex). Playwright không lọc aria-label bằng regex nên dò trong trang.
async function findByAria(page, re, { timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    // Đánh dấu phần tử tìm được rồi định vị theo dấu (không dùng thứ tự: locator của Playwright đếm cả shadow DOM)
    const tag = await page.evaluate((src) => {
      const r = new RegExp(src, 'i');
      const el = [...document.querySelectorAll('[aria-label]')].find((n) => {
        const b = n.getBoundingClientRect();
        return b.width > 0 && b.height > 0 && r.test((n.getAttribute('aria-label') || '').trim());
      });
      if (!el) return null;
      const id = `fv${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
      el.setAttribute('data-fv', id);
      return id;
    }, re.source).catch(() => null);
    if (tag) return page.locator(`[data-fv="${tag}"]`);
    await page.waitForTimeout(500);
  }
  return null;
}

async function turnOffAgent(page) {
  const btn = await findByAria(page, RE.agent, { timeout: 5000 });
  if (!btn) return;
  if (await btn.getAttribute('aria-pressed') === 'true') {
    console.error('🔧 Tắt "Tác nhân Flow" để dùng ô tạo video thường');
    await btn.click();
    await page.waitForTimeout(1500);
  }
}

function settingsChip(page) {
  return page.locator('button').filter({ hasText: RE.settingsChip }).filter({ visible: true }).last();
}

async function pickRadio(page, re, label) {
  const radio = page.locator('[role="radio"]').filter({ hasText: re }).filter({ visible: true }).first();
  if (!await radio.isVisible().catch(() => false)) throw new Error(`Không thấy lựa chọn "${label}" trong cài đặt video`);
  if (await radio.getAttribute('aria-checked') !== 'true') {
    await radio.click();
    await page.waitForTimeout(600);
  }
}

// Mô hình video: mặc định Omni 1.2 Flash (có 720p + thanh Độ dài 3-15s). Đổi bằng FLOW_VIDEO_MODEL (khớp 1 phần tên).
const VIDEO_MODEL = (process.env.FLOW_VIDEO_MODEL || 'Omni 1.2').trim();
// Mô hình thử lại khi Flow chặn kết quả (vd "may include a prominent person"). Để trống = không thử lại.
const FALLBACK_MODEL = (process.env.FLOW_VIDEO_FALLBACK_MODEL ?? 'Veo 3.1').trim();
// Flow chặn vì bộ lọc an toàn (không phải lỗi prompt / mạng); credit được hoàn
const BLOCKED_RE = /prominent\s*person|was\s*blocked|bị\s*chặn|người\s*nổi\s*tiếng/i;

async function selectModel(page, model = VIDEO_MODEL) {
  const want = new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'), 'i');
  const dropdown = page.locator('button').filter({ hasText: /arrow_drop_down/ }).filter({ hasText: /Omni|Veo|Nano|Imagen/i })
    .filter({ visible: true }).first();
  if (!await dropdown.isVisible().catch(() => false)) throw new Error('Không thấy ô chọn mô hình trong cài đặt video');
  if (want.test(await dropdown.innerText().catch(() => ''))) return;
  await dropdown.click();
  await page.waitForTimeout(1000);
  const option = page.locator('[role="menuitem"], [role="option"], [role="menuitemradio"], mat-option')
    .filter({ hasText: want }).filter({ visible: true }).first();
  if (!await option.isVisible().catch(() => false)) {
    const names = (await page.locator('[role="menuitem"], [role="option"], [role="menuitemradio"], mat-option').filter({ visible: true }).allInnerTexts())
      .map((t) => t.replace(/\s+/g, ' ').trim()).join(', ');
    await page.keyboard.press('Escape').catch(() => {});
    throw new Error(`Tài khoản không có mô hình "${model}" (có: ${names || 'không đọc được'})`);
  }
  await option.click();
  await page.waitForTimeout(1000);
  console.error(`🧠 Chọn mô hình: ${model}`);
}

async function applySettings(page, seconds, model = VIDEO_MODEL, resolution = '720p') {
  const chip = settingsChip(page);
  if (!await chip.isVisible().catch(() => false)) throw new Error('Không thấy nút cài đặt (Video · 720p · ...) ở ô tạo');
  await chip.click();
  await page.waitForTimeout(1200);
  await pickRadio(page, RE.video, 'Video');
  await pickRadio(page, RE.frames, 'Khung hình');
  await pickRadio(page, RE.portrait, '9:16');
  // Mô hình quyết định có chọn 720p / thanh Độ dài không (Veo 3.1 - Lite cố định 8s) -> chọn trước
  await selectModel(page, model);
  // Mô hình chính phải có 720p + thanh Độ dài; mô hình dự phòng (Veo) có thể không có -> dùng mặc định của nó
  const strict = model === VIDEO_MODEL;
  // Độ phân giải: 720p mặc định; FLOW_VIDEO_RES=360p để test cho rẻ
  await pickRadio(page, new RegExp(`^\\s*${resolution}(?!\\d)`, 'i'), resolution).catch((e) => { if (strict) throw e; });
  await pickRadio(page, RE.count1, 'x1');
  const slider = page.locator('input[type="range"]').filter({ visible: true }).first();
  if (!await slider.count()) { if (strict) throw new Error('Không thấy thanh trượt Độ dài'); }
  else await slider.evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, seconds - 3);
  await page.waitForTimeout(800);
  const cost = await page.getByText(/tín\s*dụng|credits?/i).filter({ visible: true }).last().innerText().catch(() => '');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const text = (await chip.innerText().catch(() => '')).replace(/\s+/g, ' ');
  if (strict && !new RegExp(`\\b${seconds}\\s*(giây|s)\\b`, 'i').test(text)) throw new Error(`Chưa đặt được độ dài ${seconds}s (nút cài đặt đang ghi: "${text}")`);
  console.error(`⚙️ Cài đặt video: ${text}${cost ? ` • ${cost.replace(/\s+/g, ' ')}` : ''}`);
  return { settings: text, cost: cost.replace(/\s+/g, ' ').trim() };
}

async function startFrameHasImage(page) {
  return page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const swap = [...document.querySelectorAll('[aria-label]')].find((el) => re.test(el.getAttribute('aria-label') || ''));
    const box = swap?.parentElement;
    return !!box && [...box.querySelectorAll('img')].some((img) => img.getBoundingClientRect().width > 0);
  }, RE.swap.source).catch(() => false);
}

async function setStartFrame(page, imagePath) {
  const slot = page.locator('button').filter({ hasText: RE.startSlot }).filter({ visible: true }).first();
  if (!await slot.isVisible().catch(() => false)) throw new Error('Không thấy ô "Bắt đầu" (khung đầu) ở ô tạo video');
  await slot.click();
  await page.waitForTimeout(1500);
  const upload = page.locator('button').filter({ hasText: RE.upload }).filter({ visible: true }).first();
  if (!await upload.isVisible().catch(() => false)) throw new Error('Không thấy nút "Tải nội dung nghe nhìn lên" khi chọn khung đầu');
  const chooser = await Promise.all([page.waitForEvent('filechooser', { timeout: 15000 }), upload.click()])
    .then(([c]) => c).catch(() => null);
  if (chooser) {
    await chooser.setFiles(imagePath);
  } else {
    // Dự phòng: nút không mở hộp chọn file của hệ điều hành -> nạp thẳng vào ô input file của trang
    const input = page.locator('input[type="file"]').last();
    if (!await input.count()) throw new Error('Bấm "Tải nội dung nghe nhìn lên" nhưng không mở được hộp chọn file');
    await input.setInputFiles(imagePath);
  }
  const name = path.basename(imagePath);
  console.error(`📤 Đang tải ảnh khung đầu lên Flow: ${name}`);
  const option = page.locator('[role="option"]').filter({ hasText: name.replace(/\.[^.]+$/, '') }).filter({ visible: true }).first();
  await option.waitFor({ state: 'visible', timeout: 90000 }).catch(() => {
    throw new Error(`Đã chọn file nhưng sau 90 giây không thấy ảnh "${name}" trong danh sách`);
  });
  // Đợi tải lên xong (thẻ còn hiện vòng tải / % thì chưa chọn được)
  for (let i = 0; i < 30 && /\d+\s*%/.test(await option.innerText().catch(() => '')); i += 1) await page.waitForTimeout(1000);
  await option.click();
  await page.waitForTimeout(800);
  const add = page.locator('button').filter({ hasText: RE.addToPrompt }).filter({ visible: true }).first();
  if (await add.isVisible().catch(() => false)) {
    await add.click();
    await page.waitForTimeout(1200);
  }
  await page.keyboard.press('Escape').catch(() => {});
  for (let i = 0; i < 10 && !await startFrameHasImage(page); i += 1) await page.waitForTimeout(1000);
  if (!await startFrameHasImage(page)) throw new Error('Đã chọn ảnh nhưng ô "Bắt đầu" vẫn trống');
  console.error('🖼️ Đã đặt ảnh khung đầu');
}

async function fillPrompt(page, prompt) {
  const box = page.locator('[role="textbox"][contenteditable="true"], [role="textbox"]').filter({ visible: true }).last();
  if (!await box.isVisible().catch(() => false)) throw new Error('Không thấy ô nhập prompt');
  await box.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(prompt);
  await page.waitForTimeout(600);
  const got = (await box.innerText().catch(() => '')).trim();
  if (got.length < Math.min(20, prompt.length)) throw new Error('Điền prompt không thành công (ô vẫn trống)');
  console.error(`📝 Đã điền prompt (${got.length} ký tự)`);
}

// Khóa nhận diện (URL ảnh/video) của mọi thẻ đang hiện ở lưới project
async function gridKeys(page) {
  return page.evaluate(() => {
    const out = new Set();
    for (const el of document.querySelectorAll('img, video')) {
      const r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 50) continue;
      const k = el.currentSrc || el.src || el.poster || '';
      if (k && !k.startsWith('data:')) out.add(k.split('?')[0]);
    }
    return [...out];
  }).catch(() => []);
}

// Thẻ mới (không có trong `before`) đang render (%), lỗi, hay đã xong.
async function newCardState(page, before) {
  return page.evaluate(({ before, failedSrc }) => {
    const failed = new RegExp(failedSrc, 'i');
    const seen = new Set(before);
    const busy = [...document.querySelectorAll('body *')].some((el) => {
      if (el.children.length) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.x > 240 && /^\s*\d{1,3}\s*%\s*$/.test(el.textContent || '');
    });
    const fresh = [];
    // Chỉ tính thẻ VIDEO (<flow-video-tile>): ảnh khung đầu vừa tải lên cũng hiện thành thẻ ảnh mới
    // (<flow-image-tile>) ngay sau khi bấm tạo, từng làm bot tưởng video đã xong ở phút 0.
    for (const el of document.querySelectorAll('flow-video-tile img, flow-video-tile video')) {
      const r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 50 || r.x < 240) continue;
      const k = (el.currentSrc || el.src || el.poster || '').split('?')[0];
      if (k && !k.startsWith('data:') && !seen.has(k)) fresh.push(k);
    }
    const error = [...document.querySelectorAll('body *')].find((el) => !el.children.length && failed.test(el.textContent || '')
      && el.getBoundingClientRect().width > 0);
    // Lấy cả thẻ lỗi (lý do nằm ở các dòng dưới chữ "Failed")
    let box = error;
    for (let i = 0; box && i < 5 && (box.innerText || '').trim().length < 40; i++) box = box.parentElement;
    const errText = error ? ((box || error).innerText || error.textContent).replace(/\s+/g, ' ').trim().slice(0, 400) : '';
    return { busy, fresh: [...new Set(fresh)], error: errText };
  }, { before, failedSrc: RE.failed.source }).catch(() => ({ busy: true, fresh: [], error: '' }));
}

async function waitForNewVideo(page, before, { onProgress, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let lastNote = 0;
  let doneSince = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(5000);
    await page.keyboard.press('Escape').catch(() => {});
    const st = await newCardState(page, before);
    if (st.error) throw new Error(`Flow báo lỗi khi tạo video: ${st.error}`);
    if (st.fresh.length && !st.busy) {
      if (!doneSince) doneSince = Date.now();
      if (Date.now() - doneSince >= 8000) return st.fresh;
    } else doneSince = 0;
    if (Date.now() - lastNote > 60000) {
      lastNote = Date.now();
      onProgress(`⏳ Flow đang render video... (${Math.round((Date.now() - started) / 60000)} phút)`);
    }
  }
  throw new Error(`Quá ${Math.round(timeoutMs / 60000)} phút chưa thấy video mới trong project`);
}

/**
 * Tạo video trên trang project Flow. Trả { success, path, is1080p, screenshotPath, message }.
 * dryRun: dừng ngay trước khi bấm "Bắt đầu tạo".
 */
// Danh sách tài khoản Flow chỉ tải được 720p, ví dụ FLOW_VIDEO_720_ONLY=1,3
function only720(accountId) {
  return String(process.env.FLOW_VIDEO_720_ONLY || '').split(',').map((x) => x.trim()).filter(Boolean)
    .includes(String(accountId));
}

async function createVideoFromImage({ userDataDir, flowUrl, imagePath, prompt, seconds = 8, onProgress = () => {}, dryRun = false, try1080p = true, model = VIDEO_MODEL, resolution = process.env.FLOW_VIDEO_RES || '720p' } = {}) {
  if (!fs.existsSync(imagePath)) return { success: false, message: `Không thấy ảnh khung đầu: ${imagePath}` };
  const projectUrl = projectUrlOf(flowUrl);
  // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY) để không nhảy lên che màn hình của bạn
  const vdisplay = process.env.FLOW_VIDEO_HEADLESS === 'true' ? {} : await virtualDisplayLaunchOptions();
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...vdisplay,
    // Bước tạo video luôn mở Chrome có cửa sổ (Chrome ẩn bị Flow từ chối "unusual activity"), không theo HEADLESS
    // của cả bot. Cửa sổ nhỏ ở góc màn hình để không vướng; trang bên trong vẫn dựng ở 1440x900.
    headless: process.env.FLOW_VIDEO_HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
      `--window-size=${process.env.FLOW_VIDEO_WINDOW_SIZE || '640,480'}`,
      `--window-position=${process.env.FLOW_VIDEO_WINDOW_POS || '0,0'}`],
    viewport: { width: 1440, height: 900 }
  });
  const page = context.pages()[0] || await context.newPage();
  try {
    onProgress('🌐 Đang mở project Flow...');
    await page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    if (!await findByAria(page, RE.prompt, { timeout: 60000 })) await turnOffAgent(page);
    await turnOffAgent(page);
    const { settings, cost } = await applySettings(page, seconds, model, resolution);
    onProgress(`⚙️ ${settings}${cost ? ` • ${cost}` : ''}`);
    await setStartFrame(page, imagePath);
    await fillPrompt(page, prompt);
    const ready = await shot(page, 'ready');
    if (dryRun) return { success: true, dryRun: true, screenshotPath: ready, message: 'Chạy thử: đã sẵn sàng, chưa bấm tạo' };

    await page.waitForTimeout(1500);
    const before = await gridKeys(page);
    // Tên nút đổi theo ngôn ngữ ("Bắt đầu tạo" / "Start generation") -> dự phòng: nút mũi tên arrow_forward ở ô tạo
    const submit = await findByAria(page, RE.submit, { timeout: 10000 })
      || page.locator('button').filter({ hasText: /^\s*arrow_forward\s*$/ }).filter({ visible: true }).last();
    if (!await submit.isVisible().catch(() => false)) throw new Error('Không thấy nút "Bắt đầu tạo" / "Start generation"');
    if (await submit.isDisabled().catch(() => false)) throw new Error('Nút "Bắt đầu tạo" đang bị khóa (thiếu ảnh/prompt hoặc hết credit?)');
    await submit.click();
    console.error('🎬 Đã bấm "Bắt đầu tạo"');
    onProgress(`🎬 Đã bấm tạo video ${seconds}s, đang đợi Flow render (tối đa ${RENDER_TIMEOUT_MIN} phút)...`);
    const fresh = await waitForNewVideo(page, before, { onProgress, timeoutMs: RENDER_TIMEOUT_MIN * 60000 });
    console.error(`✅ Video mới đã xong (${fresh.length} khóa thẻ)`);

    const outDir = path.join(__dirname, 'results', `flowvideo_${Date.now()}`);
    fs.mkdirSync(outDir, { recursive: true });
    const opts = { onProgress, screenshotsDir: SCREENSHOTS_DIR, flowUrl: projectUrl, videoIndex: 0, videoKeys: fresh, allKeys: [fresh] };
    let video;
    // Tài khoản chỉ tải được 720p (FLOW_VIDEO_720_ONLY): bỏ qua 1080p, khỏi đợi ~4 phút rồi mới tải 720p.
    if (!try1080p) {
      onProgress('⬇️ Tài khoản chỉ tải được 720p, đang tải bản gốc...');
      video = await downloadOriginalVideoFromTab(page, outDir, { ...opts, prefer1080p: false });
    } else try {
      onProgress('⬆️ Đang lấy bản 1080p...');
      video = await downloadOriginalVideoFromTab(page, outDir, { ...opts, prefer1080p: true });
    } catch (e) {
      console.error(`⚠️ Không lấy được 1080p: ${e.message} -> tải bản gốc 720p`);
      onProgress('⚠️ Không lấy được 1080p, đang tải bản gốc 720p...');
      video = await downloadOriginalVideoFromTab(page, outDir, { ...opts, prefer1080p: false });
    }
    return { success: true, path: video.path, is1080p: video.is1080p, outDir };
  } catch (error) {
    console.error('❌ Lỗi tạo video Flow:', error.message);
    const blocked = BLOCKED_RE.test(error.message);
    const message = blocked
      ? `Flow chặn video (mô hình ${model}): bộ lọc an toàn nghi ảnh có người nổi tiếng, không phải lỗi prompt; credit sẽ được Flow hoàn lại.\nChi tiết: ${String(error.message).slice(0, 300)}`
      : `Lỗi: ${String(error.message).split('\n')[0].slice(0, 500)}`;
    return { success: false, blocked, model, message, screenshotPath: await shot(page, 'error') };
  } finally {
    if (!KEEP_BROWSER_OPEN) await context.close().catch(() => {});
  }
}

module.exports = {
  only720, createVideoFromImage, projectUrlOf, VIDEO_MODEL, FALLBACK_MODEL };

// Chạy thử (mặc định KHÔNG bấm tạo):
//   node flow_video.js <số tài khoản> <ảnh> <shoe|fashion> [--go]
if (require.main === module) {
  const { listVideoAccounts } = require('./accounts');
  const { buildShoePrompt } = require('./shoe_prompt');
  const { buildFashionPrompt } = require('./fashion_prompt');
  const args = process.argv.slice(2);
  const go = args.includes('--go');
  const [id, image, category = 'shoe'] = args.filter((a) => a !== '--go');
  const account = listVideoAccounts().find((a) => a.id === String(id));
  const flowUrl = account?.flowUrl;
  if (!account || !flowUrl || !image) {
    console.log('Cách dùng: node flow_video.js <số tài khoản> <ảnh> <shoe|fashion> [--go]');
    console.log('(tài khoản cần FLOW_VIDEO_URL / FLOW_VIDEO__N trong .env; không có --go thì dừng trước khi bấm tạo)');
    process.exit(1);
  }
  const seconds = category === 'fashion' ? 8 : 6;
  const prompt = (category === 'fashion' ? buildFashionPrompt : buildShoePrompt)({ seconds, music: process.env.SHOE_MUSIC !== 'false' }).prompt;
  createVideoFromImage({ userDataDir: account.dir, flowUrl, imagePath: path.resolve(image), prompt, seconds, dryRun: !go, try1080p: !only720(id), onProgress: (m) => console.error(m) })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.success ? 0 : 1); });
}
