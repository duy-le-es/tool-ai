// Flow 3 "Tạo Video Thời Trang" nữ (link FLOW_TOOL_3_URL / FLOW_TOOL_3__N trong .env).
// Khung "1. SẢN PHẨM CẦN QUAY" có 4 ô ảnh:
//   Ảnh 1 (9:16) 2 Mẫu đứng cạnh   <- luôn là image/anhsp.png (cố định)
//   Ảnh 2 (Đồ) gán mẫu BÊN TRÁI     <- ảnh thứ 1 người dùng gửi
//   Ảnh 3 (Đồ) gán mẫu BÊN PHẢI     <- ảnh thứ 2 người dùng gửi
//   Ảnh 4 (Thông tin) cận chất liệu <- ảnh thứ 3 người dùng gửi (không bắt buộc)
// Sau đó bấm "AI QUÉT ẢNH", chọn độ phân giải (720P HD / 360P DRAFT) rồi dừng cho người dùng duyệt.
// Thời lượng cố định 12s, "Chuyên biệt: Thời trang & Áo quần nữ" Flow tự bật sẵn.
// Người dùng bấm Sản xuất -> "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" tạo ảnh cảnh, gửi xem trước;
// bấm "Tạo video" mới bấm "TẠO VIDEO" để render và tải về. Flow này KHÔNG đăng TikTok.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { installCaptureHooks, waitAndCollectResults } = require('./results');
const { trimProfileCache } = require('./profile_cache');
const { helpers: h, snapshotVideosTab, downloadRecentVideosFromTab } = require('./automation');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

const HEADLESS = process.env.HEADLESS === 'true';
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
// Ảnh 2 mẫu đứng cạnh dùng chung cho mọi video
const MODELS_IMAGE = path.join(__dirname, 'image', 'anhsp.png');

// SLOTS[0] = ảnh mẫu cố định, SLOTS[1..3] = ảnh người dùng gửi theo thứ tự
const SLOTS = [
  { key: 'models', re: [/Ảnh\s*1\s*\(\s*9\s*:\s*16\s*\)/i, /2\s*Mẫu\s*đứng\s*cạnh/i], label: 'Ảnh 1: 2 mẫu (9:16)' },
  { key: 'left', re: [/Ảnh\s*2\s*\(\s*Đồ\s*\)/i, /mẫu\s*BÊN\s*TRÁI/i], label: 'Ảnh 2: đồ mẫu trái' },
  { key: 'right', re: [/Ảnh\s*3\s*\(\s*Đồ\s*\)/i, /mẫu\s*BÊN\s*PHẢI/i], label: 'Ảnh 3: đồ mẫu phải' },
  { key: 'details', re: [/Ảnh\s*4\s*\(\s*Thông\s*tin\s*\)/i, /Cận\s*cảnh\s*chất\s*liệu/i], label: 'Ảnh 4: chi tiết' }
];

// Mục "ĐỘ PHÂN GIẢI VIDEO (OMNI 1.2 FLASH)"
const RESOLUTIONS = {
  '720p': { re: /720\s*P\s*HD/i, label: '720P HD' },
  '360p': { re: /360\s*P\s*DRAFT/i, label: '360P Draft' }
};

