const fs = require('fs');
const path = require('path');
require('dotenv').config();

const DEFAULT_FLOW_TOOL_URL = 'https://flow.google.com/project/856dd52d-7081-4b09-8a04-b32e7b5b6a0d/tool/0f719f8f-3aa3-4c8a-8b73-edb5ecd9fa7b';

// Ngày hết hạn theo từng tài khoản (ngày trong tháng).
const ACCOUNT_EXPIRY_DAYS = {
  '1': '26',
  '2': '02',
  '3': '13',
  '4': '26',
  '7': '12'
};

// Chỉ ẩn khỏi bot, không xóa profile Chrome hay thông tin đăng nhập. Ví dụ:
// HIDDEN_GOOGLE_ACCOUNT_IDS=5,6
const HIDDEN_ACCOUNT_IDS = new Set(
  String(process.env.HIDDEN_GOOGLE_ACCOUNT_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

// Mỗi tài khoản Google Flow = 1 hồ sơ Chrome riêng:
//   tài khoản 1: user_data      + FLOW_TOOL_URL
//   tài khoản N: user_data_N    + FLOW_TOOL_URL_N (không đặt thì dùng chung FLOW_TOOL_URL)
// Thêm tài khoản mới: node login.js 2  (tạo user_data_2)
function profileDir(id) {
  return path.join(__dirname, String(id) === '1' ? 'user_data' : `user_data_${id}`);
}

function flowUrlFor(id) {
  const own = String(id) === '1' ? null : process.env[`FLOW_TOOL_URL_${id}`];
  return own || process.env.FLOW_TOOL_URL || DEFAULT_FLOW_TOOL_URL;
}

function listGoogleAccounts({ includeHidden = false } = {}) {
  return fs.readdirSync(__dirname)
    .map((name) => name.match(/^user_data(?:_(\d+))?$/))
    .filter((m) => m && fs.statSync(path.join(__dirname, m[0])).isDirectory())
    .map((m) => m[1] || '1')
    .sort((a, b) => Number(a) - Number(b))
    .filter((id) => includeHidden || !HIDDEN_ACCOUNT_IDS.has(id))
    .map((id) => ({
      id,
      dir: profileDir(id),
      flowUrl: flowUrlFor(id),
      expiryDay: ACCOUNT_EXPIRY_DAYS[id] || null
    }));
}

function getGoogleAccount(id) {
  return listGoogleAccounts().find((a) => a.id === String(id)) || null;
}

// Link Flow 2 "Mẹ & Bé": tài khoản 1 dùng FLOW_TOOL_2_URL, tài khoản N dùng FLOW_TOOL_2__N.
// Project Flow thuộc về từng tài khoản Google -> tài khoản không có link riêng thì không hiện trong flow Mẹ & Bé.
function mevabeFlowUrlFor(id) {
  const key = String(id) === '1' ? 'FLOW_TOOL_2_URL' : `FLOW_TOOL_2__${id}`;
  return (process.env[key] || '').trim() || null;
}

function listMevabeAccounts() {
  return listGoogleAccounts()
    .map((acc) => ({ ...acc, flowUrl: mevabeFlowUrlFor(acc.id) }))
    .filter((acc) => acc.flowUrl);
}

// Link Flow 3 "Thời trang nữ": tài khoản 1 dùng FLOW_TOOL_3_URL, tài khoản N dùng FLOW_TOOL_3__N.
function fashionFlowUrlFor(id) {
  const key = String(id) === '1' ? 'FLOW_TOOL_3_URL' : `FLOW_TOOL_3__${id}`;
  return (process.env[key] || '').trim() || null;
}

function listFashionAccounts() {
  return listGoogleAccounts()
    .map((acc) => ({ ...acc, flowUrl: fashionFlowUrlFor(acc.id) }))
    .filter((acc) => acc.flowUrl);
}

// Link Flow 4 "Thời trang 1 người" (video nhảy 1 người mẫu): tài khoản 1 dùng FLOW_TOOL_4_URL, tài khoản N dùng FLOW_TOOL_4__N.
function soloFlowUrlFor(id) {
  const key = String(id) === '1' ? 'FLOW_TOOL_4_URL' : `FLOW_TOOL_4__${id}`;
  return (process.env[key] || '').trim() || null;
}

function listSoloAccounts() {
  return listGoogleAccounts()
    .map((acc) => ({ ...acc, flowUrl: soloFlowUrlFor(acc.id) }))
    .filter((acc) => acc.flowUrl);
}

// Link Flow 5 "Giày và Áo quần" (người mẫu ngắm giày / khoe đồ 6s hoặc 10s): tài khoản 1 dùng FLOW_TOOL_5_URL, tài khoản N dùng FLOW_TOOL_5__N.
function shoeFlowUrlFor(id) {
  const key = String(id) === '1' ? 'FLOW_TOOL_5_URL' : `FLOW_TOOL_5__${id}`;
  return (process.env[key] || '').trim() || null;
}

function listShoeAccounts() {
  return listGoogleAccounts()
    .map((acc) => ({ ...acc, flowUrl: shoeFlowUrlFor(acc.id) }))
    .filter((acc) => acc.flowUrl);
}

// Bước tạo video Giày và Áo quần (trang project Flow, tạo từ ảnh khung đầu): tài khoản 1 dùng FLOW_VIDEO_URL,
// tài khoản N dùng FLOW_VIDEO__N. Giá trị là link project (hoặc link tool trong project đó).
function videoFlowUrlFor(id) {
  const key = String(id) === '1' ? 'FLOW_VIDEO_URL' : `FLOW_VIDEO__${id}`;
  return (process.env[key] || '').trim() || null;
}

// Có khai báo FLOW_VIDEO riêng là chủ ý dùng tài khoản đó để tạo video -> hiện cả khi nằm trong HIDDEN_GOOGLE_ACCOUNT_IDS
function listVideoAccounts() {
  return listGoogleAccounts({ includeHidden: true })
    .map((acc) => ({ ...acc, flowUrl: videoFlowUrlFor(acc.id) }))
    .filter((acc) => acc.flowUrl);
}

module.exports = {
  videoFlowUrlFor, listVideoAccounts,
  listGoogleAccounts, getGoogleAccount, profileDir, flowUrlFor, mevabeFlowUrlFor, listMevabeAccounts,
  fashionFlowUrlFor, listFashionAccounts, soloFlowUrlFor, listSoloAccounts, shoeFlowUrlFor, listShoeAccounts,
  DEFAULT_FLOW_TOOL_URL, ACCOUNT_EXPIRY_DAYS
};
