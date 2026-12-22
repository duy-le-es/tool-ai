const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { installCaptureHooks, waitAndCollectResults, clickAndCaptureFile } = require('./results');
const { trimProfileCache } = require('./profile_cache');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

const FLOW_TOOL_URL = process.env.FLOW_TOOL_URL || 'https://flow.google.com/project/856dd52d-7081-4b09-8a04-b32e7b5b6a0d/tool/0f719f8f-3aa3-4c8a-8b73-edb5ecd9fa7b';
const USER_DATA_DIR = path.join(__dirname, 'user_data');
const HEADLESS = process.env.HEADLESS === 'true';
// Video Flow có thể cần lâu hơn 10 phút; vẫn cho phép ghi đè trong .env khi cần.
const RENDER_TIMEOUT_MIN = Number(process.env.RENDER_TIMEOUT_MIN) || 20;
// Thời gian tối đa đợi ảnh cảnh sau khi bấm SẢN XUẤT.
const SCENE_TIMEOUT_MIN = Number(process.env.SCENE_TIMEOUT_MIN) || 4;
// Thời gian tối đa đợi Flow nâng 1080p rồi trả file. Bình thường 35-75 giây, lúc Flow chậm có thể hơn 90 giây.
const UPSCALE_TIMEOUT_SEC = Number(process.env.UPSCALE_TIMEOUT_SEC) || 240;
// Khi test: KEEP_BROWSER_OPEN=true -> bot KHÔNG đóng Chrome (kể cả lúc lỗi / xong việc) để xem trực tiếp.
// Chrome được giữ lại sẽ tự đóng khi tác vụ sau mở lại cùng hồ sơ (một hồ sơ chỉ mở được 1 Chrome).
const KEEP_BROWSER_OPEN = process.env.KEEP_BROWSER_OPEN === 'true';
const keptContexts = new Map(); // userDataDir -> hàm đóng thật
const FLOW_LOAD_TIMEOUT_MS = (Number(process.env.FLOW_LOAD_TIMEOUT_SEC) || 120) * 1000;
// Ảnh khuôn mặt mặc định để applet giữ cùng người mẫu giữa các video.
// Ảnh này được tải sau khi hai ảnh sản phẩm đã được gắn vào form.
const DEFAULT_FACE_IMAGE_PATH = path.join(__dirname, 'image', 'woman.jpg');

// Giao diện tool chạy trong iframe sandbox (flow-applet-runner). Trang chính của Flow cũng có 1 bản sao
// các nút nằm BÊN DƯỚI iframe (bấm vào sẽ bị iframe / loading-overlay chặn) -> chỉ nhận phần tử
// thật sự bấm được: điểm giữa của nó không bị phần tử nào khác trong cùng frame che.
async function isClickable(loc) {
  // Cuộn tới phần tử trước: elementFromPoint trả về null với điểm nằm ngoài màn hình
  await loc.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!top && (top === el || el.contains(top) || top.contains(el));
  }).catch(() => false);
}

// Flow hiện lớp "loading-overlay" che applet trong lúc applet đang tải / đang xử lý.
// Lớp này có thể vẫn nằm trong DOM sau khi tải xong (ẩn bằng opacity / pointer-events) -> kiểm tra nó có THẬT SỰ che không.
async function isAppletLoading(page) {
  return page.evaluate(() => [...document.querySelectorAll('.loading-overlay')].some((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05 || cs.pointerEvents === 'none') return false;
    if (r.width === 0 || r.height === 0) return false;
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!top && (top === el || el.contains(top));
  })).catch(() => false);
}

// In ra trạng thái tìm nút ở từng frame (dùng khi không tìm thấy, để biết kẹt ở đâu)
async function describeSearch(page, texts) {
  const lines = [`loading-overlay đang che: ${await isAppletLoading(page)}`];
  for (const frame of page.frames()) {
    const name = frame === page.mainFrame() ? 'main' : frame.url().slice(0, 70);
    for (const text of texts) {
      const loc = frame.getByText(text).first();
      const count = await frame.getByText(text).count().catch(() => 0);
      if (count === 0) continue;
      const visible = await loc.isVisible().catch(() => false);
      const clickable = visible && (await isClickable(loc));
      const tag = await loc.evaluate((e) => e.tagName).catch(() => '?');
      lines.push(`[${name}] "${text}": ${count} phần tử, <${tag}> visible=${visible} clickable=${clickable}`);
    }
  }
  return lines.join('\n');
}

// buttonsOnly: chỉ nhận <button>/[role=button] chứa chữ. Dùng cho CTA có chữ trùng với
// tiêu đề khác trong applet (vd phụ đề "SẢN XUẤT VIDEO 16S HOÀN CHỈNH • ..." ở đầu trang).
async function findInFrames(page, texts, { timeout = 30000, buttonsOnly = false } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await isAppletLoading(page))) {
      const frames = [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()];
      for (const frame of frames) {
        for (const text of texts) {
          const loc = buttonsOnly
            ? frame.locator('button, [role="button"]').filter({ hasText: text }).first()
            : frame.getByText(text).first();
          try {
            if (await loc.isVisible() && await isClickable(loc)) return loc;
          } catch (_) {}
        }
      }
    }
    await page.waitForTimeout(500);
  }
  return null;
}

// getByText() thường trả về <span> bên trong CTA. Lấy phần tử điều khiển gần
// nhất để click đúng button thay vì chỉ coi việc click vào text không lỗi là đã
// khởi tạo tác vụ. (Một số phiên bản Flow có handler ở div[role=button].)
async function actionControl(textLocator) {
  const handle = await textLocator.evaluateHandle((el) => el.closest(
    'button, [role="button"], input[type="button"], input[type="submit"]'
  ) || el);
  return handle.asElement() || textLocator;
}

async function productionUiState(page, control) {
  const controlState = await control.evaluate((el) => ({
    connected: el.isConnected,
    visible: (() => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
    })(),
    disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
    text: (el.innerText || el.textContent || '').trim(),
    className: String(el.className || '')
  })).catch(() => ({ connected: false, visible: false, disabled: false, text: '', className: '' }));

  // Những nhãn này chỉ xuất hiện sau khi CTA đã được Flow nhận và bắt đầu đổi
  // sang màn hình/trạng thái sản xuất. Dò ở mọi frame vì Flow có thể thay iframe.
  // Không dùng "Kịch bản / Phân cảnh / Kết quả": đó là nhãn của thanh bước luôn
  // hiển thị trên đầu applet, dùng chúng sẽ xác nhận sai ngay cả khi click bị bỏ qua.
  const startedLabels = /^(đang sản xuất|đang tạo video|đang render|đang xử lý|xem kết quả|tải ngay|download video)$/i;
  let startedLabel = '';
  for (const frame of page.frames()) {
    const label = frame.getByText(startedLabels).first();
    if (await label.isVisible().catch(() => false)) {
      startedLabel = (await label.textContent().catch(() => '')).trim();
      break;
    }
  }
  return { ...controlState, startedLabel };
}

// Khi bấm "SẢN XUẤT VIDEO" thất bại, applet hiện một khung viền đỏ bên dưới
// nút (thường nằm ngoài màn hình) thay vì đổi trạng thái. So sánh chữ trong
// mọi frame trước/sau khi bấm để đọc được thông báo lỗi đó và dừng sớm, thay
// vì ngồi chờ render tới hết RENDER_TIMEOUT_MIN.
const PRODUCTION_ERROR_RE = /(lỗi|error|thất bại|failed|không thể|không đủ|hết (lượt|credit|hạn mức|quota)|quota|rate limit|vi phạm|policy|unsafe|bị chặn|blocked|thử lại|try again)/i;
// Trang kết quả có các mục cam kết như "KHÔNG VI PHẠM NHÃN HIỆU ✓" hay
// "...bảo vệ tài khoản khỏi quét vi phạm..." -> không phải lỗi.
const PRODUCTION_SAFE_RE = /(✓|✔|không vi phạm|an toàn|bảo vệ|không in logo|không dính)/i;
// Icon Material của applet là chữ "error_outline", "warning", "sync"... hiển thị bằng font,
// innerText vẫn đọc ra tên icon -> không phải thông báo lỗi (thông báo thật luôn có dấu cách/chữ hoa/dấu).
const ICON_NAME_RE = /^[a-z][a-z0-9_]*$/;

async function appletTextLines(page) {
  const lines = new Set();
  for (const frame of page.frames()) {
    const text = await frame.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    for (const line of String(text).split('\n')) {
      const t = line.trim();
      if (t) lines.add(t);
    }
  }
  return lines;
}

async function newAppletLines(page, baseline) {
  return [...await appletTextLines(page)].filter((line) => !baseline.has(line));
}

// Hộp đỏ "Thông báo từ hệ thống AI:" (vd "sceneIndex is not defined") kèm nút "THỬ LẠI NGAY".
// Nội dung lỗi không có chữ "lỗi/error" nên phải dò riêng theo tiêu đề hộp.
const AI_ALERT_TITLE = /Thông\s*báo\s*từ\s*hệ\s*thống\s*AI/i;

