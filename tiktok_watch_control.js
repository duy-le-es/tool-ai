const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { killPreviousInstances, findInstances } = require('./kill_previous');

const SCRIPT = 'tiktok_watch.js';
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'tiktok-watch.log');
// Lưu ai đã bật và vị trí log lúc bật, để bot restart vẫn biết cần báo cho ai khi tiktok_watch tự dừng
const STATE_FILE = path.join(LOG_DIR, 'tiktok-watch-state.json');

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeState(state) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

function logSize() {
  try { return fs.statSync(LOG_FILE).size; } catch { return 0; }
}

function getWatchStatus() {
  const procs = findInstances(SCRIPT);
  return { running: procs.length > 0, pids: procs.map((p) => p.pid) };
}

// Kiểm tra phiên đăng nhập TikTok bằng "node login_tiktok.js --check" (mở Chrome ẩn, vào TikTok Studio).
// Chạy tiến trình riêng để bot không phải mở Chrome trong chính nó. Trả về { loggedIn, detail }
function checkTikTokLogin() {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, 'login_tiktok.js'), '--check'], {
      cwd: __dirname,
      env: process.env,
      timeout: 120000,
    }, (error, stdout, stderr) => {
      const lines = `${stdout}\n${stderr}`.split('\n').map((l) => l.trim()).filter(Boolean);
      const detail = lines.filter((l) => /^(✅|❌|⚠️)/u.test(l)).pop() || lines.pop() || '';
      resolve({ loggedIn: !error, detail: error?.killed ? '⏰ Kiểm tra quá 2 phút, đã hủy.' : detail });
    });
  });
}

// Chạy tiktok_watch.js tách rời khỏi bot (detached) để bot restart/crash thì việc lướt TikTok vẫn tiếp tục.
// Log ghi vào logs/tiktok-watch.log
function startWatch(chatId) {
  const status = getWatchStatus();
  if (status.running) return { started: false, ...status };

  fs.mkdirSync(LOG_DIR, { recursive: true });
  writeState({ active: true, chatId, logOffset: logSize(), startedAt: Date.now() });
  const out = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [path.join(__dirname, SCRIPT)], {
    cwd: __dirname,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  return { started: true, running: true, pids: [child.pid] };
}

// Dừng tiktok_watch + Chrome của hồ sơ user_data_tiktok (cùng cách tiktok_watch tự dọn bản cũ)
function stopWatch() {
  const status = getWatchStatus();
  writeState({ ...readState(), active: false });
  killPreviousInstances({ script: SCRIPT, profilePattern: /^user_data_tiktok$/, label: 'tiktok_watch' });
  return { stopped: status.running, pids: status.pids };
}

// Các dòng log của lần chạy hiện tại (bỏ dòng tiến độ "⏳ Đang xem" được ghi đè bằng \r)
function readRunLog(offset, maxLines) {
  try {
    const fd = fs.openSync(LOG_FILE, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(offset || 0, size - 64 * 1024);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8').split(/[\r\n]+/).map((l) => l.trim())
      .filter((l) => l && !l.startsWith('⏳')).slice(-maxLines);
  } catch {
    return [];
  }
}

// Cứ intervalMs kiểm tra một lần: tiktok_watch đang được bật (active) mà tiến trình đã mất
// (không phải do bấm STOP) thì gọi onStopped({ chatId, lines, runMinutes }) một lần
function monitorWatch(onStopped, intervalMs = 15000) {
  return setInterval(() => {
    const state = readState();
    if (!state.active || getWatchStatus().running) return;
    writeState({ ...state, active: false });
    const runMinutes = Math.round((Date.now() - (state.startedAt || Date.now())) / 60000);
    Promise.resolve(onStopped({ chatId: state.chatId, lines: readRunLog(state.logOffset, 12), runMinutes }))
      .catch((e) => console.error('❌ Lỗi khi báo tiktok_watch dừng:', e.message));
  }, intervalMs);
}

module.exports = { getWatchStatus, startWatch, stopWatch, checkTikTokLogin, monitorWatch, LOG_FILE };