async function shot(page, prefix) {
  const p = path.join(SCREENSHOTS_DIR, `fashion_${prefix}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return fs.existsSync(p) ? p : null;
}

// Ô ảnh là nút/khung bấm được chứa chữ "Ảnh n (...)"; tìm trong khung Sản phẩm để không bấm nhầm chỗ khác.
async function findSlotControl(page, slot) {
  const { card } = await h.findProductCard(page);
  for (const re of slot.re) {
    const btn = card.locator('button, [role="button"]').filter({ hasText: re }).first();
    if (await btn.isVisible().catch(() => false)) return btn;
  }
  for (const re of slot.re) {
    const text = card.getByText(re).first();
    if (!await text.isVisible().catch(() => false)) continue;
    const control = await h.actionControl(text);
    return (await h.isClickable(control)) ? control : text;
  }
  throw new Error(`Không tìm thấy ô "${slot.label}" trong khung Sản phẩm cần quay`);
}

async function uploadToSlot(page, slot, imagePath) {
  console.error(`📤 Đang tải ${slot.label}: ${imagePath}`);
  const shortCopy = h.makeShortUploadCopy(imagePath);
  try {
    const before = await h.productCardImageCount(page);
    const opener = await findSlotControl(page, slot);
    await h.uploadViaAssetPicker(page, shortCopy, SCREENSHOTS_DIR, { opener });
    await h.waitForProductCardImage(page, before, SCREENSHOTS_DIR, slot.label);
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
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

async function cardShot(page, prefix) {
  const { card } = await h.findProductCard(page, 5000).catch(() => ({}));
  if (card) await card.evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => {});
  await page.waitForTimeout(300);
  return shot(page, prefix);
}

// imagePaths: [đồ trái, đồ phải, chi tiết (không bắt buộc)]; ảnh 2 mẫu lấy từ image/anhsp.png; resolution: '720p' | '360p'
async function startFashion(imagePaths, { resolution = '720p', userDataDir, flowUrl, onProgress = () => {} } = {}) {
  if (!flowUrl) throw new Error('Tài khoản này chưa có link Flow Thời trang (FLOW_TOOL_3_URL / FLOW_TOOL_3__N trong .env)');
  if (!Array.isArray(imagePaths) || imagePaths.length < 2 || imagePaths.length > 3) {
    throw new Error('Cần 2-3 ảnh: đồ mẫu trái, đồ mẫu phải, (chi tiết)');
  }
  for (const p of [MODELS_IMAGE, ...imagePaths]) {
    if (!fs.existsSync(p)) throw new Error(`Không tìm thấy file ảnh: ${p}`);
  }
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  console.error(`🚀 [Thời trang] Mở Chrome hồ sơ ${userDataDir}`);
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
    console.error(`🌐 [Thời trang] Truy cập ${flowUrl}`);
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
    if (state === 'notfound') throw new Error('Tài khoản này không mở được project Flow Thời trang ("Project not found"). Cần link project riêng của tài khoản này trong .env.');
    if (state !== 'ready') {
      console.error('🔍 Chẩn đoán:\n' + await h.describeSearch(page, ['SẢN PHẨM CẦN QUAY', 'AI QUÉT ẢNH']));
      throw new Error(`Sau ${h.FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy khung "1. Sản phẩm cần quay"`);
    }
    console.error('✅ [Thời trang] Applet đã sẵn sàng');

    for (const [i, imagePath] of [MODELS_IMAGE, ...imagePaths].entries()) await uploadToSlot(page, SLOTS[i], imagePath);

    const scan = await h.runProductScan(page, SCREENSHOTS_DIR, { onProgress });
    await selectResolution(page, resolution);
    const screenshotPath = await cardShot(page, 'scan');
    return { success: true, ...scan, screenshotPath, session: createSession({ page, close, flowUrl }) };
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error('❌ [Thời trang] Lỗi:', actual);
    const screenshotPath = await shot(page, 'error');
    await close();
    return { success: false, message: `Lỗi: ${h.cleanErrorMessage(actual.message)}`, screenshotPath };
  }
}

function createSession({ page, close, flowUrl }) {
  let lastOutDir = null;
  let lastCardKeys = null;
  const isClosed = () => page.isClosed();
  const guard = () => { if (page.isClosed()) throw h.flowPageClosedError(page); };

  async function rescan({ resolution } = {}) {
    try {
      guard();
      const scan = await h.runProductScan(page, SCREENSHOTS_DIR);
      if (resolution) await selectResolution(page, resolution);
      return { success: true, ...scan, screenshotPath: await cardShot(page, 'rescan') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'rescan_error') };
    }
  }

  async function setOptions({ resolution }) {
    try {
      guard();
      await selectResolution(page, resolution);
      return { success: true, screenshotPath: await cardShot(page, 'options') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'options_error') };
    }
  }

  // Bước 1: bấm "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" -> Flow tạo ảnh cảnh. clicked=false: chưa gửi lệnh, thử lại an toàn.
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
      console.error('🎬 [Thời trang] Đang tạo ảnh cảnh...');
      onProgress('🎬 Flow đang tạo ảnh cảnh...');
      // 12s = 1 clip -> thường chỉ 1 cảnh
      const fresh = await h.waitForSceneImages(page, beforeSources, baseline, SCREENSHOTS_DIR, { expected: 1 });
      const imagePaths = await h.saveImageItems(fresh, path.join(__dirname, 'results', `fashion_scenes_${Date.now()}`));
      const sceneCount = Math.max(fresh.length, await h.storyboardSceneCount(page), 1);
      const dialogues = await h.readSceneDialogues(page, sceneCount).catch(() => []);
      await page.waitForTimeout(1000);
      console.error(`🖼️ [Thời trang] Đã có ${fresh.length} ảnh cảnh`);
      return { success: true, imagePaths, dialogues, screenshotPath: await shot(page, 'scenes') };
    } catch (error) {
      return { success: false, clicked, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'scenes_error') };
    }
  }

  // Bước 2: bấm "TẠO VIDEO", đợi render và tải video về.
  async function finalize({ onProgress = () => {}, onScreenshot = async () => {} } = {}) {
    let clicked = false;
    try {
      guard();
      const btn = await h.findProduceCta(page, 'video', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "TẠO VIDEO" (cần sản xuất cảnh trước)');
      clicked = true;
      const { checkError } = await h.clickAndConfirmProduction(page, btn, SCREENSHOTS_DIR);
      console.error('🚀 [Thời trang] Đã bấm "TẠO VIDEO", Flow bắt đầu render');
      onProgress(`🎬 Đã bấm TẠO VIDEO, đang đợi render (tối đa ${h.RENDER_TIMEOUT_MIN} phút)...`);
      const outDir = path.join(__dirname, 'results', `fashion_${Date.now()}`);
      lastOutDir = outDir;
      const files = await waitAndCollectResults(page, outDir, {
        timeoutMs: h.RENDER_TIMEOUT_MIN * 60000, onProgress, onScreenshot, checkError
      });
      return { success: true, files, outDir, screenshotPath: await shot(page, 'result') };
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

  async function downloadUpscaled({ indexes, cardKeys = lastCardKeys, onProgress = () => {} } = {}) {
    try {
      guard();
      const outDir = lastOutDir || path.join(__dirname, 'results', `fashion_${Date.now()}`);
      const videos = await downloadRecentVideosFromTab(page, outDir, {
        count: indexes.length, indexes, cardKeys, onProgress, screenshotsDir: SCREENSHOTS_DIR, flowUrl, prefer1080p: true
      });
      return { success: true, paths: videos.map((v) => v.path).filter(Boolean), is1080p: videos.every((v) => v.is1080p), outDir };
    } catch (error) {
      return { success: false, message: `Lỗi nâng cấp 1080p: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'upscale_error') };
    }
  }

  return { rescan, setOptions, produceScenes, finalize, listVideos, downloadUpscaled, close, isClosed, flowUrl };
}

module.exports = { startFashion, RESOLUTIONS, SLOTS };

// Chạy thử không qua Telegram, DỪNG TRƯỚC khi bấm Sản xuất:
//   node automation_fashion.js <số tài khoản> <đồ trái> <đồ phải> [chi tiết]
if (require.main === module) {
  const { getGoogleAccount, fashionFlowUrlFor } = require('./accounts');
  const [id, ...images] = process.argv.slice(2);
  const account = getGoogleAccount(id);
  if (!account || images.length < 2) {
    console.log('Cách dùng: node automation_fashion.js <số tài khoản> <đồ trái> <đồ phải> [chi tiết]');
    process.exit(1);
  }
  startFashion(images, { userDataDir: account.dir, flowUrl: fashionFlowUrlFor(id) }).then(async (r) => {
    console.log(JSON.stringify({ ...r, session: undefined }, null, 2));
    await r.session?.close();
    process.exit(r.success ? 0 : 1);
  });
}