async function readAiAlert(page) {
  for (const frame of page.frames()) {
    const title = frame.getByText(AI_ALERT_TITLE).first();
    if (!await title.isVisible().catch(() => false)) continue;
    const lines = await title.evaluate((el) => {
      // Leo lên khung chứa nút "Thử lại" để lấy cả dòng nội dung lỗi.
      let box = el;
      while (box.parentElement && !/thử\s*lại/i.test(box.innerText || '')) box = box.parentElement;
      return (box.innerText || el.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
    }).catch(() => []);
    const message = lines.filter((l) => !AI_ALERT_TITLE.test(l) && !/thử\s*lại|đổi\s*sang/i.test(l)).join(' | ');
    return { lines, message: message || 'không rõ nội dung' };
  }
  return null;
}

// Trả về thông báo lỗi mới xuất hiện (nếu có) và chụp lại khung lỗi.
async function detectProductionError(page, baseline, screenshotsDir) {
  const aiAlert = await readAiAlert(page);
  // Chỉ tính là lỗi mới khi hộp (hoặc nội dung của nó) chưa có trước lúc bấm.
  if (aiAlert && aiAlert.lines.some((l) => !baseline.has(l))) {
    const screenshotPath = path.join(screenshotsDir, `ai_alert_${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    return { message: `Thông báo từ hệ thống AI: ${aiAlert.message}`.slice(0, 500), screenshotPath };
  }
  const errors = (await newAppletLines(page, baseline)).filter((line) => PRODUCTION_ERROR_RE.test(line) && !PRODUCTION_SAFE_RE.test(line) && !ICON_NAME_RE.test(line));
  if (errors.length === 0) return null;
  for (const frame of page.frames()) {
    const loc = frame.getByText(errors[0], { exact: true }).first();
    if (await loc.isVisible().catch(() => false)) {
      await loc.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
      break;
    }
  }
  const screenshotPath = path.join(screenshotsDir, `produce_error_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  return { message: errors.join(' | ').slice(0, 500), screenshotPath };
}

// Magic Fill điền mô tả bất đồng bộ. CTA đã có trên màn hình từ trước nhưng vẫn
// bị disabled trong lúc đó, nên tuyệt đối không click chỉ vì đã tìm thấy text.
async function waitForEnabledProduction(page, produceBtn, screenshotsDir, timeout = 120000) {
  const control = await actionControl(produceBtn);
  const deadline = Date.now() + timeout;
  let state = await productionUiState(page, control);
  while (Date.now() < deadline) {
    state = await productionUiState(page, control);
    const enabled = state.connected && state.visible && !state.disabled && await isClickable(control);
    if (enabled) {
      console.error('✅ Nút "SẢN XUẤT VIDEO" đã sáng và sẵn sàng để bấm');
      return control;
    }
    await page.waitForTimeout(500);
  }

  const screenshotPath = path.join(screenshotsDir, `produce_still_disabled_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  throw new Error(
    `Nút "SẢN XUẤT VIDEO" vẫn chưa sẵn sàng sau ${Math.round(timeout / 1000)} giây ` +
    `(visible=${state.visible}, disabled=${state.disabled}; xem ${screenshotPath}).`
  );
}

// click() resolve thành công chỉ chứng minh Playwright đã gửi chuột, không chứng
// minh React/Flow nhận request. Không chuyển sang vòng chờ render cho đến khi CTA
// biến mất/bị khóa hoặc UI hiện tín hiệu sản xuất/kết quả.
async function clickAndConfirmProduction(page, produceBtn, screenshotsDir, timeout = 20000) {
  const control = await waitForEnabledProduction(page, produceBtn, screenshotsDir);
  await control.scrollIntoViewIfNeeded();
  if (!await isClickable(control)) throw new Error('Nút "SẢN XUẤT VIDEO" đang bị phần tử khác che');

  const before = await productionUiState(page, control);
  const baseline = await appletTextLines(page);
  await page.screenshot({ path: path.join(screenshotsDir, `produce_before_click_${Date.now()}.png`) }).catch(() => {});
  await control.click();

  const failIfError = async () => {
    const err = await detectProductionError(page, baseline, screenshotsDir);
    if (err) throw new Error(`Flow báo lỗi sau khi bấm "SẢN XUẤT VIDEO": ${err.message} (xem ${err.screenshotPath})`);
  };

  // Chữ tiến trình mới xuất hiện sau khi bấm (vd "Đang soạn kịch bản...") cũng là tín hiệu Flow đã nhận lệnh.
  const progressLine = /^đang\s|đang (soạn|tạo|sản xuất|xử lý|render|phân tích|dựng)/i;
  const deadline = Date.now() + timeout;
  const fallbackClickAt = Date.now() + 8000;
  let fallbackClicked = false;
  let current = before;
  let confirmed = false;
  while (Date.now() < deadline) {
    await failIfError();
    current = await productionUiState(page, control);
    // Nhãn đã có sẵn trước khi bấm không chứng minh được gì.
    const newLabel = current.startedLabel && !baseline.has(current.startedLabel) ? current.startedLabel : '';
    const progress = newLabel ? '' : (await newAppletLines(page, baseline)).find((line) => progressLine.test(line)) || '';
    if (!current.connected || !current.visible || current.disabled || newLabel || progress) {
      const signal = newLabel || progress;
      console.error(`✅ Flow đã nhận lệnh sản xuất${signal ? ` (${signal})` : ''}`);
      confirmed = true;
      break;
    }
    // Click chuột thật đôi khi bị applet bỏ qua (vd đang re-render) -> thử click DOM một lần.
    if (!fallbackClicked && Date.now() > fallbackClickAt) {
      fallbackClicked = true;
      console.warn('⚠️ Flow chưa phản hồi sau 8 giây, bấm lại nút "SẢN XUẤT VIDEO" bằng DOM click...');
      await control.evaluate((el) => el.click()).catch(() => {});
    }
    await page.waitForTimeout(250);
  }

  if (!confirmed) {
    const screenshotPath = path.join(screenshotsDir, `produce_not_confirmed_${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    const added = (await newAppletLines(page, baseline)).slice(0, 10).join(' | ');
    throw new Error(
      'Đã gửi click tới nút "SẢN XUẤT VIDEO" nhưng Flow không đổi sang trạng thái sản xuất sau 20 giây ' +
      `(CTA vẫn hiển thị=${current.visible}, disabled=${current.disabled}; chữ mới trên UI: ${added || 'không có'}; xem ${screenshotPath}).`
    );
  }

  // CTA có thể bị React render lại (connected=false) hoặc khóa thoáng qua rồi
  // mới hiện khung lỗi -> tiếp tục canh lỗi thêm một lúc trước khi chờ render.
  const settleDeadline = Date.now() + 10000;
  while (Date.now() < settleDeadline) {
    await failIfError();
    await page.waitForTimeout(500);
  }
  const added = await newAppletLines(page, baseline);
  if (added.length) console.error(`ℹ️ Chữ mới trên UI sau khi bấm: ${added.slice(0, 10).join(' | ')}`);
  return { checkError: failIfError, produceText: before.text };
}

// "CHẾ ĐỘ ĐẠO DIỄN (SOẠN & DUYỆT KỊCH BẢN TRƯỚC)": Flow soạn kịch bản xong có thể dừng
// ở bước duyệt và chờ người bấm. Bấm nút duyệt (mỗi nhãn tối đa 1 lần) để render tiếp.
// Không bấm lại chính nút "SẢN XUẤT VIDEO" đã bấm để tránh gửi yêu cầu sản xuất trùng.
const SCRIPT_APPROVE_RE = /(phê duyệt|duyệt|xác nhận|chốt|đồng ý).{0,30}(kịch bản|sản xuất|render|quay|tạo video|dựng)|(bắt đầu|tiếp tục) (render|quay|sản xuất|tạo video|dựng)/i;

async function approveScriptIfAsked(page, produceText, clicked) {
  if (clicked.size >= 3) return;
  const btn = await findInFrames(page, [SCRIPT_APPROVE_RE], { timeout: 1000, buttonsOnly: true });
  if (!btn) return;
  const control = await actionControl(btn);
  const state = await control.evaluate((el) => ({
    text: (el.innerText || el.textContent || '').trim(),
    disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true'
  })).catch(() => ({ text: '', disabled: true }));
  if (!state.text || state.disabled || state.text === produceText || clicked.has(state.text)) return;
  clicked.add(state.text);
  console.error(`🎬 Chế độ đạo diễn: bấm "${state.text.replace(/\s+/g, ' ')}" để duyệt kịch bản và render tiếp`);
  await control.click().catch((e) => console.warn(`⚠️ Bấm nút duyệt kịch bản lỗi: ${e.message.split('\n')[0]}`));
}

// "GỢI Ý KỊCH BẢN" ghi kịch bản vào ô mô tả theo kiểu stream. Bấm "SẢN XUẤT VIDEO"
// khi chữ vẫn đang chạy có thể bị applet bỏ qua -> đợi tới khi nội dung đứng yên.
async function waitForScriptStable(page, { timeout = 90000, quietMs = 3000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = await readGeneratedScript(page);
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const value = await readGeneratedScript(page);
    if (value !== last) {
      last = value;
      stableSince = Date.now();
    } else if (value && Date.now() - stableSince >= quietMs) {
      console.error(`📝 Kịch bản đã điền xong (${value.length} ký tự)`);
      return value;
    }
  }
  console.warn('⚠️ Ô mô tả vẫn đang thay đổi / trống sau khi bấm gợi ý kịch bản; vẫn tiếp tục.');
  return last;
}

// UI mới hiển thị "BỘ SƯU TẬP SẢN PHẨM (n/3)". Đây là nguồn xác nhận duy nhất
// rằng ảnh đã được gắn vào tool, thay vì chỉ dựa vào việc hộp chọn asset đã đóng.
async function productCollectionCount(page) {
  const counter = /bộ\s+sưu\s+tập\s+sản\s+phẩm\s*\(\s*(\d+)\s*\/\s*\d+\s*\)/i;
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const label = frame.getByText(counter).first();
    if (!await label.isVisible().catch(() => false)) continue;
    const text = await label.textContent().catch(() => '');
    const match = String(text).match(counter);
    if (match) return Number(match[1]);
  }
  return null;
}

// Ngay sau khi chọn ảnh, nút Add media có thể mở thoáng qua rồi bị khóa lại trong lúc Flow còn xử lý
// thumbnail -> chỉ coi là sẵn sàng khi nút mở liên tục `stableMs`.
async function waitForEnabledConfirmButton(page, picker, screenshotsDir, timeout = 120000, stableMs = 1500) {
  const confirmBtn = picker.getByRole('button', {
    name: /^(Add media|Thêm nội dung nghe nhìn|Thêm phương tiện|Select|Insert|Use|Done|Add|Chọn|Thêm|Xong)$/i
  }).first();
  const deadline = Date.now() + timeout;
  let readySince = null;
  while (Date.now() < deadline) {
    const ready = await confirmBtn.isVisible().catch(() => false) &&
      await confirmBtn.isEnabled().catch(() => false) &&
      await isClickable(confirmBtn);
    if (!ready) readySince = null;
    else if (readySince === null) readySince = Date.now();
    else if (Date.now() - readySince >= stableMs) return confirmBtn;
    await page.waitForTimeout(300);
  }
  const screenshotPath = path.join(screenshotsDir, `picker_not_ready_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  throw new Error(`Ảnh upload chưa sẵn sàng để thêm sau ${timeout / 1000}s (xem ${screenshotPath})`);
}

async function waitForCollectionIncrease(page, previousCount, screenshotsDir, timeout = 30000) {
  // Một số bản Flow không render bộ đếm bằng text. Không đoán thành công trong
  // trường hợp đó: trả về null để log cảnh báo, còn trường hợp có bộ đếm phải tăng.
  if (previousCount === null) return null;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const currentCount = await productCollectionCount(page);
    if (currentCount !== null && currentCount > previousCount) return currentCount;
    await page.waitForTimeout(500);
  }
  const screenshotPath = path.join(screenshotsDir, `collection_not_updated_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  throw new Error(`Ảnh chưa xuất hiện trong Bộ sưu tập sản phẩm (vẫn ${previousCount}/3; xem ${screenshotPath})`);
}

// Bấm "Thêm ảnh" trong applet -> Flow mở hộp chọn asset -> "Upload media" -> chọn ảnh vừa tải -> hộp đóng.
async function uploadViaAssetPicker(page, imagePath, screenshotsDir, { opener = null, verifyCollection = false } = {}) {
  const collectionBefore = verifyCollection ? await productCollectionCount(page) : null;
  if (collectionBefore === null) {
    console.warn('⚠️ Không đọc được bộ đếm Bộ sưu tập sản phẩm; sẽ chỉ xác minh nút Add media khả dụng.');
  } else {
    console.error(`🖼️ Bộ sưu tập hiện có: ${collectionBefore}/3 ảnh`);
  }
  const addPhotoBtn = opener || await findInFrames(page, ['THÊM ẢNH', 'Thêm ảnh']);
  if (!addPhotoBtn) throw new Error('Không tìm thấy nút mở vùng upload trong applet');

  const picker = page
    .locator('.cdk-overlay-pane, [role="dialog"], mat-dialog-container')
    .filter({
      has: page.locator('input[placeholder*="Search" i], input[placeholder*="Tìm" i], button:has-text("Add media"), button:has-text("Thêm")')
    })
    .first();
  // Tùy bản applet: ô ảnh mở thẳng hộp chọn file của hệ điều hành, hoặc mở hộp chọn asset của Flow.
  const directChooser = page.waitForEvent('filechooser', { timeout: 15000 });
  directChooser.catch(() => {});
  await addPhotoBtn.click();
  const opened = await Promise.race([
    directChooser.then((chooser) => ({ chooser })),
    picker.waitFor({ state: 'visible', timeout: 15000 }).then(() => ({ picker: true }))
  ]).catch(() => null);
  if (!opened) throw new Error('Bấm ô upload nhưng không mở hộp chọn file / hộp chọn asset của Flow');
  if (opened.chooser) {
    await opened.chooser.setFiles(imagePath);
    console.error('⏫ Ô ảnh mở thẳng hộp chọn file, đã chọn file');
    return;
  }
  console.error('🗂️ Đã mở hộp chọn asset của Flow');

  // Ảnh upload nằm ở tab Uploads -> chuyển sang trước, rồi đếm số asset đang có (mỗi dòng có nhãn "Image")
  // để làm phương án dự phòng khi không khớp được tên file
  await page.waitForTimeout(1000);
  await picker.getByText(/^(Uploads|Tải lên)$/).first().click().catch(() => {});
  await page.waitForTimeout(1500);
  const rowLabels = picker.getByText(/^(Image|Hình ảnh)$/);

  const uploadBtn = picker.getByRole('button', { name: /Upload media|Tải phương tiện lên|Tải lên/i })
    .or(picker.locator('.sidebar-upload-btn'))
    .first();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    uploadBtn.click()
  ]);
  await chooser.setFiles(imagePath);
  console.error('⏫ Đã chọn file, đợi Flow upload...');

  const asset = await waitForUploadedAsset(page, picker, imagePath, rowLabels);
  await asset.scrollIntoViewIfNeeded().catch(() => {});
  await asset.click({ force: true }).catch(() => asset.click());
  console.error('🖱️ Đã chọn ảnh vừa upload; đợi Flow xử lý thumbnail và mở nút Add media...');

  // Ảnh chụp lỗi trước đây cho thấy nút còn mờ (disabled) và thumbnail vẫn xoay.
  // Chỉ bấm khi nút thực sự enabled, không dùng việc hộp dialog đóng làm dấu hiệu thành công.
  // Nút vẫn có thể bị khóa lại đúng lúc bấm -> bấm hụt thì đợi nút mở lại và bấm lại (tối đa 4 lần).
  for (let attempt = 1; ; attempt++) {
    const confirmBtn = await waitForEnabledConfirmButton(page, picker, screenshotsDir);
    try {
      await confirmBtn.click({ timeout: 5000 });
      break;
    } catch (error) {
      if (attempt >= 4) throw error;
      console.warn(`⚠️ Nút Add media bị khóa lại lúc bấm (lần ${attempt}), đợi Flow xử lý ảnh xong rồi bấm lại...`);
    }
  }
  console.error('➕ Đã bấm "Add media" khi nút đã sẵn sàng');

  try {
    await picker.waitFor({ state: 'hidden', timeout: 15000 });
  } catch (_) {
    await page.screenshot({ path: path.join(screenshotsDir, `picker_stuck_${Date.now()}.png`) });
    throw new Error('Hộp chọn asset không đóng sau khi chọn ảnh (xem screenshots/picker_stuck_*.png)');
  }
  const collectionAfter = verifyCollection
    ? await waitForCollectionIncrease(page, collectionBefore, screenshotsDir)
    : null;
  if (collectionAfter === null) {
    console.warn('⚠️ Hộp asset đã đóng, nhưng không có bộ đếm để xác nhận số ảnh.');
  } else {
    console.error(`✅ Đã gắn ảnh sản phẩm vào applet (${collectionAfter}/3 ảnh)!`);
  }
}

// UI "1. SẢN PHẨM CẦN QUAY": ô "Ảnh 1:1" là ảnh sản phẩm (khóa dáng), ô "+ Chi tiết" là ảnh
// nhãn / chi tiết, bên dưới là ô mô tả sản phẩm mà nút "AI QUÉT NGÀNH" sẽ điền.
// Luôn tìm trong thẻ này để không bấm nhầm nút "CHI TIẾT" của khung TikTok Guard phía trên.
const PRODUCT_CARD_TITLE = /SẢN\s*PHẨM\s*CẦN\s*QUAY/i;

async function findProductCard(page, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const title = frame.getByText(PRODUCT_CARD_TITLE).first();
      if (!await title.isVisible().catch(() => false)) continue;
      // Trang chính có khung chat "Tool Builder" bên cạnh: tin nhắn cũ có thể chứa chữ "Sản Phẩm Cần Quay"
      // và có ô chat (textarea) -> không được nhận nhầm là khung sản phẩm.
      if (await title.evaluate((el) => !!el.closest('flow-applet-chat-sidebar, .applet-chat-sidebar, flow-chat-bubble')).catch(() => false)) continue;
      // UI Thời trang 1 người: trước khi quét khung chỉ có ô input (Loại đồ vật nhận diện), chưa có textarea.
      const card = title.locator('xpath=ancestor::*[.//textarea or .//*[@contenteditable="true"] or .//input[not(@type="file")]][1]');
      if (await card.count().catch(() => 0)) return { frame, card };
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Không tìm thấy khung "1. SẢN PHẨM CẦN QUAY" trong applet');
}

async function findNewUiUploadControl(page, slot) {
  const { card } = await findProductCard(page);
  // UI mới đổi nhãn ô sản phẩm từ "Ảnh 1:1" thành "Tải ảnh"; chấp nhận cả hai.
  const label = slot === 'product' ? /^\s*(Ảnh\s*1\s*:\s*1|Tải\s*ảnh)\s*$/i : /^\s*\+?\s*Chi\s*tiết\s*$/i;
  const text = card.getByText(label).first();
  if (!await text.isVisible().catch(() => false)) {
    throw new Error(`Không tìm thấy ô "${slot === 'product' ? 'Tải ảnh / Ảnh 1:1' : '+ Chi tiết'}" trong khung Sản phẩm cần quay`);
  }
  // Ô upload là div có handler click; lấy khung chứa gần nhất có thể bấm, nếu không thì bấm chính chữ.
  const control = await actionControl(text);
  return (await isClickable(control)) ? control : text;
}

// Số ảnh đang hiển thị trong khung sản phẩm: dùng để xác nhận ảnh đã thật sự gắn vào ô.
async function productCardImageCount(page) {
  const { card } = await findProductCard(page).catch(() => ({}));
  if (!card) return null;
  return card.evaluate((el) => [...el.querySelectorAll('img')]
    .filter((img) => img.getBoundingClientRect().width > 0 && (img.currentSrc || img.src)).length).catch(() => null);
}

async function waitForProductCardImage(page, before, screenshotsDir, label, timeout = 60000) {
  if (before === null) return;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const now = await productCardImageCount(page);
    if (now !== null && now > before) {
      console.error(`✅ Đã gắn ${label} vào khung sản phẩm (${now} ảnh)`);
      return;
    }
    await page.waitForTimeout(500);
  }
  const screenshotPath = path.join(screenshotsDir, `slot_not_filled_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  throw new Error(`Chưa thấy ${label} hiện trong khung "Sản phẩm cần quay" sau ${timeout / 1000}s (xem ${screenshotPath})`);
}

// Mục "NGƯỜI MẪU" của UI Omni có ô "TẢI MẶT" để cố định khuôn mặt mẫu.
// Không giới hạn trong card sản phẩm vì ô này nằm ở một mục riêng, phía dưới form.
async function uploadDefaultFace(page, screenshotsDir) {
  if (!fs.existsSync(DEFAULT_FACE_IMAGE_PATH)) {
    throw new Error(`Không tìm thấy ảnh người mẫu mặc định: ${DEFAULT_FACE_IMAGE_PATH}`);
  }

  const uploadFace = await findInFrames(page, [/^\s*TẢI\s*MẶT\s*$/i, /^\s*Upload\s*face\s*$/i], { timeout: 15000 });
  if (!uploadFace) {
    throw new Error('Không tìm thấy ô "TẢI MẶT" trong mục Người mẫu');
  }

  console.error(`👩 Đang tải ảnh khuôn mặt mẫu: ${DEFAULT_FACE_IMAGE_PATH}`);
  const shortCopy = makeShortUploadCopy(DEFAULT_FACE_IMAGE_PATH);
  try {
    // Dùng chung asset picker để tương thích cả hai kiểu UI: chọn file trực tiếp
    // hoặc mở thư viện asset của Google Flow.
    await uploadViaAssetPicker(page, shortCopy, screenshotsDir, { opener: uploadFace });
    console.error('✅ Đã tải ảnh khuôn mặt mẫu vào ô "TẢI MẶT"');
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
}

async function readProductInfo(page) {
  const { card } = await findProductCard(page, 5000).catch(() => ({}));
  if (!card) return '';
  return card.evaluate(readScanBoxText).catch(() => '');
}

// Đọc chữ trong khung sản phẩm (chạy trong trang). Tách riêng để test được bằng HTML mẫu.
function readScanBoxText(el) {
  const field = el.querySelector('textarea, [contenteditable="true"]');
  if (field) return (field.value ?? field.innerText ?? '').trim();
  // UI Thời trang 1 người: mô tả hiện trong khung "MÔ TẢ CHI TIẾT SẢN PHẨM (AI TRÍCH XUẤT THAM KHẢO)"
  // dạng chữ thường (không phải ô nhập) -> lấy chữ của khung đó, bỏ tiêu đề, nút và icon.
  // UI mới: "KẾT QUẢ AI QUÉT ẢNH: CHI TIẾT SẢN PHẨM • CONTENT • HASHTAGS"
  const labelRe = /KẾT\s*QUẢ\s*AI\s*QUÉT|MÔ\s*TẢ\s*CHI\s*TIẾT\s*SẢN\s*PHẨM|AI\s*TRÍCH\s*XUẤT/i;
  const label = [...el.querySelectorAll('*')].find((n) => labelRe.test(n.textContent || '')
    && ![...n.children].some((c) => labelRe.test(c.textContent || '')));
  if (!label) return '';
  // Bỏ tiêu đề bằng cách xóa chính phần tử đó trong bản sao. Không so chữ: tiêu đề hiện IN HOA bằng CSS
  // nên innerText (IN HOA) khác chữ gốc trong bản sao (vd "Kết Quả AI Quét Ảnh") -> trước đây không xóa được,
  // bot tưởng tiêu đề là nội dung và coi như quét xong.
  label.setAttribute('data-bot-scan-label', '1');
  try {
    // Chỉ leo tối đa 4 cấp và dừng khi chạm khung có ảnh / ô nhập (tức đã ra tới cả khung sản phẩm).
    for (let box = label.parentElement, d = 0; box && box !== el && d < 4; box = box.parentElement, d++) {
      if (box.querySelector('img, input:not([type="file"])')) break;
      const clone = box.cloneNode(true);
      clone.querySelectorAll('[data-bot-scan-label], button, [role="button"], .material-symbols-outlined, .material-icons, input, svg').forEach((n) => n.remove());
      const text = (clone.innerText || clone.textContent || '').replace(/MÔ\s*TẢ\s*CHI\s*TIẾT\s*SẢN\s*PHẨM\s*(\([^)]*\))?/i, '').trim();
      if (text.length > 20) return text;
    }
    return '';
  } finally {
    label.removeAttribute('data-bot-scan-label');
  }
}

async function clearProductInfo(page) {
  const { card } = await findProductCard(page);
  const field = card.locator('textarea, [contenteditable="true"]').first();
  // UI Thời trang 1 người chưa có ô mô tả trước khi quét: bỏ qua ngay thay vì đợi fill hết timeout.
  if (!await field.count().catch(() => 0)) return;
  await field.fill('').catch(() => {});
}

// Ô "DẠNG SẢN PHẨM ĐỌC ĐƯỢC" (dưới ô mô tả): AI điền dạng chất của sản phẩm, người dùng có thể sửa tay.
const PRODUCT_TYPE_LABEL = /DẠNG\s*SẢN\s*PHẨM\s*ĐỌC\s*ĐƯỢC|LOẠI\s*ĐỒ\s*VẬT\s*NHẬN\s*DIỆN/i;
// Dòng xác nhận dạng "Đã đọc dạng sản phẩm: ... (ngành hàng)" mà applet hiện sau khi đọc.
const PRODUCT_TYPE_BANNER = /Đã\s*(đọc\s*dạng\s*sản\s*phẩm|nhận\s*diện\s*từ\s*ảnh)\s*:/i;
const SCAN_BUTTON_RE = [/AI\s*ĐỌC\s*MÔ\s*TẢ/i, /AI\s*QUÉT\s*NGÀNH/i, /AI\s*QUÉT\s*ẢNH/i];

async function findProductTypeField(page, timeout = 5000) {
  const { card } = await findProductCard(page, timeout).catch(() => ({}));
  if (!card) return null;
  const label = card.getByText(PRODUCT_TYPE_LABEL).first();
  if (!await label.isVisible().catch(() => false)) return null;
  const field = label.locator('xpath=ancestor::*[.//input[not(@type="file")] or .//textarea or .//*[@contenteditable="true"]][1]')
    .locator('input:not([type="file"]), textarea, [contenteditable="true"]').first();
  return (await field.count().catch(() => 0)) ? field : null;
}

async function readProductType(page) {
  const field = await findProductTypeField(page);
  if (!field) return '';
  return field.evaluate((el) => (el.value ?? el.innerText ?? '').trim()).catch(() => '');
}

async function readProductTypeBanner(page) {
  const { card } = await findProductCard(page, 3000).catch(() => ({}));
  if (!card) return '';
  const banner = card.getByText(PRODUCT_TYPE_BANNER).first();
  if (!await banner.isVisible().catch(() => false)) return '';
  return ((await banner.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
}

async function readProductState(page) {
  return {
    productInfo: await readProductInfo(page),
    productType: await readProductType(page),
    productTypeNote: await readProductTypeBanner(page)
  };
}

// Trong lúc AI đọc, nút "AI ĐỌC MÔ TẢ" đổi thành "ĐANG ĐỌC..." và nút "SẢN XUẤT" bị khóa.
async function isScanBusy(page) {
  for (const frame of page.frames()) {
    const busy = await frame.evaluate(() => [...document.querySelectorAll('button, [role="button"]')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /ĐANG\s*(ĐỌC|QUÉT)/i.test(el.innerText || el.textContent || '');
    })).catch(() => false);
    if (busy) return true;
  }
  return false;
}

async function isProduceEnabled(page) {
  const btn = await findProduceCta(page, 'scenes', 1500);
  if (!btn) return false;
  return btn.evaluate((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true').catch(() => false);
}

// Bấm "AI ĐỌC MÔ TẢ" (UI cũ: "AI QUÉT NGÀNH") rồi đợi AI đọc xong hẳn: hết "ĐANG ĐỌC...",
// nút "SẢN XUẤT" đã mở, mô tả + dạng sản phẩm đứng yên vài giây.
// UI cũ quét từ ảnh nên xóa mô tả cũ trước để biết chắc nội dung là của lần quét này;
// UI mới đọc chính ô mô tả nên KHÔNG xóa.
// Sau mỗi lượt chờ (mặc định 180s) mà ô mô tả vẫn trống thì bấm lại nút AI quét,
// tối đa `attempts` lần (mặc định 3) rồi mới báo lỗi.
const SCAN_ATTEMPTS = Number(process.env.SCAN_ATTEMPTS) || 3;

async function runProductScan(page, screenshotsDir, { attempts = SCAN_ATTEMPTS, onProgress = () => {}, ...opts } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (page.isClosed()) throw flowPageClosedError(page);
    if (attempt > 1) {
      console.warn(`🔁 Chưa có mô tả, bấm lại nút AI quét (lần ${attempt}/${attempts})...`);
      onProgress(`⚠️ Sau ${Math.round((opts.timeout || 180000) / 1000)}s chưa thấy mô tả sản phẩm, bot bấm lại "AI QUÉT ẢNH" (lần ${attempt}/${attempts})...`);
      // Lượt trước có thể còn "ĐANG QUÉT..." -> đợi nút trở lại bình thường (tối đa 30s) rồi mới bấm.
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && await isScanBusy(page)) await page.waitForTimeout(1000);
    }
    try {
      return await scanProductOnce(page, screenshotsDir, opts);
    } catch (error) {
      if (!error.noProductInfo) throw error; // lỗi khác (không thấy nút, tab đóng...) -> báo ngay
      lastError = error;
      console.warn(`⚠️ Lần quét ${attempt}/${attempts}: ${error.message}`);
    }
  }
  throw new Error(`Đã bấm AI quét ${attempts} lần nhưng vẫn chưa có mô tả sản phẩm. ${lastError.message}`);
}

async function scanProductOnce(page, screenshotsDir, { timeout = 180000, quietMs = 4000, minWaitMs = 15000 } = {}) {
  const btn = await findInFrames(page, SCAN_BUTTON_RE, { timeout: 15000, buttonsOnly: true })
    || await findInFrames(page, SCAN_BUTTON_RE, { timeout: 5000 });
  if (!btn) throw new Error('Không tìm thấy nút "AI QUÉT ẢNH" / "AI ĐỌC MÔ TẢ" / "AI QUÉT NGÀNH" trong khung Sản phẩm cần quay');
  const btnText = (await btn.innerText().catch(() => '')) || '';
  // "AI QUÉT NGÀNH" / "AI QUÉT ẢNH" quét từ ảnh -> xóa mô tả cũ trước khi quét.
  const isOldScan = /QUÉT\s*(NGÀNH|ẢNH)/i.test(btnText);
  const control = await actionControl(btn);
  if (isOldScan) await clearProductInfo(page);
  const before = await readProductState(page);
  const baseline = await appletTextLines(page);
  console.error(`🔎 Đang bấm nút ${btnText.replace(/\s+/g, ' ').trim() || 'AI quét'}...`);
  await control.click();

  const start = Date.now();
  const hasTypeField = !!(await findProductTypeField(page));
  let last = before;
  let stableSince = Date.now();
  let changed = false;
  while (Date.now() - start < timeout) {
    await page.waitForTimeout(500);
    const now = await readProductState(page);
    if (now.productInfo !== last.productInfo || now.productType !== last.productType || now.productTypeNote !== last.productTypeNote) {
      last = now;
      stableSince = Date.now();
      changed = true;
      continue;
    }
    const ready = now.productInfo && (!hasTypeField || now.productType);
    if (ready && Date.now() - stableSince >= quietMs && (changed || Date.now() - start >= minWaitMs)
      && !(await isAppletLoading(page)) && !(await isScanBusy(page)) && await isProduceEnabled(page)) {
      console.error(`🔎 AI đã đọc xong: dạng sản phẩm "${now.productType || '(không có ô)'}", mô tả ${now.productInfo.length} ký tự`);
      return now;
    }
  }
  if (last.productInfo) {
    // Hết giờ mà AI vẫn "ĐANG ĐỌC" / nút SẢN XUẤT còn khóa: vẫn trả nội dung hiện có nhưng đánh dấu chưa xong.
    const busy = await isScanBusy(page);
    const produceOn = await isProduceEnabled(page);
    console.warn(`⚠️ Hết ${timeout / 1000}s: đang đọc=${busy}, nút SẢN XUẤT mở=${produceOn}`);
    return { ...last, incomplete: busy || !produceOn };
  }
  const err = await detectProductionError(page, baseline, screenshotsDir);
  throw Object.assign(new Error(`AI chưa trả về thông tin sản phẩm sau ${timeout / 1000} giây${err ? `: ${err.message}` : ''}`), { noProductInfo: true });
}

// ===== Sửa nội dung từng cảnh: nút "Chỉnh sửa" dưới mỗi cảnh mở hộp "CHỈNH SỬA CẢNH n" =====
const sceneRe = (prefix, n) => new RegExp(`${prefix}\\s*CẢNH\\s*${n}\\b`, 'i');

// Thẻ cảnh n: khối gần nhất chứa cả tiêu đề "THOẠI CẢNH n" và nút "Chỉnh sửa".
async function findSceneCard(page, n, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const title = frame.getByText(sceneRe('THOẠI', n)).first();
      if (!await title.count().catch(() => 0)) continue;
      const card = title.locator('xpath=ancestor::*[.//*[contains(translate(normalize-space(text()), "CHỈNH SỬA", "chỉnh sửa"), "chỉnh sửa")]][1]');
      if (await card.count().catch(() => 0)) return card;
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Không tìm thấy thẻ cảnh ${n} (cần sản xuất cảnh trước)`);
}

async function findSceneEditDialog(page, n, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const title = frame.getByText(sceneRe('CHỈNH\\s*SỬA', n)).first();
      if (!await title.isVisible().catch(() => false)) continue;
      const dialog = title.locator('xpath=ancestor::*[.//*[contains(translate(normalize-space(.), "lưu nội dung", "LƯU NỘI DUNG"), "LƯU NỘI DUNG")] and (.//textarea or .//input)][1]');
      if (await dialog.count().catch(() => 0)) return { title, dialog };
    }
    await page.waitForTimeout(300);
  }
  return null;
}

