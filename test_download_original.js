const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
require('dotenv').config();

const { profileDir, flowUrlFor } = require('./accounts');
const { downloadOriginalVideoFromTab } = require('./automation');

const execFileP = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
});

async function runTest() {
  const accountId = process.argv[2] || '1';
  const userDataDir = profileDir(accountId);
  const flowUrl = flowUrlFor(accountId);
  const headless = process.env.HEADLESS !== 'false';

  console.log('==================================================');
  console.log('🧪 TEST TẢI VIDEO GỐC (ORIGINAL SIZE) TỪ TAB VIDEOS');
  console.log(`👤 Tài khoản: ${accountId} (${userDataDir})`);
  console.log(`🌐 Flow URL: ${flowUrl}`);
  console.log(`🖥️ Chế độ headless: ${headless}`);
  console.log('==================================================');

  const screenshotsDir = path.join(__dirname, 'screenshots');
  const outDir = path.join(__dirname, 'results', `test_${Date.now()}`);
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled'
    ],
    viewport: { width: 1440, height: 900 }
  });

  try {
    const page = context.pages()[0] || await context.newPage();
    console.log(`🌐 Đang mở: ${flowUrl}`);
    await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(3000);

    const res = await downloadOriginalVideoFromTab(page, outDir, {
      onProgress: (msg) => console.log(`[PROGRESS] ${msg}`),
      screenshotsDir,
      flowUrl,
      prefer1080p: true
    });
    const videoPath = res?.path || res;

    console.log('\n==================================================');
    console.log('🎉 KẾT QUẢ TEST: THÀNH CÔNG!');
    console.log(`📁 File tải về: ${videoPath}`);
    const stat = fs.statSync(videoPath);
    console.log(`⚖️ Dung lượng: ${(stat.size / 1024 / 1024).toFixed(2)} MB`);

    try {
      const probe = JSON.parse(await execFileP('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', videoPath]));
      const vStream = (probe.streams || []).find((s) => s.codec_type === 'video');
      console.log(`🎞️ Độ phân giải: ${vStream?.width}x${vStream?.height}`);
      console.log(`⏱️ Thời lượng: ${Number(probe.format?.duration || 0).toFixed(1)} giây`);
      console.log(`📼 Codec: ${vStream?.codec_name}`);
    } catch (probeErr) {
      console.log('⚠️ Không chạy được ffprobe:', probeErr.message);
    }
    console.log('==================================================');

  } catch (err) {
    console.error('\n❌ KẾT QUẢ TEST: THẤT BẠI!');
    console.error('Lỗi:', err.message);
  } finally {
    await context.close().catch(() => {});
  }
}

runTest();
