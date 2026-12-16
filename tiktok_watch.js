const { launchTikTok, isTikTokLoggedIn } = require('./tiktok_browser');
const { killPreviousInstances } = require('./kill_previous');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Mặc định lướt trang "Dành cho bạn". Dùng thẳng /foryou vì TikTok có thể tự chuyển trang gốc "/" sang /explore. Muốn lướt trang khác (vd /following) thì đặt TIKTOK_FEED_URL trong .env
const TIKTOK_FEED_URL = process.env.TIKTOK_FEED_URL || 'https://www.tiktok.com/foryou';
const TIKTOK_URL_PREFIX = 'https://www.tiktok.com';

// Cấu hình thời gian xem & tương tác
const CONFIG = {
  // Chế độ chạy ngầm (true = ẩn cửa sổ Chrome, chỉ xem log terminal; false = hiện cửa sổ)
  headless: process.env.TIKTOK_WATCH_HEADLESS !== undefined
    ? (process.env.TIKTOK_WATCH_HEADLESS === 'true')
    : (process.env.HEADLESS !== 'false'), // Mặc định true theo HEADLESS=true trong .env
  // Giới hạn số video xem (0 = không giới hạn, xem liên tục đến khi tắt)
  maxVideos: Number(process.env.TIKTOK_WATCH_MAX) || 0,
  // Cứ sau N video thì đóng Chrome và mở lại để giải phóng RAM (0 = không bao giờ).
  // Tab TikTok lướt vô hạn giữ lại DOM/bộ nhớ của mọi video đã xem nên RAM tăng dần.
  recycleEvery: process.env.TIKTOK_WATCH_RECYCLE_EVERY !== undefined
    ? Number(process.env.TIKTOK_WATCH_RECYCLE_EVERY) || 0
    : 30,
  // Chỉ xem video có thời lượng <= N giây; video dài hơn thì lướt qua (0 = xem tất cả)
  maxVideoDuration: process.env.TIKTOK_WATCH_MAX_DURATION !== undefined
    ? Number(process.env.TIKTOK_WATCH_MAX_DURATION) || 0
    : 30,
  // Thời gian xem tối thiểu mỗi video (giây)
  minWatchSeconds: 3,
  // Thời gian xem tối đa mỗi video (giây) - tránh kẹt ở video dài/livestream
  maxWatchSeconds: 90,
  // Tự động bật âm thanh nếu video đang bị tắt tiếng
  autoUnmute: true,
  // Tự động thả tim khi video gần hết
  autoLike: true,
  // Tự động mở menu Share và bấm "Sao chép liên kết" khi video gần hết
  autoCopyLink: true,
  // Tự động bình luận: cứ 5-6 video bình luận 1 lần, nội dung chép ngẫu nhiên 1 trong 3 bình luận đầu của chính video đó.
  autoComment: process.env.TIKTOK_WATCH_COMMENT !== 'false',
  commentEveryMin: Number(process.env.TIKTOK_WATCH_COMMENT_EVERY_MIN ?? 5),
  commentEveryMax: Number(process.env.TIKTOK_WATCH_COMMENT_EVERY_MAX ?? 6),
  commentMaxPerDay: Number(process.env.TIKTOK_WATCH_COMMENT_MAX_PER_DAY ?? 60),
  // Trần theo giờ để bình luận rải đều cả ngày, không dồn hết vào vài giờ đầu
  commentMaxPerHour: Number(process.env.TIKTOK_WATCH_COMMENT_MAX_PER_HOUR ?? 5),
  // Khung giờ được bình luận theo giờ máy: từ commentHourStart:00 đến trước commentHourEnd:00 (8 -> 23 = 8h00–22h59)
  commentHourStart: Number(process.env.TIKTOK_WATCH_COMMENT_HOUR_START ?? 8),
  commentHourEnd: Number(process.env.TIKTOK_WATCH_COMMENT_HOUR_END ?? 23),
  // Tỷ lệ thời lượng video để bắt đầu tương tác (0.75 = 75% video, còn khoảng 25% là hết)
  interactionThresholdRatio: 0.75,
  // Hoặc số giây còn lại tối đa để kích hoạt (3s trước khi hết)
  interactionRemainingSeconds: 3.5,
};

// Đợi ngẫu nhiên trong khoảng [minMs, maxMs] để giống người thật
function randomDelay(minMs, maxMs) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Tắt các popup quảng cáo / đăng nhập / thông báo nếu có
async function dismissPopups(page) {
  try {
    const closeBtns = page.locator('[data-e2e="modal-close-icon"], [aria-label="Close"], button:has-text("Không phải bây giờ"), button:has-text("Để sau"), button:has-text("Bỏ qua")');
    const count = await closeBtns.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const btn = closeBtns.nth(i);
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(500);
      }
    }
  } catch (_) {}
}

// Bật âm thanh nếu video bị mute
async function ensureUnmuted(page) {
  if (!CONFIG.autoUnmute) return;
  try {
    await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('video'));
      for (const v of videos) {
        if (v.muted) v.muted = false;
      }
    });
  } catch (_) {}
}

/**
 * Thả tim video đang xem (nếu chưa được thả tim)
 */