// Ô nhập ngay dưới nhãn (vd "LỜI THOẠI CẢNH 1 (10S):", "HÀNH ĐỘNG:") trong hộp chỉnh sửa.
// Lấy ô nhập đứng NGAY SAU nhãn theo thứ tự DOM: đúng cả khi các nhãn/ô nằm phẳng trong
// cùng một khung (không có khung riêng cho từng cặp nhãn - ô).
function dialogField(dialog, labelRe) {
  return dialog.getByText(labelRe).first()
    .locator('xpath=following::*[self::textarea or self::input[not(@type="file")] or @contenteditable="true"][1]');
}

const SCENE_FIELDS = {
  dialogue: { label: /LỜI\s*THOẠI\s*CẢNH/i, name: 'lời thoại' },
  action: { label: /^\s*HÀNH\s*ĐỘNG\s*:?/i, name: 'hành động' }
};

// Tìm trong root phần tử bấm được (button / role=button / cursor:pointer) có chữ khớp includeRe,
// không khớp excludeRe; chọn phần tử nhỏ nhất. Đánh dấu bằng data-bot-pick để trả về locator.
// Không so khớp nguyên văn vì nút thường kèm icon (tên icon lẫn vào textContent, vd "editChỉnh sửa").
async function pickClickable(root, includeRe, excludeRe = null, { last = false } = {}) {
  const tag = `p${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const ok = await root.evaluate((el, { inc, exc, tag, last }) => {
    const incRe = new RegExp(inc, 'i');
    const excRe = exc ? new RegExp(exc, 'i') : null;
    const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const cands = [...el.querySelectorAll('*')].filter((n) => {
      const r = n.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      const t = norm(n.innerText || n.textContent);
      if (!incRe.test(t) || (excRe && excRe.test(t)) || t.length > 60) return false;
      return n.matches('button, [role="button"], a') || getComputedStyle(n).cursor === 'pointer';
    });
    // Bỏ phần tử cha nếu đã có phần tử con cũng hợp lệ -> giữ phần tử trong cùng
    const inner = cands.filter((n) => !cands.some((m) => m !== n && n.contains(m)));
    // Ưu tiên thẻ điều khiển gần nhất của phần tử trong cùng
    const picks = inner.map((n) => n.closest('button, [role="button"], a') || n);
    if (!picks.length) return false;
    picks[last ? picks.length - 1 : 0].setAttribute('data-bot-pick', tag);
    return true;
  }, { inc: includeRe.source, exc: excludeRe?.source || null, tag, last }).catch(() => false);
  return ok ? root.locator(`[data-bot-pick="${tag}"]`).first() : null;
}

async function editSceneContent(page, n, field, value, screenshotsDir) {
  const spec = SCENE_FIELDS[field];
  if (!spec) throw new Error(`Không hỗ trợ sửa mục "${field}"`);
  const card = await findSceneCard(page, n);
  await card.scrollIntoViewIfNeeded().catch(() => {});
  const editBtn = await pickClickable(card, /Chỉnh\s*sửa/, /CẢNH\s*\d/, { last: true });
  if (!editBtn) {
    const txt = ((await card.innerText({ timeout: 2000 }).catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(`Không tìm thấy nút "Chỉnh sửa" trong thẻ cảnh ${n} (thẻ: "${txt}")`);
  }
  console.error(`✏️ Mở hộp chỉnh sửa cảnh ${n}...`);
  await editBtn.scrollIntoViewIfNeeded().catch(() => {});
  await editBtn.click({ timeout: 10000 });
  const found = await findSceneEditDialog(page, n);
  if (!found) throw new Error(`Đã bấm "Chỉnh sửa" nhưng không thấy hộp "CHỈNH SỬA CẢNH ${n}"`);
  const { title, dialog } = found;

  const input = dialogField(dialog, spec.label);
  if (!await input.count().catch(() => 0)) throw new Error(`Không tìm thấy ô ${spec.name} trong hộp chỉnh sửa cảnh ${n}`);
  await input.click({ timeout: 5000 }).catch(() => {});
  await input.fill(value, { timeout: 10000 });
  await page.waitForTimeout(300);
  const typed = await input.inputValue().catch(() => '');
  if (typed.trim() !== value.trim()) throw new Error(`Đã nhập nhưng ô ${spec.name} đang hiện "${typed.slice(0, 80)}"`);

  // Chỉ bấm "LƯU NỘI DUNG", KHÔNG bấm "LƯU & AI VẼ LẠI" (sẽ vẽ lại ảnh, tốn credit).
  const saveBtn = await pickClickable(dialog, /LƯU\s*NỘI\s*DUNG/, /VẼ/);
  if (!saveBtn) throw new Error('Không tìm thấy nút "LƯU NỘI DUNG"');
  console.error(`💾 Lưu ${spec.name} cảnh ${n}...`);
  await saveBtn.click({ timeout: 10000 });
  await title.waitFor({ state: 'hidden', timeout: 10000 })
    .catch(() => { throw new Error('Đã bấm "LƯU NỘI DUNG" nhưng hộp chỉnh sửa chưa đóng'); });

  await page.waitForTimeout(800);
  const freshCard = await findSceneCard(page, n, 5000);
  await freshCard.scrollIntoViewIfNeeded().catch(() => {});
  const cardText = ((await freshCard.innerText().catch(() => '')) || '');
  const saved = cardText.replace(/\s+/g, ' ').includes(value.replace(/\s+/g, ' ').trim().slice(0, 40));
  const screenshotPath = path.join(screenshotsDir, `scene${n}_edit_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath });
  return { saved, screenshotPath };
}

// Ghi dạng sản phẩm do người dùng sửa trên Telegram vào ô "DẠNG SẢN PHẨM ĐỌC ĐƯỢC".
async function writeProductType(page, value) {
  const field = await findProductTypeField(page, 10000);
  if (!field) throw new Error('Không tìm thấy ô "Dạng sản phẩm đọc được" trong khung Sản phẩm cần quay');
  await field.scrollIntoViewIfNeeded().catch(() => {});
  await field.click().catch(() => {});
  await field.fill(value);
  // Rời ô để applet nhận giá trị (một số ô chỉ lưu khi blur).
  await field.press('Tab').catch(() => {});
  await page.waitForTimeout(800);
  const saved = await readProductType(page);
  if (saved !== value.trim()) throw new Error(`Đã nhập nhưng ô dạng sản phẩm đang hiện "${saved}"`);
  return saved;
}

// ===== Mô tả / Hook / Cấu trúc kịch bản (điều khiển từ Telegram) =====
async function findMainDescriptionField(page) {
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const tag = `bot-description-${Date.now()}`;
    const found = await frame.evaluate((marker) => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 180 && r.height > 45; };
      const fields = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .filter(visible)
        .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height)
          - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      if (!fields[0]) return false;
      fields[0].setAttribute('data-bot-description', marker);
      return true;
    }, tag).catch(() => false);
    if (found) return frame.locator(`[data-bot-description="${tag}"]`).first();
  }
  return null;
}

