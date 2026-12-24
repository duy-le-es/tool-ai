// Tạo video qua applet Flow "Omni 1.2 Flash" (link tool: FLOW_VIDEO_URL / FLOW_VIDEO__N dạng .../project/<id>/tool/<id>)
// thay vì thao tác thẳng trên trang project (flow_video.js). Applet có: ô "1. Hình ảnh đầu vào" (Flow.media.select),
// ô prompt #video-prompt, chọn 720p/360p, nút "Tạo video 8s (N credits)"; chế độ cố định Khung hình đầu, 9:16, 8 giây.
// Xong thì hiện <video> + nút "Tải video về". Applet không lưu trạng thái: mỗi lần mở là trang trắng.
// Mặc định mở Chrome có cửa sổ nhỏ (FLOW_VIDEO_WINDOW_SIZE / FLOW_VIDEO_WINDOW_POS) như flow_video.js: Chrome ẩn hay bị
// Flow từ chối "We noticed some unusual activity". FLOW_VIDEO_TOOL_HEADLESS=true để chạy ẩn.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { installCaptureHooks, clickAndCaptureFile, saveHref } = require('./results');
const { trimProfileCache } = require('./profile_cache');
const { helpers: h } = require('./automation');
const { virtualDisplayLaunchOptions } = require('./virtual_display');
require('dotenv').config();

const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const RENDER_TIMEOUT_MIN = Number(process.env.RENDER_TIMEOUT_MIN) || 20;
const HEADLESS = process.env.FLOW_VIDEO_TOOL_HEADLESS === 'true';
const UNUSUAL_RE = /unusual\s*activity|hoạt\s*động\s*bất\s*thường/i;
const BLOCKED_RE = /prominent\s*person|was\s*blocked|bị\s*chặn|người\s*nổi\s*tiếng/i;
const ERROR_RE = /^\s*(Tạo\s*video\s*thất\s*bại|Không\s*thể|Vui\s*lòng|Trình\s*duyệt\s*đã\s*hủy)/i;
const TOOL_MODEL = 'Omni 1.2 Flash';
const TOOL_SECONDS = 8;