async function likeActiveVideo(page) {
  if (!CONFIG.autoLike) return false;

  try {
    const result = await page.evaluate(() => {
      // 1. Tìm video đang ở giữa khung nhìn
      const videos = Array.from(document.querySelectorAll('video'));
      let activeVideo = null;
      for (const v of videos) {
        const rect = v.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) {
          activeVideo = v;
          break;
        }
      }
      if (!activeVideo && videos.length > 0) activeVideo = videos[0];
      if (!activeVideo) return { success: false, reason: 'no_video' };

      const vRect = activeVideo.getBoundingClientRect();
      const vMidY = vRect.top + vRect.height / 2;

      // 2. Tìm tất cả nút Tim (Like button) trên trang
      const likeSelectors = [
        '[data-e2e="like-icon"]',
        '[data-e2e="feed-like-icon"]',
        '[data-e2e="browse-like-icon"]',
        'button[aria-label*="Like" i]',
        'button[aria-label*="Thích" i]'
      ];

      const candidates = [];
      for (const sel of likeSelectors) {
        document.querySelectorAll(sel).forEach((el) => {
          const btn = el.closest('button') || el;
          if (!candidates.includes(btn)) candidates.push(btn);
        });
      }

      // Chọn nút like có vị trí trục Y gần nhất với video đang phát
      let bestBtn = null;
      let minDiff = Infinity;
      for (const btn of candidates) {
        const bRect = btn.getBoundingClientRect();
        if (bRect.height === 0 || bRect.width === 0) continue;
        if (bRect.bottom < 0 || bRect.top > window.innerHeight) continue;
        const diff = Math.abs((bRect.top + bRect.height / 2) - vMidY);
        if (diff < minDiff) {
          minDiff = diff;
          bestBtn = btn;
        }
      }

      if (!bestBtn) {
        // Fallback: double click vào giữa video để thả tim
        const evt = new MouseEvent('dblclick', { bubbles: true, cancelable: true });
        activeVideo.dispatchEvent(evt);
        return { success: true, method: 'double_click' };
      }

      // Kiểm tra xem đã thả tim chưa (tránh ấn lại thành hủy tim)
      const isAlreadyLiked = () => {
        if (bestBtn.getAttribute('aria-pressed') === 'true') return true;
        const svg = bestBtn.querySelector('svg');
        if (svg) {
          const fill = svg.getAttribute('fill') || '';
          const style = window.getComputedStyle(svg);
          const color = style.color || style.fill || '';
          // Màu đỏ của TikTok: #fe2c55 / rgb(254, 44, 85)
          if (fill.includes('fe2c55') || color.includes('254, 44, 85')) return true;
        }
        if (bestBtn.className && (bestBtn.className.includes('active') || bestBtn.className.includes('liked'))) return true;
        return false;
      };

      if (isAlreadyLiked()) {
        return { success: true, alreadyLiked: true };
      }

      bestBtn.click();
      return { success: true, method: 'click_button' };
    });

    if (result.success) {
      if (result.alreadyLiked) {
        console.log('\n   ❤️ Video này đã được thả tim từ trước.');
      } else {
        console.log('\n   ❤️ Đã bấm THẢ TIM (Like) cho video thành công!');
      }
      return true;
    }
  } catch (err) {
    console.log(`\n   ⚠️ Lỗi thả tim: ${err.message}`);
  }
  return false;
}

/**
 * Mở nút Share và bấm nút "Sao chép liên kết" (Copy link)
 */