async function writeMainDescription(page, value, screenshotsDir) {
  const field = await findMainDescriptionField(page);
  if (!field) throw new Error('Không tìm thấy ô mô tả sản phẩm / ý tưởng trên Flow');
  await field.scrollIntoViewIfNeeded().catch(() => {});
  await field.click().catch(() => {});
  await field.fill(value, { timeout: 10000 });
  await field.press('Tab').catch(() => {});
  await page.waitForTimeout(500);
  const typed = await field.inputValue().catch(async () => field.innerText().catch(() => ''));
  if (String(typed).trim() !== value.trim()) throw new Error('Flow chưa lưu nội dung mô tả mới');
  const screenshotPath = path.join(screenshotsDir, `description_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  return { description: value.trim(), screenshotPath };
}

async function clickCreativeOption(page, labelRe, screenshotsDir, prefix) {
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const matches = frame.getByText(labelRe);
    const count = await matches.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const text = matches.nth(i);
      if (!await text.isVisible().catch(() => false)) continue;
      const control = await actionControl(text);
      if (!await isClickable(control)) continue;
      await control.scrollIntoViewIfNeeded().catch(() => {});
      await control.click({ timeout: 10000 });
      await page.waitForTimeout(500);
      const screenshotPath = path.join(screenshotsDir, `${prefix}_${Date.now()}.png`);
      await page.screenshot({ path: screenshotPath }).catch(() => {});
      return { screenshotPath };
    }
  }
  throw new Error(`Không tìm thấy lựa chọn "${labelRe.source}" trên Flow`);
}

// ===== Mục "SẢN PHẨM CON NÍT • CÓ BÉ 3-4T XUẤT HIỆN BÊN CẠNH" (UI Omni) =====
// 3 nút: "Người lớn" / "Bé trai 3-4t bên cạnh" / "Bé gái 3-4t bên cạnh". Hệ thống tự chọn sau khi
// quét ảnh; bot đọc lựa chọn hiện tại gửi về Telegram và cho người dùng chọn lại trước khi sản xuất.
const KID_MODELS = {
  adult: { label: 'Người lớn', re: '^\\s*Người\\s*lớn' },
  boy: { label: 'Bé trai 3-4t', re: '^\\s*\\W*\\s*Bé\\s*trai' },
  girl: { label: 'Bé gái 3-4t', re: '^\\s*\\W*\\s*Bé\\s*gái' }
};

// Đánh dấu 3 nút bằng data-bot-kid và trả về lựa chọn hiện tại; null nếu UI không có mục này.
async function inspectKidModel(page) {
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const info = await frame.evaluate((models) => {
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const titleRe = /SẢN\s*PHẨM\s*CON\s*NÍT/i;
      const title = [...document.querySelectorAll('body *')]
        .filter((n) => visible(n) && titleRe.test(n.innerText || '') && norm(n.innerText).length < 200)
        .pop(); // phần tử trong cùng chứa tiêu đề
      if (!title) return null;
      // Leo lên tới khung chứa cả 3 nút.
      let box = title;
      const hasAll = (n) => Object.values(models).every((m) => new RegExp(m.re.replace('^\\s*', ''), 'i').test(n.innerText || ''));
      while (box && !hasAll(box)) box = box.parentElement;
      if (!box) return null;

      const options = {};
      for (const [key, m] of Object.entries(models)) {
        const re = new RegExp(m.re, 'i');
        const otherRes = Object.entries(models).filter(([k]) => k !== key)
          .map(([, o]) => new RegExp(o.re.replace('^\\s*', ''), 'i'));
        const cands = [...box.querySelectorAll('button, [role="button"], [role="radio"], [role="tab"], div, label')]
          .filter((n) => visible(n) && re.test(norm(n.innerText)) && norm(n.innerText).length < 80
            && !otherRes.some((o) => o.test(n.innerText || '')) // không lấy khung chứa nhiều nút
            && (n.matches('button, [role="button"], [role="radio"], [role="tab"], label') || getComputedStyle(n).cursor === 'pointer'));
        // Lấy khung ngoài cùng bấm được (nút chứa cả dòng chú thích "Mặt ngây thơ • Má đồng tiền").
        const outer = cands.filter((n) => !cands.some((o) => o !== n && o.contains(n)));
        const el = outer.find((n) => /bên\s*cạnh|em\s*bé/i.test(n.innerText || '')) || outer[0] || null;
        if (el) { el.setAttribute('data-bot-kid', key); options[key] = el; }
      }
      if (Object.keys(options).length < 2) return null;

      const attrOn = (n) => ['aria-pressed', 'aria-checked', 'aria-selected'].some((a) => n.getAttribute(a) === 'true')
        || /^(on|active|checked|selected)$/i.test(n.getAttribute('data-state') || '');
      let selected = Object.keys(options).find((k) => attrOn(options[k])) || null;
      if (!selected) {
        // Nút đang chọn có màu nền/viền khác hẳn hai nút còn lại.
        const sig = (n) => { const s = getComputedStyle(n); return `${s.backgroundColor}|${s.borderColor}|${s.color}`; };
        const sigs = Object.fromEntries(Object.entries(options).map(([k, n]) => [k, sig(n)]));
        const odd = Object.keys(sigs).filter((k) => Object.keys(sigs).every((o) => o === k || sigs[o] !== sigs[k]));
        const others = Object.keys(sigs).filter((k) => !odd.includes(k));
        if (odd.length === 1 && others.length >= 1) selected = odd[0];
      }
      // Dòng trạng thái cạnh tiêu đề, vd "👦 Bé trai 3-4t (Má đồng tiền)".
      const lines = norm(box.innerText) ? box.innerText.split('\n').map(norm).filter(Boolean) : [];
      const ti = lines.findIndex((l) => titleRe.test(l));
      const next = ti >= 0 ? (lines[ti + 1] || '') : '';
      // Dòng kế tiêu đề là trạng thái, trừ khi đó đã là nhãn nút ("Người lớn" / "... bên cạnh").
      const status = next && !/^Người\s*lớn$|bên\s*cạnh$/i.test(next) ? next : '';
      return { selected, status, available: Object.keys(options) };
    }, KID_MODELS).catch(() => null);
    if (info) return { frame, ...info };
  }
  return null;
}

async function readKidModel(page) {
  const info = await inspectKidModel(page);
  if (!info) return null;
  const { selected, status, available } = info;
  return { selected, label: selected ? KID_MODELS[selected].label : '', status, available };
}

async function writeKidModel(page, key) {
  if (!KID_MODELS[key]) throw new Error(`Lựa chọn không hợp lệ: ${key}`);
  const info = await inspectKidModel(page);
  if (!info) throw new Error('Không tìm thấy mục "Sản phẩm con nít • Có bé 3-4t" trên Flow');
  if (!info.available.includes(key)) throw new Error(`Không tìm thấy nút "${KID_MODELS[key].label}" trong mục Sản phẩm con nít`);
  const btn = info.frame.locator(`[data-bot-kid="${key}"]`).first();
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  console.error(`👶 Chọn "${KID_MODELS[key].label}" trong mục Sản phẩm con nít...`);
  await btn.click({ timeout: 10000 });
  await page.waitForTimeout(800);
  const after = await readKidModel(page);
  if (after?.selected && after.selected !== key) {
    throw new Error(`Đã bấm "${KID_MODELS[key].label}" nhưng Flow vẫn đang chọn "${after.label}"`);
  }
  return after;
}

// ===== Mục "SERIES KỊCH BẢN" (UI Omni) =====
// Series có thể thay đổi theo từng lần Flow cập nhật, nên không hard-code tên/kịch bản.
// Ta đọc chính các thẻ đang hiện trên applet rồi đưa chúng sang Telegram để chọn lại.
const SCRIPT_SERIES_TITLE = /SERIES\s*KỊCH\s*BẢN/i;
// Các series có sẵn trên UI Omni hiện tại. Dùng làm phương án dự phòng vì một số
// phiên Flow render danh sách bằng canvas/iframe không trả các thẻ qua DOM.
const DEFAULT_SCRIPT_SERIES = [
  // Neo đầu chuỗi: tiêu đề khung có chứa "DRAMA MẸ & BÉ", nhưng không phải card Drama.
  { name: 'Drama Mẹ & Bé', re: /^\s*Drama\s*Mẹ\s*&\s*Bé/i },
  { name: 'Váy/Áo quần bé', re: /^\s*Váy\s*\/\s*Áo\s*quần\s*bé/i },
  { name: 'Tã bỉm', re: /^\s*Tã\s*bỉm/i },
  { name: 'Kem nẻ / Dầu tràm', re: /^\s*Kem\s*nẻ\s*\/\s*Dầu\s*tràm/i },
  { name: 'Siro D3 / Thuốc bé', re: /^\s*Siro\s*D3\s*\/\s*Thuốc/i },
  { name: 'Đồ chơi bé', re: /^\s*Đồ\s*chơi\s*bé/i }
];
// Toạ độ tâm sáu thẻ Series trong UI Omni ở viewport cố định 1440×900. Đây là
// phương án cuối khi applet render thẻ bằng canvas nên Playwright không thể tìm
// hoặc click bằng DOM/text selector. UI được cuộn về đầu trước khi dùng.
const SCRIPT_SERIES_FALLBACK_POINTS = [
  { x: 322, y: 430 }, { x: 392, y: 430 }, { x: 461, y: 430 },
  { x: 531, y: 430 }, { x: 600, y: 430 }, { x: 669, y: 430 }
];
const SCRIPT_SERIES_CLEAR_FALLBACK_POINT = { x: 649, y: 392 };

async function inspectScriptSeries(page) {
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const info = await frame.evaluate((titleSource) => {
      const titleRe = new RegExp(titleSource, 'i');
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      // Applet Omni có một số cụm UI được render trong open Shadow DOM. querySelectorAll
      // thông thường không đi vào các shadow root đó, nên phải duyệt đệ quy cả chúng.
      const allElements = (root = document) => {
        const found = [];
        const walk = (scope) => {
          for (const el of scope.querySelectorAll('*')) {
            found.push(el);
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(root);
        return found;
      };
      const composedParent = (el) => el.parentElement || el.getRootNode()?.host || null;
      // Không lấy phần tử cha bao trùm toàn bộ khung Series: innerText của cha cũng
      // chứa chữ "SERIES KỊCH BẢN", nhưng đáy của nó nằm dưới các thẻ lựa chọn.
      // Lấy node có nội dung ngắn nhất chính là dòng tiêu đề thực tế.
      const title = allElements()
        .filter((n) => visible(n) && titleRe.test(n.innerText || '') && norm(n.innerText).length < 240)
        .sort((a, b) => norm(a.innerText).length - norm(b.innerText).length
          || a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0];
      if (!title) return null;

      // Khung series chứa nút "Hủy chọn..." và các thẻ nhỏ bên dưới tiêu đề.
      let box = title;
      while (box && !/Hủy\s*chọn\s*kịch\s*bản/i.test(box.innerText || '')) box = composedParent(box);
      if (!box) return null;
      const titleBottom = title.getBoundingClientRect().bottom;
      const raw = allElements(box)
        .filter((n) => n.matches('button, [role="button"], [role="radio"], [role="tab"], div, label'))
        .filter((n) => {
          const r = n.getBoundingClientRect();
          const text = norm(n.innerText);
          // Các thẻ Omni là <div> có onClick nhưng CSS của chúng không luôn khai báo
          // cursor:pointer, nên không được lọc theo cursor ở đây.
          if (!visible(n) || r.top < titleBottom - 2 || r.width < 45 || r.height < 18 || r.height > 115) return false;
          if (text.length < 5 || text.length > 150 || /Hủy\s*chọn\s*kịch\s*bản/i.test(text)) return false;
          return true;
        });
      // Lấy thẻ ngoài cùng của từng series, không lấy icon/span bên trong nó.
      const cards = raw.filter((n) => !raw.some((other) => other !== n && n.contains(other) &&
        norm(other.innerText) === norm(n.innerText)));
      const unique = [];
      for (const n of cards) {
        const name = norm(n.innerText).split(/\s*[\n·•]\s*/)[0].slice(0, 80);
        if (!name || unique.some((x) => x.name === name)) continue;
        n.setAttribute('data-bot-script-series', String(unique.length));
        const cs = getComputedStyle(n);
        const active = ['aria-pressed', 'aria-checked', 'aria-selected'].some((a) => n.getAttribute(a) === 'true')
          || /^(on|active|checked|selected)$/i.test(n.getAttribute('data-state') || '')
          || /selected|active/.test(`${n.className || ''} ${n.getAttribute('class') || ''}`)
          // Omni dùng thẻ màu hồng khi đang chọn.
          || /rgb\(2(?:[0-5][0-9]|[0-9]),\s*(?:[0-9]{1,2}|1[0-9]{2}),/i.test(cs.backgroundColor);
        unique.push({ name, active });
      }
      return { series: unique, selected: unique.findIndex((x) => x.active) };
    }, SCRIPT_SERIES_TITLE.source).catch(() => null);
    if (info?.series?.length) return { frame, ...info };
  }
  return null;
}

async function readScriptSeries(page) {
  const info = await inspectScriptSeries(page);
  // Vẫn hiện nút Telegram khi UI không expose danh sách cho DOM. Khi bấm, Flow
  // được tìm theo nhãn của từng thẻ bằng text selector (selector này xuyên Shadow DOM).
  if (!info) return { series: DEFAULT_SCRIPT_SERIES.map(({ name }) => ({ name, active: false })), selected: -1, fallback: true };
  return { series: info.series, selected: info.selected };
}

async function writeScriptSeries(page, index) {
  const info = await inspectScriptSeries(page);
  const options = info?.series || DEFAULT_SCRIPT_SERIES.map(({ name }) => ({ name }));
  if (!Number.isInteger(index) || index < 0 || index >= options.length) throw new Error('Lựa chọn series không hợp lệ');
  if (!info) {
    const fallback = DEFAULT_SCRIPT_SERIES[index];
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const matches = frame.getByText(fallback.re);
      const count = await matches.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const text = matches.nth(i);
        if (!await text.isVisible().catch(() => false)) continue;
        // Flow có một bản sao giao diện ẩn bên ngoài applet. Chỉ bấm phần tử có
        // điểm giữa thực sự nhận được click, rồi nâng lên button/div điều khiển gần nhất.
        const control = await actionControl(text);
        if (!await isClickable(control)) continue;
        await control.scrollIntoViewIfNeeded().catch(() => {});
        console.error(`🎭 Chọn series kịch bản dự phòng "${fallback.name}" (kết quả ${i + 1}/${count})...`);
        await control.click({ timeout: 10000 });
        await page.waitForTimeout(700);
        return {
          series: DEFAULT_SCRIPT_SERIES.map(({ name }, n) => ({ name, active: n === index })),
          selected: index,
          fallback: true
        };
      }
    }
    const point = SCRIPT_SERIES_FALLBACK_POINTS[index];
    if (!point) throw new Error(`Không tìm thấy toạ độ cho series "${fallback.name}"`);
    // Về đúng vị trí chuẩn của form trước khi click toạ độ card. Không dùng thao tác
    // này nếu selector DOM ở trên đã tìm được thẻ thật.
    for (const frame of page.frames()) {
      await frame.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    }
    await page.waitForTimeout(400);
    console.error(`🎭 Chọn series kịch bản bằng toạ độ "${fallback.name}" tại ${point.x},${point.y}...`);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(800);
    return {
      series: DEFAULT_SCRIPT_SERIES.map(({ name }, n) => ({ name, active: n === index })),
      selected: index,
      fallback: true
    };
  }
  const wanted = options[index].name;
  const btn = info.frame.locator(`[data-bot-script-series="${index}"]`).first();
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  console.error(`🎭 Chọn series kịch bản "${wanted}"...`);
  await btn.click({ timeout: 10000 });
  await page.waitForTimeout(700);
  const after = await readScriptSeries(page);
  // Đôi lúc Flow không gắn aria/class active. Không báo lỗi sai trong trường hợp đó,
  // nhưng vẫn trả lại trạng thái và ảnh để người dùng kiểm tra trên Telegram.
  if (after?.selected >= 0 && after.selected !== index) {
    throw new Error(`Đã bấm "${wanted}" nhưng Flow vẫn đang chọn "${after.series[after.selected]?.name || 'series khác'}"`);
  }
  return after || { series: info.series, selected: index };
}

async function clearScriptSeries(page) {
  try {
    if (page.isClosed()) throw flowPageClosedError(page);
    const clearRe = /Hủy\s*chọn\s*kịch\s*bản/i;
    for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
      const matches = frame.getByText(clearRe);
      const count = await matches.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const text = matches.nth(i);
        if (!await text.isVisible().catch(() => false)) continue;
        const control = await actionControl(text);
        if (!await isClickable(control)) continue;
        await control.scrollIntoViewIfNeeded().catch(() => {});
        console.error('🎭 Hủy chọn series kịch bản qua nút Flow...');
        await control.click({ timeout: 10000 });
        await page.waitForTimeout(700);
        return { series: DEFAULT_SCRIPT_SERIES.map(({ name }) => ({ name, active: false })), selected: -1, fallback: true };
      }
    }
    // Cùng lý do như chọn card: vài phiên applet vẽ nút bằng canvas nên click
    // toạ độ sau khi về đầu form là phương án dự phòng cuối.
    for (const frame of page.frames()) await frame.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(400);
    console.error('🎭 Hủy chọn series kịch bản bằng toạ độ...');
    await page.mouse.click(SCRIPT_SERIES_CLEAR_FALLBACK_POINT.x, SCRIPT_SERIES_CLEAR_FALLBACK_POINT.y);
    await page.waitForTimeout(800);
    return { series: DEFAULT_SCRIPT_SERIES.map(({ name }) => ({ name, active: false })), selected: -1, fallback: true };
  } catch (error) {
    throw new Error(`Không thể hủy chọn series: ${cleanErrorMessage(error.message)}`);
  }
}

async function captureScriptSeries(page, screenshotsDir, prefix = 'script_series') {
  const info = await inspectScriptSeries(page);
  const first = info?.frame.locator('[data-bot-script-series]').first();
  await first?.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(300);
  const screenshotPath = path.join(screenshotsDir, `${prefix}_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  return fs.existsSync(screenshotPath) ? screenshotPath : null;
}

async function readGeneratedScript(page) {
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    const value = await frame.evaluate(() => {
      // Không lấy các input ngắn như Áo/Tóc/Bối cảnh ở phía trên. Kịch bản chỉ
      // được Flow ghi vào textarea hoặc vùng rich-text của mục Mô tả & ý tưởng.
      const fields = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
        .map((el) => (el.value || el.innerText || el.textContent || '').trim())
        .filter((text) => text.length >= 30);
      return fields.sort((a, b) => b.length - a.length)[0] || '';
    }).catch(() => '');
    if (value) return value;
  }
  return '';
}

