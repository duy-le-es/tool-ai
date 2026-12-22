// Màn hình ảo (Xvfb) cho Chrome có cửa sổ: Flow từ chối Chrome ẩn ("unusual activity") nên phải mở Chrome có cửa sổ,
// nhưng cửa sổ thật cứ nhảy lên che màn hình đang làm việc. Đặt VIRTUAL_DISPLAY=:99 trong .env -> bot tự bật Xvfb
// ở màn hình :99 (nếu chưa chạy) và mở Chrome trên đó: vẫn là Chrome có cửa sổ nhưng không hiện lên màn hình của bạn.
// Cần cài: sudo apt install xvfb
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
require('dotenv').config();

const DISPLAY = (process.env.VIRTUAL_DISPLAY || '').trim();
let started = null;

const lockFile = (d) => `/tmp/.X${d.replace(/^:/, '').split('.')[0]}-lock`;

function hasXvfb() {
  return spawnSync('which', ['Xvfb']).status === 0;
}

// Bật Xvfb nếu chưa có màn hình ảo đó; trả về DISPLAY để mở Chrome, hoặc null nếu không dùng / không bật được.
async function ensureVirtualDisplay() {
  if (!DISPLAY) return null;
  if (fs.existsSync(lockFile(DISPLAY))) return DISPLAY;
  if (!hasXvfb()) {
    console.warn(`⚠️ VIRTUAL_DISPLAY=${DISPLAY} nhưng máy chưa cài Xvfb (sudo apt install xvfb); Chrome sẽ hiện trên màn hình thật`);
    return null;
  }
  if (!started) {
    console.log(`🖥️ Bật màn hình ảo Xvfb ${DISPLAY} cho Chrome tạo video`);
    started = spawn('Xvfb', [DISPLAY, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore', detached: true });
    started.unref();
    started.on('exit', () => { started = null; });
  }
  for (let i = 0; i < 50 && !fs.existsSync(lockFile(DISPLAY)); i++) await new Promise((r) => setTimeout(r, 100));
  if (!fs.existsSync(lockFile(DISPLAY))) {
    console.warn(`⚠️ Không bật được Xvfb ${DISPLAY}; Chrome sẽ hiện trên màn hình thật`);
    return null;
  }
  return DISPLAY;
}

// Tùy chọn thêm cho chromium.launchPersistentContext: chạy Chrome trên màn hình ảo nếu có
async function virtualDisplayLaunchOptions() {
  const display = await ensureVirtualDisplay();
  return display ? { env: { ...process.env, DISPLAY: display } } : {};
}

module.exports = { ensureVirtualDisplay, virtualDisplayLaunchOptions };