async function shareAndCopyLink(page) {
  if (!CONFIG.autoCopyLink) return false;

  try {
    // 1. Tìm và click nút Share của video đang phát
    const shareClicked = await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('video'));
      let activeVideo = null;
      for (const v of videos) {
        const rect = v.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) {
          activeVideo = v;
          break;
        }
      }
      if (!activeVideo && videos.length > 0) activeVideo = videos[0];
      if (!activeVideo) return false;

      const vMidY = activeVideo.getBoundingClientRect().top + activeVideo.getBoundingClientRect().height / 2;

      const shareSelectors = [
        '[data-e2e="share-icon"]',
        '[data-e2e="feed-share-icon"]',
        '[data-e2e="browse-share-icon"]',
        '[data-e2e*="share" i]',
        '[data-e2e="video-share-container"] button',
        'button[aria-label*="Share" i]',
        'button[aria-label*="Chia sẻ" i]',
        'button[title*="Share" i]',
        'button[title*="Chia sẻ" i]'
      ];

      const candidates = [];
      for (const sel of shareSelectors) {
        document.querySelectorAll(sel).forEach((el) => {
          const btn = el.closest('button') || el;
          if (!candidates.includes(btn)) candidates.push(btn);
        });
      }

      // Quét thêm các button lân cận trong cột action bar gần video
      const allButtons = Array.from(document.querySelectorAll('button'));
      const nearButtons = allButtons.filter((b) => {
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > window.innerHeight) return false;
        return Math.abs((r.top + r.height / 2) - vMidY) < 400;
      });
      for (const b of nearButtons) {
        const text = (b.innerText || '').toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const e2e = (b.getAttribute('data-e2e') || '').toLowerCase();
        if (text.includes('chia sẻ') || text.includes('share') ||
            aria.includes('chia sẻ') || aria.includes('share') ||
            e2e.includes('share')) {
          if (!candidates.includes(b)) candidates.push(b);
        }
      }

      let bestBtn = null;
      let minDiff = Infinity;
      for (const btn of candidates) {
        const bRect = btn.getBoundingClientRect();
        if (bRect.height === 0 || bRect.width === 0) continue;
        if (bRect.bottom < 0 || bRect.top > window.innerHeight) continue;
        const diff = Math.abs((bRect.top + bRect.height / 2) - vMidY);
        if (diff < minDiff) {
          minDiff = diff;
          bestBtn = btn;
        }
      }

      if (bestBtn) {
        // Hover hoặc click để kích hoạt menu Share
        bestBtn.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        bestBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        bestBtn.click();
        return true;
      }
      return false;
    });

    if (!shareClicked) {
      console.log('\n   ⚠️ Không tìm thấy nút Share gần video.');
      // Chụp ảnh lại màn hình để bạn kiểm tra nguyên nhân
      const screenshotsDir = path.join(__dirname, 'screenshots');
      if (!fs.existsSync(screenshotsDir)) fs.mkdirSync(screenshotsDir, { recursive: true });
      const shotPath = path.join(screenshotsDir, `tiktok_no_share_${Date.now()}.png`);
      await page.screenshot({ path: shotPath }).catch(() => {});
      console.log(`   📸 Đã chụp màn hình lưu tại: ${shotPath}`);

      // In thông tin các nút đang có gần video để chẩn đoán
      const debugButtons = await page.evaluate(() => {
        const v = document.querySelector('video');
        const vMidY = v ? (v.getBoundingClientRect().top + v.getBoundingClientRect().height / 2) : (window.innerHeight / 2);
        return Array.from(document.querySelectorAll('button'))
          .map((b) => {
            const r = b.getBoundingClientRect();
            return {
              text: (b.innerText || '').trim().slice(0, 25),
              aria: b.getAttribute('aria-label') || '',
              dataE2e: b.getAttribute('data-e2e') || '',
              yDiff: Math.round(Math.abs((r.top + r.height / 2) - vMidY)),
              visible: r.width > 0 && r.height > 0
            };
          })
          .filter((b) => b.visible && b.yDiff < 450)
          .slice(0, 8);
      }).catch(() => []);
      if (debugButtons.length > 0) {
        console.log('   🔍 Các nút gần video:', JSON.stringify(debugButtons));
      }
      return false;
    }

    console.log('\n   📤 Đã mở hộp thoại "Chia sẻ đến", đang tìm nút "Copy"...');

    // Cài hook bắt link trực tiếp khi TikTok thực hiện sao chép
    await page.evaluate(() => {
      window.__capturedTikTokLink = '';
      if (!window.__tiktokClipboardHooked) {
        window.__tiktokClipboardHooked = true;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
          navigator.clipboard.writeText = async (text) => {
            if (text) window.__capturedTikTokLink = text;
            return origWrite(text).catch(() => {});
          };
        }
        if (document.execCommand) {
          const origExec = document.execCommand.bind(document);
          document.execCommand = function(cmd, ...args) {
            if (cmd === 'copy') {
              const sel = window.getSelection()?.toString();
              if (sel && sel.includes('tiktok.com')) window.__capturedTikTokLink = sel;
              const el = document.activeElement;
              if (el && (el.value || el.innerText)) {
                const val = el.value || el.innerText;
                if (val && val.includes('tiktok.com')) window.__capturedTikTokLink = val;
              }
            }
            return origExec(cmd, ...args);
          };
        }
        document.addEventListener('copy', (e) => {
          try {
            if (e.clipboardData && e.clipboardData.setData) {
              const origSet = e.clipboardData.setData.bind(e.clipboardData);
              e.clipboardData.setData = function(type, val) {
                if (val && typeof val === 'string' && val.includes('tiktok.com')) {
                  window.__capturedTikTokLink = val;
                }
                return origSet(type, val);
              };
            }
            const data = window.getSelection()?.toString();
            if (data && data.includes('tiktok.com')) window.__capturedTikTokLink = data;
          } catch (_) {}
        }, true);
      }
    });
    await page.waitForTimeout(700);

    // 2. Tìm và click nút "Copy" / "Sao chép liên kết"
    const copyResult = await page.evaluate(() => {
      // Tìm các phần tử chứa chữ "Copy" hoặc "Sao chép liên kết"
      const allElements = Array.from(document.querySelectorAll('button, div, span, li, a, [role="button"], [role="menuitem"], p'));
      const copyBtn = allElements.find((el) => {
        const text = (el.innerText || el.textContent || '').trim();
        const aria = el.getAttribute('aria-label') || '';
        const title = el.getAttribute('title') || '';
        const isMatch = (text.length <= 40 && /(Copy|Sao chép liên kết|Sao chép|Copy link)/i.test(text)) ||
                        /(Copy|Sao chép liên kết|Copy link)/i.test(aria) ||
                        /(Copy|Sao chép liên kết|Copy link)/i.test(title);
        if (!isMatch) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });

      if (copyBtn) {
        // Bấm vào nút hoặc khối bao ngoài của icon Copy
        const clickTarget = copyBtn.closest('button, [role="button"], div[class*="item"], div[class*="action"]') || copyBtn;
        clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        clickTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        clickTarget.click();
        return { success: true, text: copyBtn.innerText || 'Copy' };
      }

      // Fallback: tìm theo thuộc tính data-e2e
      const byDataE2e = document.querySelector('[data-e2e="share-copy-link"], [data-e2e*="copy" i]');
      if (byDataE2e) {
        byDataE2e.click();
        return { success: true, text: 'data-e2e' };
      }

      return { success: false };
    });

    let copyButtonFound = copyResult.success;
    if (copyResult.success) {
      console.log(`   🔗 Đã bấm "${copyResult.text || 'Copy'}" thành công!`);
    } else {
      console.log('   ℹ️ Đang thử bộ chọn Playwright cho nút "Copy"...');
      const copyLocator = page.locator('button, [role="button"], div, span')
        .filter({ hasText: /^(Copy|Sao chép liên kết|Sao chép|Copy link)$/i })
        .last();
      if (await copyLocator.isVisible().catch(() => false)) {
        await copyLocator.click({ force: true }).catch(() => {});
        copyButtonFound = true;
        console.log('   🔗 Đã bấm nút "Copy" qua Playwright!');
      } else {
        console.log('   ❌ Không tìm thấy nút "Copy" / "Sao chép liên kết".');
      }
    }

    // Không đoán một mục bất kỳ trong menu là Copy. Video không có nút Copy
    // phải được xử lý bằng cách khởi động lại toàn bộ script.
    if (!copyButtonFound) {
      const screenshotsDir = path.join(__dirname, 'screenshots');
      if (!fs.existsSync(screenshotsDir)) fs.mkdirSync(screenshotsDir, { recursive: true });
      const shotPath = path.join(screenshotsDir, `tiktok_no_copy_button_${Date.now()}.png`);
      await page.screenshot({ path: shotPath }).catch(() => {});
      console.log(`   📸 Đã chụp màn hình lưu tại: ${shotPath}`);
      return false;
    }

    // 3. Đọc link vừa copy và in log ra màn hình
    await page.waitForTimeout(600);

    // Cách 1: Đọc từ biến hook đã bắt được khi TikTok gọi copy/clipboard
    let copiedLink = await page.evaluate(() => window.__capturedTikTokLink || '').catch(() => '');

    // Cách 2: Đọc qua navigator.clipboard.readText.
    // KHÔNG bringToFront(): lệnh này bật cửa sổ Chrome lên trước mỗi video dù bạn đã thu nhỏ.
    // Muốn bật lại (đọc clipboard chắc hơn) thì đặt TIKTOK_WATCH_FOCUS=true.
    if (!copiedLink) {
      if (process.env.TIKTOK_WATCH_FOCUS === 'true') {
        await page.bringToFront().catch(() => {});
        await page.evaluate(() => window.focus()).catch(() => {});
      }
      copiedLink = await page.evaluate(async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (text && text.includes('tiktok.com')) return text.trim();
        } catch (_) {}
        return '';
      }).catch(() => '');
    }

    // Cách 3: Quét trong dialog hoặc input của TikTok
    if (!copiedLink) {
      copiedLink = await page.evaluate(() => {
        const dialogEls = Array.from(document.querySelectorAll('[role="dialog"] input, [role="dialog"] a, [role="dialog"] p, [role="dialog"] span'));
        for (const el of dialogEls) {
          const val = el.value || el.href || el.innerText || '';
          if (val && val.includes('tiktok.com/@') && val.includes('/video/')) return val.trim();
        }
        for (const el of dialogEls) {
          const val = el.value || el.href || el.innerText || '';
          if (val && val.includes('tiktok.com')) return val.trim();
        }
        return '';
      }).catch(() => '');
    }

    // Cách 4: Quét tìm tất cả các thẻ link chứa /video/ trên trang và chọn thẻ gần video đang xem nhất
    if (!copiedLink) {
      copiedLink = await page.evaluate(() => {
        const videos = Array.from(document.querySelectorAll('video'));
        let activeVideo = null;
        for (const v of videos) {
          const rect = v.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) {
            activeVideo = v;
            break;
          }
        }
        if (!activeVideo && videos.length > 0) activeVideo = videos[0];
        if (!activeVideo) return '';

        const vMidY = activeVideo.getBoundingClientRect().top + activeVideo.getBoundingClientRect().height / 2;

        const allLinks = Array.from(document.querySelectorAll('a[href*="/video/"]'));
        let best = '';
        let minDiff = Infinity;
        for (const a of allLinks) {
          const r = a.getBoundingClientRect();
          const diff = Math.abs((r.top + r.height / 2) - vMidY);
          if (diff < minDiff) {
            minDiff = diff;
            best = a.href;
          }
        }
        if (best) return best;

        const inputs = Array.from(document.querySelectorAll('input'));
        for (const inp of inputs) {
          if (inp.value && inp.value.includes('tiktok.com')) return inp.value;
        }

        return '';
      }).catch(() => '');
    }

    // Cách 5: Kiểm tra URL hiện tại nếu đang ở trang chi tiết video
    if (!copiedLink && page.url().includes('/video/')) {
      copiedLink = page.url();
    }

    // Đóng hộp thoại "Chia sẻ đến" để không che màn hình
    await page.waitForTimeout(400);
    const closeDialogBtn = page.locator('[role="dialog"], [class*="modal" i]')
      .locator('[aria-label*="close" i], [aria-label*="đóng" i], button:has-text("X"), svg')
      .first();
    if (await closeDialogBtn.isVisible().catch(() => false)) {
      await closeDialogBtn.click({ force: true }).catch(() => {});
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);

    if (copiedLink && copiedLink.startsWith(TIKTOK_URL_PREFIX)) {
      console.log(`   📋 [LINK ĐÃ COPY]: \x1b[32m\x1b[1m${copiedLink}\x1b[0m`);
      return true;
    } else {
      console.log(`   ❌ Link copy không hợp lệ: ${copiedLink || '(trống)'}. Link phải bắt đầu bằng ${TIKTOK_URL_PREFIX}`);
      const screenshotsDir = path.join(__dirname, 'screenshots');
      if (!fs.existsSync(screenshotsDir)) fs.mkdirSync(screenshotsDir, { recursive: true });
      const shotPath = path.join(screenshotsDir, `tiktok_no_copy_${Date.now()}.png`);
      await page.screenshot({ path: shotPath }).catch(() => {});
      console.log(`   📸 Đã chụp màn hình lưu tại: ${shotPath}`);
      return false;
    }
  } catch (err) {
    console.log(`\n   ⚠️ Lỗi copy link: ${err.message}`);
  }
  return false;
}