// Kịch bản của UI mới nằm dưới phần cấu hình đầu trang. Cuộn tới đây trước khi
// đọc/chụp để textarea được React render đầy đủ và ảnh gửi Telegram thể hiện đúng nội dung.
async function scrollToScriptArea(page) {
  const sectionLabel = /MÔ\s*TẢ\s*SẢN\s*PHẨM\s*&\s*Ý\s*TƯỞNG/i;
  for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
    // Cuộn thẳng tới textarea trước: tiêu đề mục có thể còn lọt ở mép dưới màn
    // hình, khiến scrollIntoViewIfNeeded của riêng tiêu đề không cuộn thêm.
    const field = frame.locator('textarea, [contenteditable="true"]').last();
    if (await field.count().catch(() => 0)) {
      await field.scrollIntoViewIfNeeded().catch(() => {});
      return;
    }
    const section = frame.getByText(sectionLabel).first();
    if (await section.count().catch(() => 0)) {
      await section.scrollIntoViewIfNeeded().catch(() => {});
      await frame.evaluate(() => window.scrollBy(0, -80)).catch(() => {});
      return;
    }
  }
}

async function storyboardImageSources(page) {
  const sources = [];
  for (const frame of page.frames()) {
    const items = await frame.evaluate(() => [...document.images]
      .filter((img) => img.naturalWidth >= 160 && img.naturalHeight >= 100 && img.src)
      .map((img) => ({ src: img.currentSrc || img.src, width: img.naturalWidth, height: img.naturalHeight }))
    ).catch(() => []);
    sources.push(...items.map((item) => ({ ...item, frame })));
  }
  return sources;
}

// Storyboard mới sinh các thẻ <img>; chỉ lấy ảnh xuất hiện sau cú click để không
// gửi lại thumbnail sản phẩm/ảnh nhãn ban đầu.
async function waitAndSaveStoryboards(page, screenshotsDir, beforeSources, timeout = 120000) {
  const deadline = Date.now() + timeout;
  let fresh = [];
  while (Date.now() < deadline) {
    fresh = (await storyboardImageSources(page)).filter(({ src }) => !beforeSources.has(src));
    if (fresh.length) break;
    await page.waitForTimeout(1000);
  }
  if (!fresh.length) throw new Error('Đã bấm Tạo Storyboard nhưng chưa thấy ảnh storyboard sau 120 giây');

  const dir = path.join(__dirname, 'results', `storyboard_${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (const [index, item] of fresh.entries()) {
    const dataUrl = await item.frame.evaluate(async (src) => {
      const response = await fetch(src);
      const blob = await response.blob();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }, item.src).catch(() => null);
    const match = typeof dataUrl === 'string' && dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) continue;
    const ext = match[1] === 'image/png' ? '.png' : match[1] === 'image/webp' ? '.webp' : '.jpg';
    const file = path.join(dir, `storyboard_${index + 1}${ext}`);
    fs.writeFileSync(file, Buffer.from(match[2], 'base64'));
    files.push(file);
  }
  if (!files.length) throw new Error('Storyboard đã hiện trên Flow nhưng không tải được file ảnh');
  return files;
}

// Tìm asset vừa upload theo TÊN FILE. Tên file được đặt ngắn (vd "sp_k3j9x2", xem makeShortUploadCopy)
// để Flow hiển thị đủ, không bị rút gọn "…". Không cần đợi thumbnail (icon xám vẫn chọn được).
// Không so "dòng đầu tiên có đổi không" nữa: thumbnail ảnh cũ tải dần làm dòng đầu "đổi" sớm -> chọn nhầm dòng 2.
// Dự phòng cuối: sau 20s (ảnh mới chắc chắn đã chèn lên đầu, sắp xếp Recent) mới chọn dòng đầu tiên.
const FIRST_ROW_FALLBACK_MS = 20000;

async function waitForUploadedAsset(page, picker, imagePath, rowLabels, timeout = 90000) {
  const fullName = path.basename(imagePath);
  const baseName = path.basename(imagePath, path.extname(imagePath));
  const byName = picker
    .getByText(fullName)
    .or(picker.getByText(baseName))
    .or(picker.locator(`[title*="${baseName}"], [aria-label*="${baseName}"]`))
    .first();
  const startedAt = Date.now();
  const deadline = startedAt + timeout;
  while (Date.now() < deadline) {
    if (await byName.isVisible().catch(() => false)) {
      console.error(`🆕 Tìm thấy ảnh vừa upload theo tên: ${baseName}`);
      return byName;
    }
    if (Date.now() - startedAt > FIRST_ROW_FALLBACK_MS && await rowLabels.first().isVisible().catch(() => false)) {
      console.error(`🆕 Không thấy tên "${baseName}" sau ${FIRST_ROW_FALLBACK_MS / 1000}s, chọn dòng đầu tiên`);
      return rowLabels.first();
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`Upload xong nhưng không thấy ảnh "${baseName}" trong hộp chọn asset`);
}

// Tạo bản sao ảnh với tên ngắn + duy nhất (vd "sp_k3j9x2.jpg") để tên hiện đủ trong hộp chọn asset của Flow
const UPLOAD_TMP_DIR = path.join(__dirname, 'downloads', 'upload_tmp');
function makeShortUploadCopy(imagePath) {
  fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
  const shortName = `sp_${crypto.randomBytes(4).toString('hex').slice(0, 6)}${path.extname(imagePath).toLowerCase() || '.jpg'}`;
  const dest = path.join(UPLOAD_TMP_DIR, shortName);
  fs.copyFileSync(imagePath, dest);
  return dest;
}

function cleanErrorMessage(msg) {
  const text = String(msg || '').replace(/\x1B\[[0-9;]*m/g, '').split('\nCall log:')[0];
  return text.length > 500 ? text.slice(0, 500) + '…' : text;
}

function flowPageClosedError(page) {
  const reason = page.__closeReason || 'tab Flow tự đóng khi đang tải applet';
  return new Error(`Tab Google Flow đã bị đóng giữa chừng (${reason}). Bot sẽ thử mở lại một phiên mới.`);
}

const FLOW_STYLE_LABELS = {
  cinematic: ['ĐIỆN ẢNH / SANG TRỌNG', 'Điện ảnh / Sang trọng', 'ĐIỆN ẢNH / SẢN PHẨM', 'Điện ảnh / Sản phẩm', 'ĐIỆN ẢNH'],
  viral: ['VIRAL / SÔI ĐỘNG', 'Viral / Sôi động', 'VIRAL / SỐNG ĐỘNG', 'Viral / Sống động', 'VIRAL'],
  chill: ['CHILL / NHẸ NHÀNG', 'Chill / Nhẹ nhàng', 'CHILL'],
  funny: ['HÀI HƯỚC / TRẺ TRUNG', 'Hài hước / Trẻ trung', 'HÀI HƯỚC']
};

const FLOW_DURATION_LABELS = {
  '16s': ['16s (Mặc định - Chuẩn TikTok Viral)', '16s (Mặc định', '16s'],
  '10s': ['10s (Bản rút gọn)', '10s'],
  '20s': ['20s (2 phân đoạn 10s)', '20s (2 phân đoạn)', '20s'],
  '26s': ['26s (Video dài chi tiết)', '26s']
};

async function selectFlowDuration(page, durationKey = '20s') {
  if (!FLOW_DURATION_LABELS[durationKey]) durationKey = '20s';
  const targetLabels = FLOW_DURATION_LABELS[durationKey];

  // Tìm nút dropdown thời lượng hiện tại (nằm trong applet, có chữ 10s, 16s, 20s hoặc 26s)
  const durationTrigger = await findInFrames(page, [
    /^(10s|16s|20s|26s)\b/i,
    '20s (2 phân đoạn',
    '16s (Mặc định'
  ], { timeout: 4000 });

  if (!durationTrigger) {
    console.warn('⚠️ Không tìm thấy nút dropdown "THỜI LƯỢNG" trên Flow; bỏ qua bước chọn thời lượng.');
    return;
  }

  const currentText = (await durationTrigger.textContent().catch(() => '')).trim();
  if (currentText.toLowerCase().startsWith(durationKey.toLowerCase())) {
    console.error(`⏱️ Thời lượng Flow đã ở mức: ${durationKey} ("${currentText}")`);
    return;
  }

  console.error(`⏱️ Đang đổi thời lượng từ "${currentText}" sang ${durationKey}...`);
  await durationTrigger.click();
  await page.waitForTimeout(600);

  // Tìm option trong menu popup vừa mở
  const optionBtn = await findInFrames(page, targetLabels, { timeout: 4000 });
  if (optionBtn) {
    await optionBtn.click();
    await page.waitForTimeout(600);
    console.error(`✅ Đã chọn thời lượng: ${durationKey}`);
  } else {
    console.warn(`⚠️ Không thấy lựa chọn thời lượng "${durationKey}" trong dropdown; đóng menu.`);
    await page.keyboard.press('Escape').catch(() => {});
  }
}

// Ba nút có chữ "SẢN XUẤT" trên UI mới:
//  - 'scenes': nút lớn "SẢN XUẤT" ở cột trái -> sinh ảnh các cảnh (bấm lại để ra cảnh khác)
//  - 'video' : nút "TẠO VIDEO" (bản trước: "SẢN XUẤT: 10S GIỚI THIỆU + ...") dưới các cảnh
// Bỏ qua "SẢN XUẤT NHANH" ở thanh trên cùng.
async function findProduceCta(page, kind, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await isAppletLoading(page))) {
      for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
        const idx = await frame.evaluate((kind) => [...document.querySelectorAll('button, [role="button"]')].findIndex((el) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return false;
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().toUpperCase();
          if (t.includes('NHANH')) return false;
          // Nút tạo video: "TẠO VIDEO" (UI mới) hoặc "SẢN XUẤT: 10S ..." (bản trước).
          if (kind === 'video') return /TẠO VIDEO/.test(t) || /SẢN XUẤT\s*:/.test(t);
          // Nút chính cột trái: "SẢN XUẤT", "SẢN XUẤT LẠI" (bản trước) hoặc
          // "SẢN XUẤT VIDEO (OMNI 1.2 FLASH)" (UI Omni). Bỏ phần "(...)" và tên icon lẫn vào text.
          const core = t.replace(/\(.*?\)/g, '').replace(/^[A-Z_ ]{1,15}(?=SẢN XUẤT)/, '').trim();
          return /^SẢN XUẤT( LẠI)?( VIDEO)?$/.test(core) && !t.includes(':');
        }), kind).catch(() => -1);
        if (idx < 0) continue;
        const loc = frame.locator('button, [role="button"]').nth(idx);
        if (await isClickable(loc)) return loc;
      }
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function waitEnabled(page, control, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const disabled = await control.evaluate((el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true').catch(() => true);
    if (!disabled) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

async function saveImageItems(items, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (const [index, item] of items.entries()) {
    const dataUrl = await item.frame.evaluate(async (src) => {
      const response = await fetch(src);
      const blob = await response.blob();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }, item.src).catch(() => null);
    const match = typeof dataUrl === 'string' && dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) continue;
    const ext = match[1] === 'image/png' ? '.png' : match[1] === 'image/webp' ? '.webp' : '.jpg';
    const file = path.join(dir, `canh_${index + 1}${ext}`);
    fs.writeFileSync(file, Buffer.from(match[2], 'base64'));
    files.push(file);
  }
  return files;
}

// Đợi ảnh các cảnh mới xuất hiện (src khác với trước khi bấm). Đủ 2 cảnh và đứng yên 3s là xong;
// nếu chỉ có 1 cảnh thì chờ đứng yên lâu hơn rồi vẫn trả về.
// UI Omni hiện nhãn "STORYBOARD (n CẢNH)" ở góc phải -> biết số cảnh cần đợi.
async function storyboardSceneCount(page) {
  for (const frame of page.frames()) {
    const n = await frame.evaluate(() => {
      const m = (document.body?.innerText || '').match(/STORYBOARD\s*\(\s*(\d+)\s*CẢNH\s*\)/i);
      return m ? Number(m[1]) : 0;
    }).catch(() => 0);
    if (n) return n;
  }
  return 0;
}

// Lời thoại từng cảnh đọc thẳng từ thẻ cảnh (dòng trong ngoặc kép dưới "THOẠI CẢNH n").
// Thẻ có thể cắt bớt bằng "..." nên không bắt buộc có ngoặc đóng.
async function readSceneDialogues(page, count) {
  const out = [];
  for (let n = 1; n <= count; n++) {
    const card = await findSceneCard(page, n, 3000).catch(() => null);
    if (!card) break;
    const lines = ((await card.innerText().catch(() => '')) || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => sceneRe('THOẠI', n).test(l));
    const quoted = lines.slice(ti + 1).find((l) => /^["“]/.test(l) && l.length > 10);
    if (quoted) out.push(quoted.replace(/^["“]|["”]$/g, ''));
  }
  return out;
}

async function waitForSceneImages(page, beforeSources, baseline, screenshotsDir, { expected = 2, timeout = SCENE_TIMEOUT_MIN * 60000 } = {}) {
  const deadline = Date.now() + timeout;
  let lastCount = 0;
  let stableSince = Date.now();
  let fresh = [];
  while (Date.now() < deadline) {
    if (page.isClosed()) throw flowPageClosedError(page);
    const err = await detectProductionError(page, baseline, screenshotsDir);
    if (err) throw new Error(`Flow báo lỗi khi sản xuất cảnh: ${err.message}`);
    const seen = new Set();
    fresh = (await storyboardImageSources(page)).filter(({ src }) => {
      if (beforeSources.has(src) || seen.has(src)) return false;
      seen.add(src);
      return true;
    });
    if (fresh.length !== lastCount) {
      lastCount = fresh.length;
      stableSince = Date.now();
    }
    const quiet = Date.now() - stableSince;
    const want = (await storyboardSceneCount(page)) || expected;
    if ((fresh.length >= want && quiet >= 3000) || (fresh.length > 0 && quiet >= 30000)) return fresh;
    await page.waitForTimeout(1000);
  }
  throw new Error(`Đã bấm SẢN XUẤT nhưng chưa thấy ảnh cảnh mới sau ${Math.round(timeout / 60000)} phút`);
}

// Tìm các thẻ video đang hiển thị trong tab "Videos" của Flow.
// Flow đổi DOM thường xuyên nên dò theo phần tử media lớn (ảnh/video thumbnail) nằm ngoài sidebar,
// thay vì phụ thuộc vào tên class của thẻ.
async function listVideoCards(page) {
  // Bỏ hover / menu đang mở để thẻ hiển thị đúng trạng thái bình thường
  await page.keyboard.press('Escape').catch(() => {});
  await page.mouse.move(2, 2).catch(() => {});
  await page.waitForTimeout(300);
  const cards = await page.evaluate(() => {
    const SIDEBAR = 'nav, aside, header, mat-sidenav, mat-nav-list, flow-project-nav-list, [role="navigation"], [role="dialog"], [role="menu"]';
    const CARD = 'flow-video-card, [data-video-id], [data-testid*="video-card" i], [class*="video-card" i], [class*="video-item" i], [class*="video-tile" i], [class*="asset-card" i], mat-card, mat-grid-tile';
    const els = [...document.querySelectorAll(`video, img, canvas, [style*="background-image"], ${CARD}`)];
    const rects = [];
    for (const el of els) {
      if (el.closest(SIDEBAR)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 80 || r.width > 900 || r.height > 1000) continue;
      if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
      // Khóa nhận diện thẻ: URL thumbnail/video (ổn định dù thẻ đổi vị trí)
      const bg = (st.backgroundImage.match(/url\(["']?(.*?)["']?\)/) || [])[1];
      const key = el.currentSrc || el.src || el.poster || bg || el.getAttribute('data-video-id') || '';
      rects.push({ left: r.left, top: r.top, width: r.width, height: r.height, keys: key && !key.startsWith('data:') ? [key] : [] });
    }
    // Gộp các phần tử chồng lên nhau (img + video + khung thẻ của cùng một video) -> giữ khung lớn nhất.
    const overlap = (a, b) => {
      const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
      const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
      if (w <= 0 || h <= 0) return 0;
      return (w * h) / Math.min(a.width * a.height, b.width * b.height);
    };
    const merged = [];
    for (const r of rects.sort((a, b) => b.width * b.height - a.width * a.height)) {
      const host = merged.find((m) => overlap(m, r) > 0.6);
      if (host) host.keys.push(...r.keys.filter((k) => !host.keys.includes(k)));
      else merged.push(r);
    }
    return merged;
  }).catch(() => []);

  // Tab Videos hiển thị video mới nhất từ trái sang phải, rồi từ trên xuống dưới.
  // Gom theo hàng (lệch top < 1/2 chiều cao thẻ vẫn tính cùng hàng).
  cards.sort((a, b) => a.top - b.top);
  const rows = [];
  for (const c of cards) {
    const row = rows.find((r) => Math.abs(r[0].top - c.top) < Math.min(r[0].height, c.height) / 2);
    if (row) row.push(c); else rows.push([c]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.left - b.left))
    .map((c) => ({ ...c, x: c.left + c.width / 2, y: c.top + c.height / 2 }));
}

// Chuyển sang tab "Videos" của project Flow.
async function openVideosTab(page, flowUrl) {
  const projectMatch = (page.url() || '').match(/https:\/\/flow\.google\.com\/project\/[^/?#]+/)
    || (flowUrl || '').match(/https:\/\/flow\.google\.com\/project\/[^/?#]+/);
  const projectUrl = projectMatch ? projectMatch[0] : null;

  const findVideosTab = () => page.locator('mat-nav-list, flow-project-nav-list, mat-sidenav, aside, nav')
    .locator('.mat-mdc-list-item-title, span, a, button')
    .filter({ hasText: /Videos/i })
    .first();

  let switched = false;
  const tab = findVideosTab();
  if (await tab.isVisible().catch(() => false)) {
    console.error('📂 Thấy tab Videos ở sidebar, đang bấm...');
    await tab.click().catch(() => {});
    await page.waitForTimeout(3000);
    if (!page.url().includes('/tool/')) switched = true;
  }

  if (!switched && projectUrl) {
    console.error(`🌐 Chuyển thẳng về URL project: ${projectUrl}`);
    await page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);
    const tabAfter = findVideosTab();
    if (await tabAfter.isVisible().catch(() => false)) {
      console.error('📂 Bấm chọn tab Videos...');
      await tabAfter.click().catch(() => {});
      await page.waitForTimeout(3000);
    }
  }

  // Đợi thumbnail hiện ra (tối đa ~10s)
  for (let i = 0; i < 10; i += 1) {
    if ((await listVideoCards(page)).length) break;
    await page.waitForTimeout(1000);
  }
}

// Mở tab Videos, đánh số từng thẻ video lên ảnh chụp để người dùng chọn qua Telegram.
async function snapshotVideosTab(page, screenshotsDir, { flowUrl } = {}) {
  await openVideosTab(page, flowUrl);
  const cards = await listVideoCards(page);
  await page.evaluate((list) => {
    document.querySelectorAll('[data-tool-ai-badge]').forEach((el) => el.remove());
    list.forEach((c, i) => {
      const box = document.createElement('div');
      box.setAttribute('data-tool-ai-badge', '1');
      Object.assign(box.style, {
        position: 'fixed', left: `${c.left}px`, top: `${c.top}px`, width: `${c.width}px`, height: `${c.height}px`,
        border: '3px solid #ffd400', borderRadius: '14px', boxSizing: 'border-box', zIndex: 2147483647, pointerEvents: 'none'
      });
      const badge = document.createElement('div');
      badge.textContent = String(i + 1);
      Object.assign(badge.style, {
        position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
        minWidth: '56px', height: '56px', lineHeight: '56px', padding: '0 8px', borderRadius: '28px',
        background: '#ffd400', color: '#000', font: 'bold 34px/56px Arial, sans-serif', textAlign: 'center',
        boxShadow: '0 2px 8px rgba(0,0,0,.6)'
      });
      box.appendChild(badge);
      document.body.appendChild(box);
    });
  }, cards).catch(() => {});
  const screenshotPath = path.join(screenshotsDir, `videos_pick_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath }).catch(() => {});
  await page.evaluate(() => document.querySelectorAll('[data-tool-ai-badge]').forEach((el) => el.remove())).catch(() => {});
  console.error(`🗂️ Tab Videos có ${cards.length} thẻ video đang hiển thị`);
  return { screenshotPath, count: cards.length, cardKeys: cards.map((c) => c.keys) };
}

