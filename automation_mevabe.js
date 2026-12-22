// Flow 2 "Video TikTok Mẹ & Bé" (link FLOW_TOOL_2_URL / FLOW_TOOL_2__N trong .env).
// Khung "1. SẢN PHẨM CẦN QUAY" có 3 ô ảnh:
//   Ảnh 1 (9:16) Mẹ & Em bé  <- image/boy.png hoặc image/girl.png (chọn trên Telegram)
//   Ảnh 2: Sản phẩm          <- ảnh thứ 1 người dùng gửi
//   Ảnh 3: Chi tiết          <- ảnh thứ 2 người dùng gửi
// Sau đó bấm "AI QUÉT ẢNH", chọn loại sản phẩm (Áo quần / TPCN) rồi dừng lại cho người dùng duyệt.
// Người dùng bấm Sản xuất -> bấm "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" tạo ảnh các cảnh, gửi xem trước;
// người dùng bấm "Tạo video" mới bấm "TẠO VIDEO" để render và tải video về.
// Flow này KHÔNG đăng TikTok.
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

const KID_IMAGES = {
  boy: path.join(__dirname, 'image', 'boy.png'),
  girl: path.join(__dirname, 'image', 'girl.png')
};

const SLOTS = {
  model: { re: /Tải\s*ảnh\s*9\s*:\s*16/i, label: 'Ảnh 1 (9:16) mẹ & bé' },
  product: { re: /Tải\s*ảnh\s*sản\s*phẩm/i, label: 'Ảnh 2: sản phẩm' },
  details: { re: /Tải\s*ảnh\s*chi\s*tiết/i, label: 'Ảnh 3: chi tiết' }
};

const CATEGORIES = {
  fashion: { re: /Áo\s*quần\s*&\s*Thời\s*trang/i, label: 'Áo quần & Thời trang con nít' },
  tpcn: { re: /Thực\s*phẩm\s*chức\s*năng/i, label: 'Thực phẩm chức năng cho bé & mẹ' }
};

// Chỉ hiện khi chọn TPCN: mục "AI CẦM SẢN PHẨM TRÊN TAY?" (Flow mặc định "Mẹ cầm")
const HOLDERS = {
  kid: { re: /Bé\s*cầm/i, label: 'Bé cầm' },
  mom: { re: /Mẹ\s*cầm/i, label: 'Mẹ cầm' }
};

// Mục "2. CẤU TRÚC THỜI LƯỢNG" của Flow Mẹ & Bé.
const DURATIONS = {
  '15s': { re: /15\s*(?:s|giây)\b/i, label: '15s (10s + 5s)' },
  '16s': { re: /16\s*(?:s|giây)\b/i, label: '16s (8s + 8s)' }
};