// ===== Tự động bình luận =====
// Cứ khoảng 5-6 video thì bình luận 1 lần. Nội dung = chép ngẫu nhiên 1 trong 3 bình luận đầu tiên (của người xem,
// không phải bình luận ghim / của tác giả) trên chính video đó, để bình luận luôn hợp với nội dung video.
// Video không có bình luận phù hợp thì bỏ qua và thử ở video kế tiếp.
const COMMENT_STATE_FILE = path.join(__dirname, 'logs', 'tiktok-comment-state.json');

function todayKey() {
  return new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD theo giờ máy
}

function readCommentState() {
  try {
    const s = JSON.parse(fs.readFileSync(COMMENT_STATE_FILE, 'utf8'));
    return s.date === todayKey() ? s : { date: todayKey(), count: 0, lastAt: s.lastAt || 0, pausedUntil: s.pausedUntil || 0, recent: s.recent || [], times: s.times || [] };
  } catch {
    return { date: todayKey(), count: 0, lastAt: 0, pausedUntil: 0, recent: [], times: [] };
  }
}

function writeCommentState(state) {
  try {
    fs.mkdirSync(path.dirname(COMMENT_STATE_FILE), { recursive: true });
    fs.writeFileSync(COMMENT_STATE_FILE, JSON.stringify(state));
  } catch (_) {}
}

// Đếm video: bình luận khi đã xem đủ N video (N ngẫu nhiên trong [every.min, every.max])
const commentCounter = { seen: 0, target: 0 };
function nextCommentTarget() {
  const { commentEveryMin: a, commentEveryMax: b } = CONFIG;
  return Math.floor(Math.random() * (Math.max(a, b) - Math.min(a, b) + 1)) + Math.min(a, b);
}

function commentDecision() {
  if (!CONFIG.autoComment) return { ok: false };
  if (!commentCounter.target) commentCounter.target = nextCommentTarget();
  commentCounter.seen++;
  if (commentCounter.seen < commentCounter.target) return { ok: false };
  const st = readCommentState();
  const hourAgo = Date.now() - 3600 * 1000;
  st.times = (st.times || []).filter((t) => t > hourAgo); // các lần bình luận trong 60 phút gần nhất
  let reason = '';
  const hour = new Date().getHours();
  const { commentHourStart: hs, commentHourEnd: he } = CONFIG;
  const inWindow = hs <= he ? hour >= hs && hour < he : hour >= hs || hour < he;
  if (!inWindow) reason = `ngoài khung giờ bình luận (${hs}h–${he}h)`;
  else if (Date.now() < (st.pausedUntil || 0)) reason = 'đang tạm dừng do TikTok giới hạn';
  else if (st.count >= CONFIG.commentMaxPerDay) reason = `đã đủ ${CONFIG.commentMaxPerDay} bình luận hôm nay`;
  else if (st.times.length >= CONFIG.commentMaxPerHour) {
    const waitMin = Math.ceil((Math.min(...st.times) + 3600 * 1000 - Date.now()) / 60000);
    reason = `đã đủ ${CONFIG.commentMaxPerHour} bình luận trong 1 giờ, chờ khoảng ${waitMin} phút`;
  }
  if (reason) {
    // Chỉ in lý do 1 lần, không lặp lại ở mọi video trong lúc chờ
    const logReason = reason.replace(/\d+ phút/, '');
    if (commentCounter.lastReason === logReason) return { ok: false };
    commentCounter.lastReason = logReason;
    return { ok: false, reason };
  }
  commentCounter.lastReason = '';
  return { ok: true, state: st };
}

function commentDone() {
  commentCounter.seen = 0;
  commentCounter.target = nextCommentTarget();
}

// TikTok hiện popup xác minh (kéo thanh trượt / ghép hình) -> bình luận sẽ không tải được
async function hasCaptcha(page) {
  return page.evaluate(() => {
    if (document.querySelector('#captcha-verify-container-main-page, [id*="captcha" i], [class*="captcha" i]')) return true;
    return /Kéo thanh trượt|ghép hình|Drag the slider|Verification timed out|Xác minh để tiếp tục/i
      .test(document.body.innerText || '');
  }).catch(() => false);
}

async function closeCommentPanel(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(400);
  await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur()).catch(() => {});
}