// `videoIndex` là thứ tự thẻ trong tab Videos (0 = thẻ đầu tiên / mới nhất), giống số trên ảnh chọn video.
// Tìm thẻ cần tải: ưu tiên khớp theo URL thumbnail lưu lúc chụp ảnh chọn video, vì vị trí thẻ có thể
// lệch giữa các lần mở tab (thẻ vừa upscale đổi trạng thái, banner xuất hiện/biến mất...).
function pickCard(cards, videoIndex, videoKeys) {
  if (videoKeys?.length) {
    const byKey = cards.find((c) => c.keys.some((k) => videoKeys.includes(k)));
    if (byKey) return { card: byKey, by: 'key' };
    // Không thẻ nào trên trang khớp bất kỳ khóa nào -> URL có thể đã đổi token, dùng vị trí
    return { card: null, by: 'missing' };
  }
  return { card: cards[videoIndex] || null, by: 'index' };
}

// Tải ảnh mới nhất của project ở chế độ "1K / Original size" (menu chuột phải -> Download -> 1K).
// Mở TAB MỚI tới trang project để không rời applet (applet còn cần để bấm TẠO VIDEO), xong thì đóng tab.
// Thẻ đầu có thể là video (menu tải không có 1K) -> thử lần lượt các thẻ kế tiếp.
// preferSrcs: src ảnh cảnh vừa tạo trong applet; thẻ có URL trùng (bỏ query) được thử trước.
async function downloadNewestImage1K(page, outDir, { flowUrl, screenshotsDir, preferSrcs = [], maxCards = 4 } = {}) {
  const projectMatch = (page.url() || '').match(/https:\/\/flow\.google\.com\/project\/[^/?#]+/)
    || (flowUrl || '').match(/https:\/\/flow\.google\.com\/project\/[^/?#]+/);
  if (!projectMatch) throw new Error('Không xác định được URL project Flow để tải ảnh 1K');
  fs.mkdirSync(outDir, { recursive: true });
  const tab = await page.context().newPage();
  try {
    console.error(`🖼️ Mở tab mới tới project để tải ảnh 1K: ${projectMatch[0]}`);
    await tab.goto(projectMatch[0], { waitUntil: 'domcontentloaded', timeout: 60000 });
    let cards = [];
    for (let i = 0; i < 20 && !cards.length; i += 1) {
      await tab.waitForTimeout(1000);
      cards = await listVideoCards(tab);
    }
    if (!cards.length) throw new Error('Trang project không hiện thẻ ảnh nào');
    const bare = (u) => String(u).split('?')[0];
    const wanted = new Set(preferSrcs.map(bare));
    const ordered = [
      ...cards.filter((c) => c.keys.some((k) => wanted.has(bare(k)))),
      ...cards.filter((c) => !c.keys.some((k) => wanted.has(bare(k))))
    ].slice(0, maxCards);

    for (const [i, card] of ordered.entries()) {
      await tab.keyboard.press('Escape').catch(() => {});
      await tab.mouse.click(card.x, card.y, { button: 'right' }).catch(() => {});
      const download = tab.locator('[role="menuitem"], .mat-mdc-menu-item, button').filter({ hasText: /^\s*\S*\s*(Download|Tải\s*xuống)\s*\S*\s*$/i }).last();
      if (!await download.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
        console.error(`⏭️ Thẻ ${i + 1}: không mở được menu Download`);
        continue;
      }
      await download.hover().catch(() => {});
      await tab.waitForTimeout(500);
      await download.click().catch(() => {});
      const option = tab.locator('[role="menuitem"], .mat-mdc-menu-item, button')
        .filter({ hasText: /(Original\s*size|Kích\s*thước\s*gốc)\s*\(\s*1K\s*\)|^\s*1K\b/i }).last();
      if (!await option.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) {
        console.error(`⏭️ Thẻ ${i + 1}: không có mục 1K (có thể là video), thử thẻ kế tiếp`);
        continue;
      }
      const saved = await clickAndCaptureFile(tab, tab.mainFrame(), option, path.join(outDir, `anh_1k_${Date.now()}`), 60000);
      if (saved && fs.existsSync(saved)) {
        console.error(`🎉 Đã tải ảnh 1K: ${saved}`);
        return saved;
      }
      console.error(`⏭️ Thẻ ${i + 1}: bấm 1K nhưng không nhận được file`);
    }
    const errorShot = screenshotsDir ? path.join(screenshotsDir, `image_1k_fail_${Date.now()}.png`) : null;
    if (errorShot) await tab.screenshot({ path: errorShot }).catch(() => {});
    throw new Error(`Không tải được ảnh 1K từ ${ordered.length} thẻ đầu của project${errorShot ? ` (xem ${errorShot})` : ''}`);
  } finally {
    await tab.close().catch(() => {});
    await page.bringToFront().catch(() => {});
  }
}

// Ghi lại các thông báo nổi (toast) của Flow trong lúc đợi tải: chúng tự tắt sau vài giây nên ảnh chụp lúc
// hết giờ không còn thấy lý do lỗi. Trả về hàm stop() -> danh sách thông báo đã thấy.
function watchFlowNotices(page) {
  const seen = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped && !page.isClosed()) {
      const texts = await page.evaluate(() => [...document.querySelectorAll(
        'mat-snack-bar-container, [role="alert"], [role="status"], [aria-live="polite"], [aria-live="assertive"]'
      )].map((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => []);
      for (const text of texts) {
        const short = text.slice(0, 200);
        if (seen.includes(short)) continue;
        seen.push(short);
        console.error(`🔔 Flow báo: ${short}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  })();
  return async () => { stopped = true; await loop; return seen; };
}

async function downloadOriginalVideoFromTab(page, outDir, { onProgress = () => {}, screenshotsDir, flowUrl, prefer1080p = true, videoIndex = 0, videoKeys, allKeys } = {}) {
  console.error(`🎬 Tải video số ${videoIndex + 1} từ tab Videos (ưu tiên 1080p Upscaled)...`);
  onProgress(`🎬 Đang chuyển qua tab Videos để tải video số ${videoIndex + 1}...`);

  // 1. Chuyển qua tab "Videos"
  await openVideosTab(page, flowUrl);

  const shotVideosTab = path.join(screenshotsDir, `videos_tab_${Date.now()}.png`);
  await page.screenshot({ path: shotVideosTab }).catch(() => {});

  const cards = await listVideoCards(page);
  let { card: videoPoint, by } = pickCard(cards, videoIndex, videoKeys);
  if (!videoPoint && by === 'missing') {
    const anyKnown = (allKeys || []).flat().some((k) => cards.some((c) => c.keys.includes(k)));
    if (anyKnown) {
      throw new Error(`Video số ${videoIndex + 1} không còn trong tab Videos (đã bị xóa/đổi chỗ). Hãy chụp lại và chọn lại.`);
    }
    console.error('⚠️ URL thumbnail đã thay đổi, chọn theo vị trí thẻ');
    videoPoint = cards[videoIndex] || null;
    by = 'index';
  }
  if (!videoPoint) {
    throw new Error(`Không thấy video số ${videoIndex + 1} trong tab Videos (chỉ thấy ${cards.length} thẻ, xem ${shotVideosTab})`);
  }
  console.error(`🎯 Video số ${videoIndex + 1} -> thẻ ở vị trí ${cards.indexOf(videoPoint) + 1}/${cards.length} (theo ${by === 'key' ? 'thumbnail' : 'vị trí'})`);

  // 2. Click chuột phải vào thẻ video tương ứng.
  console.error(`🖱️ Click chuột phải vào video số ${videoIndex + 1}...`);
  await page.mouse.click(videoPoint.x, videoPoint.y, { button: 'right' }).catch(() => {});
  await page.waitForTimeout(1000);

  // 3. Tìm mục Download trong menu
  const downloadMenuItem = page.locator('[role="menuitem"], .mat-mdc-menu-item, button, div')
    .filter({ hasText: /Download|Tải\s*xuống/i })
    .last();

  let menuOpened = await downloadMenuItem.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
  if (!menuOpened) {
    console.error('🖱️ Thử click chuột phải lại vào video...');
    await page.mouse.click(videoPoint.x, videoPoint.y, { button: 'right' }).catch(() => {});
    menuOpened = await downloadMenuItem.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
  }

  if (!menuOpened) {
    const errorShot = path.join(screenshotsDir, `menu_not_opened_${Date.now()}.png`);
    await page.screenshot({ path: errorShot }).catch(() => {});
    throw new Error(`Không mở được menu context của video số ${videoIndex + 1} (xem ${errorShot})`);
  }

  console.error(`✅ Đã mở menu của video số ${videoIndex + 1}`);
  const shotMenu = path.join(screenshotsDir, `video_menu_${Date.now()}.png`);
  await page.screenshot({ path: shotMenu }).catch(() => {});

  // 4. Hover hoặc bấm vào "Download" để mở submenu
  console.error('🖱️ Rê chuột và bấm vào mục "Download"...');
  await downloadMenuItem.hover().catch(() => {});
  await page.waitForTimeout(500);
  await downloadMenuItem.click().catch(() => {});
  await page.waitForTimeout(800);

  const upscaleOption = page.locator('[role="menuitem"], .mat-mdc-menu-item, button, span')
    .filter({ hasText: /1080p/i })
    .last();
  const originalOption = page.locator('[role="menuitem"], .mat-mdc-menu-item, button, span')
    .filter({ hasText: /Original\s*size|Kích\s*thước\s*gốc/i })
    .last();

  const upscaleVisible = await upscaleOption.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false);
  const originalVisible = await originalOption.isVisible().catch(() => false);

  let targetOption = null;
  let is1080p = false;

  if (prefer1080p && upscaleVisible) {
    targetOption = upscaleOption;
    is1080p = true;
    console.error('🎯 Chọn mục "1080p Upscaled"');
  } else if (originalVisible) {
    targetOption = originalOption;
    is1080p = false;
    console.error('🎯 Mục 1080p không khả dụng, chọn "Original size"');
  } else {
    const errorShot = path.join(screenshotsDir, `download_submenu_not_found_${Date.now()}.png`);
    await page.screenshot({ path: errorShot }).catch(() => {});
    throw new Error(`Không thấy tùy chọn 1080p hay Original size trong submenu Download (xem ${errorShot})`);
  }

  const shotSubmenu = path.join(screenshotsDir, `video_submenu_${Date.now()}.png`);
  await page.screenshot({ path: shotSubmenu }).catch(() => {});

  // 5. Bấm chọn và bắt file video tải xuống (dùng clickAndCaptureFile để bắt cả hook thẻ <a> blob lẫn Playwright download)
  onProgress(is1080p ? '⏳ Đang đợi Flow upscale 1080p và tải về máy...' : '⬇️ Đang tải video về máy...');
  const destNoExt = path.join(outDir, `video_${videoIndex + 1}_${is1080p ? '1080p' : 'original'}`);
  const waitMs = is1080p ? UPSCALE_TIMEOUT_SEC * 1000 : 90000;
  const startedAt = Date.now();
  const stopNotices = watchFlowNotices(page);
  let savedPath;
  let notices = [];
  try {
    savedPath = await clickAndCaptureFile(
      page,
      page.mainFrame(),
      targetOption,
      destNoExt,
      waitMs,
      { expect: 'video' }
    );
  } finally {
    notices = await stopNotices();
  }
  console.error(`⏱️ Đợi file tải: ${Math.round((Date.now() - startedAt) / 1000)} giây`);

  if (savedPath && fs.existsSync(savedPath)) {
    console.error(`🎉 Đã tải video thành công (${is1080p ? '1080p Full HD' : 'Original size'}): ${savedPath}`);
    return { path: savedPath, is1080p };
  }

  throw new Error(`Đã bấm tải nhưng sau ${Math.round(waitMs / 1000)} giây không nhận được file video`
    + (notices.length ? `. Flow báo: ${notices.slice(-2).join(' | ')}` : ''));
}

// Tải lần lượt các video đã chọn (indexes: 0-based theo số trên ảnh chọn video),
// mặc định `count` video đầu tiên. Làm tuần tự để không mở nhiều download/upscale đồng thời.
async function downloadRecentVideosFromTab(page, outDir, { count = 1, indexes, cardKeys, ...options } = {}) {
  const list = indexes?.length ? indexes : Array.from({ length: count }, (_, i) => i);
  const videos = [];
  for (const videoIndex of list) {
    videos.push(await downloadOriginalVideoFromTab(page, outDir, {
      ...options,
      videoIndex,
      videoKeys: cardKeys?.[videoIndex],
      allKeys: cardKeys
    }));
  }
  return videos;
}

// Phiên giữ trình duyệt mở sau khi AI quét ngành, để Telegram điều khiển:
// produceScenes() bấm "SẢN XUẤT" (bấm lại = ra cảnh khác), finalize() bấm nút tạo video.
function createFlowSession({ page, context, screenshotsDir, flowUrl = FLOW_TOOL_URL }) {
  let closed = false;
  let lastResultOutDir = null;
  let lastCardKeys = null; // URL thumbnail của các thẻ trên ảnh chọn video gần nhất
  const close = async () => {
    if (closed) return;
    closed = true;
    await context.close().catch(() => {});
  };
  const errorShot = async (prefix) => {
    const p = path.join(screenshotsDir, `${prefix}_${Date.now()}.png`);
    await page.screenshot({ path: p }).catch(() => {});
    return p;
  };

  async function produceScenes() {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const btn = await findProduceCta(page, 'scenes', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "SẢN XUẤT" ở cột trái');
      if (!await waitEnabled(page, btn)) throw new Error('Nút "SẢN XUẤT" vẫn bị khóa sau 60 giây');
      const beforeSources = new Set((await storyboardImageSources(page)).map(({ src }) => src));
      const baseline = await appletTextLines(page);
      console.error('🎬 Đang bấm "SẢN XUẤT" để tạo ảnh các cảnh...');
      await btn.click();
      const fresh = await waitForSceneImages(page, beforeSources, baseline, screenshotsDir);
      const imagePaths = await saveImageItems(fresh, path.join(__dirname, 'results', `scenes_${Date.now()}`));
      // Lời thoại mới của các cảnh (nằm trong dấu ngoặc kép) để gửi kèm cho dễ duyệt.
      let dialogues = await readSceneDialogues(page, Math.max(fresh.length, await storyboardSceneCount(page), 1));
      if (!dialogues.length) dialogues = (await newAppletLines(page, baseline)).filter((l) => /^["“].{10,}["”]$/.test(l));
      await page.waitForTimeout(1000);
      const screenshotPath = path.join(screenshotsDir, `scenes_${Date.now()}.png`);
      await page.screenshot({ path: screenshotPath });
      console.error(`🖼️ Đã có ${fresh.length} ảnh cảnh mới`);
      return { success: true, imagePaths, dialogues, screenshotPath };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('scenes_error') };
    }
  }

  async function finalize({ onProgress = () => {}, onScreenshot = async () => {} } = {}) {
    // Chưa bấm được nút tạo video (vd không tìm thấy nút) -> giữ phiên để người dùng thử lại.
    let clicked = false;
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const btn = await findProduceCta(page, 'video', 30000);
      if (!btn) throw new Error('Không tìm thấy nút "TẠO VIDEO" dưới các cảnh (cần sản xuất cảnh trước)');
      clicked = true;
      const { checkError, produceText } = await clickAndConfirmProduction(page, btn, screenshotsDir);
      console.error('🚀 ĐÃ XÁC NHẬN FLOW BẮT ĐẦU TẠO VIDEO!');
      onProgress(`🎬 Đã bấm tạo video, đang đợi render (tối đa ${RENDER_TIMEOUT_MIN} phút)...`);
      const outDir = path.join(__dirname, 'results', `result_${Date.now()}`);
      lastResultOutDir = outDir;
      const approvedLabels = new Set();
      const files = await waitAndCollectResults(page, outDir, {
        timeoutMs: RENDER_TIMEOUT_MIN * 60000,
        onProgress,
        onScreenshot,
        checkError,
        onTick: () => approveScriptIfAsked(page, produceText, approvedLabels)
      });
      // Cuộn về khung "XEM VIDEO HOÀN CHỈNH" để ảnh chụp thấy video, caption & hashtag.
      const resultTitle = await findInFrames(page, [/XEM\s*VIDEO\s*HOÀN\s*CHỈNH/i], { timeout: 3000 });
      await resultTitle?.evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => {});
      await page.waitForTimeout(500);
      const screenshotPath = path.join(screenshotsDir, `result_${Date.now()}.png`);
      await page.screenshot({ path: screenshotPath }).catch(() => {});

      // Lưu ý: Không tự động tải 1080p ở đây; gửi video 1 để người dùng review trước.
      // Khi người dùng bấm "Nâng cấp 1080p", downloadUpscaled() sẽ được gọi.
      return {
        success: true,
        message: 'Đã tạo xong video hoàn chỉnh trên Google Flow!\n' +
          `🎞️ Video hoàn chỉnh: ${files.video ? '✅' : '❌'}\n` +
          `📁 Thư mục: ${outDir}`,
        screenshotPath,
        files,
        outDir
      };
    } catch (error) {
      return { success: false, retryable: !clicked, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('video_error'), files: {} };
    } finally {
      // Giữ phiên mở để người dùng review video 1 và có thể chọn "Nâng cấp 1080p"
    }
  }

  // Tải video 1080p Upscaled từ tab Videos khi người dùng chọn "Nâng cấp 1080p"
  // Chụp tab Videos có đánh số để người dùng chọn video cần nâng cấp
  async function listVideos() {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const snap = await snapshotVideosTab(page, screenshotsDir, { flowUrl });
      lastCardKeys = snap.cardKeys;
      return { success: true, ...snap };
    } catch (error) {
      return { success: false, message: `Lỗi mở tab Videos: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('videos_tab_error') };
    }
  }

  async function downloadUpscaled({ onProgress = () => {}, count = 1, indexes, cardKeys = lastCardKeys } = {}) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const targetDir = lastResultOutDir || path.join(__dirname, 'results', `result_${Date.now()}`);
      const tabVideoResults = await downloadRecentVideosFromTab(page, targetDir, {
        count,
        indexes,
        cardKeys,
        onProgress,
        screenshotsDir,
        flowUrl,
        prefer1080p: true
      });
      return {
        success: true,
        path: tabVideoResults[0]?.path,
        paths: tabVideoResults.map((video) => video.path),
        is1080p: tabVideoResults.every((video) => video.is1080p),
        outDir: targetDir
      };
    } catch (error) {
      return {
        success: false,
        message: `Lỗi nâng cấp 1080p: ${cleanErrorMessage(error.message)}`,
        screenshotPath: await errorShot('upscale_error')
      };
    }
  }

  const cardShot = async (prefix) => {
    const { card } = await findProductCard(page, 5000).catch(() => ({}));
    if (card) await card.scrollIntoViewIfNeeded().catch(() => {});
    const p = path.join(screenshotsDir, `${prefix}_${Date.now()}.png`);
    await page.screenshot({ path: p }).catch(() => {});
    return p;
  };

  const scriptSeriesShot = async (prefix) => {
    return captureScriptSeries(page, screenshotsDir, prefix);
  };

  // Bấm lại "AI ĐỌC MÔ TẢ" để AI đọc lại mô tả và cập nhật dạng sản phẩm.
  async function rescanProduct() {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const state = await runProductScan(page, screenshotsDir);
      // AI quét lại có thể tự đổi lựa chọn Người lớn / Bé trai / Bé gái -> đọc lại.
      const kidModel = await readKidModel(page);
      const scriptSeries = await readScriptSeries(page);
      return { success: true, ...state, kidModel, scriptSeries, screenshotPath: await cardShot('rescan') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('rescan_error') };
    }
  }

  async function setProductType(value) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const productType = await writeProductType(page, value);
      return { success: true, productType, productTypeNote: await readProductTypeBanner(page), screenshotPath: await cardShot('product_type') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('product_type_error') };
    }
  }

  async function setDescription(value) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      return { success: true, ...await writeMainDescription(page, value, screenshotsDir) };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('description_error') };
    }
  }

  async function setHook(key, labelRe) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      return { success: true, key, ...await clickCreativeOption(page, new RegExp(labelRe, 'i'), screenshotsDir, 'hook') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('hook_error') };
    }
  }

  async function setScriptStructure(key, labelRe) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      return { success: true, key, ...await clickCreativeOption(page, new RegExp(labelRe, 'i'), screenshotsDir, 'script_structure') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('script_structure_error') };
    }
  }

  // Chọn lại Người lớn / Bé trai / Bé gái trong mục Sản phẩm con nít.
  async function setKidModel(key) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const kidModel = await writeKidModel(page, key);
      return { success: true, kidModel, screenshotPath: await cardShot('kid_model') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('kid_model_error') };
    }
  }

  // Chọn series kịch bản từ các thẻ hiện có của UI Omni.
  async function setScriptSeries(index) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const scriptSeries = await writeScriptSeries(page, index);
      return { success: true, scriptSeries, screenshotPath: await scriptSeriesShot('script_series') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('script_series_error') };
    }
  }

  async function clearSelectedScriptSeries() {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const scriptSeries = await clearScriptSeries(page);
      return { success: true, scriptSeries, screenshotPath: await scriptSeriesShot('script_series_cleared') };
    } catch (error) {
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath: await errorShot('script_series_clear_error') };
    }
  }

  // Sửa lời thoại / hành động cảnh n rồi bấm "LƯU NỘI DUNG", chụp lại để duyệt.
  async function editScene(n, field, value) {
    try {
      if (closed || page.isClosed()) throw flowPageClosedError(page);
      const r = await editSceneContent(page, n, field, value, screenshotsDir);
      return { success: true, ...r };
    } catch (error) {
      const screenshotPath = await errorShot('scene_edit_error');
      // Hộp chỉnh sửa còn mở thì đóng lại để không chặn các nút khác.
      await page.keyboard.press('Escape').catch(() => {});
      return { success: false, message: `Lỗi: ${cleanErrorMessage(error.message)}`, screenshotPath };
    }
  }

  return { produceScenes, finalize, listVideos, downloadUpscaled, rescanProduct, setProductType, setDescription, setHook, setScriptStructure, setKidModel, setScriptSeries, clearSelectedScriptSeries, editScene, close, isClosed: () => closed || page.isClosed() };
}

