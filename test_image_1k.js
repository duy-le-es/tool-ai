// Test riêng bước tải ảnh 1K (Download -> 1K Original size) từ trang project Flow 5 "Giày và Áo quần".
// Không bấm SẢN XUẤT, không tốn credit: chỉ mở project và tải ảnh mới nhất đang có.
//   node test_image_1k.js <số tài khoản>            (mặc định hiện Chrome để xem; HEADLESS=true để ẩn)
//   node test_image_1k.js <số tài khoản> <link>     (dùng link project/tool khác thay cho FLOW_TOOL_5)
// Hồ sơ Chrome của tài khoản phải đang không mở ở nơi khác (bot đang chạy tác vụ bằng tài khoản đó).
const { chromium } = require('playwright');
const path = require('path');
require('dotenv').config();

const { getGoogleAccount, shoeFlowUrlFor } = require('./accounts');
const { helpers: h } = require('./automation');

async function main() {
  const [id, linkArg] = process.argv.slice(2);
  const account = id && getGoogleAccount(id);
  const flowUrl = linkArg || (id && shoeFlowUrlFor(id));
  if (!account || !flowUrl) {
    console.log('Cách dùng: node test_image_1k.js <số tài khoản> [link project Flow]');
    console.log('(tài khoản cần có FLOW_TOOL_5_URL / FLOW_TOOL_5__N trong .env nếu không truyền link)');
    process.exit(1);
  }
  console.log(`👤 Tài khoản ${id}: ${account.dir}\n🌐 ${flowUrl}`);

  const context = await chromium.launchPersistentContext(account.dir, {
    headless: process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    viewport: { width: 1440, height: 900 }
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    const outDir = path.join(__dirname, 'results', `test_image_1k_${Date.now()}`);
    const file = await h.downloadNewestImage1K(page, outDir, { flowUrl, screenshotsDir: path.join(__dirname, 'screenshots') });
    console.log(`\n✅ ĐÃ TẢI: ${file}`);
    try {
      const { execFileSync } = require('child_process');
      console.log(execFileSync('file', [file]).toString().trim());
    } catch (_) {}
  } catch (error) {
    console.log(`\n❌ LỖI: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await context.close().catch(() => {});
  }
}

main();