// Chọn ngẫu nhiên 1 trong 3 bình luận phù hợp đầu tiên để chép (lúc thì cái thứ 1, lúc thứ 2, thứ 3).
// Bỏ bình luận ghim / của tác giả, có @nhắc tên, có link, quá dài, chỉ toàn emoji, hoặc trùng câu mình vừa bình luận.
async function pickCommentToCopy(page, recent = []) {
  await page.waitForSelector('[data-e2e="comment-level-1"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(800);
  return page.evaluate((recentList) => {
    const items = Array.from(document.querySelectorAll('[data-e2e="comment-level-1"]'));
    const valid = [];
    for (const el of items) {
      if (valid.length >= 3) break;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      // Khối bao quanh 1 bình luận (để đọc nhãn "Đã ghim" / "Tác giả")
      let box = el;
      for (let i = 0; i < 4 && box.parentElement; i++) box = box.parentElement;
      const meta = box.innerText || '';
      if (/Đã ghim|Pinned|Ghim bởi|Tác giả|Creator/i.test(meta)) continue;
      if (!text || text.length < 2 || text.length > 100) continue;
      if (/@|https?:\/\/|www\.|\.com/i.test(text)) continue;
      if (!/[\p{L}\p{N}]/u.test(text)) continue; // chỉ toàn emoji / ký tự
      if (recentList.includes(text) || valid.some((v) => v.text === text)) continue;
      valid.push({ text, rank: valid.length + 1 });
    }
    if (!valid.length) return null;
    return valid[Math.floor(Math.random() * valid.length)];
  }, recent).catch(() => null);
}

/**
 * Bình luận video đang xem: mở khung bình luận -> chép 1 trong 3 bình luận đầu -> gõ lại -> bấm Đăng
 * -> kiểm tra đã hiện -> đóng khung. Lỗi thì bỏ qua (không restart), chỉ chụp màn hình để kiểm tra.
 */
async function commentActiveVideo(page) {
  const decision = commentDecision();
  if (!decision.ok) {
    if (decision.reason) console.log(`   💬 Bỏ qua bình luận: ${decision.reason}.`);
    return false;
  }
  const state = decision.state;

  const shot = async (name) => {
    const dir = path.join(__dirname, 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `tiktok_${name}_${Date.now()}.png`);
    await page.screenshot({ path: p }).catch(() => {});
    console.log(`   📸 Đã chụp màn hình lưu tại: ${p}`);
  };

  try {
    // 1. Bấm nút bình luận gần video đang phát nhất (bỏ qua video quảng cáo)
    const opened = await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('video'));
      const active = videos.find((v) => {
        const r = v.getBoundingClientRect();
        const midY = r.top + r.height / 2;
        return midY >= 0 && midY <= window.innerHeight && r.height > 100;
      }) || videos[0];
      if (!active) return { ok: false, reason: 'không thấy video' };
      const container = active.closest('article, [data-e2e="recommend-list-item-container"]');
      if (container && /Được tài trợ|Sponsored|Quảng cáo/i.test(container.innerText || '')) return { ok: false, reason: 'video quảng cáo' };
      const vMidY = active.getBoundingClientRect().top + active.getBoundingClientRect().height / 2;

      const selectors = ['[data-e2e="comment-icon"]', '[data-e2e="feed-comment-icon"]', '[data-e2e="browse-comment-icon"]',
        'button[aria-label*="comment" i]', 'button[aria-label*="bình luận" i]'];
      const candidates = [];
      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach((el) => {
          const btn = el.closest('button') || el;
          if (!candidates.includes(btn)) candidates.push(btn);
        });
      }
      let best = null;
      let minDiff = Infinity;
      for (const b of candidates) {
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom < 0 || r.top > window.innerHeight) continue;
        const diff = Math.abs((r.top + r.height / 2) - vMidY);
        if (diff < minDiff) { minDiff = diff; best = b; }
      }
      if (!best) return { ok: false, reason: 'không thấy nút bình luận' };
      best.click();
      return { ok: true };
    });
    if (!opened.ok) {
      console.log(`   💬 Bỏ qua bình luận: ${opened.reason}, thử ở video sau.`);
      return false;
    }

    // 2. Chép ngẫu nhiên 1 trong 3 bình luận phù hợp đầu tiên
    await randomDelay(1200, 2500); // giả lập đọc bình luận
    const picked = await pickCommentToCopy(page, state.recent || []);
    const text = picked?.text || '';
    if (!text && await hasCaptcha(page)) {
      console.log('   ⛔ TikTok đang bắt xác minh captcha khi mở bình luận -> tạm dừng bình luận 1 giờ.');
      console.log('      (Chạy với TIKTOK_WATCH_HEADLESS=false và tự giải captcha trên cửa sổ Chrome nếu muốn bình luận lại.)');
      writeCommentState({ ...state, pausedUntil: Date.now() + 3600 * 1000 });
      await shot('comment_captcha');
      commentDone();
      await closeCommentPanel(page);
      return false;
    }
    if (!text) {
      console.log('   💬 Video chưa có bình luận phù hợp để chép, thử ở video sau.');
      await closeCommentPanel(page);
      return false;
    }
    console.log(`   📝 Chép bình luận thứ ${picked.rank}: "${text}"`);

    // 3. Đợi ô nhập bình luận (video tắt bình luận thì không có ô này)
    const input = page.locator('[data-e2e="comment-input"] [contenteditable="true"], div[contenteditable="true"][role="textbox"], [data-e2e="comment-text"] [contenteditable="true"]').first();
    if (!(await input.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
      console.log('   💬 Không thấy ô bình luận (video có thể đã tắt bình luận), thử ở video sau.');
      await closeCommentPanel(page);
      return false;
    }
    await input.click().catch(() => {});
    await randomDelay(300, 700);

    // 4. Gõ từng ký tự như người thật rồi bấm Đăng
    for (const ch of text) {
      await page.keyboard.type(ch);
      await page.waitForTimeout(Math.floor(Math.random() * 120) + 50);
    }
    await randomDelay(600, 1400);

    // Kiểm tra chữ đã thực sự vào ô nhập chưa (ô không được focus thì phím gõ ra ngoài trang)
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    let typed = norm(await input.innerText().catch(() => ''));
    if (typed !== text) {
      console.log(`   ⚠️ Ô bình luận chưa có đúng chữ (đang có: "${typed}") -> focus lại và gõ lại.`);
      await input.focus().catch(() => {});
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await input.pressSequentially(text, { delay: 90 }).catch(() => {});
      await randomDelay(500, 900);
      typed = norm(await input.innerText().catch(() => ''));
      if (typed !== text) {
        console.log(`   💬 Không gõ được vào ô bình luận (đang có: "${typed}"), thử ở video sau.`);
        await shot('comment_type_failed');
        await closeCommentPanel(page);
        return false;
      }
    }
    console.log('   ⌨️ Đã gõ xong vào ô bình luận -> bấm Đăng.');

    // Số bình luận trùng nội dung đang có (ngoài ô nhập) trước khi đăng, để kiểm tra sau khi đăng
    const countText = (t) => page.evaluate((s) => Array.from(document.querySelectorAll('[data-e2e="comment-level-1"]'))
      .filter((el) => !el.closest('[contenteditable]') && (el.innerText || '').replace(/\s+/g, ' ').trim() === s).length, t).catch(() => 0);
    const before = await countText(text);
    const postBtn = page.locator('[data-e2e="comment-post"], div[role="button"]:has-text("Đăng"), button:has-text("Đăng"), div[role="button"]:has-text("Post"), button:has-text("Post")').first();
    if (await postBtn.isVisible().catch(() => false)) {
      await postBtn.click().catch(() => {});
      console.log('   👆 Đã bấm nút Đăng.');
    } else {
      await page.keyboard.press('Enter').catch(() => {});
      console.log('   👆 Không thấy nút Đăng -> nhấn Enter.');
    }

    // Bắt thông báo TikTok hiện ngay sau khi đăng (toast lỗi thường biến mất sau vài giây)
    await page.waitForTimeout(1200);
    const toast = await page.evaluate(() => {
      const els = document.querySelectorAll('[role="alert"], [class*="toast" i], [class*="Toast"], [class*="notice" i]');
      return Array.from(els).map((e) => (e.innerText || '').trim()).filter(Boolean).join(' | ').slice(0, 200);
    }).catch(() => '');
    if (toast) console.log(`   🔔 TikTok báo: "${toast}"`);
    const leftover = norm(await input.innerText().catch(() => ''));
    if (leftover) console.log(`   ⚠️ Ô bình luận vẫn còn chữ sau khi đăng: "${leftover}"`);
    if (toast || leftover) await shot('comment_after_post');

    // 5. Kiểm tra: số bình luận có nội dung này phải tăng lên so với trước khi đăng
    let posted = false;
    for (let i = 0; i < 7 && !posted; i++) {
      await page.waitForTimeout(1000);
      posted = (await countText(text)) > before;
    }
    const limited = await page.evaluate(() => /quá nhanh|too fast|thử lại sau|try again later|bị hạn chế|restricted/i
      .test(document.body.innerText || '')).catch(() => false);

    if (limited) {
      console.log('   ⛔ TikTok báo bình luận quá nhanh / bị hạn chế -> tạm dừng bình luận 6 giờ.');
      writeCommentState({ ...state, pausedUntil: Date.now() + 6 * 3600 * 1000 });
      await shot('comment_limited');
      commentDone();
    } else if (posted) {
      const recent = [text, ...(state.recent || [])].slice(0, 20);
      const times = [...(state.times || []), Date.now()];
      writeCommentState({ ...state, count: state.count + 1, lastAt: Date.now(), recent, times });
      console.log(`   💬 Đã BÌNH LUẬN: "${text}" (${state.count + 1}/${CONFIG.commentMaxPerDay} hôm nay, ${times.length}/${CONFIG.commentMaxPerHour} trong 1 giờ)`);
      commentDone();
    } else {
      console.log(`   ⚠️ Đã gửi bình luận "${text}" nhưng chưa thấy hiện trong danh sách.`);
      // Có thể đã đăng được -> vẫn tính vào trần theo giờ cho an toàn
      writeCommentState({ ...state, lastAt: Date.now(), recent: [text, ...(state.recent || [])].slice(0, 20), times: [...(state.times || []), Date.now()] });
      await shot('comment_unverified');
      commentDone(); // không gửi lại ngay để tránh bình luận trùng
    }

    await randomDelay(800, 1500);
    await closeCommentPanel(page);
    return posted;
  } catch (err) {
    console.log(`\n   ⚠️ Lỗi bình luận: ${err.message}`);
    await closeCommentPanel(page);
    return false;
  }
}