// Mục "2. CẤU TRÚC THỜI LƯỢNG (OMNI 1.2)" có các thẻ:
//  - 12s Cận Cảnh     : đưa sản phẩm sát ống kính, nhấn chi tiết nổi bật
//  - 13s Đơn Lẻ       : quay liền mạch, 1 lần tạo Omni 1.2
//  - 15s (10s + 5s)   : cảnh 1 10s + cảnh 2 5s từ frame cuối
//  - 22s (15s + 7s)   : cảnh 1 15s + cảnh 2 7s từ frame cuối
// Google đã đổi tên các thẻ; vẫn chấp nhận nhãn cũ để không lỗi nếu UI quay lại phiên bản trước.
// Sau khi bấm, nhãn "Cấu trúc 13s (Omni 1.2)" góc phải đổi theo -> dùng để xác nhận.
const STRUCTURE_OPTIONS = {
  // Thẻ mới có badge "MỚI" và dòng mô tả bên dưới, nên chỉ khớp nhãn chính.
  '12s': /12s\s*Cận\s*Cảnh/i,
  '13s': /^\s*13s\s*Đơn\s*Lẻ\s*$/i,
  // Thẻ mới có thêm dòng mô tả dưới nhãn ("10s Cảnh 1 + 5s Cảnh 2...").
  // Không neo cuối chuỗi, nếu không Playwright không tìm được chính thẻ để bấm.
  '15s': /15s\s*(?:Hoàn\s*Chỉnh|\(\s*10s\s*\+\s*5s\s*\))/i,
  '20s': /(?:20s\s*\(\s*15s\s*\+\s*5s\s*\)|22s\s*\(\s*15s\s*\+\s*7s\s*\))/i
};
const STRUCTURE_CONFIRM_LABELS = { '12s': '12s', '13s': '13s', '15s': '15s', '20s': '(?:20s|22s)' };
// UI Omni hiện mặc định cấu trúc 15s (10s + 5s), giữ bot đồng bộ với lựa chọn này.
const DEFAULT_STRUCTURE = '15s';