async function shot(page, prefix) {
  const p = path.join(SCREENSHOTS_DIR, `mevabe_${prefix}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return fs.existsSync(p) ? p : null;
}

async function findSlotButton(page, slot) {
  const { card } = await h.findProductCard(page);
  const btn = card.locator('button, [role="button"]').filter({ hasText: SLOTS[slot].re }).first();
  if (!await btn.isVisible().catch(() => false)) {
    throw new Error(`Không tìm thấy ô "${SLOTS[slot].label}" trong khung Sản phẩm cần quay`);
  }
  return btn;
}

async function uploadToSlot(page, slot, imagePath) {
  const { label } = SLOTS[slot];
  console.error(`📤 Đang tải ${label}: ${imagePath}`);
  const shortCopy = h.makeShortUploadCopy(imagePath);
  try {
    const before = await h.productCardImageCount(page);
    const opener = await findSlotButton(page, slot);
    await h.uploadViaAssetPicker(page, shortCopy, SCREENSHOTS_DIR, { opener });
    await h.waitForProductCardImage(page, before, SCREENSHOTS_DIR, label);
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
}

async function selectCategory(page, key) {
  const cat = CATEGORIES[key];
  if (!cat) return;
  const btn = await h.findInFrames(page, [cat.re], { timeout: 10000, buttonsOnly: true });
  if (!btn) throw new Error(`Không tìm thấy nút loại sản phẩm "${cat.label}"`);
  await (await h.actionControl(btn)).click();
  await page.waitForTimeout(800);
  console.error(`🏷️ Đã chọn loại sản phẩm: ${cat.label}`);
}

async function selectHolder(page, key) {
  const holder = HOLDERS[key];
  if (!holder) return;
  const btn = await h.findInFrames(page, [holder.re], { timeout: 10000, buttonsOnly: true });
  if (!btn) throw new Error(`Không tìm thấy nút "${holder.label}" trong mục "Ai cầm sản phẩm trên tay?"`);
  await (await h.actionControl(btn)).click();
  await page.waitForTimeout(800);
  console.error(`✋ Đã chọn người cầm sản phẩm: ${holder.label}`);
}

async function findDurationCard(page, pattern, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const matches = frame.getByText(pattern);
      const count = await matches.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const match = matches.nth(i);
        const depth = await match.evaluate((el, re) => {
          for (let level = 0, node = el; node && level < 8; node = node.parentElement, level += 1) {
            const box = node.getBoundingClientRect();
            const text = node.innerText || '';
            if (box.width >= 100 && box.width <= 420 && box.height >= 35 && box.height <= 180 &&
                box.left < innerWidth * 0.55 && new RegExp(re.source, re.flags).test(text)) return level;
          }
          return -1;
        }, { source: pattern.source, flags: pattern.flags }).catch(() => -1);
        if (depth < 0) continue;
        let card = match;
        for (let level = 0; level < depth; level += 1) card = card.locator('xpath=..');
        if (await card.isVisible().catch(() => false)) return card;
      }
    }
    await page.waitForTimeout(400);
  }
  return null;
}

async function selectDuration(page, key = '15s') {
  const duration = DURATIONS[key] || DURATIONS['15s'];
  key = DURATIONS[key] ? key : '15s';
  const selectedRe = new RegExp(`Đang\\s*chọn\\s*:\\s*${key}`, 'i');
  const isSelected = async (timeout) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (const frame of page.frames()) {
        if (await frame.getByText(selectedRe).first().isVisible().catch(() => false)) return true;
      }
      await page.waitForTimeout(300);
    }
    return false;
  };
  if (await isSelected(2000)) return;
  const card = await findDurationCard(page, duration.re);
  if (!card) throw new Error(`Không tìm thấy thẻ thời lượng "${duration.label}"`);
  await card.scrollIntoViewIfNeeded().catch(() => {});
  await card.click({ timeout: 5000 }).catch(() => card.click({ force: true }));
  const confirmed = await isSelected(6000);
  if (!confirmed) console.warn(`⚠️ Đã bấm thời lượng ${duration.label} nhưng chưa thấy xác nhận trên Flow`);
  else console.error(`⏱️ Đã chọn thời lượng Mẹ & Bé: ${duration.label}`);
}

// Chọn loại sản phẩm, người cầm (TPCN) và cấu trúc thời lượng.
async function applyOptions(page, { category, holder, duration }) {
  await selectCategory(page, category);
  if (category === 'tpcn') await selectHolder(page, holder || 'mom');
  await selectDuration(page, duration);
}

async function cardShot(page, prefix) {
  const { card } = await h.findProductCard(page, 5000).catch(() => ({}));
  if (card) await card.evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => {});
  await page.waitForTimeout(300);
  return shot(page, prefix);
}

// imagePaths: [ảnh sản phẩm, ảnh chi tiết (không bắt buộc)]; kid: 'boy' | 'girl'; category: 'fashion' | 'tpcn';
// holder (chỉ với TPCN): 'mom' | 'kid'
async function startMevabe(imagePaths, { kid, category = 'fashion', holder = 'mom', duration = '15s', userDataDir, flowUrl, onProgress = () => {} } = {}) {
  if (!KID_IMAGES[kid]) throw new Error('Chưa chọn bé trai hay bé gái');
  if (!flowUrl) throw new Error('Tài khoản này chưa có link Flow Mẹ & Bé (FLOW_TOOL_2_URL / FLOW_TOOL_2__N trong .env)');
  if (!Array.isArray(imagePaths) || imagePaths.length < 1 || imagePaths.length > 2) throw new Error('Cần 1 ảnh sản phẩm (ảnh chi tiết không bắt buộc)');
  for (const p of [KID_IMAGES[kid], ...imagePaths]) {
    if (!fs.existsSync(p)) throw new Error(`Không tìm thấy file ảnh: ${p}`);
  }
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  console.error(`🚀 [Mẹ & Bé] Mở Chrome hồ sơ ${userDataDir}`);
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
    console.error(`🌐 [Mẹ & Bé] Truy cập ${flowUrl}`);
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
    if (state === 'notfound') throw new Error('Tài khoản này không mở được project Flow Mẹ & Bé ("Project not found"). Cần link project riêng của tài khoản này trong .env.');
    if (state !== 'ready') {
      console.error('🔍 Chẩn đoán:\n' + await h.describeSearch(page, ['SẢN PHẨM CẦN QUAY', 'AI QUÉT ẢNH']));
      throw new Error(`Sau ${h.FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy khung "1. Sản phẩm cần quay"`);
    }
    console.error('✅ [Mẹ & Bé] Applet đã sẵn sàng');

    await uploadToSlot(page, 'model', KID_IMAGES[kid]);
    await uploadToSlot(page, 'product', imagePaths[0]);
    if (imagePaths[1]) await uploadToSlot(page, 'details', imagePaths[1]);

    const scan = await h.runProductScan(page, SCREENSHOTS_DIR, { onProgress });
    await applyOptions(page, { category, holder, duration });
    const screenshotPath = await cardShot(page, 'scan');
    return { success: true, ...scan, screenshotPath, session: createSession({ page, close, flowUrl }) };
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error('❌ [Mẹ & Bé] Lỗi:', actual);
    const screenshotPath = await shot(page, 'error');
    await close();
    return { success: false, message: `Lỗi: ${h.cleanErrorMessage(actual.message)}`, screenshotPath };
  }
}

function createSession({ page, close, flowUrl }) {
  let lastOutDir = null;
  let lastCardKeys = null; // thẻ video trên ảnh chụp tab Videos gần nhất (để chọn đúng video khi nâng cấp)
  const isClosed = () => page.isClosed();
  const guard = () => { if (page.isClosed()) throw h.flowPageClosedError(page); };

  async function rescan({ category, holder, duration } = {}) {
    try {
      guard();
      const scan = await h.runProductScan(page, SCREENSHOTS_DIR);
      if (category) await applyOptions(page, { category, holder, duration });
      return { success: true, ...scan, screenshotPath: await cardShot(page, 'rescan') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'rescan_error') };
    }
  }

  async function setOptions({ category, holder, duration }) {
    try {
      guard();
      await applyOptions(page, { category, holder, duration });
      return { success: true, screenshotPath: await cardShot(page, 'category') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'options_error') };
    }
  }

  // Bước 1: bấm "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" -> Flow tạo storyboard (ảnh các cảnh).
  // Bấm lại = tạo lại cảnh khác. Dừng ở đây để người dùng xem trước trên Telegram.
  // clicked=false nghĩa là chưa gửi lệnh -> an toàn để thử lại.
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
      console.error('🎬 [Mẹ & Bé] Đang tạo storyboard (ảnh các cảnh)...');
      onProgress('🎬 Flow đang tạo ảnh các cảnh (storyboard)...');
      const fresh = await h.waitForSceneImages(page, beforeSources, baseline, SCREENSHOTS_DIR);
      const imagePaths = await h.saveImageItems(fresh, path.join(__dirname, 'results', `mevabe_scenes_${Date.now()}`));
      const sceneCount = Math.max(fresh.length, await h.storyboardSceneCount(page), 1);
      const dialogues = await h.readSceneDialogues(page, sceneCount).catch(() => []);
      await page.waitForTimeout(1000);
      console.error(`🖼️ [Mẹ & Bé] Đã có ${fresh.length} ảnh cảnh`);
      return { success: true, imagePaths, dialogues, screenshotPath: await shot(page, 'scenes') };
    } catch (error) {
      return { success: false, clicked, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'scenes_error') };
    }
  }

  // Bước 2 (chỉ khi người dùng bấm "Tạo video"): bấm "TẠO VIDEO" dưới storyboard, đợi render và tải video về.
  async function finalize({ onProgress = () => {}, onScreenshot = async () => {} } = {}) {
    let clicked = false;
    try {
      guard();
      const btn = await h.findProduceCta(page, 'video', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "TẠO VIDEO" dưới các cảnh (cần sản xuất cảnh trước)');
      clicked = true;
      const { checkError } = await h.clickAndConfirmProduction(page, btn, SCREENSHOTS_DIR);
      console.error('🚀 [Mẹ & Bé] Đã bấm "TẠO VIDEO", Flow bắt đầu render');
      onProgress(`🎬 Đã bấm TẠO VIDEO, đang đợi render (tối đa ${h.RENDER_TIMEOUT_MIN} phút)...`);
      const outDir = path.join(__dirname, 'results', `mevabe_${Date.now()}`);
      lastOutDir = outDir;
      const files = await waitAndCollectResults(page, outDir, {
        timeoutMs: h.RENDER_TIMEOUT_MIN * 60000, onProgress, onScreenshot, checkError
      });
      return { success: true, files, outDir, screenshotPath: await shot(page, 'result') };
    } catch (error) {
      return { success: false, clicked, message: `Lỗi: ${h.cleanErrorMessage(error.message)}`, screenshotPath: await shot(page, 'produce_error') };
    }
  }

  // Nâng cấp 1080p (giống flow Review): chụp tab Videos có đánh số -> người dùng chọn -> tải bản 1080p.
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
      const outDir = lastOutDir || path.join(__dirname, 'results', `mevabe_${Date.now()}`);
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

module.exports = { startMevabe, CATEGORIES, HOLDERS, DURATIONS };

// Chạy thử không qua Telegram, DỪNG TRƯỚC khi bấm Sản xuất:
//   node automation_mevabe.js <số tài khoản> <boy|girl> <ảnh sản phẩm> [ảnh chi tiết]
if (require.main === module) {
  const { getGoogleAccount, mevabeFlowUrlFor } = require('./accounts');
  const [id, kid, product, details] = process.argv.slice(2);
  const account = getGoogleAccount(id);
  if (!account || !product) {
    console.log('Cách dùng: node automation_mevabe.js <số tài khoản> <boy|girl> <ảnh sản phẩm> [ảnh chi tiết]');
    process.exit(1);
  }
  startMevabe([product, details].filter(Boolean), { kid, userDataDir: account.dir, flowUrl: mevabeFlowUrlFor(id) }).then(async (r) => {
    console.log(JSON.stringify({ ...r, session: undefined }, null, 2));
    await r.session?.close();
    process.exit(r.success ? 0 : 1);
  });
}