/**
 * Tìm video đang hiển thị ở giữa màn hình và theo dõi tiến trình phát
 */
async function watchCurrentVideo(page, videoIndex) {
  console.log(`\n▶️ [Video #${videoIndex}] Đang tìm video trên màn hình...`);

  // Đợi trang tải video
  await page.waitForSelector('video', { timeout: 15000 }).catch(() => {});
  await dismissPopups(page);
  await ensureUnmuted(page);

  // Đọc thông tin video hiện tại
  let videoInfo = await page.evaluate(() => {
    const videos = Array.from(document.querySelectorAll('video'));
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      // Nằm trong khung nhìn của màn hình
      if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) {
        return {
          duration: v.duration || 0,
          currentTime: v.currentTime || 0,
          paused: v.paused,
          src: v.currentSrc || v.src || '',
          loop: v.loop
        };
      }
    }
    // Fallback: lấy video đầu tiên nếu có
    if (videos.length > 0) {
      const v = videos[0];
      return {
        duration: v.duration || 0,
        currentTime: v.currentTime || 0,
        paused: v.paused,
        src: v.currentSrc || v.src || '',
        loop: v.loop
      };
    }
    return null;
  });

  if (!videoInfo) {
    console.log('⚠️ Chưa thấy thẻ video nào trong khung nhìn, đợi 3s...');
    await page.waitForTimeout(3000);
    return;
  }

  // Metadata có thể chưa tải xong (duration = 0/NaN) -> đợi tối đa ~4s để biết thời lượng
  for (let i = 0; i < 8 && !(Number.isFinite(videoInfo.duration) && videoInfo.duration > 0); i++) {
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => {
      for (const v of document.querySelectorAll('video')) {
        const rect = v.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) return v.duration || 0;
      }
      return 0;
    }).catch(() => 0);
    videoInfo.duration = d;
  }

  // Video dài hơn giới hạn -> lướt qua, không xem / không tương tác
  // (Infinity = livestream cũng bị lướt qua; NaN/0 = không đọc được thời lượng thì vẫn xem)
  if (CONFIG.maxVideoDuration > 0 && videoInfo.duration > CONFIG.maxVideoDuration) {
    console.log(`⏭️ Video dài ${Math.round(videoInfo.duration)}s (> ${CONFIG.maxVideoDuration}s) -> Lướt qua`);
    await randomDelay(800, 1800);
    return { success: true, skipped: true, restartRequired: false };
  }

  // Nếu video đang pause thì click để phát
  if (videoInfo.paused) {
    console.log('⏸️ Video đang tạm dừng -> Bấm phát...');
    await page.keyboard.press('Space').catch(() => {});
    await page.waitForTimeout(800);
  }

  const duration = videoInfo.duration;
  const isFiniteDuration = Number.isFinite(duration) && duration > 0;

  // Xác định thời gian cần xem
  let targetWatchTime;
  if (isFiniteDuration) {
    targetWatchTime = Math.min(duration, CONFIG.maxWatchSeconds);
    console.log(`⏱️ Thời lượng video: ${Math.round(duration)}s (Mục tiêu xem: ${Math.round(targetWatchTime)}s)`);
  } else {
    targetWatchTime = 15;
    console.log(`⏱️ Video không có thời lượng cố định (hoặc Live) -> Xem ${targetWatchTime}s`);
  }

  // Vòng lặp theo dõi tiến độ phát
  const startTime = Date.now();
  let prevCurrentTime = -1;
  let hasLooped = false;
  let hasInteracted = false; // Đã thả tim và copy link chưa

  while (true) {
    await page.waitForTimeout(1000);

    const status = await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('video'));
      for (const v of videos) {
        const rect = v.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (midY >= 0 && midY <= window.innerHeight && rect.height > 100) {
          return {
            currentTime: v.currentTime || 0,
            duration: v.duration || 0,
            ended: v.ended,
            paused: v.paused
          };
        }
      }
      return null;
    });

    const elapsedSeconds = (Date.now() - startTime) / 1000;

    if (!status) {
      if (elapsedSeconds >= targetWatchTime) break;
      continue;
    }

    // Nếu video bị lặp (loop reset về đầu: trước đó > 2s mà giờ < 1s)
    if (prevCurrentTime > 2 && status.currentTime < 1) {
      hasLooped = true;
    }
    prevCurrentTime = status.currentTime;

    // Hiển thị tiến trình trên 1 dòng
    process.stdout.write(`   ⏳ Đang xem: ${Math.floor(elapsedSeconds)}s / ${Math.round(targetWatchTime)}s (Tiến độ video: ${Math.floor(status.currentTime)}s)\r`);

    // =========================================================================
    // ĐIỀU KIỆN: KHI VIDEO GẦN HẾT -> THẢ TIM VÀ COPY LINK
    // =========================================================================
    const currentProg = isFiniteDuration ? (status.currentTime / duration) : (elapsedSeconds / targetWatchTime);
    const remainingSec = isFiniteDuration ? (duration - status.currentTime) : (targetWatchTime - elapsedSeconds);

    const isNearEnd = (currentProg >= CONFIG.interactionThresholdRatio) || (remainingSec <= CONFIG.interactionRemainingSeconds);

    if (!hasInteracted && isNearEnd && elapsedSeconds >= CONFIG.minWatchSeconds) {
      hasInteracted = true;
      console.log(`\n🎯 Video đã phát gần hết (${Math.round(currentProg * 100)}%) -> Thực hiện tương tác:`);
      
      // 1. Thả tim
      await likeActiveVideo(page);
      await randomDelay(600, 1000);

      // 2. Mở Share và bấm Copy link
      const copySuccess = await shareAndCopyLink(page);
      if (!copySuccess && CONFIG.autoCopyLink) {
        return { success: false, restartRequired: true };
      }
      await randomDelay(500, 800);

      // 3. Bình luận (theo xác suất / giãn cách / trần mỗi ngày)
      await commentActiveVideo(page);
    }

    // Điều kiện kết thúc video:
    // 1. Thuộc tính ended = true
    // 2. Video phát gần hết (còn < 0.6s)
    // 3. Video đã tự lặp lại (loop về 0)
    // 4. Đã xem đủ thời gian mục tiêu hoặc chạm ngưỡng tối đa
    if (status.ended) {
      console.log(`\n✅ Video đã kết thúc!`);
      break;
    }
    if (isFiniteDuration && status.currentTime >= duration - 0.6) {
      console.log(`\n✅ Đã xem hết video (${Math.round(duration)}s)!`);
      break;
    }
    if (hasLooped && elapsedSeconds >= CONFIG.minWatchSeconds) {
      console.log(`\n✅ Video đã phát hết 1 lượt (bắt đầu loop lại)!`);
      break;
    }
    if (elapsedSeconds >= targetWatchTime) {
      console.log(`\n⏰ Đã xem đủ thời gian mục tiêu (${Math.round(targetWatchTime)}s)!`);
      break;
    }
  }

  // Đảm bảo nếu vì lý do gì video kết thúc quá nhanh mà chưa kịp tương tác thì tương tác ngay
  if (!hasInteracted) {
    hasInteracted = true;
    console.log(`\n🎯 Video kết thúc -> Bổ sung tương tác:`);
    await likeActiveVideo(page);
    await randomDelay(500, 800);
    const copySuccess = await shareAndCopyLink(page);
    if (!copySuccess && CONFIG.autoCopyLink) {
      return { success: false, restartRequired: true };
    }
    await randomDelay(500, 800);
    await commentActiveVideo(page);
  }

  // Nghỉ tự nhiên ngẫu nhiên 0.8s - 2s trước khi lướt tiếp
  const delayMs = Math.floor(Math.random() * 1200) + 800;
  console.log(`😴 Dừng lại ${Math.round(delayMs / 100) / 10}s rồi lướt tiếp...`);
  await page.waitForTimeout(delayMs);
  return { success: true, restartRequired: false };
}