// Cùng nhãn thời lượng còn xuất hiện ở khung xem trước bên phải. Với viewport 1440,
// thẻ xem trước 12s bắt đầu khoảng x=818 nên điều kiện cũ 60% (x<864) vẫn vô tình
// chọn nó. Chỉ lấy nửa trái, nơi các thẻ cấu hình thật nằm, để click đổi cấu trúc.
async function findStructureOption(page, optionRe, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await isAppletLoading(page))) {
      for (const frame of [...page.frames().filter((f) => f !== page.mainFrame()), page.mainFrame()]) {
        const matches = frame.getByText(optionRe);
        const count = await matches.count().catch(() => 0);
        for (let i = 0; i < count; i += 1) {
          const option = matches.nth(i);
          // getByText có thể trả về container rất lớn. Tìm card nhỏ bao quanh nhãn
          // (khoảng 1/3 hàng thời lượng), rồi click thẳng vào chính card đó.
          const cardDepth = await option.evaluate((el, re) => {
            let depth = 0;
            for (let parent = el; parent && depth < 8; parent = parent.parentElement, depth += 1) {
              const r = parent.getBoundingClientRect();
              const text = parent.innerText || '';
              if (r.left < innerWidth * 0.5 && r.width >= 90 && r.width <= 380 &&
                  r.height >= 35 && r.height <= 150 && new RegExp(re.source, re.flags).test(text)) {
                return depth;
              }
            }
            return -1;
          }, { source: optionRe.source, flags: optionRe.flags }).catch(() => -1);
          if (cardDepth < 0) continue;
          let card = option;
          for (let depth = 0; depth < cardDepth; depth += 1) card = card.locator('xpath=..');
          if (await isClickable(card)) return card;
        }
      }
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function selectStructure(page, duration, screenshotsDir) {
  const key = STRUCTURE_OPTIONS[duration] ? duration : DEFAULT_STRUCTURE;
  const confirmRe = new RegExp(`Cấu\\s*trúc\\s*${STRUCTURE_CONFIRM_LABELS[key]}\\b`, 'i');
  if (await findInFrames(page, [confirmRe], { timeout: 3000 })) {
    console.error(`⏱️ Cấu trúc đã ở ${key}`);
    return { key, confirmed: true, screenshotPath: await structureShot(page, key, screenshotsDir) };
  }
  const option = await findStructureOption(page, STRUCTURE_OPTIONS[key]);
  if (!option) {
    const shot = path.join(screenshotsDir, `structure_missing_${Date.now()}.png`);
    await page.screenshot({ path: shot }).catch(() => {});
    throw new Error(`Không tìm thấy thẻ cấu trúc ${key} trong mục "Cấu trúc thời lượng" (xem ${shot})`);
  }
  const control = await actionControl(option);
  await control.scrollIntoViewIfNeeded().catch(() => {});
  console.error(`⏱️ Đang chọn cấu trúc ${key}...`);
  await control.click({ timeout: 5000 }).catch(() => option.click({ force: true }));
  const confirmed = !!(await findInFrames(page, [confirmRe], { timeout: 8000 }));
  if (confirmed) console.error(`✅ Đã chọn cấu trúc ${key}`);
  else console.warn(`⚠️ Đã bấm thẻ ${key} nhưng chưa thấy nhãn "Cấu trúc ${key}"`);
  return { key, confirmed, screenshotPath: await structureShot(page, key, screenshotsDir) };
}

// Cuộn mục "Cấu trúc thời lượng" vào giữa màn hình rồi chụp để gửi Telegram xác nhận.
async function structureShot(page, key, screenshotsDir) {
  const option = await findStructureOption(page, STRUCTURE_OPTIONS[key], 3000);
  await option?.evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
  await page.waitForTimeout(500);
  const shot = path.join(screenshotsDir, `structure_${key}_${Date.now()}.png`);
  await page.screenshot({ path: shot }).catch(() => {});
  return fs.existsSync(shot) ? shot : null;
}

// imagePaths: 1 đường dẫn hoặc mảng nhiều ảnh — tất cả thuộc CÙNG MỘT sản phẩm, chạy trong 1 flow duy nhất
// userDataDir / flowUrl: hồ sơ Chrome + link tool Flow của tài khoản Google được chọn (xem accounts.js)
async function runAutomationAttempt(imagePaths, { onProgress = () => {}, onScreenshot = async () => {}, userDataDir = USER_DATA_DIR, flowUrl = FLOW_TOOL_URL, videoStyle = 'cinematic', videoDuration = DEFAULT_STRUCTURE } = {}) {
  if (!STRUCTURE_OPTIONS[videoDuration]) videoDuration = DEFAULT_STRUCTURE;
  imagePaths = Array.isArray(imagePaths) ? imagePaths : [imagePaths];
  if (imagePaths.length === 0) throw new Error('Không có ảnh sản phẩm nào');
  for (const imagePath of imagePaths) {
    if (!fs.existsSync(imagePath)) {
      throw new Error(`Không tìm thấy file ảnh tại: ${imagePath}`);
    }
  }

  const screenshotsDir = path.join(__dirname, 'screenshots');
  if (!fs.existsSync(screenshotsDir)) {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  }

  console.error('🚀 Khởi động trình duyệt...');
  console.error(`👤 Hồ sơ Chrome: ${userDataDir}`);
  if (keptContexts.has(userDataDir)) {
    console.error('🧹 Đóng Chrome còn giữ lại từ lần test trước...');
    await keptContexts.get(userDataDir)().catch(() => {});
    keptContexts.delete(userDataDir);
  }
  trimProfileCache(userDataDir);
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(await virtualDisplayLaunchOptions()), // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY)
    headless: HEADLESS,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      // Gập máy / tắt màn hình: hệ điều hành coi cửa sổ bị che -> Chrome giảm tốc trang (timer, render)
      // làm Flow chạy chậm / treo. Tắt các cơ chế giảm tốc này để bot chạy 24/7 ổn định.
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      // Giới hạn cache (150 MB / 32 MB media): mặc định Chrome để cache lớn theo dung lượng ổ trống,
      // video Flow tạo ra bị cache lại làm hồ sơ user_data phình rất nhanh.
      '--disk-cache-size=157286400',
      '--media-cache-size=33554432'
    ],
    viewport: { width: 1440, height: 900 }
  });

  // Không tái sử dụng tab Flow từ phiên trước: popup, iframe hoặc trạng thái lỗi cũ
  // có thể còn giữ lại trong tab Chrome persistent. Cookie đăng nhập vẫn được giữ nguyên.
  // Mở tab mới TRƯỚC rồi mới đóng tab cũ: đóng hết tab sẽ đóng luôn cửa sổ Chrome cuối cùng,
  // newPage() chạy đúng lúc cửa sổ đang đóng sẽ lỗi "Target.createTarget: Failed to open a new tab".
  const stalePages = context.pages();
  const page = await context.newPage();
  if (stalePages.length) {
    console.error(`🧹 Đang đóng ${stalePages.length} tab cũ của Google Flow...`);
    await Promise.all(stalePages.map((stalePage) => stalePage.close().catch(() => {})));
  }
  // Ghi lại lý do nếu trình duyệt / trang bị đóng giữa chừng để báo lỗi rõ ràng
  let closingByBot = false;
  page.on('crash', () => {
    page.__closeReason = 'trang Flow bị crash, có thể do thiếu bộ nhớ';
    console.error('💥 Trang Flow bị crash!');
  });
  context.on('close', () => {
    if (closingByBot) return;
    page.__closeReason = page.__closeReason || 'cửa sổ Chrome bị đóng hoặc Chrome thoát bất thường';
    console.error(`🛑 Trình duyệt đã đóng khi bot đang chạy: ${page.__closeReason}`);
  });
  page.on('close', () => {
    if (closingByBot) return;
    page.__closeReason = page.__closeReason || 'tab Flow bị đóng (trang tự đóng hoặc do lượt tải file)';
    console.error(`🛑 Tab Flow bị đóng: ${page.__closeReason}`);
  });
  context.on('page', (p) => console.error(`🪟 Mở tab mới: ${p.url() || '(đang tải)'}`));
  context.browser()?.on('disconnected', () => {
    if (!closingByBot) console.error('🛑 Chrome bị ngắt kết nối (thoát bất thường)');
  });
  const origClose = context.close.bind(context);
  context.close = (...a) => {
    if (KEEP_BROWSER_OPEN) {
      console.error('👀 KEEP_BROWSER_OPEN=true: giữ nguyên Chrome để xem, không đóng.');
      keptContexts.set(userDataDir, () => { closingByBot = true; return origClose(...a); });
      return Promise.resolve();
    }
    closingByBot = true;
    return origClose(...a);
  };
  // Hook bắt link tải / text copy trong mọi frame (iframe applet bị sandbox chặn download)
  await context.addInitScript(installCaptureHooks);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

  // Chỉ thử lại tự động khi tab mất lúc khởi tạo. Sau khi applet đã sẵn sàng,
  // việc chạy lại có thể upload/gửi yêu cầu sản xuất trùng.
  let safeToRetryPageClose = true;
  try {
    console.error(`🌐 Truy cập Google Flow: ${flowUrl}`);
    // Không dùng 'networkidle': Flow luôn giữ kết nối nền nên có lúc không bao giờ "idle" -> timeout.
    // UI mới hiện "Chọn ảnh" và vùng "Ảnh nhãn / chi tiết" thay cho Bộ sưu tập sản phẩm cũ.
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

    console.error('⏳ Đợi giao diện applet tải...');
    const loginLocator = page.getByText(/^(Sign in|Đăng nhập)$/).first();
    const loadDeadline = Date.now() + FLOW_LOAD_TIMEOUT_MS;
    let appletReady = false;
    let loginNeeded = false;
    while (Date.now() < loadDeadline) {
      if (/accounts\.google\.com/.test(page.url()) || await loginLocator.isVisible().catch(() => false)) {
        loginNeeded = true;
        break;
      }
      if (await findInFrames(page, [PRODUCT_CARD_TITLE], { timeout: 1000 })) {
        appletReady = true;
        break;
      }
      await page.waitForTimeout(1000);
    }

    if (loginNeeded) {
      const screenshotPath = path.join(screenshotsDir, `login_required_${Date.now()}.png`);
      await page.screenshot({ path: screenshotPath });
      await context.close();
      return {
        success: false,
        message: 'Tài khoản chưa được đăng nhập. Vui lòng chạy "node login.js" để đăng nhập Google trước!',
        screenshotPath
      };
    }
    if (!appletReady) {
      console.error('🔍 Chẩn đoán:\n' + await describeSearch(page, ['SẢN PHẨM CẦN QUAY', 'AI QUÉT NGÀNH']));
      throw new Error(`Sau ${FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy khung "1. Sản phẩm cần quay" của UI mới — applet chưa tải xong hoặc mạng chậm`);
    }
    console.error('✅ Applet đã sẵn sàng');
    safeToRetryPageClose = false;

    if (imagePaths.length < 1 || imagePaths.length > 2) {
      throw new Error(`Cần 1 ảnh sản phẩm (Ảnh 1:1), ảnh chi tiết không bắt buộc (đã nhận ${imagePaths.length} ảnh)`);
    }
    for (const [i, imagePath] of imagePaths.entries()) {
      const slot = i === 0 ? 'product' : 'details';
      const label = slot === 'product' ? 'ảnh sản phẩm (ô Tải ảnh)' : 'ảnh chi tiết';
      console.error(`📤 Đang tải ${label} (${i + 1}/${imagePaths.length}): ${imagePath}`);
      const shortCopy = makeShortUploadCopy(imagePath);
      console.error(`🏷️ Upload với tên ngắn: ${path.basename(shortCopy)}`);
      try {
        const before = await productCardImageCount(page);
        const opener = await findNewUiUploadControl(page, slot);
        await uploadViaAssetPicker(page, shortCopy, screenshotsDir, { opener });
        await waitForProductCardImage(page, before, screenshotsDir, label);
      } finally {
        fs.rmSync(shortCopy, { force: true });
      }
    }

    // Sau khi nhận đủ ảnh sản phẩm, cố định khuôn mặt nữ mẫu mặc định cho video.
    await uploadDefaultFace(page, screenshotsDir);

    // Chụp mục cấu trúc vừa chọn gửi Telegram để người dùng xác nhận đúng thời lượng.
    const structure = await selectStructure(page, videoDuration, screenshotsDir);
    if (structure.screenshotPath) {
      await onScreenshot(structure.screenshotPath, structure.confirmed
        ? `⏱️ Đã chọn cấu trúc ${structure.key} — kiểm tra thẻ đang sáng và nhãn "Cấu trúc ${structure.key} (Omni 1.2)"`
        : `⚠️ Đã bấm cấu trúc ${structure.key} nhưng chưa thấy nhãn xác nhận — kiểm tra ảnh giúp mình`
      ).catch((e) => console.warn('⚠️ Không gửi được ảnh cấu trúc:', e.message));
    }

    // 12s Cận Cảnh là cấu trúc quay ngắn, không dùng Series kịch bản. Hủy lựa
    // chọn Series trước khi quét mô tả để Flow không áp một kịch bản dài cũ vào cảnh.
    if (videoDuration === '12s') {
      await clearScriptSeries(page);
      console.error('🎭 Cấu trúc 12s Cận Cảnh: đã hủy chọn Series kịch bản');
    }

    // Bấm "AI ĐỌC MÔ TẢ" để AI điền mô tả + dạng sản phẩm. Dừng ở đây cho người
    // dùng duyệt qua Telegram: KHÔNG bấm "SẢN XUẤT" trong bước này.
    const { productInfo, productType, productTypeNote, incomplete } = await runProductScan(page, screenshotsDir, { onProgress });
    const kidModel = await readKidModel(page);
    const scriptSeries = await readScriptSeries(page);
    if (kidModel) console.error(`👶 Mục Sản phẩm con nít đang chọn: ${kidModel.label || '(không xác định)'} ${kidModel.status ? `— ${kidModel.status}` : ''}`);
    const { card } = await findProductCard(page);
    await card.scrollIntoViewIfNeeded().catch(() => {});
    const scanScreenshotPath = path.join(screenshotsDir, `scan_${Date.now()}.png`);
    await page.screenshot({ path: scanScreenshotPath });
    const scriptSeriesScreenshotPath = scriptSeries?.series?.length
      ? await captureScriptSeries(page, screenshotsDir, 'script_series_initial')
      : null;
    // Giữ trình duyệt mở: người dùng duyệt qua Telegram rồi điều khiển tiếp bằng session.
    return {
      success: true,
      message: `Đã tải ${imagePaths.length} ảnh và AI đọc mô tả xong. Chưa bấm SẢN XUẤT, chờ duyệt.`,
      productInfo,
      productType,
      productTypeNote,
      kidModel,
      scriptSeries,
      scriptSeriesScreenshotPath,
      incomplete,
      screenshotPath: scanScreenshotPath,
      files: {},
      session: createFlowSession({ page, context, screenshotsDir, flowUrl })
    };

  } catch (error) {
    // Playwright thường chỉ báo "Target page ... has been closed" tại lệnh kế tiếp.
    // Chuẩn hoá lỗi này để hàng đợi có thể nhận ra một lần đóng tab tạm thời và thử lại.
    const pageClosedBeforeCleanup = page.isClosed();
    const actualError = pageClosedBeforeCleanup ? flowPageClosedError(page) : error;
    console.error('❌ Lỗi tự động hóa:', actualError);
    const screenshotPath = path.join(screenshotsDir, `error_${Date.now()}.png`);
    try {
      await page.screenshot({ path: screenshotPath });
    } catch (_) {}
    await context.close();
    return {
      success: false,
      message: `Lỗi: ${cleanErrorMessage(actualError.message)}`,
      screenshotPath,
      // Chỉ retry khi tab/context đã thật sự mất, không retry lỗi UI/upload vì có thể tạo thao tác trùng.
      retryablePageClose: pageClosedBeforeCleanup && safeToRetryPageClose
    };
  }
}

// Flow đôi khi đóng tab vừa mở trong lúc applet khởi tạo (đặc biệt sau một lượt tải file
// hoặc khi Chrome khôi phục phiên cũ). Một lượt thử lại với context/profile mới thường đủ;
// không lặp vô hạn để tránh chạy trùng một yêu cầu thật sự lỗi.
async function runAutomation(imagePaths, options = {}) {
  const first = await runAutomationAttempt(imagePaths, options);
  if (first.success || !first.retryablePageClose) return first;

  console.warn('🔄 Tab Flow đóng khi khởi tạo; tự mở lại một phiên mới (lần 2/2)...');
  options.onProgress?.('⚠️ Tab Google Flow vừa tự đóng khi tải. Bot đang tự mở lại một phiên mới...');
  const second = await runAutomationAttempt(imagePaths, options);
  if (!second.success && second.retryablePageClose) {
    const detail = cleanErrorMessage(second.message).replace(/^Lỗi:\s*/i, '');
    second.message = 'Lỗi: Google Flow đã tự đóng tab ở cả hai lần mở. Hãy kiểm tra Chrome không bị đóng, hồ sơ Google không bị dùng bởi tiến trình khác, rồi thử lại.\n' + detail;
  }
  return second;
}

async function withStandaloneFlow(userDataDir, flowUrl, work) {
  const screenshotsDir = path.join(__dirname, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(await virtualDisplayLaunchOptions()), // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY)
    headless: process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    viewport: { width: 1440, height: 900 }
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(3000);
    return await work(page, screenshotsDir);
  } finally {
    await context.close().catch(() => {});
  }
}

// Khi phiên Flow đã đóng: mở trình duyệt, chụp tab Videos có đánh số rồi đóng lại.
async function listVideosStandalone({ userDataDir, flowUrl }) {
  try {
    return await withStandaloneFlow(userDataDir, flowUrl, async (page, screenshotsDir) =>
      ({ success: true, ...await snapshotVideosTab(page, screenshotsDir, { flowUrl }) }));
  } catch (e) {
    return { success: false, message: `Lỗi mở tab Videos: ${cleanErrorMessage(e.message)}` };
  }
}

async function downloadUpscaledStandalone({ userDataDir, flowUrl, outDir, onProgress = () => {}, count = 1, indexes, cardKeys }) {
  const screenshotsDir = path.join(__dirname, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const headless = process.env.HEADLESS === 'true';
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(await virtualDisplayLaunchOptions()), // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY)
    headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    viewport: { width: 1440, height: 900 }
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(3000);
    const videos = await downloadRecentVideosFromTab(page, outDir, {
      count,
      indexes,
      cardKeys,
      onProgress,
      screenshotsDir,
      flowUrl,
      prefer1080p: true
    });
    return { success: true, ...videos[0], paths: videos.map((video) => video.path), outDir };
  } catch (e) {
    return { success: false, message: cleanErrorMessage(e.message) };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  runAutomation, downloadOriginalVideoFromTab, downloadRecentVideosFromTab, downloadUpscaledStandalone, listVideosStandalone, snapshotVideosTab,
  // Dùng lại cho flow Mẹ & Bé (automation_mevabe.js)
  helpers: {
    findInFrames, actionControl, isClickable, describeSearch, findProductCard, uploadViaAssetPicker, makeShortUploadCopy,
    productCardImageCount, waitForProductCardImage, runProductScan, readProductState, findProduceCta,
    clickAndConfirmProduction, cleanErrorMessage, flowPageClosedError, FLOW_LOAD_TIMEOUT_MS, RENDER_TIMEOUT_MIN,
    storyboardImageSources, waitForSceneImages, saveImageItems, readSceneDialogues, storyboardSceneCount, appletTextLines,
    downloadNewestImage1K
  }
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const imageArgs = args;

  if (imageArgs.length === 0) {
    console.log(JSON.stringify({ success: false, message: 'Thiếu đường dẫn ảnh' }));
    process.exit(1);
  }

  runAutomation(imageArgs).then((res) => {
    console.log(JSON.stringify(res));
    process.exit(res.success ? 0 : 1);
  }).catch((err) => {
    console.log(JSON.stringify({ success: false, message: err.message }));
    process.exit(1);
  });
}