const isToolUrl = (url) => /\/project\/[^/]+\/tool\/[^/?#]+/.test(String(url || ''));

async function shot(page, name) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const p = path.join(SCREENSHOTS_DIR, `videotool_${name}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return fs.existsSync(p) ? p : null;
}

// Khung chat Tool Builder ở trang chính cũng có chữ của applet -> chỉ tìm trong iframe có ô #video-prompt
async function findToolFrame(page) {
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    if (await f.locator('#video-prompt').count().catch(() => 0)) return f;
  }
  return null;
}

const toolButton = (frame, re) => frame.locator('button').filter({ hasText: re }).filter({ visible: true }).first();

// Lỗi applet hiện trong khung đỏ (rose); lấy dòng đầu khớp ERROR_RE
async function toolError(frame) {
  const texts = await frame.locator('div[class*="rose"] span').allInnerTexts().catch(() => []);
  return texts.map((t) => t.trim()).find((t) => ERROR_RE.test(t)) || null;
}

async function setSourceImage(page, frame, imagePath) {
  // Ô chọn ảnh = div[role=button] chứa chữ "Chọn ảnh từ thư viện"; gắn thẻ để vẫn tìm lại được khi chữ đổi thành ảnh
  const tag = `bot-video-src-${Date.now()}`;
  const ok = await frame.evaluate((tag) => {
    const el = [...document.querySelectorAll('[role="button"]')].find((b) => /Chọn\s*ảnh\s*từ\s*thư\s*viện/i.test(b.innerText || ''));
    if (el) el.setAttribute('data-bot-video-src', tag);
    return !!el;
  }, tag).catch(() => false);
  if (!ok) throw new Error('Không thấy ô "1. Hình ảnh đầu vào" trên applet tạo video');
  const opener = frame.locator(`[data-bot-video-src="${tag}"]`).first();
  const shortCopy = h.makeShortUploadCopy(imagePath);
  try {
    console.error(`📤 Đang tải ảnh khung đầu lên applet: ${imagePath}`);
    await h.uploadViaAssetPicker(page, shortCopy, SCREENSHOTS_DIR, { opener });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (await opener.evaluate((el) => !!el.querySelector('img')).catch(() => false)) {
        console.error('🖼️ Đã gắn ảnh khung đầu');
        return;
      }
      await page.waitForTimeout(500);
    }
    throw new Error('Đã chọn ảnh nhưng ô "Hình ảnh đầu vào" vẫn trống sau 60s');
  } finally {
    fs.rmSync(shortCopy, { force: true });
  }
}

async function downloadVideo(page, frame, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, 'video_1_original');
  const saved = await clickAndCaptureFile(page, frame, toolButton(frame, /Tải\s*video\s*về/i), dest, 120000, { expect: 'video' }).catch((e) => {
    console.warn(`⚠️ Nút "Tải video về" không ra file: ${e.message}`);
    return null;
  });
  if (saved && fs.existsSync(saved)) return saved;
  const src = await frame.locator('video').first().getAttribute('src', { timeout: 5000 }).catch(() => null);
  if (!src) throw new Error('Không tải được video (không bắt được file và không đọc được video đang phát)');
  console.error('⬇️ Lấy video từ trình phát của applet');
  const file = await saveHref(page, frame, src, dest, 'video_1_original.mp4');
  if (!file || !fs.existsSync(file)) throw new Error('Không lưu được video từ applet');
  return file;
}

/**
 * Tạo video 8s từ ảnh khung đầu qua applet. Trả cùng dạng createVideoFromImage:
 * { success, path, is1080p: false, outDir } | { success: false, blocked, model, message, screenshotPath }.
 * dryRun: tải ảnh + điền prompt rồi dừng, KHÔNG bấm tạo (không tốn credit).
 */
async function createVideoViaTool({ userDataDir, flowUrl, imagePath, prompt, onProgress = () => {}, dryRun = false, resolution = '720p' } = {}) {
  if (!fs.existsSync(imagePath)) return { success: false, message: `Không thấy ảnh khung đầu: ${imagePath}` };
  if (!isToolUrl(flowUrl)) return { success: false, message: 'Link FLOW_VIDEO của tài khoản này không phải link applet (…/project/…/tool/…)' };
  trimProfileCache(userDataDir);
  // Chrome có cửa sổ chạy trên màn hình ảo (VIRTUAL_DISPLAY) để không nhảy lên che màn hình của bạn
  const vdisplay = HEADLESS ? {} : await virtualDisplayLaunchOptions();
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...vdisplay,
    headless: HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
      ...(HEADLESS ? [] : [`--window-size=${process.env.FLOW_VIDEO_WINDOW_SIZE || '640,480'}`,
        `--window-position=${process.env.FLOW_VIDEO_WINDOW_POS || '0,0'}`])],
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true
  });
  const stale = context.pages();
  const page = await context.newPage();
  await Promise.all(stale.map((p) => p.close().catch(() => {})));
  await context.addInitScript(installCaptureHooks);
  try {
    onProgress(`🌐 Đang mở applet tạo video${HEADLESS ? ' (Chrome ẩn)' : ''}...`);
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    const deadline = Date.now() + h.FLOW_LOAD_TIMEOUT_MS;
    let frame = null;
    while (Date.now() < deadline && !frame) {
      if (/accounts\.google\.com/.test(page.url())) throw new Error('Tài khoản chưa đăng nhập Google. Chạy "node login.js <số tài khoản>" để đăng nhập lại.');
      if (await page.getByText(/Project not found|unusual activity|hoạt động bất thường/i).first().isVisible().catch(() => false)) {
        throw new Error(`Flow không mở được applet: ${(await page.getByText(/Project not found|unusual activity|hoạt động bất thường/i).first().innerText().catch(() => '')).slice(0, 200)}`);
      }
      frame = await findToolFrame(page);
      if (!frame) await page.waitForTimeout(1000);
    }
    if (!frame) throw new Error(`Sau ${h.FLOW_LOAD_TIMEOUT_MS / 1000}s vẫn chưa thấy applet tạo video (ô prompt #video-prompt)`);

    await setSourceImage(page, frame, imagePath);
    await frame.locator('#video-prompt').fill(prompt);
    const resBtn = toolButton(frame, new RegExp(`^\\s*${resolution}\\s*$`, 'i'));
    if (await resBtn.isVisible().catch(() => false)) await resBtn.click();
    const generate = toolButton(frame, /Tạo\s*video\s*\d+\s*s/i);
    const label = (await generate.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    onProgress(`⚙️ ${TOOL_MODEL} • 9:16 • ${TOOL_SECONDS}s • ${resolution} • Khung hình đầu${label ? ` • ${label}` : ''}`);
    if (dryRun) {
      const ready = await generate.isEnabled().catch(() => false);
      return { success: ready, dryRun: true, message: ready ? 'Chạy thử: đã sẵn sàng, chưa bấm tạo' : 'Nút Tạo video chưa bật', screenshotPath: await shot(page, 'dryrun') };
    }
    if (!await generate.isEnabled().catch(() => false)) throw new Error('Nút "Tạo video" đang bị khóa (thiếu ảnh/prompt?)');
    await generate.click();
    console.error(`🎬 Đã bấm "${label || 'Tạo video'}"`);
    onProgress(`🎬 Đã bấm tạo video ${TOOL_SECONDS}s, đang đợi ${TOOL_MODEL} render (tối đa ${RENDER_TIMEOUT_MIN} phút)...`);

    const renderDeadline = Date.now() + RENDER_TIMEOUT_MIN * 60000;
    let done = false;
    while (Date.now() < renderDeadline && !done) {
      if (page.isClosed()) throw h.flowPageClosedError(page);
      const err = await toolError(frame);
      if (err) throw new Error(err);
      const src = await frame.locator('video').first().getAttribute('src', { timeout: 300 }).catch(() => null);
      done = Boolean(src) && await toolButton(frame, /Tải\s*video\s*về/i).isVisible().catch(() => false);
      if (!done) await page.waitForTimeout(2000);
    }
    if (!done) throw new Error(`Quá ${RENDER_TIMEOUT_MIN} phút mà applet chưa tạo xong video`);
    onProgress('⬇️ Video đã xong, đang tải về...');
    const outDir = path.join(__dirname, 'results', `flowvideo_${Date.now()}`);
    const file = await downloadVideo(page, frame, outDir);
    console.error(`✅ Video từ applet: ${file}`);
    return { success: true, path: file, is1080p: false, tool: true, outDir };
  } catch (error) {
    const actual = page.isClosed() ? h.flowPageClosedError(page) : error;
    console.error('❌ Lỗi tạo video qua applet:', actual.message);
    const blocked = BLOCKED_RE.test(actual.message);
    const message = blocked
      ? `Flow chặn video (${TOOL_MODEL}): bộ lọc an toàn nghi ảnh có người nổi tiếng, không phải lỗi prompt.\nChi tiết: ${String(actual.message).slice(0, 300)}`
      : UNUSUAL_RE.test(actual.message)
        ? `Flow từ chối tài khoản này ("unusual activity" — Google nghi trình duyệt tự động, không phải lỗi ảnh/prompt). ` +
          'Chọn tài khoản khác, hoặc mở tài khoản này bằng tay dùng Flow một lúc rồi thử lại sau.'
        : `Lỗi: ${h.cleanErrorMessage(String(actual.message).split('\n')[0]).slice(0, 500)}`;
    return { success: false, blocked, model: TOOL_MODEL, message, screenshotPath: page.isClosed() ? null : await shot(page, 'error') };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = { createVideoViaTool, isToolUrl, TOOL_MODEL, TOOL_SECONDS };

// Chạy thử (mặc định KHÔNG bấm tạo, không tốn credit):
//   node flow_video_tool.js <số tài khoản> <ảnh> <loại giày: giay_cao_got|giay_bup_be|giay_the_thao_vay> [--go]
if (require.main === module) {
  const { listVideoAccounts } = require('./accounts');
  const { buildShoePresetPrompt } = require('./shoe_prompt');
  const args = process.argv.slice(2);
  const go = args.includes('--go');
  const [id, image, category = 'giay_cao_got'] = args.filter((a) => a !== '--go');
  const account = listVideoAccounts().find((a) => a.id === String(id));
  if (!account || !image) {
    console.log('Cách dùng: node flow_video_tool.js <số tài khoản> <ảnh> <loại giày> [--go]');
    process.exit(1);
  }
  createVideoViaTool({ userDataDir: account.dir, flowUrl: account.flowUrl, imagePath: path.resolve(image),
    prompt: buildShoePresetPrompt(category).prompt, dryRun: !go, onProgress: (m) => console.error(m) })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.success ? 0 : 1); });
}