/**
 * Cuộn xuống video tiếp theo
 */
async function scrollToNextVideo(page) {
  console.log('⬇️ Đang lướt xuống video tiếp theo...');

  // Cách 1: Phím mũi tên xuống (phím tắt chuẩn nhất của TikTok trên máy tính)
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(1000);

  // Cách 2: Kiểm tra nếu vẫn chưa chuyển video thì cuộn chuột
  await page.evaluate(() => {
    window.scrollBy({ top: window.innerHeight * 0.8, behavior: 'smooth' });
  }).catch(() => {});

  await page.waitForTimeout(1500);
}

async function main() {
  // Chỉ để 1 bản tiktok_watch chạy: dừng các bản cũ (kể cả bản chạy ngầm) và Chrome của hồ sơ TikTok
  killPreviousInstances({ script: 'tiktok_watch.js', profilePattern: /^user_data_tiktok$/, label: 'tiktok_watch' });

  console.log('====================================================');
  console.log('🚀 TỰ ĐỘNG XEM, THẢ TIM, COPY LINK, BÌNH LUẬN & LƯỚT TIKTOK');
  console.log('====================================================');

  console.log(`🌐 Khởi chạy trình duyệt (${CONFIG.headless ? 'Ẩn cửa sổ / Chạy ngầm' : 'Hiện cửa sổ'})...`);
  if (CONFIG.headless) {
    console.log('💡 Đang chạy ở chế độ ẩn cửa sổ: Tiến trình sẽ in trực tiếp tại đây. Bấm Ctrl + C để dừng.');
  }

  // Dừng hẳn khi bấm Ctrl + C. Restart tự động chạy lại trong cùng tiến trình này
  // (không spawn tiến trình mới) nên Ctrl + C luôn dừng được script.
  let context = null;
  let stopping = false;
  const cleanup = async () => {
    if (stopping) return;
    stopping = true;
    console.log('\n👋 Đang đóng trình duyệt chạy ngầm và dừng chương trình...');
    if (context) await context.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  let count = 0;
  // Mặc định luôn thu nhỏ cửa sổ Chrome khi mở (kể cả mỗi lần bot tự mở lại), để không che màn hình.
  // TIKTOK_WATCH_MINIMIZED=false: mở cửa sổ bình thường, chỉ thu nhỏ lại nếu lần trước bạn đã thu nhỏ.
  const ALWAYS_MINIMIZED = process.env.TIKTOK_WATCH_MINIMIZED !== 'false';
  let startMinimized = ALWAYS_MINIMIZED;
  while (!stopping) {
    const session = await launchTikTok({ headless: CONFIG.headless, keepActive: !CONFIG.headless });
    context = session.context;
    const page = session.page;
    if (!CONFIG.headless && startMinimized) {
      await minimizeWindow(page);
      console.log('🗕 Đã thu nhỏ cửa sổ Chrome (đặt TIKTOK_WATCH_MINIMIZED=false trong .env để hiện cửa sổ).');
    }
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

    // Cài hook bắt link ngay từ khi trang bắt đầu tải
    await page.addInitScript(() => {
      window.__capturedTikTokLink = '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (text) => {
          if (text) window.__capturedTikTokLink = text;
          return origWrite(text).catch(() => {});
        };
      }
      if (document.execCommand) {
        const origExec = document.execCommand.bind(document);
        document.execCommand = function(cmd, ...args) {
          if (cmd === 'copy') {
            const sel = window.getSelection()?.toString();
            if (sel && sel.includes('tiktok.com')) window.__capturedTikTokLink = sel;
            const el = document.activeElement;
            if (el && (el.value || el.innerText)) {
              const val = el.value || el.innerText;
              if (val && val.includes('tiktok.com')) window.__capturedTikTokLink = val;
            }
          }
          return origExec(cmd, ...args);
        };
      }
      document.addEventListener('copy', (e) => {
        try {
          if (e.clipboardData && e.clipboardData.setData) {
            const origSet = e.clipboardData.setData.bind(e.clipboardData);
            e.clipboardData.setData = function(type, val) {
              if (val && typeof val === 'string' && val.includes('tiktok.com')) {
                window.__capturedTikTokLink = val;
              }
              return origSet(type, val);
            };
          }
          const text = e.clipboardData?.getData('text/plain') || window.getSelection()?.toString();
          if (text && text.includes('tiktok.com')) window.__capturedTikTokLink = text;
        } catch (_) {}
      }, true);
    }).catch(() => {});

    let browserClosed = false;
    let restartReason = '';
    context.on('close', () => {
      browserClosed = true;
      if (!stopping && !restartReason) console.log('\n👋 Trình duyệt đã được đóng. Dừng chương trình.');
    });

    try {
      console.log(`🌍 Đang truy cập: ${TIKTOK_FEED_URL}...`);
      await page.goto(TIKTOK_FEED_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000);

      // TikTok vẫn đẩy sang trang Khám phá (lưới video, không lướt được) -> mở lại feed 1 lần
      const onExplore = () => /\/explore(?:[/?#]|$)/.test(page.url());
      if (onExplore() && !/\/explore/.test(TIKTOK_FEED_URL)) {
        console.log('↩️ TikTok chuyển sang trang Khám phá, đang mở lại trang Dành cho bạn...');
        await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(4000);
        if (onExplore()) console.log('⚠️ TikTok vẫn mở trang Khám phá thay vì Dành cho bạn.');
      }

      const loggedIn = await isTikTokLoggedIn(context, page);
      if (loggedIn) {
        console.log('✅ Đã nhận diện phiên đăng nhập TikTok!');
      } else {
        console.log('ℹ️ Đang chạy với tài khoản hiện tại (nếu chưa đăng nhập, bạn có thể tự đăng nhập trên cửa sổ này).');
      }

      // Tắt các popup mở đầu
      await dismissPopups(page);

      // Bắt đầu vòng lặp lướt video
      let skippedInSession = 0;
      while (!stopping && !browserClosed) {
        count++;
        if (CONFIG.maxVideos > 0 && count > CONFIG.maxVideos) {
          console.log(`\n🎉 Đã hoàn thành xem ${CONFIG.maxVideos} video theo cấu hình!`);
          break;
        }

        const result = await watchCurrentVideo(page, count);

        if (stopping || browserClosed) break;

        // Video bị lướt qua (quá dài) không tính vào số video đã xem
        if (result && result.skipped) {
          count--;
          skippedInSession++;
          // Lướt nhiều video cũng làm tăng RAM -> vẫn tính vào chu kỳ mở lại Chrome
          if (CONFIG.recycleEvery > 0 && skippedInSession >= CONFIG.recycleEvery * 3) {
            restartReason = `Đã lướt qua ${skippedInSession} video dài, mở lại Chrome để giải phóng RAM.`;
            break;
          }
          await scrollToNextVideo(page);
          continue;
        }

        if (result && result.restartRequired) {
          restartReason = 'Không có nút Copy hoặc link không đúng định dạng.';
          break;
        }

        if (CONFIG.recycleEvery > 0 && count % CONFIG.recycleEvery === 0) {
          restartReason = `Đã xem ${count} video, mở lại Chrome để giải phóng RAM.`;
          break;
        }

        await scrollToNextVideo(page);
      }
    } catch (error) {
      if (!stopping && !browserClosed) {
        console.error('❌ Lỗi:', error.message);
      }
    }

    if (stopping) return;
    if (!CONFIG.headless && restartReason && !browserClosed) {
      const state = await getWindowState(page);
      if (state) startMinimized = ALWAYS_MINIMIZED || state === 'minimized';
    }
    await context.close().catch(() => {});
    if (!restartReason) break;

    // Đóng hẳn Chrome rồi mở lại. Không dùng page.reload() để tránh giữ
    // trạng thái lỗi của video/menu Share hiện tại, và để trả lại toàn bộ RAM của Chrome.
    console.log(`\n🔄 [TỰ ĐỘNG RESTART] ${restartReason}`);
    console.log('🔄 Đang đóng Chrome và khởi động lại...');
  }
}

// ===== Trạng thái cửa sổ Chrome (thu nhỏ / bình thường) qua CDP =====
async function windowCdp(page, fn) {
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    return await fn(cdp, windowId);
  } catch (_) {
    return null;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}
const getWindowState = (page) => windowCdp(page, async (cdp, windowId) =>
  (await cdp.send('Browser.getWindowBounds', { windowId })).bounds.windowState);
const minimizeWindow = (page) => windowCdp(page, (cdp, windowId) =>
  cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }));

main();
