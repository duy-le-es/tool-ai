const { Telegraf, Markup, Composer } = require('telegraf');
const dns = require('dns');
const axios = require('axios');
const https = require('https');

// Tải ảnh Telegram: ép IPv4 (máy không có đường IPv6 tới Telegram -> ENETUNREACH), timeout 30s, thử lại tối đa 4 lần
// khi mạng chập chờn (ETIMEDOUT / ECONNRESET...). Ghi ra file tạm rồi đổi tên để không để lại ảnh hỏng.
const TG_FILE_AGENT = new https.Agent({ family: 4, keepAlive: true });
const hideToken = (text) => String(text || '').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>');
// Nhớ file_id của ảnh người dùng gửi (theo đường dẫn file đã tải) để gửi lại sang group kết quả,
// dùng được cả khi file trên máy đã bị dọn.
const photoFileIds = new Map(); // đường dẫn ảnh -> file_id
const photosOf = (paths) => (paths || []).map((p) => photoFileIds.get(p)).filter(Boolean);
async function downloadTelegramPhoto(ctx, fileId, dest, { attempts = 4 } = {}) {
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    const tmp = `${dest}.part`;
    try {
      const link = await ctx.telegram.getFileLink(fileId);
      const response = await axios({ method: 'GET', url: link.href, responseType: 'stream', timeout: 30000, httpsAgent: TG_FILE_AGENT });
      await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(tmp);
        response.data.on('error', reject);
        response.data.pipe(writer);
        writer.on('finish', resolve);
        writer.on('error', reject);
      });
      fs.renameSync(tmp, dest);
      photoFileIds.set(dest, fileId);
      if (i > 1) console.log(`✅ Tải ảnh Telegram thành công ở lần thử ${i}`);
      return dest;
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      lastError = new Error(hideToken(err.code ? `${err.code}: ${err.message}` : err.message));
      console.warn(`⚠️ Tải ảnh Telegram lỗi (lần ${i}/${attempts}): ${lastError.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw lastError;
}
const fs = require('fs');
const path = require('path');
const { runAutomation, downloadOriginalVideoFromTab, downloadUpscaledStandalone, listVideosStandalone } = require('./automation');
const { uploadToTikTok } = require('./tiktok_upload');
const { findTikTokUrl, parseProductLink, shortProductName } = require('./product_link');
const { getFlowCredits, waitCreditsIdle } = require('./google_credits');
const { listGoogleAccounts, getGoogleAccount, listMevabeAccounts, listFashionAccounts, listSoloAccounts, listShoeAccounts, listVideoAccounts } = require('./accounts');
const { createVideoFromImage, only720, VIDEO_MODEL, FALLBACK_MODEL } = require('./flow_video');
const { createVideoViaTool, isToolUrl } = require('./flow_video_tool');
const { buildShoePresetPrompt, SHOE_PRESETS } = require('./shoe_prompt');
const { startMevabe, CATEGORIES: MEVABE_CATEGORIES, DURATIONS: MEVABE_DURATIONS } = require('./automation_mevabe');
const { startFashion, RESOLUTIONS: FASHION_RESOLUTIONS } = require('./automation_fashion');
const { startSolo, splitScanText: soloSplitScan, fixedModelImage: soloModelImage, DURATIONS: SOLO_DURATIONS, DEFAULT_DURATION: SOLO_DEFAULT_DURATION, RESOLUTIONS: SOLO_RESOLUTIONS, PROMPT_MODES: SOLO_PROMPT_MODES, SECONDS: SOLO_SECONDS } = require('./automation_solo');
const { recordDanceHistory, splitLyrics, lyricsTimeline } = require('./dance_prompt');
const { postProcessDance } = require('./dance_post');
const { makeShoeImage, shoeModelImage, captionsFromScan, CATEGORIES: SHOE_CATEGORIES, DEFAULT_CATEGORY: SHOE_DEFAULT_CATEGORY } = require('./automation_shoe');
const { postProcessShoe, specsText, makeQuickVideo } = require('./shoe_post');
const { createResultPublisher, formatPostText } = require('./result_group');
const { killPreviousInstances } = require('./kill_previous');
const { getWatchStatus, startWatch, stopWatch, checkTikTokLogin, monitorWatch } = require('./tiktok_watch_control');
require('dotenv').config();

// Một số mạng có DNS trả IPv6 cho api.telegram.org nhưng route IPv6 bị timeout.
// Ưu tiên IPv4 để bot không chết ngay khi Telegraf gọi getMe lúc khởi động.
dns.setDefaultResultOrder?.('ipv4first');

// Chỉ giữ lại bản bot mới nhất: dừng các bot cũ (tránh lỗi 409 Conflict của Telegram) và Chrome của chúng
killPreviousInstances();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!BOT_TOKEN || BOT_TOKEN === 'your_telegram_bot_token_here') {
  console.error('❌ Lỗi: Bạn chưa cung cấp TELEGRAM_BOT_TOKEN trong file .env');
  process.exit(1);
}

// IPv4 + keepAlive: mạng hay chập chờn khi đi IPv6 tới api.telegram.org (ETIMEDOUT / ENETUNREACH)
const bot = new Telegraf(BOT_TOKEN, { telegram: { agent: new https.Agent({ family: 4, keepAlive: true, timeout: 30000 }) } });

// Một số hàm (đăng TikTok, nâng cấp 1080p...) được gọi cả từ NÚT BẤM lẫn từ TIN NHẮN CHỮ (gõ giờ "10:30", gõ "1 2").
// answerCbQuery chỉ có ở lượt bấm nút; gọi trên tin nhắn chữ thì Telegraf ném lỗi đồng bộ (.catch không bắt được)
// làm dừng giữa chừng. Với update không phải callback, biến nó thành lệnh không làm gì.
bot.use((ctx, next) => {
  if (!ctx.callbackQuery) ctx.answerCbQuery = async () => true;
  return next();
});

// Quản lý tin nhắn trung gian để tự động xóa sạch khi có kết quả,
// chỉ giữ lại tin nhắn gửi ảnh ban đầu của người dùng và tin nhắn kết quả cuối cùng.
const chatIntermediateMessages = new Map(); // chatId -> Set of message_ids
const deliveringChats = new Set(); // chatId đang gửi kết quả (không xóa các tin này)

function trackIntermediateMessage(chatId, messageId) {
  if (!chatId || !messageId) return;
  const cid = Number(chatId);
  if (deliveringChats.has(cid)) return;
  let set = chatIntermediateMessages.get(cid);
  if (!set) {
    set = new Set();
    chatIntermediateMessages.set(cid, set);
  }
  set.add(Number(messageId));
}

async function deleteIntermediateMessages(chatId) {
  const cid = Number(chatId);
  const set = chatIntermediateMessages.get(cid);
  if (!set || set.size === 0) return;
  const ids = Array.from(set);
  chatIntermediateMessages.delete(cid);
  console.log(`🧹 Đang xóa ${ids.length} tin nhắn trung gian cho chat ${cid}...`);
  try {
    if (bot.telegram.deleteMessages) {
      await bot.telegram.deleteMessages(cid, ids).catch(() => {});
    }
  } catch (_) {}
  await Promise.allSettled(ids.map((id) => bot.telegram.deleteMessage(cid, id).catch(() => {})));
}

// Hook tự động mọi tin nhắn bot gửi đi qua callApi để đưa vào danh sách xóa
const origCallApi = bot.telegram.callApi.bind(bot.telegram);
// Lỗi mạng tạm thời -> gửi lại (tối đa 4 lần). Lỗi do Telegram trả về (400/403...) thì không thử lại.
const TG_RETRY_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ECONNREFUSED', 'ESOCKETTIMEDOUT', 'EPIPE']);
async function callApiRetry(method, payload, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await origCallApi(method, payload, options);
    } catch (err) {
      const code = err?.code || err?.errno;
      const network = TG_RETRY_CODES.has(code) || err?.type === 'system' || /socket hang up|network/i.test(err?.message || '');
      // 429: Telegram yêu cầu đợi
      const retryAfter = err?.response?.parameters?.retry_after;
      if (attempt >= 4 || (!network && !retryAfter)) {
        if (err && err.message) err.message = hideToken(err.message);
        throw err;
      }
      const wait = retryAfter ? retryAfter * 1000 : 2000 * attempt;
      console.warn(`⚠️ Telegram ${method} lỗi ${code || (retryAfter ? '429' : 'mạng')} (lần ${attempt}/4), thử lại sau ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
bot.telegram.callApi = async function (method, payload, options) {
  const res = await callApiRetry(method, payload, options);
  if (payload && payload.chat_id) {
    const cid = Number(payload.chat_id);
    if (!deliveringChats.has(cid)) {
      if (Array.isArray(res)) {
        for (const item of res) if (item?.message_id) trackIntermediateMessage(cid, item.message_id);
      } else if (res?.message_id) {
        trackIntermediateMessage(cid, res.message_id);
      }
    }
  }
  return res;
};

// ===== Phân luồng theo chat =====
// Mỗi chat chỉ nhận lệnh của 1 flow (id trong .env):
//   CHAT_TIKTOK_WATCH_ID: group "TikTok Lướt"  -> chỉ /tiktok + các nút watch_*
//   CHAT_REVIEW_ID:       chat "Review sản phẩm" -> flow tạo video + đăng TikTok (không có /tiktok)
//   CHAT_MEVABE_ID:       group "Mẹ và Bé"       -> flow Mẹ & Bé (xem mục "Flow Mẹ & Bé" cuối file)
//   CHAT_FASHION_ID:      group "Thời trang nữ"  -> flow Thời trang nữ (xem mục "Flow Thời trang nữ" cuối file)
//   CHAT_SOLO_ID:         group "Thời trang 1 người" -> video nhảy 1 người mẫu (xem mục "Flow Thời trang 1 người" cuối file)
//   CHAT_SHOE_ID:         group "Giày và Áo quần" -> chọn 👟 Giày / 👗 Áo quần, 6s/8s + intro + chữ slogan (xem mục "Flow Giày và Áo quần" cuối file)
//   CHAT_RESULT_ID:       group tổng hợp -> CHỈ nhận ảnh gốc + content + hashtag + video thành phẩm của mọi flow, không nhận lệnh
// Chưa đặt CHAT_TIKTOK_WATCH_ID / CHAT_REVIEW_ID thì giữ cách cũ: chat nào cũng dùng được mọi thứ.
const CHAT_TIKTOK_WATCH_ID = (process.env.CHAT_TIKTOK_WATCH_ID || '').trim();
const CHAT_REVIEW_ID = (process.env.CHAT_REVIEW_ID || '').trim();
const CHAT_MEVABE_ID = (process.env.CHAT_MEVABE_ID || '').trim();
const CHAT_FASHION_ID = (process.env.CHAT_FASHION_ID || '').trim();
const CHAT_SOLO_ID = (process.env.CHAT_SOLO_ID || '').trim();
// Nhận nhiều group, cách nhau dấu phẩy (VD group thường + supergroup cùng tên)
const CHAT_SHOE_IDS = new Set(String(process.env.CHAT_SHOE_ID || '').split(',').map((x) => x.replace(/#.*/, '').trim()).filter(Boolean));
const CHAT_RESULT_ID = (process.env.CHAT_RESULT_ID || '').trim();
const publishResult = createResultPublisher(bot.telegram, CHAT_RESULT_ID);
if (CHAT_RESULT_ID) deliveringChats.add(Number(CHAT_RESULT_ID)); // tin ở group kết quả không bao giờ là tin trung gian
const ROUTING_ENABLED = Boolean(CHAT_TIKTOK_WATCH_ID && CHAT_REVIEW_ID);

const isStartCommand = (ctx) => /^\/start(@\w+)?(\s|$)/.test(ctx.message?.text || '');
const isWatchUpdate = (ctx) =>
  /^\/tiktok(@\w+)?(\s|$)/.test(ctx.message?.text || '') || /^watch_/.test(ctx.callbackQuery?.data || '');

bot.use(async (ctx, next) => {
  if (CHAT_RESULT_ID && String(ctx.chat?.id) === CHAT_RESULT_ID) return;
  if (!ROUTING_ENABLED) return next();
  const chatId = ctx.chat?.id === undefined ? '' : String(ctx.chat.id);
  if (!chatId) return next();

  if (chatId === CHAT_TIKTOK_WATCH_ID) {
    if (isWatchUpdate(ctx) || isStartCommand(ctx)) return next();
    return;
  }
  if (chatId === CHAT_REVIEW_ID) {
    if (!isWatchUpdate(ctx)) return next();
    if (ctx.callbackQuery) return ctx.answerCbQuery('Lướt TikTok đã chuyển sang group TikTok Lướt.').catch(() => {});
    return ctx.reply('📺 Lướt TikTok đã chuyển sang group *TikTok Lướt*, gõ /tiktok ở đó nhé.', { parse_mode: 'Markdown' });
  }
  if (CHAT_MEVABE_ID && chatId === CHAT_MEVABE_ID) return mevabe.middleware()(ctx, () => Promise.resolve());
  if (CHAT_FASHION_ID && chatId === CHAT_FASHION_ID) return fashion.middleware()(ctx, () => Promise.resolve());
  if (CHAT_SOLO_ID && chatId === CHAT_SOLO_ID) return solo.middleware()(ctx, () => Promise.resolve());
  if (CHAT_SHOE_IDS.has(chatId)) return shoe.middleware()(ctx, () => Promise.resolve());
  // Chat lạ: bỏ qua
  console.log(`ℹ️ Bỏ qua update từ chat lạ ${chatId} (${ctx.chat?.title || ctx.chat?.username || ''})`);
});

// Middleware ghi nhận tin nhắn text / command của người dùng trong quá trình xử lý để xóa kèm
bot.use(async (ctx, next) => {
  if (ctx.message && ctx.message.message_id && !ctx.message.photo) {
    trackIntermediateMessage(ctx.chat?.id, ctx.message.message_id);
  }
  return next();
});

const DOWNLOAD_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(DOWNLOAD_DIR)) {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}

const userDrafts = new Map();
// Video đã tạo, đang chờ người dùng quyết định có đẩy lên TikTok hay không.
// Giữ file kết quả cho tới khi người dùng chọn Hoàn thành hoặc đăng/lên lịch xong.
const pendingTikTokPosts = new Map();
// Video 1 đã tạo xong, đang chờ người dùng review và quyết định có nâng cấp 1080p hay không.
const pendingUpgrades = new Map(); // chatId -> { files, product, imagePaths, account, outDir, videoSent }

let isProcessing = false;
const queue = [];

// Tin tiến trình ("Đang đợi video render...", "Đang tải video lên TikTok...") chỉ ghi ra console.
// Chỉ gửi Telegram các tin cảnh báo / lỗi / cần bạn làm gì đó, để không bị spam tin nhắn.
const IMPORTANT_MSG = /^\s*(⚠️|⚠|⛔|❌|⏸️|⏸)/u;
function progressNotifier(ctx) {
  return (msg) => {
    console.log(msg);
    if (IMPORTANT_MSG.test(String(msg))) ctx.reply(msg).catch(() => {});
  };
}

// Chốt bản nháp để chạy: kiểm tra + đánh dấu + xóa ĐỒNG BỘ (không có await ở giữa).
// Bấm nút chọn tài khoản 2 lần (hoặc Telegram gửi lại callback) trước đây tạo 2 tác vụ giống nhau:
// cả 2 lượt đều đọc được bản nháp vì bản nháp chỉ bị xóa sau `await answerCbQuery`.
function claimDraft(drafts, chatId, draft) {
  if (!draft || draft.claimed || drafts.get(chatId) !== draft) return false;
  draft.claimed = true;
  drafts.delete(chatId);
  return true;
}

async function processQueue() {
  if (isProcessing || queue.length === 0) return;
  isProcessing = true;

  const item = queue.shift();
  if (item.kind === 'mevabe') return runMevabeJob(item);
  if (item.kind === 'fashion') return runFashionJob(item);
  if (item.kind === 'solo') return runSoloJob(item);
  if (item.kind === 'shoe') return runShoeJob(item);
  if (item.kind === 'shoeVideo') return runShoeVideoJob(item);
  const { ctx, imagePaths, product, videoDuration, scheduleAt } = item;
  const account = item.account || listGoogleAccounts()[0];
  let keepSession = false;

  try {
    if (!account) throw new Error('Chưa có tài khoản Google Flow nào. Chạy: node login.js');
    if (!account.initialCredits) {
      account.initialCredits = account.credits || lastCredits.get(account.dir) || null;
    }
    // Đánh dấu hồ sơ đang dùng (không kiểm tra credit trên hồ sơ này nữa), rồi đợi lần kiểm tra credit
    // đang chạy (nếu có) đóng Chrome xong mới mở Google Flow trên cùng hồ sơ
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    console.log(`⏳ [BẮT ĐẦU] Tài khoản ${account.id}: mở Google Flow, tải ảnh sản phẩm lên và tạo kịch bản video...`);

    const result = await runAutomation(imagePaths, {
      onProgress: progressNotifier(ctx),
      onScreenshot: (source, caption) => ctx.replyWithPhoto({ source }, { caption })
        .catch(() => ctx.replyWithDocument({ source }, { caption })),
      userDataDir: account.dir,
      flowUrl: account.flowUrl,
      videoDuration
    });
    activeProfileDir = null;

    // Thành công thì chỉ gửi video/thumbnail/caption bên dưới, không gửi thêm tin "Đã tạo xong..."
    if (result.success) console.log(`🎉 ${result.message}`);
    else await ctx.reply(`⚠️ ${String(result.message).slice(0, 3500)}`);

    // UI mới: tải 2 ảnh + AI QUÉT NGÀNH, gửi thông tin sản phẩm về Telegram để duyệt
    // trước khi bấm SẢN XUẤT. Bot dừng tại đây, không render và không mở TikTok.
    if (result.success && result.productInfo) {
      const isCloseup12s = videoDuration === '12s';
      const info = String(result.productInfo);
      for (let start = 0; start < info.length; start += 4000) {
        await ctx.reply(`${start === 0 ? '🔎 MÔ TẢ SẢN PHẨM AI ĐỌC ĐƯỢC (vui lòng review):\n\n' : ''}${info.slice(start, start + 4000)}`);
      }
      if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Giao diện sau khi AI đọc mô tả' })
          .catch(() => ctx.replyWithDocument({ source: result.screenshotPath }, { caption: '📸 Giao diện sau khi AI đọc mô tả' }));
      }
      if (!isCloseup12s && result.scriptSeriesScreenshotPath && fs.existsSync(result.scriptSeriesScreenshotPath)) {
        await ctx.replyWithPhoto({ source: result.scriptSeriesScreenshotPath }, { caption: '📸 Series kịch bản hiện có trên Flow — chọn lại bằng các nút bên dưới' })
          .catch(() => ctx.replyWithDocument({ source: result.scriptSeriesScreenshotPath }, { caption: '📸 Series kịch bản hiện có trên Flow' }));
      }
      if (result.session) {
        // Trình duyệt vẫn mở: giữ hàng đợi bị khóa cho tới khi người dùng chốt video hoặc hủy.
        openSession(ctx, result.session, { account, imagePaths, product, videoDuration, scheduleAt });
        sessions.get(ctx.chat.id).kidModel = result.kidModel || null;
        sessions.get(ctx.chat.id).scriptSeries = result.scriptSeries || null;
        keepSession = true;
        const kidHint = result.kidModel ? '\nMuốn đổi Người lớn / Bé trai / Bé gái thì bấm nút tương ứng bên dưới.' : '';
        const seriesHint = !isCloseup12s && result.scriptSeries?.series?.length ? '\nBạn cũng có thể chọn lại Series kịch bản bên dưới.' : '';
        const productSummary = isCloseup12s ? { ...result, scriptSeries: null } : result;
        await ctx.reply(`${formatProductType(productSummary)}\n\n⏸️ Đã đọc xong, CHƯA bấm Sản xuất. Thông tin ổn thì bấm "Sản xuất cảnh"; ` +
          `dạng sản phẩm chưa đúng thì cho AI đọc lại hoặc sửa tay.${kidHint}${seriesHint}`,
        reviewKeyboard(result.kidModel, isCloseup12s ? null : result.scriptSeries, null, !isCloseup12s));
      } else {
        await ctx.reply('⏸️ Bot dừng tại đây, CHƯA bấm SẢN XUẤT.');
      }
      return;
    }

    // UI cũ chỉ đọc ảnh và lên kịch bản: gửi kết quả về Telegram rồi dừng,
    // không render video và không mở TikTok ở giai đoạn này.
    if (result.success && result.script) {
      const script = String(result.script);
      for (let start = 0; start < script.length; start += 4000) {
        await ctx.reply(`${start === 0 ? '📝 KỊCH BẢN ĐÃ ĐỌC TỪ 2 ẢNH:\n\n' : ''}${script.slice(start, start + 4000)}`);
      }
      for (const [index, storyboardPath] of (result.storyboardPaths || []).entries()) {
        if (!fs.existsSync(storyboardPath)) continue;
        await ctx.replyWithPhoto({ source: storyboardPath }, { caption: `🖼️ Storyboard ${index + 1}` })
          .catch(() => ctx.replyWithDocument({ source: storyboardPath }, { caption: `🖼️ Storyboard ${index + 1}` }));
      }
      if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Ảnh giao diện sau khi tạo storyboard' })
          .catch(() => ctx.replyWithDocument({ source: result.screenshotPath }, { caption: '📸 Ảnh giao diện sau khi tạo storyboard' }));
      }
      await ctx.reply('✅ Đã gửi kịch bản và storyboard. Bot dừng tại đây, chưa sản xuất video và chưa đăng TikTok.');
      return;
    }

    await deliverVideo(ctx, result, { account, imagePaths, product, scheduleAt });

  } catch (error) {
    console.error('Lỗi khi xử lý tác vụ:', error);
    await ctx.reply(`❌ Có lỗi xảy ra: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  } finally {
    if (!keepSession) {
      activeProfileDir = null;
      isProcessing = false;
      processQueue();
    }
  }
}

const { execFile } = require('child_process');
const execFileP = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
});

// Video Flow ghép trong trình duyệt có thể là WebM / thiếu thời lượng / moov nằm cuối file
// -> Telegram hiện 0:00 và không phát được. Chuẩn hoá thành MP4 H.264 + AAC, moov ở đầu (faststart).
async function prepareTelegramVideo(input) {
  let info = {};
  try {
    info = JSON.parse(await execFileP('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', input]));
  } catch (e) {
    console.error('⚠️ ffprobe không đọc được video:', e.message.split('\n')[0]);
  }
  const streams = info.streams || [];
  const v = streams.find((x) => x.codec_type === 'video') || {};
  const a = streams.find((x) => x.codec_type === 'audio');
  const duration = Number(info.format?.duration) || 0;
  console.log(`🔍 Video gốc: ${info.format?.format_name || '?'} | video=${v.codec_name || '?'} ${v.pix_fmt || ''} ${v.width || '?'}x${v.height || '?'} | audio=${a?.codec_name || 'không có'} | ${duration ? duration.toFixed(1) + 's' : 'không rõ thời lượng'}`);

  if (/image2|png_pipe|jpeg_pipe|webp_pipe/.test(info.format?.format_name || '') || ['mjpeg', 'png', 'webp'].includes(v.codec_name) && !duration) {
    return { path: input, notVideo: true };
  }
  const out = input.replace(/\.[^.\/]+$/, '') + '_tg.mp4';
  const compatible = /mp4/.test(info.format?.format_name || '') && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' &&
    (!a || a.codec_name === 'aac') && duration > 0;
  const args = compatible
    ? ['-y', '-i', input, '-c', 'copy', '-movflags', '+faststart', out]
    : ['-y', '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
       '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out];
  try {
    await execFileP('ffmpeg', args);
    const check = JSON.parse(await execFileP('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', out]));
    const cv = (check.streams || []).find((x) => x.codec_type === 'video') || {};
    const result = { path: out, width: cv.width, height: cv.height, duration: Math.round(Number(check.format?.duration) || duration) || undefined };
    console.log(`🎞️ Đã ${compatible ? 'sắp xếp lại (faststart)' : 'chuyển mã H.264/AAC'} video cho Telegram: ${path.basename(out)} (${result.width}x${result.height}, ${result.duration}s)`);
    return result;
  } catch (e) {
    console.error('⚠️ ffmpeg chuẩn hoá video lỗi, gửi file gốc:', e.message.split('\n').slice(-3).join(' '));
    return { path: input, width: v.width, height: v.height, duration: Math.round(duration) || undefined };
  }
}

// ===== Video 1080p gửi Telegram: 1 bản GỐC (đã nối) + 1 bản CHUẨN =====
// Video Flow (Omni 1.2 Flash) gắn thẻ màu lệch (ma trận smpte170m + gam bt709 + đường cong sRGB) và bitrate thấp
// (~5-7 Mbps) -> TikTok có thể đọc sai màu (ám vàng) và nén lại bị vỡ.
// Bản CHUẨN giữ nguyên hình ảnh như gốc (không làm nét/chỉnh màu), chỉ chuyển màu đúng sang BT.709 + gắn thẻ thống nhất
// + xuất bitrate cao. Bản chuẩn là bản dùng để đăng TikTok.

async function probeVideo(file) {
  const info = JSON.parse(await execFileP('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  const v = (info.streams || []).find((x) => x.codec_type === 'video') || {};
  const hasAudio = (info.streams || []).some((x) => x.codec_type === 'audio');
  const duration = Number(info.format?.duration) || Number(v.duration) || 0;
  const [num, den] = String(v.r_frame_rate || '24/1').split('/').map(Number);
  const fps = num && den ? Math.min(60, Math.max(1, Math.round((num / den) * 1000) / 1000)) : 24;
  // Flow gắn smpte170m (BT.601). Video không có thẻ thì coi là BT.709 (chuẩn HD).
  const matrix = ['smpte170m', 'bt470bg'].includes(v.color_space) ? 'bt601' : 'bt709';
  return {
    file, width: v.width, height: v.height, hasAudio, duration, fps, matrix,
    tags: { colorspace: v.color_space, color_primaries: v.color_primaries, color_trc: v.color_transfer }
  };
}

// Thông số xuất chất lượng cao (dùng chung cho cả bản gốc đã nối và bản chuẩn).
const HQ_VIDEO_ARGS = ['-c:v', 'libx264', '-preset', 'slow', '-crf', '15', '-maxrate', '20M', '-bufsize', '40M',
  '-profile:v', 'high', '-level', '4.1', '-tune', 'film', '-pix_fmt', 'yuv420p'];
const HQ_AUDIO_ARGS = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart'];
const BT709_TAGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
// Giữ thẻ màu như file gốc (để bản gốc đã nối hiển thị y như video Flow).
const sourceTags = (it) => Object.entries(it.tags).filter(([, v]) => v && v !== 'unknown').flatMap(([k, v]) => [`-${k}`, v]);
const toBt709 = (it) => `scale=in_color_matrix=${it.matrix}:out_color_matrix=bt709:in_range=tv:out_range=tv,format=yuv420p`;

// 1 video: tạo bản chuẩn <tên>_chuan.mp4 (bản gốc giữ nguyên file Flow).
async function makeStandardVideo(input) {
  const it = await probeVideo(input);
  const out = input.replace(/\.[^.\/]+$/, '') + '_chuan.mp4';
  await execFileP('ffmpeg', ['-y', '-i', input, '-vf', toBt709(it), ...HQ_VIDEO_ARGS, ...BT709_TAGS, ...HQ_AUDIO_ARGS, out]);
  console.log(`✨ Đã tạo bản chuẩn: ${path.basename(out)} (${it.duration.toFixed(1)}s, màu ${it.matrix} -> bt709)`);
  return out;
}

// >= 2 video: ghép theo thời lượng dài nhất -> ngắn nhất (vd 10s + 5s = 15s), một lần chạy ffmpeg ra 2 file:
// merged_<ts>_goc.mp4 (giữ màu như gốc) và merged_<ts>_chuan.mp4 (BT.709).
// Khung hình theo video lớn nhất, fps theo video dài nhất; video không có tiếng được chèn tiếng im lặng.
async function concatVideosLongestFirst(inputs) {
  const items = (await Promise.all(inputs.map(probeVideo))).sort((a, b) => b.duration - a.duration);
  const big = items.reduce((m, it) => ((it.width || 0) * (it.height || 0) > (m.width || 0) * (m.height || 0) ? it : m), items[0]);
  const W = (big.width || 1080) & ~1;
  const H = (big.height || 1920) & ~1;
  const fps = items[0].fps;

  const args = ['-y'];
  items.forEach((it) => args.push('-i', it.file));
  let extra = items.length;
  const audioIdx = items.map((it) => {
    if (it.hasAudio) return null;
    args.push('-f', 'lavfi', '-t', String(it.duration || 1), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    return extra++;
  });

  const parts = [];
  const rawPairs = [];
  const stdPairs = [];
  items.forEach((it, i) => {
    parts.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p,split[r${i}][s${i}pre]`);
    parts.push(`[s${i}pre]${toBt709(it)}[s${i}]`);
    const aSrc = it.hasAudio ? `${i}:a` : `${audioIdx[i]}:a`;
    parts.push(`[${aSrc}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit[ra${i}][sa${i}]`);
    rawPairs.push(`[r${i}][ra${i}]`);
    stdPairs.push(`[s${i}][sa${i}]`);
  });
  parts.push(`${rawPairs.join('')}concat=n=${items.length}:v=1:a=1[rv][ra]`);
  parts.push(`${stdPairs.join('')}concat=n=${items.length}:v=1:a=1[sv][sa]`);

  const base = path.join(path.dirname(items[0].file), `merged_${Date.now()}`);
  const original = `${base}_goc.mp4`;
  const standard = `${base}_chuan.mp4`;
  args.push('-filter_complex', parts.join(';'),
    '-map', '[rv]', '-map', '[ra]', ...HQ_VIDEO_ARGS, ...sourceTags(items[0]), ...HQ_AUDIO_ARGS, original,
    '-map', '[sv]', '-map', '[sa]', ...HQ_VIDEO_ARGS, ...BT709_TAGS, ...HQ_AUDIO_ARGS, standard);
  await execFileP('ffmpeg', args);
  const total = items.reduce((s, it) => s + it.duration, 0);
  console.log(`🔗 Đã ghép ${items.length} video (dài → ngắn: ${items.map((it) => it.duration.toFixed(1) + 's').join(' + ')}) = ${total.toFixed(1)}s -> ${path.basename(original)} + ${path.basename(standard)}`);
  return { original, standard, durations: items.map((it) => it.duration), total };
}

// Chuẩn hóa + nối (cho tài khoản không nâng cấp được 1080p): nối các video THEO ĐÚNG THỨ TỰ truyền vào, một lần ffmpeg ra:
// - <base>_goc.mp4: nối nguyên trạng (khung hình gốc, giữ thẻ màu) — chỉ tạo khi có >= 2 video;
// - <base>_chuan_1920p.mp4: phóng lên 1080x1920 (lanczos, giữ tỉ lệ), chuyển màu đúng sang BT.709, cùng fps, bitrate cao.
// Video không có tiếng được chèn tiếng im lặng để nối không lệch.
async function normalizeJoinVideos(inputs, { width = 1080, height = 1920 } = {}) {
  const items = await Promise.all(inputs.map(probeVideo));
  const landscape = (items[0].width || 0) > (items[0].height || 0);
  const W = landscape ? height : width;
  const H = landscape ? width : height;
  const big = items.reduce((m, it) => ((it.width || 0) * (it.height || 0) > (m.width || 0) * (m.height || 0) ? it : m), items[0]);
  const RW = (big.width || W) & ~1;
  const RH = (big.height || H) & ~1;
  const fps = items[0].fps;
  const joinRaw = items.length > 1;

  const args = ['-y'];
  items.forEach((it) => args.push('-i', it.file));
  let extra = items.length;
  const audioIdx = items.map((it) => {
    if (it.hasAudio) return null;
    args.push('-f', 'lavfi', '-t', String(it.duration || 1), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    return extra++;
  });
  const parts = [];
  const rawPairs = [];
  const stdPairs = [];
  items.forEach((it, i) => {
    const aSrc = it.hasAudio ? `${i}:a` : `${audioIdx[i]}:a`;
    const std = `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,${toBt709(it)}`;
    if (joinRaw) {
      parts.push(`[${i}:v]fps=${fps},setsar=1,split[r${i}pre][s${i}pre]`);
      parts.push(`[r${i}pre]scale=${RW}:${RH}:force_original_aspect_ratio=decrease,pad=${RW}:${RH}:(ow-iw)/2:(oh-ih)/2,format=yuv420p[r${i}]`);
      parts.push(`[s${i}pre]${std}[s${i}]`);
      parts.push(`[${aSrc}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit[ra${i}][sa${i}]`);
      rawPairs.push(`[r${i}][ra${i}]`);
    } else {
      parts.push(`[${i}:v]fps=${fps},setsar=1,${std}[s${i}]`);
      parts.push(`[${aSrc}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[sa${i}]`);
    }
    stdPairs.push(`[s${i}][sa${i}]`);
  });
  if (joinRaw) parts.push(`${rawPairs.join('')}concat=n=${items.length}:v=1:a=1[rv][ra]`);
  parts.push(`${stdPairs.join('')}concat=n=${items.length}:v=1:a=1[sv][sa]`);

  const stem = joinRaw ? 'joined' : path.basename(items[0].file, path.extname(items[0].file));
  const base = path.join(path.dirname(items[0].file), `${stem}_${Date.now()}`);
  const original = joinRaw ? `${base}_goc.mp4` : items[0].file;
  const standard = `${base}_chuan_${H}p.mp4`;
  args.push('-filter_complex', parts.join(';'));
  if (joinRaw) args.push('-map', '[rv]', '-map', '[ra]', ...HQ_VIDEO_ARGS, ...sourceTags(items[0]), ...HQ_AUDIO_ARGS, original);
  args.push('-map', '[sv]', '-map', '[sa]', ...HQ_VIDEO_ARGS, ...BT709_TAGS, ...HQ_AUDIO_ARGS, standard);
  await execFileP('ffmpeg', args);
  const total = items.reduce((s, it) => s + it.duration, 0);
  console.log(`🎞️ Chuẩn hóa${joinRaw ? ' + nối' : ''} ${items.length} video (${items.map((it) => `${it.width}x${it.height} ${it.duration.toFixed(1)}s`).join(' + ')}) -> ${W}x${H}, ${total.toFixed(1)}s`);
  return { original, standard, joined: joinRaw, total, width: W, height: H, sourceHeight: items[0].height };
}

// Chuẩn bị danh sách video 1080p gửi Telegram: [{ path, caption }], và tiktokPath (bản dùng để đăng TikTok).
// - 1 video: bản gốc + bản chuẩn.
// - >= 2 video: bản gốc đã nối + bản chuẩn đã nối.
// Lỗi xử lý thì gửi lại các file gốc từ Flow như cũ.
async function buildUpscaledDeliverables(paths, numbers, ctx) {
  const label = (i) => numbers[i] ?? i + 1;
  const fallback = () => ({
    items: paths.map((p, i) => ({ path: p, caption: `🎞️ Video số ${label(i)} — 1080p Full HD${paths.length > 1 ? ` (${i + 1}/${paths.length})` : ''}` })),
    tiktokPath: paths[0]
  });
  if (!paths.length) return { items: [], tiktokPath: null };

  if (paths.length === 1) {
    try {
      await ctx.reply('✨ Đang tạo bản chuẩn (sửa thẻ màu, bitrate cao để đăng TikTok)...').catch(() => {});
      const standard = await makeStandardVideo(paths[0]);
      return {
        items: [
          { path: paths[0], caption: `🎞️ Video số ${label(0)} — BẢN GỐC 1080p` },
          { path: standard, caption: `✨ Video số ${label(0)} — BẢN CHUẨN (sửa màu + bitrate cao, dùng đăng TikTok)` }
        ],
        tiktokPath: standard
      };
    } catch (e) {
      console.error('⚠️ Tạo bản chuẩn lỗi, chỉ gửi bản gốc:', e.message.split('\n').slice(-3).join(' '));
      return fallback();
    }
  }

  try {
    await ctx.reply(`🔗 Đang ghép ${paths.length} video thành 1 (video dài nhất trước, ngắn nhất sau), ra bản gốc + bản chuẩn...`).catch(() => {});
    const m = await concatVideosLongestFirst(paths);
    const info = `Video ${numbers.join(' + ')} đã ghép (${m.durations.map((d) => Math.round(d) + 's').join(' + ')} = ${Math.round(m.total)}s)`;
    return {
      items: [
        { path: m.original, caption: `🎞️ ${info} — BẢN GỐC 1080p` },
        { path: m.standard, caption: `✨ ${info} — BẢN CHUẨN (sửa màu + bitrate cao, dùng đăng TikTok)` }
      ],
      tiktokPath: m.standard
    };
  } catch (e) {
    console.error('⚠️ Ghép video lỗi:', e.message.split('\n').slice(-3).join(' '));
    await ctx.reply('⚠️ Ghép video lỗi, gửi từng video riêng.').catch(() => {});
    return fallback();
  }
}

// Tin video đưa sang group kết quả: chỉ bản chuẩn (bản cuối). Ghép / chuẩn hóa lỗi, gửi lẻ từng video thì lấy hết.
function finalMessages(items, messages, tiktokPath) {
  const last = items.length - 1;
  return items[last]?.path === tiktokPath ? [messages[last]] : messages;
}

// Gửi video / thumbnail / caption về Telegram (và đăng TikTok nếu có hẹn giờ)
async function deliverVideo(ctx, result, { account, imagePaths, product, videoDuration, scheduleAt } = {}) {
    const chatId = Number(ctx.chat.id);

    // Bắt đầu lấy số credit mới nhất của tài khoản (chạy song song với quá trình chuẩn hoá và gửi video)
    const creditPromise = (account?.dir)
      ? getFlowCredits(account.dir, { force: true })
          .then((credits) => {
            if (credits) lastCredits.set(account.dir, credits);
            return credits;
          })
          .catch((e) => {
            console.error('⚠️ Lỗi kiểm tra credit sau khi tạo video:', e.message);
            return null;
          })
      : Promise.resolve(null);

    // Xóa toàn bộ tin nhắn trung gian các bước trước đó, chỉ giữ lại ảnh gốc của user
    await deleteIntermediateMessages(chatId);

    // Đánh dấu đang gửi kết quả cuối cùng (để tin nhắn kết quả này KHÔNG bị đưa vào danh sách xóa)
    deliveringChats.add(chatId);

    try {
      const files = result.files || {};
      let videoSent = false;
      let videoMsg = null;
      // Gửi ảnh chụp màn hình kết quả hiện tại trước (cả khi thành công) để đối chiếu với video.
      if (result.success && result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Màn hình kết quả trên Flow' })
          .catch(() => ctx.replyWithDocument({ source: result.screenshotPath }, { caption: '📸 Màn hình kết quả trên Flow' }).catch(() => {}));
      }
      let prepared = files.video ? await prepareTelegramVideo(files.video) : null;
      if (prepared?.notVideo) {
        await ctx.reply(`⚠️ File bot tải về là ẢNH, không phải video (${path.basename(files.video)}). Gửi kèm để kiểm tra; video thật cần tải lại.`);
        await ctx.replyWithDocument({ source: files.video }).catch(() => {});
        files.video = null;
        prepared = null;
      }
      if (prepared) {
        // Bot Telegram chỉ gửi được file <= 50MB
        const sizeMB = fs.statSync(prepared.path).size / 1024 / 1024;
        if (sizeMB <= 50) {
          // Truyền kích thước/thời lượng + supports_streaming để Telegram phát được ngay trong chat.
          const meta = { caption: '🎞️ Video 1: Video hoàn chỉnh (TikTok)', supports_streaming: true, width: prepared.width, height: prepared.height, duration: prepared.duration };
          videoSent = await ctx.replyWithVideo({ source: prepared.path }, meta)
            .catch((e) => {
              console.error('⚠️ Gửi dạng video lỗi, gửi dạng file:', e.message);
              return ctx.replyWithDocument({ source: prepared.path }, { caption: '🎞️ Video 1: Video hoàn chỉnh (TikTok)' });
            })
            .then((m) => { videoMsg = m; return true; }, () => false);
        } else {
          videoMsg = await ctx.reply(`🎞️ Video 1 hoàn chỉnh nặng ${sizeMB.toFixed(1)}MB, vượt giới hạn 50MB của Telegram. File ở: ${files.video}`);
        }
      }

      if (files.thumbnail) {
        await ctx.replyWithPhoto({ source: files.thumbnail }, { caption: '🖼️ Thumbnail' })
          .catch(() => ctx.replyWithDocument({ source: files.thumbnail }, { caption: '🖼️ Thumbnail' }));
      }
      if (files.captionText) {
        // Gửi caption + hashtag trong 1 tin (hashtag gom lại ở cuối). Không dùng parse_mode để ký tự đặc biệt không lỗi.
        const body = formatPostText(files.captionText);
        if (body) await ctx.reply(body);
      } else if (result.success) {
        await ctx.reply('⚠️ Không lấy được caption & hashtag trên Flow, xem ảnh chụp màn hình kết quả.');
      }

      if (result.success) await publishResult(files, { label: '🛍️ Review sản phẩm', photos: photosOf(imagePaths), messages: [videoMsg], text: files.captionText });

      // Gửi thông tin số lượng credit đã mất ở tài khoản đã chọn
      try {
        const newCredits = await creditPromise;
        if (newCredits && account) {
          const accEmail = newCredits.email || account.credits?.email || lastCredits.get(account.dir)?.email;
          const accLabel = accEmail ? `Tài khoản ${account.id} (${accEmail})` : `Tài khoản ${account.id}`;
          const oldCredits = account.initialCredits;
          const oldTotal = oldCredits ? ((oldCredits.flow ?? 0) + (oldCredits.daily ?? 0)) : null;
          const newTotal = (newCredits.flow ?? 0) + (newCredits.daily ?? 0);

          const creditLines = [`💳 **TIÊU HAO CREDIT — ${escapeMd(accLabel)}:**`];
          if (oldTotal != null && oldTotal >= newTotal) {
            const consumed = oldTotal - newTotal;
            creditLines.push(`• **Đã trừ:** -${consumed} credits`);
          } else if (oldTotal != null && oldTotal < newTotal) {
            creditLines.push(`• **Đã trừ:** (credit đã được hệ thống cấp mới/hồi phục)`);
          }

          const dailyText = newCredits.daily != null ? ` · ${newCredits.daily} credit ngày` : '';
          creditLines.push(`• **Số dư còn lại:** ${newCredits.flow} Flow credits${dailyText}`);
          await ctx.reply(creditLines.join('\n'), { parse_mode: 'Markdown' });
        }
      } catch (cErr) {
        console.error('⚠️ Không hiển thị được credit tiêu hao:', cErr.message);
      }

      // Có video rồi thì chỉ gửi ảnh chụp màn hình khi lỗi
      if (!result.success && result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Ảnh chụp màn hình trạng thái' });
      }

      // Gửi video 1 và caption/hashtag để người dùng review trước.
      // Cho 2 lựa chọn: Nâng cấp 1080p (tốn 3 credits) hoặc Hoàn thành.
      if (result.success && files.video && !scheduleAt) {
        pendingUpgrades.set(ctx.chat.id, { files, product, imagePaths, videoDuration, videoSent, busy: false, account, outDir: result.outDir });
        await ctx.reply(
          '✅ **Video hoàn chỉnh, nội dung và hashtag đã sẵn sàng!**\n\n' +
          'Bạn hãy xem review video trên. Nếu ưng ý, bạn có thể **Nâng cấp lên bản 1080p Full HD** (tốn 3 credits) hoặc bấm **Hoàn thành**:',
          Markup.inlineKeyboard([
            [Markup.button.callback('⬆️ Nâng cấp 1080p (3 credits)', 'upgrade_1080p')],
            [Markup.button.callback('✅ Hoàn thành', 'post_complete')]
          ])
        );
      } else if (result.success && files.video) {
        const uploadVideo = files.originalVideo || files.video;
        console.log(scheduleAt
          ? `📱 Bắt đầu tải video lên TikTok Studio và hẹn giờ đăng lúc ${formatTime(scheduleAt)}...`
          : '📱 Bắt đầu đăng video lên TikTok Studio...');
        const captionToUpload = files.captionText
          || (files.caption && fs.existsSync(files.caption) ? fs.readFileSync(files.caption, 'utf8') : '')
          || '';
        const tt = await uploadToTikTok({
          videoPath: uploadVideo,
          product,
          scheduleAt,
          autoPost: true,
          caption: captionToUpload,
          onProgress: progressNotifier(ctx)
        });
        await ctx.reply(`${tt.success ? '✅' : '⚠️'} ${tt.message}`);
        if (!tt.success && tt.screenshotPath && fs.existsSync(tt.screenshotPath)) {
          await ctx.replyWithPhoto({ source: tt.screenshotPath }, { caption: '📸 TikTok Studio' }).catch(() => {});
        }
        if (videoSent && tt.success) {
          const freedMB = cleanupData(imagePaths);
          console.log(`🧹 Đã dọn screenshots, results, downloads (giải phóng ${freedMB.toFixed(1)}MB)`);
        }
      }
    } finally {
      deliveringChats.delete(chatId);
    }
}

// Xóa file/thư mục, trả về số byte đã xóa
function removeAndMeasure(p) {
  let bytes = 0;
  try {
    const st = fs.statSync(p);
    if (st.isDirectory()) for (const f of fs.readdirSync(p)) bytes += removeAndMeasure(path.join(p, f));
    else bytes = st.size;
    fs.rmSync(p, { recursive: true, force: true });
  } catch (e) { /* đã bị xóa / không truy cập được */ }
  return bytes;
}

// Dọn dữ liệu sau khi tác vụ thành công. Hàng đợi chạy lần lượt nên lúc này không tác vụ nào khác đang ghi
// vào screenshots/results. Riêng downloads: giữ ảnh của các tác vụ đang chờ trong hàng đợi / đang soạn.
function cleanupData(jobImagePaths) {
  let bytes = 0;
  // Có thể người dùng đang giữ một video khác ở bước "Đẩy lên TikTok" hoặc "Nâng cấp 1080p".
  // Không xóa thư mục kết quả chứa video đó khi hoàn thành tác vụ hiện tại.
  const heldFiles = [
    ...[...pendingTikTokPosts.values()].flatMap((p) => Object.values(p.files || {})),
    ...[...pendingUpgrades.values()].flatMap((p) => Object.values(p.files || {}))
  ]
    .filter((p) => typeof p === 'string' && fs.existsSync(p))
    .map((p) => path.resolve(p));
  const isHeld = (p) => {
    const resolved = path.resolve(p);
    return heldFiles.some((held) => held === resolved || held.startsWith(resolved + path.sep));
  };
  for (const dir of ['screenshots', 'results']) {
    const full = path.join(__dirname, dir);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full)) {
      const target = path.join(full, f);
      if (!isHeld(target)) bytes += removeAndMeasure(target);
    }
  }
  const keep = new Set([
    ...queue.flatMap((q) => q.imagePaths || []),
    ...[...userDrafts.values()].flatMap((d) => d.images.map((i) => i.path)),
    ...[...pendingTikTokPosts.values()].flatMap((p) => p.imagePaths || [])
  ].map((p) => path.resolve(p)));
  for (const p of jobImagePaths) keep.delete(path.resolve(p));
  for (const f of fs.readdirSync(DOWNLOAD_DIR)) {
    const full = path.resolve(DOWNLOAD_DIR, f);
    if (!keep.has(full)) bytes += removeAndMeasure(full);
  }
  return bytes / 1024 / 1024;
}

function newDraft() {
  return {
    images: [], pendingDownloads: 0, menuTimer: null, scheduledTime: null,
    awaitingCustomTime: false, product: null, videoDuration: '15s'
  };
}

const VIDEO_DURATIONS = {
  '12s': { label: '🔍 12s Cận cảnh', shortLabel: '12s Cận cảnh — đưa sản phẩm sát ống kính, nhấn chi tiết nổi bật' },
  '13s': { label: '⚡ 13s Đơn lẻ', shortLabel: '13s Đơn lẻ — quay liền mạch, 1 lần tạo Omni 1.2' },
  '15s': { label: '⏱️ 15s (10s + 5s)', shortLabel: '15s (10s + 5s) — cảnh 1 10s + cảnh 2 5s từ frame cuối' },
  // UI Flow hiện hiển thị 22s (15s + 7s); giữ key 20s để tương thích tác vụ đã tạo trước đây.
  '20s': { label: '🎬 22s (15s + 7s)', shortLabel: '22s (15s + 7s) — cảnh 1 15s + cảnh 2 7s từ frame cuối' }
};

function videoDurationLine(duration) {
  return `⏱️ Thời lượng video: **${VIDEO_DURATIONS[duration]?.shortLabel || VIDEO_DURATIONS['15s'].shortLabel}**`;
}

function durationButton(duration, selectedDuration) {
  const option = VIDEO_DURATIONS[duration];
  return Markup.button.callback(`${selectedDuration === duration ? '✅ ' : ''}${option.label}`, `set_duration:${duration}`);
}

// Escape ký tự Markdown (tên sản phẩm hay có _ [ ] làm lỗi parse_mode Markdown)
function escapeMd(text) {
  return String(text).replace(/([_*`\[\]])/g, '\\$1');
}

function productLine(product) {
  if (!product) return '🔗 Sản phẩm TikTok Shop: chưa gắn (gửi link sản phẩm để gắn)';
  const name = product.title ? `\n🏷️ Tên trên video: ${escapeMd(shortProductName(product.title))}` : '';
  return `🔗 Sản phẩm TikTok Shop: ${product.id}${name}`;
}

function formatTime(date) {
  return date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
}

// ===== Nhiều tài khoản Google Flow (mỗi tài khoản 1 hồ sơ Chrome: user_data, user_data_2, ...) =====
let activeProfileDir = null; // hồ sơ Chrome mà Google Flow đang dùng để tạo video
const lastCredits = new Map(); // dir -> credit lấy được lần gần nhất

function accountName(acc) {
  return acc.credits?.email || lastCredits.get(acc.dir)?.email || `Tài khoản ${acc.id}`;
}

function flowCreditLabel(credits) {
  if (!credits) return '⏳';
  return credits.daily != null ? `${credits.flow} - ${credits.daily}` : `${credits.flow}`;
}

function expiryLabel(acc, { short = false } = {}) {
  if (!acc.expiryDay) return '';
  return short ? ` · HSD ${acc.expiryDay}` : `\n   ⏳ Hết hạn: ngày ${acc.expiryDay}`;
}

// Lấy credit lần lượt từng tài khoản để tránh nhiều Chrome cùng mở và tốn RAM.
// Hồ sơ đang tạo video thì không mở thêm Chrome, dùng số lần trước.
async function loadAccounts({ force = false, list = listGoogleAccounts() } = {}) {
  const accounts = [];
  for (const acc of list) {
    if (acc.dir === activeProfileDir) {
      accounts.push({ ...acc, busy: true, credits: lastCredits.get(acc.dir) });
      continue;
    }
    try {
      const credits = await getFlowCredits(acc.dir, { force });
      lastCredits.set(acc.dir, credits);
      accounts.push({ ...acc, credits });
    } catch (e) {
      console.error(`Lỗi lấy credit tài khoản ${acc.id}:`, e.message);
      accounts.push({ ...acc, error: e.message.split('\n')[0].slice(0, 100) });
    }
  }
  return accounts;
}

function accountLine(acc) {
  const name = escapeMd(accountName(acc));
  if (acc.error) return `👤 ${name}: ⚠️ không lấy được credit (${escapeMd(acc.error)})${expiryLabel(acc)}`;
  const c = acc.credits;
  if (acc.busy) return `👤 ${name}: ⏳ đang tạo video${c ? ` (lần trước: ${flowCreditLabel(c)} credits)` : ''}${expiryLabel(acc)}`;
  const total = (c.flow || 0) + (c.daily || 0) + (c.ai || 0);
  return `👤 ${name}: 💳 **${flowCreditLabel(c)}** credits${total === 0 ? ' ⚠️ hết credit' : ''}${expiryLabel(acc)}`;
}

function creditLine(draft) {
  const a = draft.accounts;
  if (!a || a.status === 'loading') return '💳 Google Flow credits: ⏳ đang kiểm tra...';
  if (!a.list.length) return '⚠️ Chưa có tài khoản Google Flow nào. Chạy: node login.js';
  return `💳 Google Flow credits:\n${a.list.map(accountLine).join('\n')}`;
}

// Hiện lại đúng màn hình đang mở (menu chính hoặc màn chọn tài khoản)
function renderView(draft) {
  return draft.view === 'chooser' ? buildAccountChooser(draft) : buildControlKeyboard(draft);
}

// Lấy credit rồi sửa lại tin nhắn đang hiện (không bắt người dùng chờ trước khi thấy menu)
async function refreshCredits(telegram, chatId, messageId, draft, { force = false } = {}) {
  draft.accounts = { status: 'ok', list: await loadAccounts({ force }) };
  if (userDrafts.get(chatId) !== draft || !messageId) return;
  const view = renderView(draft);
  await telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard })
    .catch(() => {}); // "message is not modified" / tin nhắn đã bị thay
}

// Gửi menu THÔNG TIN TÁC VỤ, rồi cập nhật dòng credit khi lấy xong
async function sendMenu(ctx, draft) {
  draft.accounts = { status: 'loading' };
  const menu = buildControlKeyboard(draft);
  const msg = await ctx.reply(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
  refreshCredits(ctx.telegram, ctx.chat.id, msg.message_id, draft).catch(() => {});
}

// Màn chọn tài khoản Google Flow khi bấm START
function buildAccountChooser(draft) {
  draft.view = 'chooser';
  const a = draft.accounts;
  const list = a?.status === 'ok' ? a.list : listGoogleAccounts();
  const buttons = list.map((acc) => {
    const c = acc.credits;
    const info = (acc.error ? '⚠️ lỗi credit' : flowCreditLabel(c) + (c ? ' credits' : '')) + expiryLabel(acc, { short: true });
    return [Markup.button.callback(`👤 ${accountName(acc)} — ${info}`, `start_acc:${acc.id}`)];
  });
  return {
    caption: `👤 **CHỌN TÀI KHOẢN GOOGLE FLOW ĐỂ TẠO VIDEO:**\n\n${creditLine(draft)}`,
    keyboard: Markup.inlineKeyboard([
      ...buttons,
      [Markup.button.callback('🔄 Cập nhật credit', 'refresh_credits'), Markup.button.callback('🔙 Quay lại', 'sched_back')]
    ])
  };
}

function buildControlKeyboard(draft) {
  draft.view = 'menu';
  return {
    caption: `📦 **THÔNG TIN TÁC VỤ:**\n` +
             `🖼️ Ảnh 1 — sản phẩm (Ảnh 1:1): ${draft.images[0] ? '✅' : '⏳'}\n` +
             `🏷️ Ảnh 2 — chi tiết (không bắt buộc): ${draft.images[1] ? '✅' : '➖ không có'}\n` +
             `${productLine(draft.product)}\n` +
             `${videoDurationLine(draft.videoDuration)}\n` +
             `${creditLine(draft)}\n\n` +
             `**1. Chọn cấu trúc thời lượng** bên dưới.\n` +
             `**2. Kiểm tra thông tin** rồi bấm Bắt đầu chạy.\n\n` +
             `👉 Bot tải ảnh 1 vào ô Ảnh 1:1, ảnh 2 (nếu có) vào ô Chi tiết, bấm **AI Quét ngành**, rồi gửi các lựa chọn theo từng nhóm để bạn duyệt.`,
    keyboard: Markup.inlineKeyboard([
      menuSectionRow(1, 'CHỌN THỜI LƯỢNG'),
      [
        durationButton('12s', draft.videoDuration),
        durationButton('13s', draft.videoDuration)
      ],
      [
        durationButton('15s', draft.videoDuration),
        durationButton('20s', draft.videoDuration)
      ],
      [
        Markup.button.callback('1.5 🔄 Cập nhật credit', 'refresh_credits')
      ],
      menuSectionRow(2, 'BẮT ĐẦU TÁC VỤ'),
      [
        Markup.button.callback('2.1 🚀 BẮT ĐẦU CHẠY', 'action_start')
      ],
      [
        Markup.button.callback('2.2 ❌ Hủy tác vụ', 'action_cancel')
      ]
    ])
  };
}

bot.start((ctx) => {
  if (ROUTING_ENABLED && String(ctx.chat.id) === CHAT_TIKTOK_WATCH_ID) {
    return ctx.reply('📺 Group này dùng để bật/tắt tự động lướt TikTok. Gõ /tiktok để mở menu.');
  }
  ctx.reply(
    `👋 Chào mừng bạn đến với Bot tự động hóa Google Flow!\n\n` +
    `👉 **Quy trình sử dụng:**\n` +
    `1. Gửi 1 ảnh sản phẩm (1:1). Có thể gửi thêm ảnh chi tiết (không bắt buộc) ngay sau.\n` +
    `2. Bấm nút **[🚀 BẮT ĐẦU CHẠY (START)]**.\n` +
    `3. Bot bấm AI Quét ngành, gửi thông tin sản phẩm để bạn review.\n` +
    `4. Bấm 🎬 Sản xuất cảnh → xem ảnh các cảnh → 🔁 Sản xuất lại tới khi ưng → ✅ Chốt & tạo video.` +
    (ROUTING_ENABLED
      ? `\n\n📺 Bật/tắt lướt TikTok: vào group TikTok Lướt, gõ /tiktok.`
      : `\n\n📺 Gõ /tiktok để bật/tắt tự động lướt TikTok (tiktok_watch).`)
  );
});

// ===== Menu bật/tắt tiktok_watch =====
function buildWatchMenu(note = '') {
  const { running, pids } = getWatchStatus();
  const caption =
    `📺 *Tự động lướt TikTok (tiktok_watch)*\n\n` +
    `Trạng thái: ${running ? `🟢 Đang chạy (PID ${pids.join(', ')})` : '🔴 Đang tắt'}` +
    (note ? `\n\n${note}` : '');
  const keyboard = Markup.inlineKeyboard([
    [running
      ? Markup.button.callback('⏹️ Dừng (STOP)', 'watch_stop')
      : Markup.button.callback('▶️ Chạy (START)', 'watch_start')],
    [Markup.button.callback('🔄 Làm mới trạng thái', 'watch_refresh')]
  ]);
  return { caption, keyboard };
}

async function showWatchMenu(ctx, note) {
  const menu = buildWatchMenu(note);
  await ctx.editMessageText(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard }).catch(() => {});
}

bot.command('tiktok', (ctx) => {
  const menu = buildWatchMenu();
  return ctx.reply(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
});

async function launchWatch(ctx) {
  const res = startWatch(ctx.chat.id);
  console.log(res.started ? `▶️ Đã chạy tiktok_watch (PID ${res.pids.join(', ')})` : 'ℹ️ tiktok_watch đã chạy sẵn');
  // Đợi tiến trình mới khởi động xong để trạng thái hiển thị đúng
  await new Promise((r) => setTimeout(r, 1500));
  await showWatchMenu(ctx, res.started ? '✅ Đã bật lướt TikTok. Log: logs/tiktok-watch.log' : 'ℹ️ tiktok_watch đã đang chạy sẵn.');
}

let checkingLogin = false;

// Kiểm tra còn đăng nhập TikTok không trước khi chạy; hết đăng nhập thì báo và không chạy
bot.action('watch_start', async (ctx) => {
  await ctx.answerCbQuery('Đang kiểm tra đăng nhập TikTok...').catch(() => {});
  if (getWatchStatus().running) return showWatchMenu(ctx, 'ℹ️ tiktok_watch đã đang chạy sẵn.');
  if (checkingLogin) return;

  checkingLogin = true;
  await ctx.editMessageText('🔎 Đang kiểm tra phiên đăng nhập TikTok (khoảng 10–20 giây)...').catch(() => {});
  let check;
  try {
    check = await checkTikTokLogin();
  } finally {
    checkingLogin = false;
  }

  if (check.loggedIn) return launchWatch(ctx);

  console.log(`⚠️ TikTok chưa đăng nhập, không chạy tiktok_watch. ${check.detail}`);
  await ctx.editMessageText(
    `⚠️ *TikTok đã hết đăng nhập (hoặc kiểm tra bị lỗi)* nên chưa chạy lướt TikTok.\n\n` +
    `${check.detail.replace(/([_*`\[])/g, '\\$1')}\n\n` +
    `👉 Đăng nhập lại trên máy: \`node login_tiktok.js\` rồi bấm *Kiểm tra lại*.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔁 Kiểm tra lại', 'watch_start')],
        [Markup.button.callback('▶️ Vẫn chạy (bỏ qua kiểm tra)', 'watch_force_start')],
        [Markup.button.callback('🔙 Quay lại', 'watch_refresh')]
      ])
    }
  ).catch(() => {});
});

// tiktok_watch tự dừng (lỗi, Chrome bị đóng, xem đủ số video...) mà không phải do bấm STOP -> báo về Telegram
monitorWatch(async ({ chatId, lines, runMinutes }) => {
  console.log(`⚠️ tiktok_watch đã tự dừng sau ${runMinutes} phút`);
  if (!chatId) return;
  const finished = lines.some((l) => l.startsWith('🎉'));
  await bot.telegram.sendMessage(chatId,
    `${finished ? '🎉 tiktok_watch đã xem xong và tự dừng' : '⚠️ tiktok_watch đã bị dừng (có thể do lỗi)'} sau ${runMinutes} phút.\n\n` +
    `📄 Log cuối:\n${(lines.join('\n') || '(không có log)').slice(-3000)}\n\n` +
    `Bạn có muốn chạy lại không?`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🔁 Kiểm tra đăng nhập & chạy lại', 'watch_start')],
      [Markup.button.callback('🙈 Để tắt', 'watch_refresh')]
    ])
  );
});

bot.action('watch_force_start', async (ctx) => {
  await ctx.answerCbQuery('Đang khởi chạy...').catch(() => {});
  await launchWatch(ctx);
});

bot.action('watch_stop', async (ctx) => {
  await ctx.answerCbQuery('Đang dừng...').catch(() => {});
  const res = stopWatch();
  console.log(res.stopped ? `⏹️ Đã dừng tiktok_watch (PID ${res.pids.join(', ')})` : 'ℹ️ tiktok_watch không chạy');
  await showWatchMenu(ctx, res.stopped ? '✅ Đã dừng lướt TikTok và đóng Chrome.' : 'ℹ️ tiktok_watch vốn không chạy.');
});

bot.action('watch_refresh', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await showWatchMenu(ctx);
});

bot.on('photo', async (ctx) => {
  const chatId = ctx.chat.id;

  // Telegram gửi album (nhiều ảnh cùng lúc) thành nhiều tin nhắn photo riêng lẻ.
  // Gộp tất cả ảnh gửi liên tiếp vào CÙNG MỘT draft = 1 sản phẩm, chỉ hiện 1 menu sau khi nhận xong.
  // Draft phải được tạo đồng bộ (trước mọi await) để các tin nhắn đến song song không tạo ra nhiều draft.
  let draft = userDrafts.get(chatId);
  if (!draft) {
    draft = newDraft();
    userDrafts.set(chatId, draft);
  }
  if (draft.images.length + draft.pendingDownloads >= 2) {
    return ctx.reply('⚠️ Mỗi tác vụ nhận tối đa 2 ảnh: ảnh sản phẩm trước, ảnh chi tiết sau (không bắt buộc). Bấm Hủy để gửi bộ ảnh mới.');
  }
  const isFirstPhoto = draft.images.length === 0 && draft.pendingDownloads === 0;
  draft.pendingDownloads++;
  clearTimeout(draft.menuTimer);

  try {
    if (isFirstPhoto) await ctx.reply('📥 Đã nhận ảnh sản phẩm (1:1). Có thể gửi thêm 1 ảnh chi tiết (không bắt buộc).');

    const photos = ctx.message.photo;
    const bestPhoto = photos[photos.length - 1];
    const fileName = `product_${chatId}_${Date.now()}_${ctx.message.message_id}.jpg`;
    const destPath = path.join(DOWNLOAD_DIR, fileName);
    await downloadTelegramPhoto(ctx, bestPhoto.file_id, destPath);

    draft.images.push({ messageId: ctx.message.message_id, path: destPath });

    // Link sản phẩm dán trong chú thích ảnh (link TikTok hoặc dãy ID số)
    const captionText = (ctx.message.caption || '').trim();
    if (captionText && (findTikTokUrl(captionText) || /^\d{15,22}$/.test(captionText))) {
      const product = await parseProductLink(captionText).catch(() => null);
      if (product) {
        draft.product = product;
        console.log(`🔗 Đã nhận sản phẩm từ chú thích ảnh: ID ${product.id}`);
      } else {
        await ctx.reply('⚠️ Không đọc được ID sản phẩm từ link trong chú thích ảnh. Bạn có thể gửi lại link dạng text sau khi gửi ảnh.');
      }
    }
  } catch (err) {
    console.error('Lỗi nhận ảnh:', hideToken(err.message));
    ctx.reply(`❌ Không thể tải ảnh từ Telegram sau 4 lần thử (mạng tới Telegram đang chập chờn), gửi lại ảnh này giúp mình: ${hideToken(err.message)}`);
  } finally {
    draft.pendingDownloads--;
  }

  // Đợi 1.5s không có ảnh mới và mọi ảnh đã tải xong mới hiện menu (1 menu cho cả album)
  if (userDrafts.get(chatId) !== draft) return;
  clearTimeout(draft.menuTimer);
  draft.menuTimer = setTimeout(async () => {
    if (draft.pendingDownloads > 0 || draft.images.length === 0 || userDrafts.get(chatId) !== draft) return;
    draft.images.sort((x, y) => x.messageId - y.messageId);
    await sendMenu(ctx, draft);
  }, 1500);
});

function draftImagePaths(draft) {
  return draft.images.sort((x, y) => x.messageId - y.messageId).map((i) => i.path);
}

bot.action('set_run_now', async (ctx) => {
  const chatId = ctx.chat.id;
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery('Không tìm thấy ảnh. Vui lòng gửi ảnh mới!');

  draft.scheduledTime = null;
  draft.awaitingCustomTime = false;

  await ctx.answerCbQuery('Bot sẽ chỉ gửi video qua Telegram, không tải lên TikTok');
  const menu = buildControlKeyboard(draft);
  await ctx.editMessageText(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
});

bot.action(/^set_duration:(12s|13s|15s|20s)$/, async (ctx) => {
  const draft = userDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không tìm thấy tác vụ. Vui lòng gửi ảnh mới!');

  draft.videoDuration = ctx.match[1];
  await ctx.answerCbQuery(`Đã chọn thời lượng: ${VIDEO_DURATIONS[draft.videoDuration].shortLabel}`);
  const menu = buildControlKeyboard(draft);
  await ctx.editMessageText(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard }).catch(() => {});
});

bot.action('refresh_credits', async (ctx) => {
  const chatId = ctx.chat.id;
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery('Không tìm thấy ảnh. Vui lòng gửi ảnh mới!');
  await ctx.answerCbQuery('Đang kiểm tra credit...');
  const messageId = ctx.callbackQuery.message?.message_id;
  draft.accounts = { status: 'loading' };
  const view = renderView(draft);
  await ctx.editMessageText(view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
  await refreshCredits(ctx.telegram, chatId, messageId, draft, { force: true });
});

function postDecisionKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📤 Đẩy lên TikTok', 'post_tiktok')],
    [Markup.button.callback('✅ Hoàn thành', 'post_complete')]
  ]);
}

function postScheduleKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⏱️ Sau 15 phút', 'sched_15m'),
      Markup.button.callback('⏱️ Sau 30 phút', 'sched_30m')
    ],
    [
      Markup.button.callback('⏱️ Sau 1 giờ', 'sched_1h'),
      Markup.button.callback('⏱️ Sau 2 giờ', 'sched_2h')
    ],
    [Markup.button.callback('✏️ Tự gõ giờ (VD: 15:30)', 'sched_custom')],
    [Markup.button.callback('🔙 Quay lại', 'sched_back')]
  ]);
}

async function showPostSchedule(ctx) {
  await ctx.editMessageText(
    '⏰ **CHỌN GIỜ ĐĂNG TIKTOK:**\n\n' +
    'Video sẽ được tải lên TikTok Studio ngay, sau đó TikTok tự đăng vào giờ bạn chọn.\n' +
    '(TikTok yêu cầu giờ đăng cách lúc tải lên ít nhất 15 phút, tối đa 10 ngày; phút làm tròn lên bước 5.)',
    { parse_mode: 'Markdown', ...postScheduleKeyboard() }
  );
}

function startPendingTikTokUpload(ctx, pending, scheduleAt) {
  if (pending.busy) return ctx.answerCbQuery('Video đang được tải lên TikTok...').catch(() => {});
  pending.busy = true;
  pending.awaitingCustomTime = false;
  const status = `📤 Đang tải video 1080p lên TikTok và lên lịch lúc ${formatTime(scheduleAt)}...`;
  if (ctx.callbackQuery) {
    ctx.answerCbQuery(`Đã chọn lịch đăng: ${formatTime(scheduleAt)}`).catch(() => {});
    ctx.editMessageText(status).catch(() => {});
  } else {
    // Gõ tay giờ đăng (tin nhắn chữ): không có tin nút để sửa -> gửi tin mới
    ctx.reply(status).catch(() => {});
  }

  const uploadVideo = pending.files.originalVideo || pending.files.video;
  const captionToUpload = pending.files.captionText
    || (pending.files.caption && fs.existsSync(pending.files.caption) ? fs.readFileSync(pending.files.caption, 'utf8') : '')
    || '';
  uploadToTikTok({
    videoPath: uploadVideo,
    product: pending.product,
    scheduleAt,
    autoPost: true,
    caption: captionToUpload,
    onProgress: progressNotifier(ctx)
  }).then(async (tt) => {
    await ctx.reply(`${tt.success ? '✅' : '⚠️'} ${tt.message}`);
    if (!tt.success && tt.screenshotPath && fs.existsSync(tt.screenshotPath)) {
      await ctx.replyWithPhoto({ source: tt.screenshotPath }, { caption: '📸 TikTok Studio' }).catch(() => {});
    }
    if (tt.success) {
      pendingTikTokPosts.delete(ctx.chat.id);
      if (pending.videoSent) {
        const freedMB = cleanupData(pending.imagePaths);
        console.log(`🧹 Đã dọn dữ liệu sau khi lên lịch TikTok (giải phóng ${freedMB.toFixed(1)}MB)`);
      }
    } else {
      pending.busy = false;
      await ctx.reply('Bạn có thể thử lại việc tải TikTok:', postDecisionKeyboard());
    }
  }).catch(async (e) => {
    pending.busy = false;
    await ctx.reply(`⚠️ Lỗi tải TikTok: ${String(e.message).slice(0, 500)}`, postDecisionKeyboard());
  });
}

bot.action('post_tiktok', async (ctx) => {
  const pending = pendingTikTokPosts.get(ctx.chat.id);
  if (!pending) return ctx.answerCbQuery('Video này không còn trong hàng đợi.');
  if (pending.busy) return ctx.answerCbQuery('Video đang được tải lên TikTok...');
  await ctx.answerCbQuery();
  await showPostSchedule(ctx);
});

// Bàn phím chọn video: mỗi số là một thẻ video trên ảnh chụp tab Videos (bấm để bật/tắt).
function videoPickKeyboard(count, selected) {
  const nums = Array.from({ length: Math.min(count, 30) }, (_, i) => i + 1);
  const rows = [];
  for (let i = 0; i < nums.length; i += 5) {
    rows.push(nums.slice(i, i + 5).map((n) =>
      Markup.button.callback(`${selected.includes(n) ? '✅' : ''}${n}`, `vpick_${n}`)));
  }
  rows.push([Markup.button.callback(`⬆️ Nâng cấp ${selected.length ? `video ${selected.join(', ')}` : '(chưa chọn)'}`, 'vpick_go')]);
  rows.push([Markup.button.callback('🔄 Chụp lại', 'upgrade_1080p'), Markup.button.callback('✅ Hoàn thành', 'post_complete')]);
  return Markup.inlineKeyboard(rows);
}

// Bước 1: vào tab Videos, chụp màn hình có đánh số để người dùng chọn video cần nâng cấp.
bot.action('upgrade_1080p', async (ctx) => {
  const chatId = ctx.chat.id;
  const pending = pendingUpgrades.get(chatId);
  if (!pending) return ctx.answerCbQuery('Không tìm thấy thông tin video để nâng cấp.');
  if (pending.busy) return ctx.answerCbQuery('Đang xử lý, vui lòng đợi...');
  pending.busy = true;
  await ctx.answerCbQuery('Đang mở tab Videos...').catch(() => {});
  await ctx.reply('📸 Đang vào tab Videos và chụp màn hình để bạn chọn video cần nâng cấp...').catch(() => {});

  const sessionObj = sessions.get(chatId);
  const account = pending.account || listGoogleAccounts()[0];
  try {
    const list = sessionObj?.session && !sessionObj.session.isClosed()
      ? await sessionObj.session.listVideos()
      : await listVideosStandalone({ userDataDir: account.dir, flowUrl: account.flowUrl });
    if (!list?.success) throw Object.assign(new Error(list?.message || 'Không mở được tab Videos'), { shot: list?.screenshotPath });
    if (!list.count) throw Object.assign(new Error('Không nhận diện được thẻ video nào trong tab Videos'), { shot: list.screenshotPath });

    pending.pick = { count: list.count, selected: [], cardKeys: list.cardKeys };
    await ctx.replyWithPhoto({ source: list.screenshotPath }, {
      caption: `🎞️ Tab Videos có ${list.count} video (đã đánh số vàng).\n` +
        'Bấm số để chọn (bấm lại để bỏ chọn) rồi bấm "Nâng cấp", hoặc gõ số, ví dụ: 1 2',
      ...videoPickKeyboard(list.count, [])
    });
  } catch (err) {
    console.error('Lỗi mở tab Videos:', err.message);
    if (err.shot && fs.existsSync(err.shot)) await ctx.replyWithPhoto({ source: err.shot }, { caption: '📸 Tab Videos' }).catch(() => {});
    await ctx.reply(`⚠️ ${err.message}`, Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Thử lại', 'upgrade_1080p')],
      [Markup.button.callback('✅ Hoàn thành', 'post_complete')]
    ])).catch(() => {});
  } finally {
    pending.busy = false;
  }
});

bot.action(/^vpick_(\d+)$/, async (ctx) => {
  const pending = pendingUpgrades.get(ctx.chat.id);
  if (!pending?.pick) return ctx.answerCbQuery('Danh sách video đã hết hạn, bấm Chụp lại.');
  if (pending.busy) return ctx.answerCbQuery('Đang xử lý, vui lòng đợi...');
  const n = Number(ctx.match[1]);
  const sel = pending.pick.selected;
  pending.pick.selected = sel.includes(n) ? sel.filter((x) => x !== n) : [...sel, n].sort((a, b) => a - b);
  await ctx.answerCbQuery(sel.includes(n) ? `Bỏ chọn video ${n}` : `Đã chọn video ${n}`).catch(() => {});
  await ctx.editMessageReplyMarkup(videoPickKeyboard(pending.pick.count, pending.pick.selected).reply_markup).catch(() => {});
});

bot.action('vpick_go', async (ctx) => {
  const pending = pendingUpgrades.get(ctx.chat.id);
  if (!pending?.pick) return ctx.answerCbQuery('Danh sách video đã hết hạn, bấm Chụp lại.');
  if (!pending.pick.selected.length) return ctx.answerCbQuery('Hãy bấm chọn ít nhất 1 video.');
  if (pending.busy) return ctx.answerCbQuery('Đang tiến hành nâng cấp 1080p...');
  await ctx.answerCbQuery('Đang nâng cấp lên 1080p...').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  runUpgrade(ctx, [...pending.pick.selected]).catch((e) => console.error('Lỗi nâng cấp:', e.message));
});

// Bước 2: nâng cấp + tải về các video đã chọn (numbers: 1-based như số trên ảnh), rồi gửi lại Telegram.
async function runUpgrade(ctx, numbers) {
  const chatId = ctx.chat.id;
  const pending = pendingUpgrades.get(chatId);
  if (!pending || pending.busy) return;
  const invalid = numbers.filter((n) => n < 1 || n > (pending.pick?.count || 0));
  if (invalid.length) {
    return ctx.reply(`⚠️ Không có video số ${invalid.join(', ')}. Hãy chọn trong khoảng 1-${pending.pick?.count || 0}.`);
  }
  pending.busy = true;
  await ctx.reply(`⏳ **Đang nâng cấp và tải video ${numbers.join(', ')} bản 1080p Full HD...**\n(Mỗi video khoảng 15-60 giây)`, { parse_mode: 'Markdown' }).catch(() => {});

  const sessionObj = sessions.get(chatId);
  const account = pending.account || listGoogleAccounts()[0];
  const indexes = numbers.map((n) => n - 1);
  let upResult = null;

  try {
    if (sessionObj?.session && !sessionObj.session.isClosed()) {
      upResult = await sessionObj.session.downloadUpscaled({
        onProgress: progressNotifier(ctx),
        indexes,
        cardKeys: pending.pick?.cardKeys
      });
    } else {
      upResult = await downloadUpscaledStandalone({
        userDataDir: account.dir,
        flowUrl: account.flowUrl,
        outDir: pending.outDir || path.join(__dirname, 'results', `result_${Date.now()}`),
        onProgress: progressNotifier(ctx),
        indexes,
        cardKeys: pending.pick?.cardKeys
      });
    }

    if (!upResult || !upResult.success || !upResult.path) {
      if (upResult?.screenshotPath && fs.existsSync(upResult.screenshotPath)) {
        await ctx.replyWithPhoto({ source: upResult.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      throw new Error(upResult?.message || 'Không tải được video 1080p từ Flow');
    }

    // Đã xong thao tác trên Flow, đóng session
    await endSession(chatId);

    // Với cấu trúc 15s, gửi đủ hai video mới nhất mà Flow vừa nâng cấp/tải xuống.
    const upgradedPaths = [...new Set((upResult.paths?.length ? upResult.paths : [upResult.path]).filter(Boolean))];
    const { items: sendItems, tiktokPath } = await buildUpscaledDeliverables(upgradedPaths, numbers, ctx);
    const sentMsgs = [];
    for (const [index, item] of sendItems.entries()) {
      const prepared = await prepareTelegramVideo(item.path);
      const sizeMB = fs.statSync(prepared.path).size / 1024 / 1024;
      const meta = {
        caption: item.caption,
        supports_streaming: true,
        width: prepared.width,
        height: prepared.height,
        duration: prepared.duration
      };

      if (sizeMB <= 50) {
        sentMsgs.push(await ctx.replyWithVideo({ source: prepared.path }, meta)
          .catch(() => ctx.replyWithDocument({ source: prepared.path }, { caption: meta.caption })));
      } else {
        sentMsgs.push(await ctx.reply(`🎞️ Video 1080p ${index + 1}/${sendItems.length} nặng ${sizeMB.toFixed(1)}MB, vượt 50MB. File ở: ${item.path}`));
      }
    }
    // Video số 1 là video vừa tạo: bản 1080p thay bản thường đã gửi. Chọn video khác thì giữ cả hai.
    await publishResult(pending.files, {
      label: '🛍️ Review sản phẩm • 1080p', photos: photosOf(pending.imagePaths), messages: finalMessages(sendItems, sentMsgs, tiktokPath), text: pending.files.captionText, replace: numbers.includes(1)
    });

    // Báo cáo số credit trừ thêm cho bước 1080p
    try {
      const newCredits = await getFlowCredits(account.dir, { force: true });
      if (newCredits) {
        lastCredits.set(account.dir, newCredits);
        const accEmail = newCredits.email || account.credits?.email;
        const accLabel = accEmail ? `Tài khoản ${account.id} (${accEmail})` : `Tài khoản ${account.id}`;
        const dailyText = newCredits.daily != null ? ` · ${newCredits.daily} credit ngày` : '';
        await ctx.reply(
          `💳 **TIÊU HAO CREDIT — ${escapeMd(accLabel)}:**\n` +
          `• **Đã yêu cầu nâng cấp 1080p:** ${upgradedPaths.length} video\n` +
          `• **Số dư còn lại:** ${newCredits.flow} Flow credits${dailyText}`,
          { parse_mode: 'Markdown' }
        );
      }
    } catch (_) {}

    // Lưu vào pendingTikTokPosts (video chính để đăng là video 1080p)
    pending.files.originalVideo = tiktokPath || upResult.path;
    pending.files.is1080p = true;
    pending.files.upscaledVideos = upgradedPaths;
    pendingTikTokPosts.set(chatId, {
      files: pending.files,
      product: pending.product,
      imagePaths: pending.imagePaths,
      account,
      videoSent: true,
      busy: false
    });
    pendingUpgrades.delete(chatId);

    // Hiển thị 2 lựa chọn: Đẩy lên TikTok (bằng bản 1080p) hoặc Hoàn thành
    await ctx.reply(
      '✅ **Đã có video 1080p Full HD siêu nét!** Bạn có muốn đẩy video 1080p này lên TikTok không?',
      Markup.inlineKeyboard([
        [Markup.button.callback('📤 Đẩy lên TikTok', 'post_tiktok')],
        [Markup.button.callback('✅ Hoàn thành', 'post_complete')]
      ])
    );
  } catch (err) {
    console.error('Lỗi khi nâng cấp 1080p:', err.message);
    pending.busy = false;
    await ctx.reply(
      `⚠️ Lỗi khi nâng cấp 1080p: ${err.message}\nBạn có thể chụp lại tab Videos để chọn lại, hoặc bấm Hoàn thành:`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Chụp lại & chọn video', 'upgrade_1080p')],
        [Markup.button.callback('✅ Hoàn thành', 'post_complete')]
      ])
    );
  }
}

bot.action('post_complete', async (ctx) => {
  const chatId = ctx.chat.id;
  const pending = pendingTikTokPosts.get(chatId);
  const upgrade = pendingUpgrades.get(chatId);
  if (!pending && !upgrade && !sessions.has(chatId)) {
    return ctx.answerCbQuery('Tác vụ này đã hoàn thành.');
  }
  if (pending?.busy || upgrade?.busy) {
    return ctx.answerCbQuery('Tác vụ đang được xử lý...');
  }
  await endSession(chatId);
  pendingUpgrades.delete(chatId);
  pendingTikTokPosts.delete(chatId);
  await ctx.answerCbQuery('Đã hoàn thành.');
  if (process.env.KEEP_BROWSER_OPEN !== 'true') {
    const freedMB = cleanupData(pending?.imagePaths || upgrade?.imagePaths || []);
    if (freedMB > 0) console.log(`🧹 Đã dọn dữ liệu tác vụ (giải phóng ${freedMB.toFixed(1)}MB)`);
  }
  await ctx.editMessageText('✅ Hoàn thành. Video đã được gửi Telegram và không tải lên TikTok.').catch(() => {});
});

bot.action('menu_schedule', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    '⏰ **CHỌN GIỜ ĐĂNG TIKTOK:**\n\n' +
    'Bot sẽ tạo video ngay, rồi dùng chức năng "Lên lịch" của TikTok để video tự đăng vào giờ bạn chọn.\n' +
    '(TikTok yêu cầu giờ đăng cách lúc tải lên ít nhất 15 phút, tối đa 10 ngày; phút làm tròn lên bước 5.)',
    {
      parse_mode: 'Markdown',
      ...postScheduleKeyboard()
    }
  );
});

async function setDelayMinutes(ctx, minutes) {
  const chatId = ctx.chat.id;
  const pending = pendingTikTokPosts.get(chatId);
  if (pending) return startPendingTikTokUpload(ctx, pending, new Date(Date.now() + minutes * 60 * 1000));
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery('Không tìm thấy ảnh. Vui lòng gửi ảnh mới!');

  draft.scheduledTime = new Date(Date.now() + minutes * 60 * 1000);
  draft.awaitingCustomTime = false;

  await ctx.answerCbQuery(`Đã hẹn giờ đăng TikTok sau ${minutes} phút`);
  const menu = buildControlKeyboard(draft);
  await ctx.editMessageText(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
}

bot.action('sched_15m', (ctx) => setDelayMinutes(ctx, 15));
bot.action('sched_30m', (ctx) => setDelayMinutes(ctx, 30));
bot.action('sched_1h', (ctx) => setDelayMinutes(ctx, 60));
bot.action('sched_2h', (ctx) => setDelayMinutes(ctx, 120));

bot.action('sched_custom', async (ctx) => {
  const chatId = ctx.chat.id;
  const pending = pendingTikTokPosts.get(chatId);
  if (pending) {
    pending.awaitingCustomTime = true;
    await ctx.answerCbQuery();
    return ctx.reply('✍️ Hãy nhập giờ muốn đăng:\n• `20:30` = hôm nay (giờ đã qua thì ngày mai)\n• `25/12 20:30` = ngày 25/12\n(tối đa 10 ngày, tối thiểu 15 phút)', { parse_mode: 'Markdown' });
  }
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery('Không tìm thấy ảnh.');

  draft.awaitingCustomTime = true;
  await ctx.answerCbQuery();
  await ctx.reply(
    '✍️ Hãy nhập giờ bạn muốn video ĐĂNG lên TikTok theo định dạng **HH:mm** (ví dụ: `14:30` hoặc `20:00`):',
    { parse_mode: 'Markdown' }
  );
});

bot.on('text', async (ctx) => {
  const chatId = ctx.chat.id;
  let draft = userDrafts.get(chatId);

  const text = ctx.message.text.trim();
  // Đang chờ người dùng nhập dạng sản phẩm mới cho phiên Flow đang mở
  const session = sessions.get(chatId);
  if (session?.awaiting) return handleAwaitingText(ctx, session, text);

  // Gửi link sản phẩm TikTok Shop (hoặc chỉ dãy ID) -> gắn vào sản phẩm đang chuẩn bị
  if (findTikTokUrl(text) || /^\d{15,22}$/.test(text)) {
    const product = await parseProductLink(text).catch(() => null);
    if (!product) {
      return ctx.reply('⚠️ Không tìm thấy ID sản phẩm trong link này. Hãy vào sản phẩm trên app TikTok → Chia sẻ → Sao chép liên kết rồi gửi lại.');
    }
    if (!draft) {
      draft = newDraft();
      userDrafts.set(chatId, draft);
    }
    draft.product = product;
    await ctx.reply(`✅ Đã gắn sản phẩm: ${product.id}` +
      (product.title ? `\n📦 ${product.title}\n🏷️ Tên trên video: ${shortProductName(product.title)}` : ''));
    if (draft.images.length === 0) return ctx.reply('📷 Giờ gửi ảnh sản phẩm để bắt đầu.');
    return sendMenu(ctx, draft);
  }

  // Đang chọn video cần nâng cấp 1080p: cho phép gõ "1 2" / "1,2"
  const upgradePick = pendingUpgrades.get(chatId);
  if (upgradePick?.pick && /^\d+([\s,;.]+\d+)*$/.test(text)) {
    const numbers = [...new Set(text.split(/[\s,;.]+/).map(Number))].sort((a, b) => a - b);
    if (upgradePick.busy) return ctx.reply('⏳ Đang xử lý, vui lòng đợi...');
    return runUpgrade(ctx, numbers);
  }

  const pending = pendingTikTokPosts.get(chatId);
  if (pending?.awaitingCustomTime) {
    // Nhận "20:30" (hôm nay / ngày mai) hoặc "25/12 20:30", "25/12/2026 20:30" (dùng chung với Thời trang 1 người)
    const target = soloParseTime(text);
    if (!target) return ctx.reply('⚠️ Không đọc được giờ. Gõ dạng 20:30 hoặc 25/12 20:30.');
    if (target.getTime() > Date.now() + 10 * 24 * 3600000) return ctx.reply('⚠️ TikTok chỉ cho hẹn tối đa 10 ngày. Gõ giờ khác nhé.');
    return startPendingTikTokUpload(ctx, pending, target);
  }

  if (draft && draft.awaitingCustomTime) {
    const text = ctx.message.text.trim();
    const timeRegex = /^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$/;
    const match = text.match(timeRegex);

    if (match) {
      const hours = parseInt(match[1], 10);
      const minutes = parseInt(match[2], 10);

      const target = new Date();
      target.setHours(hours, minutes, 0, 0);

      if (target.getTime() <= Date.now()) {
        target.setDate(target.getDate() + 1);
      }

      draft.scheduledTime = target;
      draft.awaitingCustomTime = false;

      await ctx.reply(`✅ Đã hẹn giờ đăng TikTok lúc: ${formatTime(target)}`);
      const menu = buildControlKeyboard(draft);
      await ctx.reply(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
    } else {
      await ctx.reply('⚠️ Định dạng không đúng. Vui lòng nhập theo dạng **HH:mm** (VD: `14:30`):');
    }
  }
});

bot.action('sched_back', async (ctx) => {
  const chatId = ctx.chat.id;
  const pending = pendingTikTokPosts.get(chatId);
  if (pending) {
    pending.awaitingCustomTime = false;
    await ctx.answerCbQuery();
    return ctx.editMessageText('✅ Video, nội dung và hashtag đã sẵn sàng. Bạn có muốn đẩy video lên TikTok không?', postDecisionKeyboard());
  }
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery();

  await ctx.answerCbQuery();
  const menu = buildControlKeyboard(draft);
  await ctx.editMessageText(menu.caption, { parse_mode: 'Markdown', ...menu.keyboard });
});

bot.action('action_start', async (ctx) => {
  const chatId = ctx.chat.id;
  const draft = userDrafts.get(chatId);

  if (!draft) {
    return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  }

  if (draft.pendingDownloads > 0 || draft.images.length < 1 || draft.images.length > 2) {
    return ctx.answerCbQuery('Cần ít nhất 1 ảnh sản phẩm (tối đa 2 ảnh) rồi mới chạy!');
  }

  const accounts = listGoogleAccounts();
  if (accounts.length === 0) return ctx.answerCbQuery('Chưa có tài khoản Google nào. Chạy: node login.js', { show_alert: true });
  // Chỉ 1 tài khoản -> chạy luôn; nhiều tài khoản -> hiện danh sách kèm credit để chọn
  if (accounts.length === 1) return startJob(ctx, draft, accounts[0]);

  await ctx.answerCbQuery();
  const view = buildAccountChooser(draft);
  await ctx.editMessageText(view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
  const fresh = draft.accounts?.status === 'ok' && draft.accounts.list.length === accounts.length;
  if (!fresh) {
    draft.accounts = { status: 'loading' };
    refreshCredits(ctx.telegram, chatId, ctx.callbackQuery.message?.message_id, draft).catch(() => {});
  }
});

bot.action(/^start_acc:(\d+)$/, async (ctx) => {
  const chatId = ctx.chat.id;
  const draft = userDrafts.get(chatId);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (draft.pendingDownloads > 0 || draft.images.length < 1 || draft.images.length > 2) {
    return ctx.answerCbQuery('Cần ít nhất 1 ảnh sản phẩm (tối đa 2 ảnh) rồi mới chạy!');
  }
  const account = getGoogleAccount(ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Không tìm thấy tài khoản này nữa, bấm 🔄 Cập nhật credit');
  // Giữ email đã biết để hiện trong tin nhắn
  account.credits = draft.accounts?.list?.find((a) => a.id === account.id)?.credits || lastCredits.get(account.dir);
  return startJob(ctx, draft, account);
});

async function startJob(ctx, draft, account) {
  const chatId = ctx.chat.id;
  if (!claimDraft(userDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  clearTimeout(draft.menuTimer);

  // Ghi nhận số credit ban đầu của tài khoản đã chọn (để đối chiếu sau khi tạo xong video)
  if (!account.initialCredits) {
    account.initialCredits = account.credits || lastCredits.get(account.dir) || null;
  }

  // Giai đoạn hiện tại chỉ đọc ảnh và soạn kịch bản; không có render/lên lịch TikTok.
  const scheduleAt = null;
  const accText = `👤 Tài khoản Google Flow: ${escapeMd(accountName(account))}`;
  const queued = isProcessing ? '\n⏳ Bot đang xử lý kịch bản khác, tác vụ này sẽ chạy sau khi xong.' : '';
  await ctx.reply(`🚀 **BẮT ĐẦU TẢI ẢNH & AI QUÉT NGÀNH!**\n${accText}\n📥 Xong bot gửi thông tin sản phẩm qua Telegram để bạn review, chưa bấm Sản xuất.${queued}`, { parse_mode: 'Markdown' });
  queue.push({
    ctx, imagePaths: draftImagePaths(draft), product: draft.product,
    videoDuration: draft.videoDuration, scheduleAt,
    account
  });
  processQueue();
}

bot.action('action_cancel', async (ctx) => {
  const chatId = ctx.chat.id;
  clearTimeout(userDrafts.get(chatId)?.menuTimer);
  userDrafts.delete(chatId);
  await ctx.answerCbQuery('Đã hủy tác vụ.');
  await ctx.editMessageText('❌ Tác vụ đã được hủy. Bạn có thể gửi ảnh mới bất kỳ lúc nào.');
});

// ===== Phiên duyệt cảnh: trình duyệt Flow giữ mở sau AI QUÉT NGÀNH =====
// Bấm "Sản xuất" -> gửi ảnh các cảnh để duyệt -> "Sản xuất lại" để ra cảnh khác ->
// "Chốt & tạo video" mới bấm nút tạo video. Chỉ 1 phiên cùng lúc (hàng đợi bị khóa).
const SESSION_IDLE_MS = (Number(process.env.SESSION_IDLE_MIN) || 30) * 60000;
const sessions = new Map(); // chatId -> { ctx, session, busy, timer, job }

// Nút tiêu đề giúp phân nhóm inline keyboard Telegram. Bấm vào chỉ đóng trạng thái
// loading, không kích hoạt tác vụ nào.
function menuSectionRow(number, title) {
  return [Markup.button.callback(`━━ ${number}. ${title} ━━`, `menu_section:${number}`)];
}

bot.action(/^menu_section:\d+$/, (ctx) => ctx.answerCbQuery('Tiêu đề nhóm lựa chọn.'));

function productTypeButtons(section = 4) {
  return [
    Markup.button.callback(`${section}.2 🔄 AI đọc lại`, 'product_rescan'),
    Markup.button.callback(`${section}.3 ✏️ Sửa dạng SP`, 'product_type_edit')
  ];
}
const HOOK_OPTIONS = {
  warning: { label: '⚠️ Cảnh báo', re: 'Cảnh\\s*báo' },
  secret: { label: '🔒 Bí mật', re: 'Bí\\s*mật' },
  reversal: { label: '↔️ Lội ngược', re: 'Lội\\s*ngược' },
  dialogue: { label: '🗣️ Đối thoại', re: 'Đối\\s*thoại' },
  asmr: { label: '🎙️ ASMR', re: 'ASMR' }
};
const SCRIPT_STRUCTURE_OPTIONS = {
  pov: { label: '🎭 Drama / POV', re: 'Drama\\s*\\/\\s*POV' },
  challenge: { label: '⚡ Thử thách', re: 'Thử\\s*thách' },
  expose: { label: '📣 Bóc phốt', re: 'Bóc\\s*phốt' },
  emotion: { label: '🎧 ASMR cảm xúc', re: 'ASMR\\s*Cảm\\s*xúc' }
};

function creativeControlRows(s, hookSection = 5, scriptSection = 6) {
  const hook = s?.hook;
  const structure = s?.scriptStructure;
  return [
    menuSectionRow(hookSection, 'CHỌN BỘ HOOK'),
    Object.entries(HOOK_OPTIONS).slice(0, 3).map(([key, x]) => Markup.button.callback(`${hook === key ? '✅ ' : ''}${x.label}`, `hook:${key}`)),
    Object.entries(HOOK_OPTIONS).slice(3).map(([key, x]) => Markup.button.callback(`${hook === key ? '✅ ' : ''}${x.label}`, `hook:${key}`)),
    menuSectionRow(scriptSection, 'CHỌN KIỂU KỊCH BẢN'),
    Object.entries(SCRIPT_STRUCTURE_OPTIONS).slice(0, 2).map(([key, x]) => Markup.button.callback(`${structure === key ? '✅ ' : ''}${x.label}`, `script_structure:${key}`)),
    Object.entries(SCRIPT_STRUCTURE_OPTIONS).slice(2).map(([key, x]) => Markup.button.callback(`${structure === key ? '✅ ' : ''}${x.label}`, `script_structure:${key}`))
  ];
}

// Mục "Sản phẩm con nít" (UI Omni): 3 nút chọn người mẫu, dấu ✅ ở lựa chọn hiện tại trên Flow.
const KID_MODEL_BUTTONS = [['adult', '🧑 Người lớn'], ['boy', '👦 Bé trai 3-4t'], ['girl', '👧 Bé gái 3-4t']];
function kidModelRow(kidModel) {
  if (!kidModel) return [];
  return [KID_MODEL_BUTTONS
    .filter(([key]) => !kidModel.available || kidModel.available.includes(key))
    .map(([key, text], index) => Markup.button.callback(`${kidModel.selected === key ? '✅ ' : ''}2.${index + 1} ${text}`, `kid_model:${key}`))];
}

// sceneCount > 0: thêm nút sửa lời thoại / hành động cho từng cảnh.
function scriptSeriesRows(scriptSeries) {
  if (!scriptSeries?.series?.length) return [];
  const buttons = scriptSeries.series.slice(0, 8).map((item, index) => {
    const label = String(item.name || `Series ${index + 1}`).slice(0, 29);
    return Markup.button.callback(`${scriptSeries.selected === index ? '✅ ' : '🎭 '}3.${index + 1} ${label}`, `script_series:${index}`);
  });
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push([Markup.button.callback('3.0 ✖️ Hủy chọn Series', 'script_series_clear')]);
  return rows;
}

function sceneKeyboard(sceneCount = 0, kidModel = null, scriptSeries = null, creativeState = null, showCreative = true) {
  const editRows = Array.from({ length: sceneCount }, (_, i) => [
    Markup.button.callback(`✏️ Cảnh ${i + 1}: thoại`, `scene_edit:${i + 1}:dialogue`),
    Markup.button.callback(`🎭 Cảnh ${i + 1}: hành động`, `scene_edit:${i + 1}:action`)
  ]);
  return Markup.inlineKeyboard([
    menuSectionRow(1, 'DUYỆT & SẢN XUẤT'),
    [Markup.button.callback('1.1 🔁 Sản xuất lại (cảnh khác)', 'scene_produce')],
    [Markup.button.callback('1.2 ✅ Chốt & tạo video', 'scene_final')],
    ...(editRows.length ? [menuSectionRow(2, 'SỬA TỪNG CẢNH'), ...editRows] : []),
    ...(kidModel ? [menuSectionRow(3, 'NGƯỜI MẪU')] : []),
    ...kidModelRow(kidModel),
    ...(scriptSeries?.series?.length ? [menuSectionRow(4, 'SERIES KỊCH BẢN')] : []),
    ...scriptSeriesRows(scriptSeries),
    menuSectionRow(5, 'MÔ TẢ & SẢN PHẨM'),
    [Markup.button.callback('5.1 ✏️ Sửa mô tả / ý tưởng', 'description_edit')],
    productTypeButtons(5),
    ...(showCreative ? creativeControlRows(creativeState, 6, 7) : []),
    menuSectionRow(8, 'KẾT THÚC'),
    [Markup.button.callback('8.1 ❌ Hủy (đóng trình duyệt)', 'scene_cancel')]
  ]);
}

// Bàn phím duyệt thông tin sản phẩm (trước khi sản xuất cảnh).
function reviewKeyboard(kidModel = null, scriptSeries = null, creativeState = null, showCreative = true) {
  return Markup.inlineKeyboard([
    menuSectionRow(1, 'SẢN XUẤT CẢNH'),
    [Markup.button.callback('1.1 🎬 Sản xuất cảnh', 'scene_produce')],
    ...(kidModel ? [menuSectionRow(2, 'NGƯỜI MẪU')] : []),
    ...kidModelRow(kidModel),
    ...(scriptSeries?.series?.length ? [menuSectionRow(3, 'SERIES KỊCH BẢN')] : []),
    ...scriptSeriesRows(scriptSeries),
    menuSectionRow(4, 'MÔ TẢ & SẢN PHẨM'),
    [Markup.button.callback('4.1 ✏️ Sửa mô tả / ý tưởng', 'description_edit')],
    productTypeButtons(4),
    ...(showCreative ? creativeControlRows(creativeState) : []),
    menuSectionRow(7, 'KẾT THÚC'),
    [Markup.button.callback('7.1 ❌ Hủy (đóng trình duyệt)', 'scene_cancel')]
  ]);
}

function formatKidModel(kidModel) {
  if (!kidModel) return '';
  const chosen = kidModel.label || '(không xác định được nút đang chọn — xem ảnh chụp)';
  return `👶 NGƯỜI MẪU (Sản phẩm con nít): hệ thống đang chọn ${chosen}${kidModel.status ? ` — "${kidModel.status}"` : ''}`;
}

function formatScriptSeries(scriptSeries) {
  if (!scriptSeries?.series?.length) return '';
  const selected = scriptSeries.selected >= 0 ? scriptSeries.series[scriptSeries.selected]?.name : null;
  return `🎭 SERIES KỊCH BẢN: ${selected || '(chưa chọn / không xác định — xem ảnh chụp)'}`;
}

function formatProductType({ productType, productTypeNote, incomplete, kidModel, scriptSeries } = {}) {
  const lines = [`🏷️ DẠNG SẢN PHẨM ĐỌC ĐƯỢC: ${productType || '(trống / không thấy ô trên Flow)'}`];
  if (productTypeNote) lines.push(`ℹ️ ${productTypeNote}`);
  if (kidModel) lines.push(formatKidModel(kidModel));
  if (scriptSeries) lines.push(formatScriptSeries(scriptSeries));
  if (incomplete) lines.push('⚠️ Hết thời gian chờ mà Flow vẫn "ĐANG ĐỌC" hoặc nút SẢN XUẤT còn khóa — nội dung có thể chưa đủ, nên bấm "AI đọc lại mô tả".');
  return lines.join('\n');
}

function touchSession(chatId) {
  const s = sessions.get(chatId);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (sessions.get(chatId) !== s || s.busy) return;
    s.ctx.reply(`⌛ Quá ${SESSION_IDLE_MS / 60000} phút không thao tác, bot đã đóng trình duyệt Flow. Gửi ảnh mới để làm lại.`).catch(() => {});
    endSession(chatId);
  }, SESSION_IDLE_MS);
}

function openSession(ctx, session, job) {
  sessions.set(ctx.chat.id, { ctx, session, busy: false, timer: null, job });
  touchSession(ctx.chat.id);
}

async function endSession(chatId) {
  const s = sessions.get(chatId);
  if (!s) return;
  sessions.delete(chatId);
  clearTimeout(s.timer);
  await s.session.close().catch(() => {});
  activeProfileDir = null;
  isProcessing = false;
  processQueue();
}

// Callback Telegram chỉ sống ~90s, còn sản xuất cảnh / render lâu hơn nhiều ->
// trả lời callback ngay rồi chạy nền, không await trong handler.
function sessionAction(ctx, label, work) {
  const chatId = ctx.chat.id;
  const s = sessions.get(chatId);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.busy = true;
  clearTimeout(s.timer);
  ctx.answerCbQuery(label).catch(() => {});
  ctx.editMessageReplyMarkup(undefined).catch(() => {}); // tránh bấm trùng nút cũ
  work(s).catch(async (e) => {
    console.error('Lỗi phiên duyệt cảnh:', e);
    await s.ctx.reply(`❌ Lỗi: ${String(e.message).slice(0, 1000)}`).catch(() => {});
  }).finally(() => {
    s.busy = false;
    touchSession(chatId);
  });
}

bot.action('scene_produce', (ctx) => sessionAction(ctx, 'Đang sản xuất cảnh...', async (s) => {
  await s.ctx.reply('🎬 Đang bấm SẢN XUẤT, đợi Flow tạo ảnh các cảnh (vài phút)...');
  const r = await s.session.produceScenes();
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (s.session.isClosed()) {
      await s.ctx.reply('🛑 Trình duyệt Flow đã đóng, phiên kết thúc.');
      return endSession(s.ctx.chat.id);
    }
    return s.ctx.reply('Bạn muốn thử lại không?', afterProductKeyboard(s));
  }
  s.scenesProduced = true;
  s.sceneCount = Math.min(Math.max(r.imagePaths.length, r.dialogues?.length || 0, 1), 6);
  const photos = r.imagePaths.filter((p) => fs.existsSync(p)).slice(0, 10);
  if (photos.length > 1) {
    await s.ctx.replyWithMediaGroup(photos.map((p, i) => ({ type: 'photo', media: { source: p }, caption: `Cảnh ${i + 1}` })))
      .catch(() => {});
  } else if (photos.length === 1) {
    await s.ctx.replyWithPhoto({ source: photos[0] }, { caption: 'Cảnh 1' }).catch(() => {});
  }
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Giao diện các cảnh vừa sản xuất' })
      .catch(() => s.ctx.replyWithDocument({ source: r.screenshotPath }));
  }
  const dialogue = r.dialogues?.length ? `\n\n🗣️ Thoại:\n${r.dialogues.map((d, i) => `${i + 1}. ${d}`).join('\n')}` : '';
  const isCloseup12s = s.job?.videoDuration === '12s';
  await s.ctx.reply(`👀 Review các cảnh trên. Muốn sửa nội dung cảnh nào thì bấm nút cảnh đó.${dialogue}`.slice(0, 4000),
    sceneKeyboard(s.sceneCount, s.kidModel, isCloseup12s ? null : s.scriptSeries, s, !isCloseup12s));
}));

bot.action('scene_final', (ctx) => sessionAction(ctx, 'Đang tạo video...', async (s) => {
  await s.ctx.reply(`🎞️ Đã chốt cảnh. Đang bấm tạo video và đợi render (tối đa ${process.env.RENDER_TIMEOUT_MIN || 20} phút)...`);
  const r = await s.session.finalize({
    onProgress: progressNotifier(s.ctx),
    onScreenshot: (source, caption) => s.ctx.replyWithPhoto({ source }, { caption })
      .catch(() => s.ctx.replyWithDocument({ source }, { caption }))
  });
  if (!r.success && r.retryable && !s.session.isClosed()) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    const isCloseup12s = s.job?.videoDuration === '12s';
    return s.ctx.reply('Trình duyệt vẫn mở, chưa bấm tạo video. Bạn có thể thử lại:',
      sceneKeyboard(s.sceneCount, s.kidModel, isCloseup12s ? null : s.scriptSeries, s, !isCloseup12s));
  }
  try {
    if (!r.success) {
      await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
      if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      await endSession(s.ctx.chat.id);
    } else {
      console.log(`🎉 ${r.message}`);
      await deliverVideo(s.ctx, r, s.job);
      // Giữ session mở để người dùng có thể bấm "Nâng cấp 1080p"
      touchSession(s.ctx.chat.id);
    }
  } catch (err) {
    console.error('Lỗi sau khi finalize:', err);
    await endSession(s.ctx.chat.id);
  }
}));

// Đã sản xuất cảnh thì sau khi đổi dạng sản phẩm cần "Sản xuất lại" -> dùng bàn phím cảnh.
function afterProductKeyboard(s) {
  const isCloseup12s = s.job?.videoDuration === '12s';
  const scriptSeries = isCloseup12s ? null : s.scriptSeries;
  return s.scenesProduced
    ? sceneKeyboard(s.sceneCount, s.kidModel, scriptSeries, s, !isCloseup12s)
    : reviewKeyboard(s.kidModel, scriptSeries, s, !isCloseup12s);
}

bot.action('product_rescan', (ctx) => sessionAction(ctx, 'AI đang đọc lại mô tả...', async (s) => {
  s.awaiting = null;
  await s.ctx.reply('🔄 Đang bấm "AI ĐỌC MÔ TẢ" lại, đợi AI đọc...');
  const r = await s.session.rescanProduct();
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Sau khi AI đọc lại' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
  }
  if (!r.success) {
    if (s.session.isClosed()) {
      await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}\n🛑 Trình duyệt Flow đã đóng, phiên kết thúc.`);
      return endSession(s.ctx.chat.id);
    }
    return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  }
  if (r.kidModel !== undefined) s.kidModel = r.kidModel;
  if (r.scriptSeries !== undefined) s.scriptSeries = r.scriptSeries;
  const info = String(r.productInfo || '');
  for (let start = 0; start < info.length; start += 4000) {
    await s.ctx.reply(`${start === 0 ? '🔎 MÔ TẢ SAU KHI AI ĐỌC LẠI:\n\n' : ''}${info.slice(start, start + 4000)}`);
  }
  await s.ctx.reply(formatProductType(r), afterProductKeyboard(s));
}));

bot.action(/^kid_model:(adult|boy|girl)$/, (ctx) => sessionAction(ctx, 'Đang đổi người mẫu...', async (s) => {
  const key = ctx.match[1];
  const label = KID_MODEL_BUTTONS.find(([k]) => k === key)[1];
  await s.ctx.reply(`👶 Đang chọn "${label}" trong mục Sản phẩm con nít trên Flow...`);
  const r = await s.session.setKidModel(key);
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Sau khi đổi người mẫu' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
  }
  if (!r.success) {
    if (s.session.isClosed()) {
      await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}\n🛑 Trình duyệt Flow đã đóng, phiên kết thúc.`);
      return endSession(s.ctx.chat.id);
    }
    return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  }
  s.kidModel = r.kidModel || s.kidModel;
  const redo = s.scenesProduced ? '\nĐã sản xuất cảnh trước đó -> bấm "Sản xuất lại" để ra cảnh theo người mẫu mới.' : '';
  await s.ctx.reply(`✅ ${formatKidModel(s.kidModel)}${redo}`, afterProductKeyboard(s));
}));

bot.action(/^script_series:(\d+)$/, (ctx) => sessionAction(ctx, 'Đang đổi series kịch bản...', async (s) => {
  const index = Number(ctx.match[1]);
  const chosen = s.scriptSeries?.series?.[index]?.name || `Series ${index + 1}`;
  await s.ctx.reply(`🎭 Đang chọn series kịch bản "${chosen}" trên Flow...`);
  const r = await s.session.setScriptSeries(index);
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Series kịch bản sau khi đổi' : '📸 Trạng thái lúc lỗi' })
      .catch(() => {});
  }
  if (!r.success) {
    if (s.session.isClosed()) {
      await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}\n🛑 Trình duyệt Flow đã đóng, phiên kết thúc.`);
      return endSession(s.ctx.chat.id);
    }
    return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  }
  s.scriptSeries = r.scriptSeries || s.scriptSeries;
  const redo = s.scenesProduced ? '\nĐã sản xuất cảnh trước đó -> bấm "Sản xuất lại" để áp dụng series mới.' : '';
  await s.ctx.reply(`✅ ${formatScriptSeries(s.scriptSeries)}${redo}`, afterProductKeyboard(s));
}));

bot.action('script_series_clear', (ctx) => sessionAction(ctx, 'Đang hủy chọn series...', async (s) => {
  await s.ctx.reply('✖️ Đang bấm "Hủy chọn kịch bản" trên Flow...');
  const r = await s.session.clearSelectedScriptSeries();
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Series kịch bản sau khi hủy chọn' : '📸 Trạng thái lúc lỗi' })
      .catch(() => {});
  }
  if (!r.success) {
    if (s.session.isClosed()) {
      await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}\n🛑 Trình duyệt Flow đã đóng, phiên kết thúc.`);
      return endSession(s.ctx.chat.id);
    }
    return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  }
  s.scriptSeries = r.scriptSeries || { ...s.scriptSeries, selected: -1 };
  const redo = s.scenesProduced ? '\nĐã sản xuất cảnh trước đó -> bấm "Sản xuất lại" để áp dụng khi không dùng series.' : '';
  await s.ctx.reply(`✅ Đã hủy chọn Series kịch bản.${redo}`, afterProductKeyboard(s));
}));

bot.action('product_type_edit', async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.awaiting = { kind: 'productType' };
  touchSession(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('✏️ Gửi dạng sản phẩm mới (VD: "dòng viên ngậm men vi sinh"). Gửi /huy để bỏ qua.');
});

bot.action('description_edit', async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.awaiting = { kind: 'description' };
  touchSession(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('✏️ Gửi mô tả / ý tưởng mới. Bot sẽ thay toàn bộ ô mô tả trên Flow. Gửi /huy để bỏ qua.');
});

bot.action(/^hook:(warning|secret|reversal|dialogue|asmr)$/, (ctx) => sessionAction(ctx, 'Đang đổi bộ hook...', async (s) => {
  const key = ctx.match[1];
  const option = HOOK_OPTIONS[key];
  await s.ctx.reply(`🎣 Đang chọn bộ hook "${option.label}" trên Flow...`);
  const r = await s.session.setHook(key, option.re);
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Bộ hook sau khi đổi' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
  if (!r.success) return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  s.hook = key;
  await s.ctx.reply(`✅ Đã chọn bộ hook ${option.label}.`, afterProductKeyboard(s));
}));

bot.action(/^script_structure:(pov|challenge|expose|emotion)$/, (ctx) => sessionAction(ctx, 'Đang đổi cấu trúc kịch bản...', async (s) => {
  const key = ctx.match[1];
  const option = SCRIPT_STRUCTURE_OPTIONS[key];
  await s.ctx.reply(`🧩 Đang chọn cấu trúc "${option.label}" trên Flow...`);
  const r = await s.session.setScriptStructure(key, option.re);
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Cấu trúc kịch bản sau khi đổi' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
  if (!r.success) return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
  s.scriptStructure = key;
  await s.ctx.reply(`✅ Đã chọn cấu trúc kịch bản ${option.label}.`, afterProductKeyboard(s));
}));

const SCENE_FIELD_NAMES = { dialogue: 'lời thoại', action: 'hành động' };

bot.action(/^scene_edit:(\d+):(dialogue|action)$/, async (ctx) => {
  const s = sessions.get(ctx.chat.id);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  const n = Number(ctx.match[1]);
  const field = ctx.match[2];
  s.awaiting = { kind: 'scene', n, field };
  touchSession(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply(`✏️ Gửi ${SCENE_FIELD_NAMES[field]} mới cho CẢNH ${n} (bot sẽ thay toàn bộ nội dung ô, rồi bấm "LƯU NỘI DUNG"). Gửi /huy để bỏ qua.`);
});

// Người dùng gửi nội dung mới cho mục đang chờ (dạng sản phẩm / nội dung cảnh).
async function handleAwaitingText(ctx, s, text) {
  const awaiting = s.awaiting;
  s.awaiting = null;
  if (/^\/?(huy|hủy|cancel)$/i.test(text)) {
    return ctx.reply('Đã bỏ qua, giữ nguyên nội dung.', afterProductKeyboard(s));
  }
  if (s.busy) return ctx.reply('Bot đang xử lý, đợi xong rồi bấm nút sửa lại nhé.');
  if (awaiting.kind === 'scene') return runSceneEdit(ctx, s, awaiting, text);
  if (awaiting.kind === 'description') return runDescriptionEdit(ctx, s, text);
  s.busy = true;
  clearTimeout(s.timer);
  try {
    await ctx.reply(`⌨️ Đang điền dạng sản phẩm "${text}" vào Flow...`);
    const r = await s.session.setProductType(text);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Sau khi sửa dạng sản phẩm' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (!r.success) return ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
    await ctx.reply(`✅ Đã cập nhật.\n${formatProductType(r)}`, afterProductKeyboard(s));
  } finally {
    s.busy = false;
    touchSession(ctx.chat.id);
  }
}

async function runDescriptionEdit(ctx, s, text) {
  s.busy = true;
  clearTimeout(s.timer);
  try {
    await ctx.reply('⌨️ Đang cập nhật mô tả / ý tưởng trên Flow...');
    const r = await s.session.setDescription(text);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? '📸 Mô tả sau khi cập nhật' : '📸 Trạng thái lúc lỗi' }).catch(() => {});
    if (!r.success) return ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
    await ctx.reply('✅ Đã cập nhật mô tả / ý tưởng.', afterProductKeyboard(s));
  } finally {
    s.busy = false;
    touchSession(ctx.chat.id);
  }
}

async function runSceneEdit(ctx, s, { n, field }, text) {
  s.busy = true;
  clearTimeout(s.timer);
  try {
    await ctx.reply(`⌨️ Đang sửa ${SCENE_FIELD_NAMES[field]} cảnh ${n} trên Flow và bấm "LƯU NỘI DUNG"...`);
    const r = await s.session.editScene(n, field, text);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? `📸 Cảnh ${n} sau khi lưu — review lại nhé` : '📸 Trạng thái lúc lỗi' })
        .catch(() => ctx.replyWithDocument({ source: r.screenshotPath }).catch(() => {}));
    }
    if (!r.success) return ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, afterProductKeyboard(s));
    const note = r.saved ? '' : '\n⚠️ Chưa thấy nội dung mới hiện trên thẻ cảnh, kiểm tra ảnh chụp giúp mình.';
    await ctx.reply(`✅ Đã lưu ${SCENE_FIELD_NAMES[field]} cảnh ${n}.${note}\nẢnh cảnh chưa vẽ lại; muốn ra ảnh mới theo nội dung này thì bấm "Sản xuất lại".`, afterProductKeyboard(s));
  } finally {
    s.busy = false;
    touchSession(ctx.chat.id);
  }
}

bot.action('scene_cancel', async (ctx) => {
  const chatId = ctx.chat.id;
  const s = sessions.get(chatId);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng.').catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi xong rồi hủy nhé.').catch(() => {});
  await ctx.answerCbQuery('Đã hủy').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endSession(chatId);
  await ctx.reply('❌ Đã hủy và đóng trình duyệt Flow. Gửi ảnh mới bất kỳ lúc nào.');
});

// ===== Flow Mẹ & Bé (group CHAT_MEVABE_ID) =====
// Gửi 2 ảnh (sản phẩm trước, chi tiết sau) -> chọn bé trai / bé gái + loại sản phẩm -> chọn tài khoản ->
// bot tải 3 ảnh lên Flow 2, bấm AI QUÉT ẢNH, gửi kết quả để duyệt -> bấm Sản xuất -> nhận video.
// Không đăng TikTok. Dùng chung hàng đợi với flow Review (mỗi lúc chỉ 1 Chrome chạy Flow).
const mevabe = new Composer();
const mevabeDrafts = new Map(); // chatId -> { images, pendingDownloads, menuTimer, kid, category, duration }
const mevabeSessions = new Map(); // chatId -> { ctx, session, busy, timer, job }
const MB_KIDS = { boy: '👦 Bé trai', girl: '👧 Bé gái' };
const MB_CATS = { fashion: '👕 Áo quần', tpcn: '💊 TPCN' };
// Chỉ dùng khi loại sản phẩm là TPCN (mục "Ai cầm sản phẩm trên tay?" của Flow)
const MB_HOLDERS = { mom: '👩 Mẹ cầm', kid: '🧒 Bé cầm' };
const MB_DURATIONS = Object.fromEntries(Object.entries(MEVABE_DURATIONS)
  .map(([key, option]) => [key, `⏱️ ${option.label}`]));
const holderRow = (category, holder, prefix) => (category === 'tpcn'
  ? [Object.entries(MB_HOLDERS).map(([key, text]) => Markup.button.callback(`${holder === key ? '✅ ' : ''}${text}`, `${prefix}:${key}`))]
  : []);
const optionsText = (job) => `${MB_KIDS[job.kid]} • ${MEVABE_CATEGORIES[job.category].label}${job.category === 'tpcn' ? ` • ${MB_HOLDERS[job.holder || 'mom']}` : ''} • ${MB_DURATIONS[job.duration || '15s']}`;

function mevabeMenu(draft) {
  const caption =
    `👶 VIDEO MẸ & BÉ — đã nhận ${draft.images.length === 2 ? '2 ảnh (1: sản phẩm, 2: chi tiết)' : '1 ảnh sản phẩm'}\n\n` +
    `Người mẫu: ${draft.kid ? MB_KIDS[draft.kid] : '⚠️ chưa chọn'}\n` +
    `Loại sản phẩm: ${MEVABE_CATEGORIES[draft.category].label}\n` +
    (draft.category === 'tpcn' ? `Người cầm sản phẩm: ${MB_HOLDERS[draft.holder]}\n` : '') + '\n' +
    `Thời lượng: ${MB_DURATIONS[draft.duration]}\n\n` +
    (draft.kid ? 'Bấm 🚀 Bắt đầu để chạy.' : 'Chọn bé trai hoặc bé gái trước khi bắt đầu.');
  const pick = (map, selected, prefix) => Object.entries(map)
    .map(([key, text]) => Markup.button.callback(`${selected === key ? '✅ ' : ''}${text}`, `${prefix}:${key}`));
  return {
    caption,
    keyboard: Markup.inlineKeyboard([
      pick(MB_KIDS, draft.kid, 'mb_kid'),
      pick(MB_CATS, draft.category, 'mb_cat'),
      ...holderRow(draft.category, draft.holder, 'mb_holder'),
      pick(MB_DURATIONS, draft.duration, 'mb_duration'),
      [Markup.button.callback('🚀 Bắt đầu', 'mb_start'), Markup.button.callback('❌ Hủy', 'mb_cancel')]
    ])
  };
}

async function editMevabeMenu(ctx, draft) {
  const menu = mevabeMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
}

mevabe.start((ctx) => ctx.reply(
  '👶 Group tạo video Mẹ & Bé (không đăng TikTok).\n\n' +
  '1. Gửi 1 ảnh sản phẩm (có thể gửi thêm ảnh chi tiết sau, không bắt buộc).\n' +
  '2. Chọn bé trai / bé gái và loại sản phẩm, bấm Bắt đầu.\n' +
  '3. Xem mô tả AI quét được, bấm 🎬 Sản xuất để xem trước ảnh các cảnh, ưng thì bấm 🎬 Tạo video.\n' +
  '4. Bot gửi video về group khi render xong.'
));

mevabe.on('photo', async (ctx) => {
  const chatId = ctx.chat.id;
  if (mevabeSessions.has(chatId)) return ctx.reply('⚠️ Đang có một video Mẹ & Bé chưa xong. Bấm Hoàn thành / Đóng phiên ở tin trước rồi gửi ảnh mới.');
  let draft = mevabeDrafts.get(chatId);
  if (!draft) {
    draft = { images: [], pendingDownloads: 0, menuTimer: null, kid: null, category: 'fashion', holder: 'mom', duration: '15s' };
    mevabeDrafts.set(chatId, draft);
  }
  if (draft.images.length + draft.pendingDownloads >= 2) {
    return ctx.reply('⚠️ Mỗi video nhận tối đa 2 ảnh (sản phẩm, chi tiết). Bấm ❌ Hủy để gửi bộ ảnh mới.');
  }
  draft.pendingDownloads++;
  clearTimeout(draft.menuTimer);
  try {
    const best = ctx.message.photo[ctx.message.photo.length - 1];
    const dest = path.join(DOWNLOAD_DIR, `mevabe_${chatId}_${Date.now()}_${ctx.message.message_id}.jpg`);
    await downloadTelegramPhoto(ctx, best.file_id, dest);
    draft.images.push({ messageId: ctx.message.message_id, path: dest });
  } catch (err) {
    console.error('Lỗi nhận ảnh Mẹ & Bé:', hideToken(err.message));
    ctx.reply(`❌ Không tải được ảnh từ Telegram sau 4 lần thử (mạng tới Telegram đang chập chờn), gửi lại ảnh này giúp mình: ${hideToken(err.message)}`);
  } finally {
    draft.pendingDownloads--;
  }
  if (mevabeDrafts.get(chatId) !== draft) return;
  // Gộp album: đợi 1.5s không có ảnh mới rồi mới hiện menu
  clearTimeout(draft.menuTimer);
  draft.menuTimer = setTimeout(async () => {
    if (mevabeDrafts.get(chatId) !== draft || draft.pendingDownloads > 0) return;
    if (draft.images.length === 0) return;
    draft.images.sort((a, b) => a.messageId - b.messageId);
    const menu = mevabeMenu(draft);
    await ctx.reply(menu.caption, menu.keyboard).catch(() => {});
  }, 1500);
});

mevabe.action(/^mb_kid:(boy|girl)$/, async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.kid = ctx.match[1];
  await ctx.answerCbQuery(MB_KIDS[draft.kid]).catch(() => {});
  await editMevabeMenu(ctx, draft);
});

mevabe.action(/^mb_cat:(fashion|tpcn)$/, async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.category = ctx.match[1];
  await ctx.answerCbQuery(MB_CATS[draft.category]).catch(() => {});
  await editMevabeMenu(ctx, draft);
});

mevabe.action(/^mb_holder:(mom|kid)$/, async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.holder = ctx.match[1];
  await ctx.answerCbQuery(MB_HOLDERS[draft.holder]).catch(() => {});
  await editMevabeMenu(ctx, draft);
});

mevabe.action(/^mb_duration:(15s|16s)$/, async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.duration = ctx.match[1];
  await ctx.answerCbQuery(`Đã chọn ${MEVABE_DURATIONS[draft.duration].label}`).catch(() => {});
  await editMevabeMenu(ctx, draft);
});

mevabe.action('mb_cancel', async (ctx) => {
  clearTimeout(mevabeDrafts.get(ctx.chat.id)?.menuTimer);
  mevabeDrafts.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hủy.').catch(() => {});
  await ctx.editMessageText('❌ Đã hủy. Gửi ảnh mới bất kỳ lúc nào.').catch(() => {});
});

function mevabeReady(ctx, draft) {
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!').then(() => false);
  if (draft.pendingDownloads > 0 || draft.images.length === 0) return ctx.answerCbQuery('Cần ít nhất 1 ảnh sản phẩm!').then(() => false);
  if (!draft.kid) return ctx.answerCbQuery('Chọn bé trai hoặc bé gái trước!', { show_alert: true }).then(() => false);
  return Promise.resolve(true);
}

// Màn chọn tài khoản: tên (email) + credit của từng tài khoản có link Flow Mẹ & Bé.
// Hiện ngay với credit lần trước (nếu có), rồi lấy credit mới và sửa lại tin nhắn.
// "💳 625 · 📅 50/ngày": credit Flow còn lại và credit ngày còn lại
function mevabeCreditText(acc, { short = false } = {}) {
  const c = acc.credits;
  if (acc.dir === activeProfileDir) return `⏳ đang bận${c && !short ? ` (lần trước: ${c.flow} credits)` : ''}`;
  if (acc.error && !c) return '⚠️ lỗi lấy credit';
  if (!c) return '⏳ đang kiểm tra...';
  const daily = c.daily != null ? ` · 📅 ${c.daily}${short ? '/ngày' : ' credit ngày'}` : '';
  const empty = (c.flow || 0) + (c.daily || 0) === 0 ? ' ⚠️ hết' : '';
  return `💳 ${c.flow}${short ? '' : ' credits'}${daily}${empty}`;
}

function mevabeChooser(draft) {
  const list = draft.accounts?.list || listMevabeAccounts().map((acc) => ({ ...acc, credits: lastCredits.get(acc.dir) }));
  const loading = draft.accounts?.status !== 'ok';
  const rows = list.map((acc) => [Markup.button.callback(
    `${acc.id}. ${accountName(acc)} — ${mevabeCreditText(acc, { short: true })}${expiryLabel(acc, { short: true })}`, `mb_acc:${acc.id}`)]);
  rows.push([Markup.button.callback('🔄 Cập nhật credit', 'mb_credits'), Markup.button.callback('🔙 Quay lại', 'mb_back')]);
  const lines = list.map((acc) => `${acc.id}. ${escapeMd(accountName(acc))}\n     ${mevabeCreditText(acc)}${expiryLabel(acc)}`);
  return {
    caption: `👤 *CHỌN TÀI KHOẢN GOOGLE FLOW (MẸ & BÉ)*${loading ? '\n⏳ đang cập nhật credit...' : ''}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows)
  };
}

async function showMevabeChooser(ctx, draft, { force = false } = {}) {
  draft.view = 'chooser';
  draft.accounts = { status: 'loading', list: draft.accounts?.list };
  const first = mevabeChooser(draft);
  await ctx.editMessageText(first.caption, { parse_mode: 'Markdown', ...first.keyboard }).catch(() => {});
  const chatId = ctx.chat.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const list = await loadAccounts({ force, list: listMevabeAccounts() }).catch(() => null);
  if (!list || mevabeDrafts.get(chatId) !== draft || draft.view !== 'chooser') return;
  draft.accounts = { status: 'ok', list };
  const view = mevabeChooser(draft);
  await ctx.telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
}

mevabe.action('mb_start', async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!await mevabeReady(ctx, draft)) return;
  if (!listMevabeAccounts().length) {
    return ctx.answerCbQuery('Chưa có link Flow Mẹ & Bé trong .env (FLOW_TOOL_2_URL / FLOW_TOOL_2__N)', { show_alert: true });
  }
  await ctx.answerCbQuery().catch(() => {});
  await showMevabeChooser(ctx, draft);
});

mevabe.action('mb_credits', async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (draft.accounts?.status === 'loading') return ctx.answerCbQuery('Đang kiểm tra credit, đợi chút...');
  await ctx.answerCbQuery('Đang cập nhật credit...').catch(() => {});
  await showMevabeChooser(ctx, draft, { force: true });
});

mevabe.action('mb_back', async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  if (draft) draft.view = 'menu';
  if (draft) await editMevabeMenu(ctx, draft);
});

mevabe.action(/^mb_acc:(\d+)$/, async (ctx) => {
  const draft = mevabeDrafts.get(ctx.chat.id);
  if (!await mevabeReady(ctx, draft)) return;
  const account = listMevabeAccounts().find((a) => a.id === ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Tài khoản này không còn link Flow Mẹ & Bé.', { show_alert: true });
  account.credits = draft.accounts?.list?.find((a) => a.id === account.id)?.credits || lastCredits.get(account.dir);
  return startMevabeJob(ctx, draft, account);
});

async function startMevabeJob(ctx, draft, account) {
  const chatId = ctx.chat.id;
  if (!claimDraft(mevabeDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  clearTimeout(draft.menuTimer);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, video này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🚀 BẮT ĐẦU VIDEO MẸ & BÉ\n👤 ${accountName(account)}\n${optionsText(draft)}\n` +
    `📥 Bot tải ảnh lên Flow và cho AI quét ảnh, xong sẽ gửi để bạn duyệt trước khi sản xuất.${queued}`
  ).catch(() => {});
  queue.push({
    kind: 'mevabe', ctx, account, kid: draft.kid, category: draft.category, holder: draft.holder, duration: draft.duration,
    imagePaths: draft.images.sort((a, b) => a.messageId - b.messageId).map((i) => i.path)
  });
  processQueue();
}

function mevabeReviewKeyboard(job) {
  const cats = Object.entries(MB_CATS)
    .map(([key, text]) => Markup.button.callback(`${job.category === key ? '✅ ' : ''}${text}`, `mb_setcat:${key}`));
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Sản xuất (tạo ảnh cảnh)', 'mb_produce')],
    cats,
    ...holderRow(job.category, job.holder, 'mb_setholder'),
    Object.entries(MB_DURATIONS).map(([key, text]) => Markup.button.callback(`${job.duration === key ? '✅ ' : ''}${text}`, `mb_setduration:${key}`)),
    [Markup.button.callback('🔄 AI quét lại', 'mb_rescan'), Markup.button.callback('🛑 Đóng phiên', 'mb_close')]
  ]);
}

async function sendMevabeScan(ctx, result, job) {
  if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
    await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Flow sau khi AI quét ảnh' }).catch(() => {});
  }
  const info = String(result.productInfo || '(AI chưa điền mô tả)').slice(0, 3000);
  await ctx.reply(
    `🔎 AI QUÉT ẢNH XONG\n\n🏷️ Loại đồ vật: ${result.productType || '(trống)'}\n\n${info}` +
    (result.incomplete ? '\n\n⚠️ Flow có thể chưa quét xong hẳn, nên bấm "AI quét lại".' : '') +
    `\n\n${optionsText(job)}\n⏸️ Chưa bấm Sản xuất. Thông tin ổn thì bấm 🎬 Sản xuất (tạo ảnh cảnh).`,
    mevabeReviewKeyboard(job)
  );
}

function releaseQueue() {
  activeProfileDir = null;
  isProcessing = false;
  processQueue();
}

async function runMevabeJob(item) {
  const { ctx, account, kid, category, holder, duration, imagePaths } = item;
  let keep = false;
  try {
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    console.log(`⏳ [Mẹ & Bé] Tài khoản ${account.id}: tải ảnh lên Flow 2 và AI quét ảnh...`);
    const result = await startMevabe(imagePaths, {
      kid, category, holder, duration, userDataDir: account.dir, flowUrl: account.flowUrl, onProgress: progressNotifier(ctx)
    });
    if (!result.success) {
      await ctx.reply(`⚠️ ${String(result.message).slice(0, 3500)}`);
      if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      return;
    }
    const chatId = ctx.chat.id;
    mevabeSessions.set(chatId, { ctx, session: result.session, busy: false, timer: null, job: item });
    touchMevabeSession(chatId);
    keep = true;
    await sendMevabeScan(ctx, result, item);
  } catch (error) {
    console.error('Lỗi tác vụ Mẹ & Bé:', error);
    await ctx.reply(`❌ Có lỗi xảy ra: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  } finally {
    if (!keep) releaseQueue();
  }
}

function touchMevabeSession(chatId) {
  const s = mevabeSessions.get(chatId);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (mevabeSessions.get(chatId) !== s || s.busy) return;
    s.ctx.reply(`⌛ Quá ${SESSION_IDLE_MS / 60000} phút không thao tác, bot đã đóng Flow Mẹ & Bé. Gửi ảnh mới để làm lại.`).catch(() => {});
    endMevabeSession(chatId);
  }, SESSION_IDLE_MS);
}

async function endMevabeSession(chatId) {
  const s = mevabeSessions.get(chatId);
  if (!s) return;
  mevabeSessions.delete(chatId);
  clearTimeout(s.timer);
  await s.session.close().catch(() => {});
  releaseQueue();
}

// Callback Telegram chỉ sống ~90s còn render lâu hơn -> trả lời ngay rồi chạy nền.
function mevabeAction(ctx, label, work) {
  const chatId = ctx.chat.id;
  const s = mevabeSessions.get(chatId);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.busy = true;
  clearTimeout(s.timer);
  ctx.answerCbQuery(label).catch(() => {});
  ctx.editMessageReplyMarkup(undefined).catch(() => {});
  work(s).catch(async (e) => {
    console.error('Lỗi phiên Mẹ & Bé:', e);
    await s.ctx.reply(`❌ Lỗi: ${String(e.message).slice(0, 1000)}`).catch(() => {});
  }).finally(() => {
    s.busy = false;
    if (mevabeSessions.get(chatId) === s) touchMevabeSession(chatId);
  });
}

// Đổi loại sản phẩm / người cầm (TPCN) trên Flow đang mở
function mevabeSetOptions(ctx, patch) {
  return mevabeAction(ctx, 'Đang cập nhật trên Flow...', async (s) => {
    const next = { category: s.job.category, holder: s.job.holder || 'mom', duration: s.job.duration || '15s', ...patch };
    const r = await s.session.setOptions(next);
    if (r.success) Object.assign(s.job, next);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? `✅ ${optionsText(s.job)}` : '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    await s.ctx.reply(r.success ? 'Thông tin ổn thì bấm 🎬 Sản xuất (tạo ảnh cảnh).' : `⚠️ ${r.message}`, mevabeReviewKeyboard(s.job));
  });
}

mevabe.action(/^mb_setcat:(fashion|tpcn)$/, (ctx) => mevabeSetOptions(ctx, { category: ctx.match[1] }));
mevabe.action(/^mb_setholder:(mom|kid)$/, (ctx) => mevabeSetOptions(ctx, { holder: ctx.match[1] }));
mevabe.action(/^mb_setduration:(15s|16s)$/, (ctx) => mevabeSetOptions(ctx, { duration: ctx.match[1] }));

mevabe.action('mb_rescan', (ctx) => mevabeAction(ctx, 'AI đang quét lại...', async (s) => {
  const r = await s.session.rescan({ category: s.job.category, holder: s.job.holder, duration: s.job.duration });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, mevabeReviewKeyboard(s.job));
    return;
  }
  await sendMevabeScan(s.ctx, r, s.job);
}));

mevabe.action('mb_close', async (ctx) => {
  const s = mevabeSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  await ctx.answerCbQuery('Đã đóng phiên.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endMevabeSession(ctx.chat.id);
  await ctx.reply('🛑 Đã đóng Flow Mẹ & Bé. Gửi ảnh mới để làm video khác.').catch(() => {});
});

function mevabeScenesKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Tạo video', 'mb_create')],
    [Markup.button.callback('🔄 Tạo lại cảnh', 'mb_produce')],
    [Markup.button.callback('🛑 Hủy', 'mb_close')]
  ]);
}

// Bước 1: tạo ảnh các cảnh, gửi xem trước. KHÔNG tự tạo video.
mevabe.action('mb_produce', (ctx) => mevabeAction(ctx, 'Đang tạo ảnh các cảnh...', async (s) => {
  await s.ctx.reply('🎬 Đang bấm SẢN XUẤT để Flow tạo ảnh các cảnh (vài phút)... Xong bot sẽ gửi ảnh để bạn xem trước.');
  const r = await s.session.produceScenes({ onProgress: progressNotifier(s.ctx) });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (s.session.isClosed()) return endMevabeSession(s.ctx.chat.id);
    await s.ctx.reply('Bạn muốn làm gì tiếp?', r.clicked ? mevabeScenesKeyboard() : mevabeReviewKeyboard(s.job));
    return;
  }
  s.scenesReady = true;
  const imgs = (r.imagePaths || []).filter((p) => fs.existsSync(p));
  if (imgs.length > 1) {
    await s.ctx.replyWithMediaGroup(imgs.slice(0, 10).map((p, i) => ({
      type: 'photo', media: { source: p }, caption: i === 0 ? '🖼️ Ảnh xem trước các cảnh' : undefined
    }))).catch(() => {});
  } else if (imgs.length === 1) {
    await s.ctx.replyWithPhoto({ source: imgs[0] }, { caption: '🖼️ Ảnh xem trước cảnh' }).catch(() => {});
  }
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Storyboard trên Flow' }).catch(() => {});
  }
  const dialogue = (r.dialogues || []).map((d, i) => `Cảnh ${i + 1}: "${d}"`).join('\n');
  await s.ctx.reply(
    `✅ Đã có ${imgs.length || 'các'} ảnh cảnh.${dialogue ? `\n\n💬 Lời thoại:\n${dialogue.slice(0, 3000)}` : ''}\n\n` +
    '⏸️ Chưa tạo video. Ưng thì bấm 🎬 Tạo video, chưa ưng thì 🔄 Tạo lại cảnh, hoặc 🛑 Hủy.',
    mevabeScenesKeyboard()
  );
}));

// Bước 2: chỉ khi người dùng bấm "Tạo video" mới bấm TẠO VIDEO trên Flow.
mevabe.action('mb_create', (ctx) => mevabeAction(ctx, 'Đang tạo video...', async (s) => {
  const chatId = s.ctx.chat.id;
  if (!s.scenesReady) return s.ctx.reply('⚠️ Chưa có ảnh cảnh. Bấm Sản xuất trước.', mevabeReviewKeyboard(s.job));
  await s.ctx.reply(`🎬 Đã bấm TẠO VIDEO, đang đợi Flow render (thường vài phút, tối đa ${Number(process.env.RENDER_TIMEOUT_MIN) || 20} phút)...`);
  const r = await s.session.finalize({
    onProgress: progressNotifier(s.ctx),
    onScreenshot: (source, caption) => s.ctx.replyWithPhoto({ source }, { caption }).catch(() => {})
  });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    // Chưa bấm được TẠO VIDEO và trình duyệt còn mở -> cho chọn lại; còn lại thì đóng phiên.
    if (!r.clicked && !s.session.isClosed()) {
      await s.ctx.reply('Bạn muốn thử lại không?', mevabeScenesKeyboard());
      return;
    }
    if (r.clicked) await s.ctx.reply('ℹ️ Flow có thể vẫn đang render video này, bạn có thể vào tab Videos của project để kiểm tra.').catch(() => {});
    return endMevabeSession(chatId);
  }

  const files = r.files || {};
  let prepared = files.video ? await prepareTelegramVideo(files.video) : null;
  if (prepared?.notVideo) {
    await s.ctx.reply('⚠️ File tải về là ảnh, không phải video. Gửi kèm để kiểm tra.');
    await s.ctx.replyWithDocument({ source: files.video }).catch(() => {});
    prepared = null;
  }
  let videoMsg = null;
  if (prepared) videoMsg = await sendMevabeVideo(s.ctx, prepared.path, `🎞️ Video Mẹ & Bé — ${optionsText(s.job)}`, prepared);
  else if (!files.video) await s.ctx.reply('⚠️ Flow báo xong nhưng bot không tải được video.');
  if (files.captionText) await s.ctx.reply(String(files.captionText).slice(0, 3500)).catch(() => {});
  s.caption = files.captionText || '';
  s.resultMsgIds = []; // video mới, không thay video đã tạo trước đó trong cùng phiên
  await publishResult(s, { label: '🍼 Mẹ & Bé', photos: photosOf(s.job.imagePaths), messages: [videoMsg], text: s.caption });

  // Giữ Flow mở để có thể nâng cấp 1080p (giống flow Review); bấm Hoàn thành mới đóng.
  s.produced = true;
  await s.ctx.reply(
    '✅ Video đã xong. Xem video bên trên: ưng thì có thể nâng cấp lên 1080p Full HD (tốn 3 credits/video), hoặc bấm Hoàn thành.',
    mevabeDoneKeyboard()
  );
}));

async function sendMevabeVideo(ctx, file, caption, prepared = null) {
  prepared = prepared || await prepareTelegramVideo(file);
  const sizeMb = fs.statSync(prepared.path).size / 1024 / 1024;
  if (sizeMb > 49) return ctx.reply(`⚠️ Video ${sizeMb.toFixed(1)}MB vượt giới hạn 50MB của bot Telegram. File nằm tại: ${prepared.path}`);
  return ctx.replyWithVideo({ source: prepared.path }, {
    caption, supports_streaming: true, width: prepared.width, height: prepared.height, duration: prepared.duration
  }).catch(() => ctx.replyWithDocument({ source: prepared.path }, { caption }));
}

function mevabeDoneKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('⬆️ Nâng cấp 1080p (3 credits)', 'mb_up')],
    [Markup.button.callback('✅ Hoàn thành', 'mb_done')]
  ]);
}

// Mỗi số là một thẻ video trên ảnh chụp tab Videos (bấm để bật/tắt).
function mevabePickKeyboard(count, selected) {
  const nums = Array.from({ length: Math.min(count, 30) }, (_, i) => i + 1);
  const rows = [];
  for (let i = 0; i < nums.length; i += 5) {
    rows.push(nums.slice(i, i + 5).map((n) => Markup.button.callback(`${selected.includes(n) ? '✅' : ''}${n}`, `mb_vpick:${n}`)));
  }
  rows.push([Markup.button.callback(`⬆️ Nâng cấp ${selected.length ? `video ${selected.join(', ')}` : '(chưa chọn)'}`, 'mb_vgo')]);
  rows.push([Markup.button.callback('🔄 Chụp lại', 'mb_up'), Markup.button.callback('✅ Hoàn thành', 'mb_done')]);
  return Markup.inlineKeyboard(rows);
}

// Bước 1: vào tab Videos của project, chụp có đánh số để chọn video cần nâng cấp.
mevabe.action('mb_up', (ctx) => mevabeAction(ctx, 'Đang mở tab Videos...', async (s) => {
  if (!s.produced) return s.ctx.reply('⚠️ Chưa có video để nâng cấp. Bấm Sản xuất trước.');
  await s.ctx.reply('📸 Đang vào tab Videos và chụp màn hình để bạn chọn video cần nâng cấp...');
  const list = await s.session.listVideos();
  if (!list.success || !list.count) {
    if (list.screenshotPath && fs.existsSync(list.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: list.screenshotPath }, { caption: '📸 Tab Videos' }).catch(() => {});
    }
    await s.ctx.reply(`⚠️ ${list.success ? 'Không nhận diện được thẻ video nào trong tab Videos' : list.message}`, Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Thử lại', 'mb_up')], [Markup.button.callback('✅ Hoàn thành', 'mb_done')]
    ]));
    return;
  }
  s.pick = { count: list.count, selected: [], cardKeys: list.cardKeys };
  await s.ctx.replyWithPhoto({ source: list.screenshotPath }, {
    caption: `🎞️ Tab Videos có ${list.count} video (đã đánh số vàng).\nBấm số để chọn (bấm lại để bỏ chọn) rồi bấm "Nâng cấp".`,
    ...mevabePickKeyboard(list.count, [])
  });
}));

mevabe.action(/^mb_vpick:(\d+)$/, async (ctx) => {
  const s = mevabeSessions.get(ctx.chat.id);
  if (!s?.pick) return ctx.answerCbQuery('Danh sách video đã hết hạn, bấm Chụp lại.');
  if (s.busy) return ctx.answerCbQuery('Đang xử lý, vui lòng đợi...');
  touchMevabeSession(ctx.chat.id);
  const n = Number(ctx.match[1]);
  const sel = s.pick.selected;
  s.pick.selected = sel.includes(n) ? sel.filter((x) => x !== n) : [...sel, n].sort((a, b) => a - b);
  await ctx.answerCbQuery(sel.includes(n) ? `Bỏ chọn video ${n}` : `Đã chọn video ${n}`).catch(() => {});
  await ctx.editMessageReplyMarkup(mevabePickKeyboard(s.pick.count, s.pick.selected).reply_markup).catch(() => {});
});

// Bước 2: nâng cấp + tải các video đã chọn, gửi về group rồi đóng phiên.
mevabe.action('mb_vgo', (ctx) => {
  const s = mevabeSessions.get(ctx.chat.id);
  if (s?.pick && !s.pick.selected.length) return ctx.answerCbQuery('Hãy bấm chọn ít nhất 1 video.');
  return mevabeAction(ctx, 'Đang nâng cấp lên 1080p...', async (s) => {
    if (!s.pick?.selected.length) return s.ctx.reply('⚠️ Danh sách video đã hết hạn, bấm Chụp lại.', mevabeDoneKeyboard());
    const numbers = [...s.pick.selected];
    await s.ctx.reply(`⏳ Đang nâng cấp và tải video ${numbers.join(', ')} bản 1080p Full HD... (mỗi video khoảng 15-60 giây)`);
    const up = await s.session.downloadUpscaled({
      indexes: numbers.map((n) => n - 1), cardKeys: s.pick.cardKeys, onProgress: progressNotifier(s.ctx)
    });
    if (!up.success || !up.paths?.length) {
      if (up.screenshotPath && fs.existsSync(up.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: up.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      await s.ctx.reply(`⚠️ ${up.message || 'Không tải được video 1080p từ Flow'}\nBạn có thể chụp lại tab Videos để chọn lại, hoặc bấm Hoàn thành.`, Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Chụp lại & chọn video', 'mb_up')], [Markup.button.callback('✅ Hoàn thành', 'mb_done')]
      ]));
      return;
    }
    const { items, tiktokPath } = await buildUpscaledDeliverables([...new Set(up.paths)], numbers, s.ctx);
    const sentMsgs = [];
    for (const item of items) sentMsgs.push(await sendMevabeVideo(s.ctx, item.path, item.caption));
    await publishResult(s, { label: '🍼 Mẹ & Bé • 1080p', photos: photosOf(s.job.imagePaths), messages: finalMessages(items, sentMsgs, tiktokPath), text: s.caption, replace: numbers.includes(1) });
    await s.ctx.reply('✅ Đã gửi video 1080p. Xong video Mẹ & Bé, gửi ảnh mới để làm video tiếp.').catch(() => {});
    await endMevabeSession(s.ctx.chat.id);
  });
});

mevabe.action('mb_done', async (ctx) => {
  const s = mevabeSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  await ctx.answerCbQuery('Đã hoàn thành.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endMevabeSession(ctx.chat.id);
  await ctx.reply('✅ Hoàn thành. Gửi ảnh mới để làm video Mẹ & Bé tiếp.').catch(() => {});
});

// ===== Flow Thời trang nữ (group CHAT_FASHION_ID) =====
// Gửi 2-3 ảnh theo thứ tự (đồ mẫu trái, đồ mẫu phải, chi tiết); ảnh 2 mẫu lấy cố định từ image/anhsp.png
// -> chọn 720p/360p -> chọn tài khoản ->
// bot tải ảnh lên Flow 3, bấm AI QUÉT ẢNH, gửi kết quả để duyệt -> Sản xuất (ảnh cảnh) -> Tạo video.
// Không đăng TikTok. Dùng chung hàng đợi (mỗi lúc chỉ 1 Chrome chạy Flow).
const fashion = new Composer();
const fashionDrafts = new Map(); // chatId -> { images, pendingDownloads, menuTimer, resolution, view, accounts }
const fashionSessions = new Map(); // chatId -> { ctx, session, busy, timer, job }
const FS_IMAGE_LABELS = ['đồ mẫu trái', 'đồ mẫu phải', 'chi tiết'];
const FS_MIN_IMAGES = 2;
const FS_MAX_IMAGES = 3;
const FS_RESOLUTIONS = Object.fromEntries(Object.entries(FASHION_RESOLUTIONS).map(([key, o]) => [key, `🖥️ ${o.label}`]));
const fashionOptionsText = (job) => `👗 Thời trang nữ 12s • ${FS_RESOLUTIONS[job.resolution || '720p']}`;
const fsPick = (selected, prefix) => Object.entries(FS_RESOLUTIONS)
  .map(([key, text]) => Markup.button.callback(`${selected === key ? '✅ ' : ''}${text}`, `${prefix}:${key}`));

function fashionMenu(draft) {
  const n = draft.images.length;
  const list = draft.images.map((_, i) => `  ${i + 1}. ${FS_IMAGE_LABELS[i]}`).join('\n');
  const missing = n < FS_MIN_IMAGES ? `\n⚠️ Cần thêm ảnh: ${FS_IMAGE_LABELS.slice(n, FS_MIN_IMAGES).join(', ')}` : '';
  return {
    caption:
      `👗 VIDEO THỜI TRANG NỮ — ảnh 2 mẫu: image/anhsp.png\nĐã nhận ${n} ảnh:\n${list}${missing}\n\n` +
      `Độ phân giải: ${FS_RESOLUTIONS[draft.resolution]}\n\n` +
      (n >= FS_MIN_IMAGES ? 'Bấm 🚀 Bắt đầu để chạy.' : 'Gửi tiếp ảnh còn thiếu (đúng thứ tự) rồi bấm Bắt đầu.'),
    keyboard: Markup.inlineKeyboard([
      fsPick(draft.resolution, 'fs_res'),
      [Markup.button.callback('🚀 Bắt đầu', 'fs_start'), Markup.button.callback('❌ Hủy', 'fs_cancel')]
    ])
  };
}

async function editFashionMenu(ctx, draft) {
  const menu = fashionMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
}

fashion.start((ctx) => ctx.reply(
  '👗 Group tạo video Thời trang nữ (không đăng TikTok).\n\n' +
  '1. Gửi ảnh theo đúng thứ tự (gửi album hoặc từng ảnh), ảnh 2 mẫu bot tự lấy image/anhsp.png:\n' +
  '   Ảnh 1: đồ của mẫu BÊN TRÁI\n   Ảnh 2: đồ của mẫu BÊN PHẢI\n   Ảnh 3: chi tiết chất liệu (không bắt buộc)\n' +
  '2. Chọn độ phân giải, bấm Bắt đầu và chọn tài khoản.\n' +
  '3. Xem mô tả AI quét được, bấm 🎬 Sản xuất để xem trước ảnh cảnh, ưng thì bấm 🎬 Tạo video.\n' +
  '4. Bot gửi video về group khi render xong.'
));

fashion.on('photo', async (ctx) => {
  const chatId = ctx.chat.id;
  if (fashionSessions.has(chatId)) return ctx.reply('⚠️ Đang có một video Thời trang chưa xong. Bấm Hoàn thành / Đóng phiên ở tin trước rồi gửi ảnh mới.');
  let draft = fashionDrafts.get(chatId);
  if (!draft) {
    draft = { images: [], pendingDownloads: 0, menuTimer: null, resolution: '720p' };
    fashionDrafts.set(chatId, draft);
  }
  if (draft.images.length + draft.pendingDownloads >= FS_MAX_IMAGES) {
    return ctx.reply(`⚠️ Mỗi video nhận tối đa ${FS_MAX_IMAGES} ảnh (đồ trái, đồ phải, chi tiết). Bấm ❌ Hủy để gửi bộ ảnh mới.`);
  }
  draft.pendingDownloads++;
  clearTimeout(draft.menuTimer);
  try {
    const best = ctx.message.photo[ctx.message.photo.length - 1];
    const dest = path.join(DOWNLOAD_DIR, `fashion_${chatId}_${Date.now()}_${ctx.message.message_id}.jpg`);
    await downloadTelegramPhoto(ctx, best.file_id, dest);
    draft.images.push({ messageId: ctx.message.message_id, path: dest });
  } catch (err) {
    console.error('Lỗi nhận ảnh Thời trang:', hideToken(err.message));
    ctx.reply(`❌ Không tải được ảnh từ Telegram sau 4 lần thử (mạng tới Telegram đang chập chờn), gửi lại ảnh này giúp mình: ${hideToken(err.message)}`);
  } finally {
    draft.pendingDownloads--;
  }
  if (fashionDrafts.get(chatId) !== draft) return;
  // Gộp album: đợi 1.5s không có ảnh mới rồi mới hiện menu
  clearTimeout(draft.menuTimer);
  draft.menuTimer = setTimeout(async () => {
    if (fashionDrafts.get(chatId) !== draft || draft.pendingDownloads > 0 || !draft.images.length) return;
    draft.images.sort((a, b) => a.messageId - b.messageId);
    draft.view = 'menu';
    const menu = fashionMenu(draft);
    await ctx.reply(menu.caption, menu.keyboard).catch(() => {});
  }, 1500);
});

fashion.action(/^fs_res:(720p|360p)$/, async (ctx) => {
  const draft = fashionDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.resolution = ctx.match[1];
  await ctx.answerCbQuery(FS_RESOLUTIONS[draft.resolution]).catch(() => {});
  await editFashionMenu(ctx, draft);
});

fashion.action('fs_cancel', async (ctx) => {
  clearTimeout(fashionDrafts.get(ctx.chat.id)?.menuTimer);
  fashionDrafts.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hủy.').catch(() => {});
  await ctx.editMessageText('❌ Đã hủy. Gửi ảnh mới bất kỳ lúc nào.').catch(() => {});
});

function fashionReady(ctx, draft) {
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!').then(() => false);
  if (draft.pendingDownloads > 0) return ctx.answerCbQuery('Đang nhận ảnh, đợi chút...').then(() => false);
  if (draft.images.length < FS_MIN_IMAGES) {
    return ctx.answerCbQuery(`Cần ít nhất ${FS_MIN_IMAGES} ảnh (đồ trái, đồ phải). Mới có ${draft.images.length}.`, { show_alert: true }).then(() => false);
  }
  return Promise.resolve(true);
}

function fashionChooser(draft) {
  const list = draft.accounts?.list || listFashionAccounts().map((acc) => ({ ...acc, credits: lastCredits.get(acc.dir) }));
  const loading = draft.accounts?.status !== 'ok';
  const rows = list.map((acc) => [Markup.button.callback(
    `${acc.id}. ${accountName(acc)} — ${mevabeCreditText(acc, { short: true })}${expiryLabel(acc, { short: true })}`, `fs_acc:${acc.id}`)]);
  rows.push([Markup.button.callback('🔄 Cập nhật credit', 'fs_credits'), Markup.button.callback('🔙 Quay lại', 'fs_back')]);
  const lines = list.map((acc) => `${acc.id}. ${escapeMd(accountName(acc))}\n     ${mevabeCreditText(acc)}${expiryLabel(acc)}`);
  return {
    caption: `👤 *CHỌN TÀI KHOẢN GOOGLE FLOW (THỜI TRANG)*${loading ? '\n⏳ đang cập nhật credit...' : ''}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows)
  };
}

async function showFashionChooser(ctx, draft, { force = false } = {}) {
  draft.view = 'chooser';
  draft.accounts = { status: 'loading', list: draft.accounts?.list };
  const first = fashionChooser(draft);
  await ctx.editMessageText(first.caption, { parse_mode: 'Markdown', ...first.keyboard }).catch(() => {});
  const chatId = ctx.chat.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const list = await loadAccounts({ force, list: listFashionAccounts() }).catch(() => null);
  if (!list || fashionDrafts.get(chatId) !== draft || draft.view !== 'chooser') return;
  draft.accounts = { status: 'ok', list };
  const view = fashionChooser(draft);
  await ctx.telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
}

fashion.action('fs_start', async (ctx) => {
  const draft = fashionDrafts.get(ctx.chat.id);
  if (!await fashionReady(ctx, draft)) return;
  if (!listFashionAccounts().length) {
    return ctx.answerCbQuery('Chưa có link Flow Thời trang trong .env (FLOW_TOOL_3_URL / FLOW_TOOL_3__N)', { show_alert: true });
  }
  await ctx.answerCbQuery().catch(() => {});
  await showFashionChooser(ctx, draft);
});

fashion.action('fs_credits', async (ctx) => {
  const draft = fashionDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (draft.accounts?.status === 'loading') return ctx.answerCbQuery('Đang kiểm tra credit, đợi chút...');
  await ctx.answerCbQuery('Đang cập nhật credit...').catch(() => {});
  await showFashionChooser(ctx, draft, { force: true });
});

fashion.action('fs_back', async (ctx) => {
  const draft = fashionDrafts.get(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  if (!draft) return;
  draft.view = 'menu';
  await editFashionMenu(ctx, draft);
});

fashion.action(/^fs_acc:(\d+)$/, async (ctx) => {
  const draft = fashionDrafts.get(ctx.chat.id);
  if (!await fashionReady(ctx, draft)) return;
  const account = listFashionAccounts().find((a) => a.id === ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Tài khoản này không còn link Flow Thời trang.', { show_alert: true });
  account.credits = draft.accounts?.list?.find((a) => a.id === account.id)?.credits || lastCredits.get(account.dir);

  const chatId = ctx.chat.id;
  if (!claimDraft(fashionDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  clearTimeout(draft.menuTimer);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, video này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🚀 BẮT ĐẦU VIDEO THỜI TRANG NỮ\n👤 ${accountName(account)}\n${fashionOptionsText(draft)}\n` +
    `📥 Bot tải ${draft.images.length} ảnh lên Flow và cho AI quét ảnh, xong sẽ gửi để bạn duyệt trước khi sản xuất.${queued}`
  ).catch(() => {});
  queue.push({
    kind: 'fashion', ctx, account, resolution: draft.resolution,
    imagePaths: draft.images.sort((a, b) => a.messageId - b.messageId).map((i) => i.path)
  });
  processQueue();
});

function fashionReviewKeyboard(job) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Sản xuất (tạo ảnh cảnh)', 'fs_produce')],
    fsPick(job.resolution, 'fs_setres'),
    [Markup.button.callback('🔄 AI quét lại', 'fs_rescan'), Markup.button.callback('🛑 Đóng phiên', 'fs_close')]
  ]);
}

async function sendFashionScan(ctx, result, job) {
  if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
    await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Flow sau khi AI quét ảnh' }).catch(() => {});
  }
  const info = String(result.productInfo || '(AI chưa điền mô tả)').slice(0, 3000);
  await ctx.reply(
    `🔎 AI QUÉT ẢNH XONG\n\n🏷️ Loại đồ vật: ${result.productType || '(trống)'}\n\n${info}` +
    (result.incomplete ? '\n\n⚠️ Flow có thể chưa quét xong hẳn, nên bấm "AI quét lại".' : '') +
    `\n\n${fashionOptionsText(job)}\n⏸️ Chưa bấm Sản xuất. Thông tin ổn thì bấm 🎬 Sản xuất (tạo ảnh cảnh).`,
    fashionReviewKeyboard(job)
  );
}

async function runFashionJob(item) {
  const { ctx, account, resolution, imagePaths } = item;
  let keep = false;
  try {
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    console.log(`⏳ [Thời trang] Tài khoản ${account.id}: tải ảnh lên Flow 3 và AI quét ảnh...`);
    const result = await startFashion(imagePaths, {
      resolution, userDataDir: account.dir, flowUrl: account.flowUrl, onProgress: progressNotifier(ctx)
    });
    if (!result.success) {
      await ctx.reply(`⚠️ ${String(result.message).slice(0, 3500)}`);
      if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      return;
    }
    const chatId = ctx.chat.id;
    fashionSessions.set(chatId, { ctx, session: result.session, busy: false, timer: null, job: item });
    touchFashionSession(chatId);
    keep = true;
    await sendFashionScan(ctx, result, item);
  } catch (error) {
    console.error('Lỗi tác vụ Thời trang:', error);
    await ctx.reply(`❌ Có lỗi xảy ra: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  } finally {
    if (!keep) releaseQueue();
  }
}

function touchFashionSession(chatId) {
  const s = fashionSessions.get(chatId);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (fashionSessions.get(chatId) !== s || s.busy) return;
    s.ctx.reply(`⌛ Quá ${SESSION_IDLE_MS / 60000} phút không thao tác, bot đã đóng Flow Thời trang. Gửi ảnh mới để làm lại.`).catch(() => {});
    endFashionSession(chatId);
  }, SESSION_IDLE_MS);
}

async function endFashionSession(chatId) {
  const s = fashionSessions.get(chatId);
  if (!s) return;
  fashionSessions.delete(chatId);
  clearTimeout(s.timer);
  await s.session.close().catch(() => {});
  releaseQueue();
}

// Callback Telegram chỉ sống ~90s còn render lâu hơn -> trả lời ngay rồi chạy nền.
function fashionAction(ctx, label, work) {
  const chatId = ctx.chat.id;
  const s = fashionSessions.get(chatId);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.busy = true;
  clearTimeout(s.timer);
  ctx.answerCbQuery(label).catch(() => {});
  ctx.editMessageReplyMarkup(undefined).catch(() => {});
  work(s).catch(async (e) => {
    console.error('Lỗi phiên Thời trang:', e);
    await s.ctx.reply(`❌ Lỗi: ${String(e.message).slice(0, 1000)}`).catch(() => {});
  }).finally(() => {
    s.busy = false;
    if (fashionSessions.get(chatId) === s) touchFashionSession(chatId);
  });
}

fashion.action(/^fs_setres:(720p|360p)$/, (ctx) => fashionAction(ctx, 'Đang cập nhật trên Flow...', async (s) => {
  const resolution = ctx.match[1];
  const r = await s.session.setOptions({ resolution });
  if (r.success) s.job.resolution = resolution;
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: r.success ? `✅ ${fashionOptionsText(s.job)}` : '📸 Trạng thái lúc lỗi' }).catch(() => {});
  }
  await s.ctx.reply(r.success ? 'Thông tin ổn thì bấm 🎬 Sản xuất (tạo ảnh cảnh).' : `⚠️ ${r.message}`, fashionReviewKeyboard(s.job));
}));

fashion.action('fs_rescan', (ctx) => fashionAction(ctx, 'AI đang quét lại...', async (s) => {
  const r = await s.session.rescan({ resolution: s.job.resolution });
  if (!r.success) return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, fashionReviewKeyboard(s.job));
  await sendFashionScan(s.ctx, r, s.job);
}));

fashion.action('fs_close', async (ctx) => {
  const s = fashionSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  await ctx.answerCbQuery('Đã đóng phiên.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endFashionSession(ctx.chat.id);
  await ctx.reply('🛑 Đã đóng Flow Thời trang. Gửi ảnh mới để làm video khác.').catch(() => {});
});

function fashionScenesKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Tạo video', 'fs_create')],
    [Markup.button.callback('🔄 Tạo lại cảnh', 'fs_produce')],
    [Markup.button.callback('🛑 Hủy', 'fs_close')]
  ]);
}

// Bước 1: tạo ảnh cảnh, gửi xem trước. KHÔNG tự tạo video.
fashion.action('fs_produce', (ctx) => fashionAction(ctx, 'Đang tạo ảnh cảnh...', async (s) => {
  await s.ctx.reply('🎬 Đang bấm SẢN XUẤT để Flow tạo ảnh cảnh (vài phút)... Xong bot sẽ gửi ảnh để bạn xem trước.');
  const r = await s.session.produceScenes({ onProgress: progressNotifier(s.ctx) });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (s.session.isClosed()) return endFashionSession(s.ctx.chat.id);
    await s.ctx.reply('Bạn muốn làm gì tiếp?', r.clicked ? fashionScenesKeyboard() : fashionReviewKeyboard(s.job));
    return;
  }
  s.scenesReady = true;
  const imgs = (r.imagePaths || []).filter((p) => fs.existsSync(p));
  if (imgs.length > 1) {
    await s.ctx.replyWithMediaGroup(imgs.slice(0, 10).map((p, i) => ({
      type: 'photo', media: { source: p }, caption: i === 0 ? '🖼️ Ảnh xem trước các cảnh' : undefined
    }))).catch(() => {});
  } else if (imgs.length === 1) {
    await s.ctx.replyWithPhoto({ source: imgs[0] }, { caption: '🖼️ Ảnh xem trước cảnh' }).catch(() => {});
  }
  if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
    await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Storyboard trên Flow' }).catch(() => {});
  }
  const dialogue = (r.dialogues || []).map((d, i) => `Cảnh ${i + 1}: "${d}"`).join('\n');
  await s.ctx.reply(
    `✅ Đã có ${imgs.length || 'các'} ảnh cảnh.${dialogue ? `\n\n💬 Lời thoại:\n${dialogue.slice(0, 3000)}` : ''}\n\n` +
    '⏸️ Chưa tạo video. Ưng thì bấm 🎬 Tạo video, chưa ưng thì 🔄 Tạo lại cảnh, hoặc 🛑 Hủy.',
    fashionScenesKeyboard()
  );
}));

// Bước 2: chỉ khi người dùng bấm "Tạo video" mới bấm TẠO VIDEO trên Flow.
fashion.action('fs_create', (ctx) => fashionAction(ctx, 'Đang tạo video...', async (s) => {
  const chatId = s.ctx.chat.id;
  if (!s.scenesReady) return s.ctx.reply('⚠️ Chưa có ảnh cảnh. Bấm Sản xuất trước.', fashionReviewKeyboard(s.job));
  await s.ctx.reply(`🎬 Đã bấm TẠO VIDEO, đang đợi Flow render (thường vài phút, tối đa ${Number(process.env.RENDER_TIMEOUT_MIN) || 20} phút)...`);
  const r = await s.session.finalize({
    onProgress: progressNotifier(s.ctx),
    onScreenshot: (source, caption) => s.ctx.replyWithPhoto({ source }, { caption }).catch(() => {})
  });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (!r.clicked && !s.session.isClosed()) {
      await s.ctx.reply('Bạn muốn thử lại không?', fashionScenesKeyboard());
      return;
    }
    if (r.clicked) await s.ctx.reply('ℹ️ Flow có thể vẫn đang render video này, bạn có thể vào tab Videos của project để kiểm tra.').catch(() => {});
    return endFashionSession(chatId);
  }

  const files = r.files || {};
  let prepared = files.video ? await prepareTelegramVideo(files.video) : null;
  if (prepared?.notVideo) {
    await s.ctx.reply('⚠️ File tải về là ảnh, không phải video. Gửi kèm để kiểm tra.');
    await s.ctx.replyWithDocument({ source: files.video }).catch(() => {});
    prepared = null;
  }
  let videoMsg = null;
  if (prepared) videoMsg = await sendMevabeVideo(s.ctx, prepared.path, `🎞️ Video Thời trang nữ — ${fashionOptionsText(s.job)}`, prepared);
  else if (!files.video) await s.ctx.reply('⚠️ Flow báo xong nhưng bot không tải được video.');
  if (files.captionText) await s.ctx.reply(String(files.captionText).slice(0, 3500)).catch(() => {});
  s.caption = files.captionText || '';
  s.resultMsgIds = []; // video mới, không thay video đã tạo trước đó trong cùng phiên
  await publishResult(s, { label: '👗 Thời trang nữ', photos: photosOf(s.job.imagePaths), messages: [videoMsg], text: s.caption });

  s.produced = true;
  await s.ctx.reply(
    '✅ Video đã xong. Ưng thì có thể nâng cấp lên 1080p Full HD (tốn 3 credits/video), hoặc bấm Hoàn thành.',
    fashionDoneKeyboard()
  );
}));

function fashionDoneKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('⬆️ Nâng cấp 1080p (3 credits)', 'fs_up')],
    [Markup.button.callback('✅ Hoàn thành', 'fs_done')]
  ]);
}

function fashionPickKeyboard(count, selected) {
  const nums = Array.from({ length: Math.min(count, 30) }, (_, i) => i + 1);
  const rows = [];
  for (let i = 0; i < nums.length; i += 5) {
    rows.push(nums.slice(i, i + 5).map((n) => Markup.button.callback(`${selected.includes(n) ? '✅' : ''}${n}`, `fs_vpick:${n}`)));
  }
  rows.push([Markup.button.callback(`⬆️ Nâng cấp ${selected.length ? `video ${selected.join(', ')}` : '(chưa chọn)'}`, 'fs_vgo')]);
  rows.push([Markup.button.callback('🔄 Chụp lại', 'fs_up'), Markup.button.callback('✅ Hoàn thành', 'fs_done')]);
  return Markup.inlineKeyboard(rows);
}

fashion.action('fs_up', (ctx) => fashionAction(ctx, 'Đang mở tab Videos...', async (s) => {
  if (!s.produced) return s.ctx.reply('⚠️ Chưa có video để nâng cấp. Bấm Sản xuất trước.');
  await s.ctx.reply('📸 Đang vào tab Videos và chụp màn hình để bạn chọn video cần nâng cấp...');
  const list = await s.session.listVideos();
  if (!list.success || !list.count) {
    if (list.screenshotPath && fs.existsSync(list.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: list.screenshotPath }, { caption: '📸 Tab Videos' }).catch(() => {});
    }
    await s.ctx.reply(`⚠️ ${list.success ? 'Không nhận diện được thẻ video nào trong tab Videos' : list.message}`, Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Thử lại', 'fs_up')], [Markup.button.callback('✅ Hoàn thành', 'fs_done')]
    ]));
    return;
  }
  s.pick = { count: list.count, selected: [], cardKeys: list.cardKeys };
  await s.ctx.replyWithPhoto({ source: list.screenshotPath }, {
    caption: `🎞️ Tab Videos có ${list.count} video (đã đánh số vàng).\nBấm số để chọn (bấm lại để bỏ chọn) rồi bấm "Nâng cấp".`,
    ...fashionPickKeyboard(list.count, [])
  });
}));

fashion.action(/^fs_vpick:(\d+)$/, async (ctx) => {
  const s = fashionSessions.get(ctx.chat.id);
  if (!s?.pick) return ctx.answerCbQuery('Danh sách video đã hết hạn, bấm Chụp lại.');
  if (s.busy) return ctx.answerCbQuery('Đang xử lý, vui lòng đợi...');
  touchFashionSession(ctx.chat.id);
  const n = Number(ctx.match[1]);
  const sel = s.pick.selected;
  s.pick.selected = sel.includes(n) ? sel.filter((x) => x !== n) : [...sel, n].sort((a, b) => a - b);
  await ctx.answerCbQuery(sel.includes(n) ? `Bỏ chọn video ${n}` : `Đã chọn video ${n}`).catch(() => {});
  await ctx.editMessageReplyMarkup(fashionPickKeyboard(s.pick.count, s.pick.selected).reply_markup).catch(() => {});
});

fashion.action('fs_vgo', (ctx) => {
  const s = fashionSessions.get(ctx.chat.id);
  if (s?.pick && !s.pick.selected.length) return ctx.answerCbQuery('Hãy bấm chọn ít nhất 1 video.');
  return fashionAction(ctx, 'Đang nâng cấp lên 1080p...', async (s) => {
    if (!s.pick?.selected.length) return s.ctx.reply('⚠️ Danh sách video đã hết hạn, bấm Chụp lại.', fashionDoneKeyboard());
    const numbers = [...s.pick.selected];
    await s.ctx.reply(`⏳ Đang nâng cấp và tải video ${numbers.join(', ')} bản 1080p Full HD... (mỗi video khoảng 15-60 giây)`);
    const up = await s.session.downloadUpscaled({
      indexes: numbers.map((n) => n - 1), cardKeys: s.pick.cardKeys, onProgress: progressNotifier(s.ctx)
    });
    if (!up.success || !up.paths?.length) {
      if (up.screenshotPath && fs.existsSync(up.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: up.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      await s.ctx.reply(`⚠️ ${up.message || 'Không tải được video 1080p từ Flow'}\nBạn có thể chụp lại tab Videos để chọn lại, hoặc bấm Hoàn thành.`, Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Chụp lại & chọn video', 'fs_up')], [Markup.button.callback('✅ Hoàn thành', 'fs_done')]
      ]));
      return;
    }
    const { items, tiktokPath } = await buildUpscaledDeliverables([...new Set(up.paths)], numbers, s.ctx);
    const sentMsgs = [];
    for (const item of items) sentMsgs.push(await sendMevabeVideo(s.ctx, item.path, item.caption));
    await publishResult(s, { label: '👗 Thời trang nữ • 1080p', photos: photosOf(s.job.imagePaths), messages: finalMessages(items, sentMsgs, tiktokPath), text: s.caption, replace: numbers.includes(1) });
    await s.ctx.reply('✅ Đã gửi video 1080p. Xong video Thời trang, gửi ảnh mới để làm video tiếp.').catch(() => {});
    await endFashionSession(s.ctx.chat.id);
  });
});

fashion.action('fs_done', async (ctx) => {
  const s = fashionSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  await ctx.answerCbQuery('Đã hoàn thành.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endFashionSession(ctx.chat.id);
  await ctx.reply('✅ Hoàn thành. Gửi ảnh mới để làm video Thời trang tiếp.').catch(() => {});
});

// ===== Flow Thời trang 1 người: video nhảy khoe đồ (group CHAT_SOLO_ID) =====
// Gửi ảnh (mẫu nếu chưa đặt SOLO_MODEL_IMAGE, sản phẩm, chi tiết) -> chọn 720p/360p -> chọn tài khoản ->
// bot tải ảnh lên Flow 4, AI QUÉT ẢNH, dựng prompt nhảy (động tác khác nhau mỗi video) và điền vào ô prompt,
// gửi để duyệt -> Sản xuất (ảnh cảnh) -> Tạo video -> hậu kỳ (tăng tốc, chỉnh màu, làm nét) -> gửi về group.
// Không đăng TikTok. Dùng chung hàng đợi (mỗi lúc chỉ 1 Chrome chạy Flow).
const solo = new Composer();
const soloDrafts = new Map(); // chatId -> { images, pendingDownloads, menuTimer, duration, promptMode, view, accounts }
const soloSessions = new Map(); // chatId -> { ctx, session, busy, timer, job, dance, ... }
const SO_SPEED = Number(process.env.SOLO_SPEED) || 1.15;
// Thời lượng cố định 10s (video lặp 2 lần cho dài ra), độ phân giải luôn 720P HD (bot tự chọn trên Flow).
const SO_PROMPT_MODES = { bot: `🤖 ${SOLO_PROMPT_MODES.bot.label}`, auto: `⚡ ${SOLO_PROMPT_MODES.auto.label}` };
const SO_DEFAULT_PROMPT_MODE = SO_PROMPT_MODES[process.env.SOLO_PROMPT_MODE] ? process.env.SOLO_PROMPT_MODE : 'bot';
// Gửi nguyên văn prompt nhảy về Telegram mỗi khi bot viết / đổi prompt (mặc định tắt, SOLO_SEND_PROMPT=true để mặc định bật)
const SO_DEFAULT_SEND_PROMPT = process.env.SOLO_SEND_PROMPT === 'true';
const soSendPromptButton = (on) => Markup.button.callback(`📝 Gửi prompt về Tele: ${on ? '✅ Bật' : '❌ Tắt'}`, 'so_sendprompt');
// Khẩu hình: ảnh gửi KÈM NỘI DUNG (caption) -> nội dung là lời bài hát, nhân vật nhép đúng lời; ảnh không kèm nội dung -> không nhép.
const SO_LIPSYNC = { off: '😊 Không nhép', on: '💋 Nhép lời' };
const soloOptionsText = (job) =>
  `💃 Thời trang 1 người ${SOLO_DURATIONS[job.duration || SOLO_DEFAULT_DURATION].seconds}s • ${SOLO_RESOLUTIONS['720p'].label} • ${SO_PROMPT_MODES[job.promptMode || 'bot']}` +
  `${(job.promptMode || 'bot') === 'bot' ? ` • ${SO_LIPSYNC[job.lipSync || 'off']}` : ''}`;
const soPick = (selected, prefix, options) => Object.entries(options)
  .map(([key, text]) => Markup.button.callback(`${selected === key ? '✅ ' : ''}${text}`, `${prefix}:${key}`));

// Có SOLO_MODEL_IMAGE thì người dùng chỉ gửi sản phẩm (+ chi tiết)
function soloLabels() {
  return soloModelImage() ? ['sản phẩm', 'chi tiết'] : ['người mẫu', 'sản phẩm', 'chi tiết'];
}
const soloMin = () => soloLabels().length - 1;
const soloMax = () => soloLabels().length;

function newSoloDraft() {
  return {
    images: [], pendingDownloads: 0, menuTimer: null, duration: SOLO_DEFAULT_DURATION, promptMode: SO_DEFAULT_PROMPT_MODE,
    sendPrompt: SO_DEFAULT_SEND_PROMPT, lipSync: 'off', lyrics: []
  };
}

// Hiển thị lời nhép (nhép liền một mạch 0 -> hết video, không ngắt nhịp), cảnh báo nếu lời quá dày (> 2.5 từ/giây).
function soloLyricsText(lines, duration) {
  if (!lines?.length) return '';
  const seconds = SOLO_DURATIONS[duration || SOLO_DEFAULT_DURATION].seconds;
  const [x] = lyricsTimeline(lines, seconds);
  return `🎤 Lời nhép liền một mạch 0–${seconds}s (${x.words} từ, không ngắt nhịp):\n${lines.join('\n')}` +
    (x.words / seconds > 2.5 ? '\n⚠️ Lời hơi dày so với thời lượng, khẩu hình dễ lệch. Nên bớt từ.' : '');
}

function soloMenu(draft) {
  const labels = soloLabels();
  const n = draft.images.length;
  const list = draft.images.map((_, i) => `  ${i + 1}. ${labels[i]}`).join('\n');
  const missing = n < soloMin() ? `\n⚠️ Cần thêm ảnh: ${labels.slice(n, soloMin()).join(', ')}` : '';
  const model = soloModelImage();
  return {
    caption:
      `💃 VIDEO THỜI TRANG 1 NGƯỜI${model ? ` — ảnh mẫu: ${path.relative(__dirname, model)}` : ''}\nĐã nhận ${n} ảnh:\n${list}${missing}\n\n` +
      `Thời lượng: ${SOLO_DURATIONS[SOLO_DEFAULT_DURATION].seconds}s • Độ phân giải: ${SOLO_RESOLUTIONS['720p'].label}\n` +
      `Prompt: ${SO_PROMPT_MODES[draft.promptMode]}${draft.promptMode === 'auto' ? ' (bot không điền ô prompt, Flow tự làm)' : ' (bot viết kịch bản nhảy và điền vào ô prompt)'}\n` +
      (draft.lyrics?.length
        ? (draft.promptMode === 'bot'
          ? `${soloLyricsText(draft.lyrics, draft.duration)}\n`
          : '⚠️ Có lời nhép nhưng đang chọn ⚡ Flow tự prompt: bot không điền prompt nên sẽ KHÔNG nhép. Chọn 🤖 Bot viết prompt để nhép.\n')
        : (process.env.SOLO_AUTO_SING !== 'false' && process.env.SOLO_MUSIC !== 'false' && draft.promptMode === 'bot'
          ? '🎤 Người mẫu tự hát lời tiếng Anh (bot tự chọn) + nhạc nền sôi động. Muốn lời riêng: gửi ảnh KÈM NỘI DUNG là lời bài hát\n'
          : '😊 Không nhép (muốn nhép: gửi ảnh KÈM NỘI DUNG là lời bài hát)\n')) +
      `Gửi prompt về Tele: ${draft.sendPrompt ? 'Bật (bot gửi nguyên văn prompt nhảy vào nhóm)' : 'Tắt'}\n\n` +
      (n >= soloMin() ? 'Bấm 🚀 Bắt đầu để chạy.' : 'Gửi tiếp ảnh còn thiếu (đúng thứ tự) rồi bấm Bắt đầu.'),
    keyboard: Markup.inlineKeyboard([
      soPick(draft.promptMode, 'so_pmode', SO_PROMPT_MODES),
      [soSendPromptButton(draft.sendPrompt)],
      [Markup.button.callback('🚀 Bắt đầu', 'so_start'), Markup.button.callback('❌ Hủy', 'so_cancel')]
    ])
  };
}

solo.start((ctx) => {
  const labels = soloLabels();
  return ctx.reply(
    '💃 Group tạo video Thời trang 1 người (người mẫu nhảy khoe đồ, có thể đăng TikTok bản chuẩn 1x).\n\n' +
    `1. Gửi ảnh theo đúng thứ tự (album hoặc từng ảnh):\n${labels.map((l, i) => `   Ảnh ${i + 1}: ${l}${i === labels.length - 1 ? ' (không bắt buộc)' : ''}`).join('\n')}\n` +
    '2. Video luôn 10s (kết bằng thả tay về tư thế ảnh gốc để lặp 2 lần). Chọn cách làm prompt (🤖 Bot viết prompt / ⚡ Flow tự prompt), bấm Bắt đầu và chọn tài khoản. Độ phân giải luôn 720P HD.\n' +
    '   Gửi ảnh KÈM NỘI DUNG (caption) = lời bài hát -> nhân vật nhép liền một mạch toàn bộ lời suốt video. Chỉ gửi ảnh -> người mẫu tự hát một đoạn lời tiếng Anh bot chọn, kèm nhạc nền sôi động.\n' +
    '3. Bot cho AI quét ảnh, tự viết kịch bản nhảy (mỗi video động tác khác nhau) và điền vào ô prompt. Xem rồi bấm 🎬 Sản xuất, chưa ưng động tác thì 🔀 Đổi động tác.\n' +
    `4. Bot gửi video đã hậu kỳ (nhanh x${SO_SPEED}, chỉnh màu, làm nét) về group. ` +
    (process.env.SOLO_MUSIC !== 'false' ? 'Prompt yêu cầu Flow tự sinh nhạc nền sôi động; video không có tiếng thì bot sẽ báo.' : 'Nhạc bạn tự ghép khi đăng.')
  );
});

// Lời nhép đặt bằng NỘI DUNG GỬI KÈM ẢNH. Ở màn duyệt (đã chạy) có thể sửa lời bằng tin "lời: <câu 1>\n<câu 2>",
// "lời: xóa" để bỏ -> bot dựng lại prompt và điền vào Flow.
solo.hears(/^\s*(lời|loi)\s*:/i, async (ctx) => {
  const chatId = ctx.chat.id;
  const raw = ctx.message.text.replace(/^\s*(lời|loi)\s*:\s*/i, '');
  const clear = !raw.trim() || /^(xóa|xoá|xoa|bỏ|bo|clear)$/i.test(raw.trim());
  const lines = clear ? [] : splitLyrics(raw);

  const s = soloSessions.get(chatId);
  if (s) {
    if (s.busy) return ctx.reply('⏳ Bot đang xử lý, đợi xong rồi gửi lại lời nhé.');
    if (s.produced) return ctx.reply('⚠️ Video này đã tạo xong. Lời mới áp dụng cho video sau: gửi ảnh mới rồi gửi lời.');
    s.busy = true;
    try {
      const r = await s.session.setLyrics(lines);
      if (!r.success) return ctx.reply(`⚠️ ${String(r.message).slice(0, 1000)}`, soloReviewKeyboard(s.job));
      s.job.lyrics = lines;
      if (lines.length) { s.job.lipSync = 'on'; s.job.promptMode = 'bot'; }
      if (r.dance) s.dance = r.dance;
      const status = r.promptFilled ? '✅ Đã điền prompt mới vào Flow.' : r.promptPending
        ? '⏳ Prompt mới sẽ được điền sau khi tạo ảnh cảnh.' : (r.promptError ? `⚠️ Chưa điền được: ${r.promptError}` : '');
      await ctx.reply(`${lines.length ? soloLyricsText(lines, s.job.duration) : '🗑️ Đã bỏ lời nhép.'}\n${status}`, soloReviewKeyboard(s.job));
      await sendSoloPrompt(ctx, s.dance, s.job);
    } finally {
      s.busy = false;
      touchSoloSession(chatId);
    }
    return;
  }

  return ctx.reply('ℹ️ Muốn nhép lời: gửi ảnh sản phẩm (+ chi tiết) KÈM NỘI DUNG là lời bài hát (mỗi dòng 1 câu). Chỉ gửi ảnh thì không nhép.');
});

solo.on('photo', async (ctx) => {
  const chatId = ctx.chat.id;
  if (soloSessions.has(chatId)) return ctx.reply('⚠️ Đang có một video chưa xong. Bấm Hoàn thành / Đóng phiên ở tin trước rồi gửi ảnh mới.');
  let draft = soloDrafts.get(chatId);
  if (!draft) {
    draft = newSoloDraft();
    soloDrafts.set(chatId, draft);
  }
  if (draft.images.length + draft.pendingDownloads >= soloMax()) {
    return ctx.reply(`⚠️ Mỗi video nhận tối đa ${soloMax()} ảnh (${soloLabels().join(', ')}). Bấm ❌ Hủy để gửi bộ ảnh mới.`);
  }
  draft.pendingDownloads++;
  clearTimeout(draft.menuTimer);
  try {
    const best = ctx.message.photo[ctx.message.photo.length - 1];
    const dest = path.join(DOWNLOAD_DIR, `solo_${chatId}_${Date.now()}_${ctx.message.message_id}.jpg`);
    await downloadTelegramPhoto(ctx, best.file_id, dest);
    draft.images.push({ messageId: ctx.message.message_id, path: dest });
    // Nội dung gửi kèm ảnh (album: Telegram để ở ảnh đầu) = lời bài hát cần nhép
    const caption = (ctx.message.caption || '').trim();
    if (caption) {
      draft.lyrics = splitLyrics(caption);
      draft.lipSync = draft.lyrics.length ? 'on' : 'off';
      if (draft.lyrics.length) draft.promptMode = 'bot';
    }
  } catch (err) {
    console.error('Lỗi nhận ảnh Thời trang 1 người:', hideToken(err.message));
    ctx.reply(`❌ Không tải được ảnh từ Telegram sau 4 lần thử (mạng tới Telegram đang chập chờn), gửi lại ảnh này giúp mình: ${hideToken(err.message)}`);
  } finally {
    draft.pendingDownloads--;
  }
  if (soloDrafts.get(chatId) !== draft) return;
  clearTimeout(draft.menuTimer);
  draft.menuTimer = setTimeout(async () => {
    if (soloDrafts.get(chatId) !== draft || draft.pendingDownloads > 0 || !draft.images.length) return;
    draft.images.sort((a, b) => a.messageId - b.messageId);
    draft.view = 'menu';
    const menu = soloMenu(draft);
    await ctx.reply(menu.caption, menu.keyboard).catch(() => {});
  }, 1500);
});

solo.action(/^so_pmode:(bot|auto)$/, async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.promptMode = ctx.match[1];
  await ctx.answerCbQuery(SO_PROMPT_MODES[draft.promptMode]).catch(() => {});
  const menu = soloMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
});

solo.action('so_sendprompt', async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  draft.sendPrompt = !draft.sendPrompt;
  await ctx.answerCbQuery(draft.sendPrompt ? 'Sẽ gửi prompt về Tele' : 'Không gửi prompt về Tele').catch(() => {});
  const menu = soloMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
});

solo.action('so_cancel', async (ctx) => {
  clearTimeout(soloDrafts.get(ctx.chat.id)?.menuTimer);
  soloDrafts.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hủy.').catch(() => {});
  await ctx.editMessageText('❌ Đã hủy. Gửi ảnh mới bất kỳ lúc nào.').catch(() => {});
});

function soloReady(ctx, draft) {
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!').then(() => false);
  if (draft.pendingDownloads > 0) return ctx.answerCbQuery('Đang nhận ảnh, đợi chút...').then(() => false);
  if (draft.images.length < soloMin()) {
    return ctx.answerCbQuery(`Cần ít nhất ${soloMin()} ảnh (${soloLabels().slice(0, soloMin()).join(', ')}). Mới có ${draft.images.length}.`, { show_alert: true }).then(() => false);
  }
  return Promise.resolve(true);
}

function soloChooser(draft) {
  const list = draft.accounts?.list || listSoloAccounts().map((acc) => ({ ...acc, credits: lastCredits.get(acc.dir) }));
  const loading = draft.accounts?.status !== 'ok';
  const rows = list.map((acc) => [Markup.button.callback(
    `${acc.id}. ${accountName(acc)} — ${mevabeCreditText(acc, { short: true })}${expiryLabel(acc, { short: true })}`, `so_acc:${acc.id}`)]);
  rows.push([Markup.button.callback('🔄 Cập nhật credit', 'so_credits'), Markup.button.callback('🔙 Quay lại', 'so_back')]);
  const lines = list.map((acc) => `${acc.id}. ${escapeMd(accountName(acc))}\n     ${mevabeCreditText(acc)}${expiryLabel(acc)}`);
  return {
    caption: `👤 *CHỌN TÀI KHOẢN GOOGLE FLOW (THỜI TRANG 1 NGƯỜI)*${loading ? '\n⏳ đang cập nhật credit...' : ''}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows)
  };
}

async function showSoloChooser(ctx, draft, { force = false } = {}) {
  draft.view = 'chooser';
  draft.accounts = { status: 'loading', list: draft.accounts?.list };
  const first = soloChooser(draft);
  await ctx.editMessageText(first.caption, { parse_mode: 'Markdown', ...first.keyboard }).catch(() => {});
  const chatId = ctx.chat.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const list = await loadAccounts({ force, list: listSoloAccounts() }).catch(() => null);
  if (!list || soloDrafts.get(chatId) !== draft || draft.view !== 'chooser') return;
  draft.accounts = { status: 'ok', list };
  const view = soloChooser(draft);
  await ctx.telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
}

solo.action('so_start', async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  if (!await soloReady(ctx, draft)) return;
  const model = soloModelImage();
  if (model && !fs.existsSync(model)) return ctx.answerCbQuery(`Không thấy ảnh mẫu SOLO_MODEL_IMAGE: ${model}`, { show_alert: true });
  if (!listSoloAccounts().length) {
    return ctx.answerCbQuery('Chưa có link Flow Thời trang 1 người trong .env (FLOW_TOOL_4_URL / FLOW_TOOL_4__N)', { show_alert: true });
  }
  await ctx.answerCbQuery().catch(() => {});
  await showSoloChooser(ctx, draft);
});

solo.action('so_credits', async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (draft.accounts?.status === 'loading') return ctx.answerCbQuery('Đang kiểm tra credit, đợi chút...');
  await ctx.answerCbQuery('Đang cập nhật credit...').catch(() => {});
  await showSoloChooser(ctx, draft, { force: true });
});

solo.action('so_back', async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  if (!draft) return;
  draft.view = 'menu';
  const menu = soloMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
});

solo.action(/^so_acc:(\d+)$/, async (ctx) => {
  const draft = soloDrafts.get(ctx.chat.id);
  if (!await soloReady(ctx, draft)) return;
  const account = listSoloAccounts().find((a) => a.id === ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Tài khoản này không còn link Flow Thời trang 1 người.', { show_alert: true });
  account.credits = draft.accounts?.list?.find((a) => a.id === account.id)?.credits || lastCredits.get(account.dir);

  const chatId = ctx.chat.id;
  if (!claimDraft(soloDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  clearTimeout(draft.menuTimer);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, video này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🚀 BẮT ĐẦU VIDEO THỜI TRANG 1 NGƯỜI\n👤 ${accountName(account)}\n${soloOptionsText(draft)}\n` +
    `📥 Bot tải ${draft.images.length} ảnh lên Flow, cho AI quét ảnh${draft.promptMode === 'auto' ? '' : ' và viết prompt nhảy'}, xong sẽ gửi để bạn duyệt.${queued}`
  ).catch(() => {});
  queue.push({
    kind: 'solo', ctx, account, duration: draft.duration, promptMode: draft.promptMode, sendPrompt: draft.sendPrompt, lipSync: draft.lyrics?.length ? 'on' : 'off', lyrics: draft.lyrics || [],
    imagePaths: draft.images.sort((a, b) => a.messageId - b.messageId).map((i) => i.path)
  });
  processQueue();
});

function soloReviewKeyboard(job) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Sản xuất (tạo ảnh cảnh)', 'so_produce')],
    [Markup.button.callback(job.promptMode === 'auto' ? '🤖 Chuyển sang Bot viết prompt' : '🔀 Đổi động tác', 'so_shuffle')],
    [Markup.button.callback('🔄 AI quét lại', 'so_rescan'), Markup.button.callback('🛑 Đóng phiên', 'so_close')]
  ]);
}

function soloPromptText(r) {
  if (r.promptMode === 'auto') return '⚡ Flow tự prompt: bot KHÔNG điền ô prompt, Flow tự lo phần kịch bản.';
  const moves = (r.dance?.moves || []).map((m) => m.id).join(' → ');
  const lyricNote = r.dance?.lyrics?.length
    ? `\n🎤 ${r.dance.lyricsAuto ? 'Lời tự chọn (tiếng Anh)' : 'Lời nhép'}:\n${r.dance.lyrics.join('\n')}`
    : '';
  const status = r.promptFilled
    ? '✅ Đã điền prompt vào ô "Ô nhập prompt tạo video" trên Flow.'
    : r.promptPending
      ? '⏳ Ô nhập prompt tạo video chỉ hiện sau khi tạo ảnh cảnh: bot sẽ tự điền prompt này sau khi bấm Sản xuất, và kiểm tra lại trước khi Tạo video.'
      : `⚠️ CHƯA điền được prompt vào Flow: ${r.promptError || 'không rõ lỗi'}`;
  return `💃 Động tác: ${moves}${lyricNote}\n${status}`;
}

// Bật "Gửi prompt về Tele" -> gửi nguyên văn prompt nhảy thành 1 tin riêng để dễ copy
async function sendSoloPrompt(ctx, dance, job) {
  if (!job?.sendPrompt || !dance?.prompt) return;
  const head = `📝 PROMPT NHẢY ${dance.seconds}s (${(dance.moves || []).map((m) => m.id).join(' → ')}):\n\n`;
  await ctx.reply((head + dance.prompt).slice(0, 4000)).catch(() => {});
}

async function sendSoloScan(ctx, result, job, { auto = false } = {}) {
  if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
    await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Flow sau khi AI quét ảnh' }).catch(() => {});
  }
  const infoLen = String(result.productInfo || '').length;
  await ctx.reply(
    `🔎 AI QUÉT ẢNH XONG — 🏷️ ${result.productType || '(chưa rõ loại)'} • mô tả ${infoLen ? `${infoLen} ký tự (xem trong ảnh)` : 'trống'}` +
    (result.incomplete ? '\n\n⚠️ Flow có thể chưa quét xong hẳn, nên bấm "AI quét lại".' : '')
  ).catch(() => {});
  // Gửi riêng content + hashtag (không tiêu đề) để copy đăng bài
  const caption = soloScanCaption(result);
  if (caption) await ctx.reply(caption).catch(() => {});
  await sendSoloPrompt(ctx, result.dance, job);
  if (auto) return;
  await ctx.reply(`${soloPromptText(result)}\n\n${soloOptionsText(job)}\n⏸️ Chưa bấm Sản xuất.`, soloReviewKeyboard(job));
}

async function runSoloJob(item) {
  const { ctx, account, duration, promptMode, lipSync, lyrics, imagePaths } = item;
  let keep = false;
  try {
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    console.log(`⏳ [Thời trang 1 người] Tài khoản ${account.id}: tải ảnh lên Flow 4 và AI quét ảnh...`);
    const result = await startSolo(imagePaths, {
      duration, promptMode, lipSync: lipSync === 'on', lyrics: lyrics || [], userDataDir: account.dir, flowUrl: account.flowUrl, onProgress: progressNotifier(ctx)
    });
    if (!result.success) {
      await ctx.reply(`⚠️ ${String(result.message).slice(0, 3500)}`);
      if (result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        await ctx.replyWithPhoto({ source: result.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      return;
    }
    const chatId = ctx.chat.id;
    const s = { ctx, session: result.session, busy: true, timer: null, job: item, dance: result.dance };
    soloSessions.set(chatId, s);
    keep = true;
    // Tự động: quét xong bấm luôn Sản xuất, dừng ở ảnh cảnh để người dùng duyệt rồi bấm Tạo video
    await sendSoloScan(ctx, result, item, { auto: true });
    try {
      await soloProduce(s);
    } catch (e) {
      console.error('Lỗi tự Sản xuất Thời trang 1 người:', hideToken(String(e?.stack || e)));
      await ctx.reply(`❌ Lỗi khi tạo ảnh cảnh: ${String(e.message).slice(0, 1000)}`, soloReviewKeyboard(item)).catch(() => {});
    } finally {
      s.busy = false;
      if (soloSessions.get(chatId) === s) touchSoloSession(chatId);
    }
  } catch (error) {
    console.error('Lỗi tác vụ Thời trang 1 người:', error);
    await ctx.reply(`❌ Có lỗi xảy ra: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  } finally {
    if (!keep) releaseQueue();
  }
}

function touchSoloSession(chatId) {
  const s = soloSessions.get(chatId);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (soloSessions.get(chatId) !== s || s.busy) return;
    s.ctx.reply(`⌛ Quá ${SESSION_IDLE_MS / 60000} phút không thao tác, bot đã đóng Flow Thời trang 1 người. Gửi ảnh mới để làm lại.`).catch(() => {});
    endSoloSession(chatId);
  }, SESSION_IDLE_MS);
}

// Ghi lịch sử động tác khi đã ra video, để các video sau chọn động tác khác.
async function endSoloSession(chatId) {
  const s = soloSessions.get(chatId);
  if (!s) return;
  soloSessions.delete(chatId);
  clearTimeout(s.timer);
  if (s.produced && s.dance) {
    try { recordDanceHistory(s.dance); } catch (e) { console.warn('⚠️ Không ghi được lịch sử động tác:', e.message); }
  }
  await s.session.close().catch(() => {});
  releaseQueue();
}

function soloAction(ctx, label, work) {
  const chatId = ctx.chat.id;
  const s = soloSessions.get(chatId);
  if (!s) return ctx.answerCbQuery('Phiên đã đóng. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (s.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  s.busy = true;
  clearTimeout(s.timer);
  ctx.answerCbQuery(label).catch(() => {});
  ctx.editMessageReplyMarkup(undefined).catch(() => {});
  work(s).catch(async (e) => {
    console.error('Lỗi phiên Thời trang 1 người:', hideToken(String(e?.stack || e)));
    await s.ctx.reply(`❌ Lỗi: ${String(e.message).slice(0, 1000)}`).catch(() => {});
  }).finally(() => {
    s.busy = false;
    if (soloSessions.get(chatId) === s) touchSoloSession(chatId);
  });
}

solo.action('so_rescan', (ctx) => soloAction(ctx, 'AI đang quét lại...', async (s) => {
  const r = await s.session.rescan();
  if (!r.success) return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, soloReviewKeyboard(s.job));
  s.dance = r.dance;
  await sendSoloScan(s.ctx, r, s.job);
}));

solo.action('so_shuffle', (ctx) => soloAction(ctx, 'Đang đổi động tác...', async (s) => {
  const r = await s.session.reshuffle();
  if (!r.success) return s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`, soloReviewKeyboard(s.job));
  s.dance = r.dance;
  s.job.promptMode = 'bot';
  await sendSoloPrompt(s.ctx, r.dance, s.job);
  await s.ctx.reply(`🔀 ĐÃ ĐỔI ĐỘNG TÁC\n\n${soloPromptText(r)}\n\n⏸️ Chưa bấm Sản xuất.`, soloReviewKeyboard(s.job));
}));

solo.action('so_close', async (ctx) => {
  const s = soloSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  await ctx.answerCbQuery('Đã đóng phiên.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endSoloSession(ctx.chat.id);
  await ctx.reply('🛑 Đã đóng Flow Thời trang 1 người. Gửi ảnh mới để làm video khác.').catch(() => {});
});

function soloScenesKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎬 Tạo video', 'so_create')],
    [Markup.button.callback('🔄 Tạo lại cảnh', 'so_produce')],
    [Markup.button.callback('🛑 Hủy', 'so_close')]
  ]);
}

solo.action('so_produce', (ctx) => soloAction(ctx, 'Đang tạo ảnh cảnh...', (s) => soloProduce(s)));

async function soloProduce(s) {
  await s.ctx.reply('🎬 Đang bấm SẢN XUẤT để Flow tạo ảnh cảnh (vài phút)... Xong bot sẽ gửi ảnh để bạn xem trước.');
  const r = await s.session.produceScenes({ onProgress: progressNotifier(s.ctx) });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (s.session.isClosed()) return endSoloSession(s.ctx.chat.id);
    await s.ctx.reply('Bạn muốn làm gì tiếp?', r.clicked ? soloScenesKeyboard() : soloReviewKeyboard(s.job));
    return;
  }
  s.scenesReady = true;
  const imgs = (r.imagePaths || []).filter((p) => fs.existsSync(p));
  if (imgs.length > 1) {
    await s.ctx.replyWithMediaGroup(imgs.slice(0, 10).map((p, i) => ({
      type: 'photo', media: { source: p }, caption: i === 0 ? '🖼️ Ảnh xem trước cảnh' : undefined
    }))).catch(() => {});
  } else if (imgs.length === 1) {
    await s.ctx.replyWithPhoto({ source: imgs[0] }, { caption: '🖼️ Ảnh xem trước cảnh (khung đầu của video)' }).catch(() => {});
  }
  let promptNote = '';
  if (r.dance) {
    promptNote = r.promptFilled
      ? `📝 Đã điền prompt nhảy (${(r.dance.moves || []).map((m) => m.id).join(' → ')}) vào ô "Ô nhập prompt tạo video".\n\n`
      : `⚠️ Chưa điền được prompt nhảy vào ô prompt: ${r.promptError || 'không thấy ô'}. Bấm Tạo video bot sẽ thử điền lại, không được thì sẽ dừng.\n\n`;
  } else if (r.currentPrompt) {
    promptNote = `⚡ Ô prompt đang có prompt Flow tự đưa ra (${r.currentPrompt.length} ký tự, xem trong ảnh).\n\n`;
  } else if (r.promptMode === 'auto') {
    promptNote = '⚡ Flow tự prompt (ô prompt đang trống hoặc bot không đọc được).\n\n';
  }
  if (r.promptShotPath && fs.existsSync(r.promptShotPath)) {
    await s.ctx.replyWithPhoto({ source: r.promptShotPath }, { caption: '📸 Ô nhập prompt tạo video trên Flow (kiểm tra trước khi bấm Tạo video)' })
      .catch(() => s.ctx.replyWithDocument({ source: r.promptShotPath }).catch(() => {}));
  }
  await s.ctx.reply(
    `✅ Đã có ảnh cảnh.\n\n${promptNote}⏸️ Chưa tạo video. Ưng thì bấm 🎬 Tạo video (bot tự nâng 1080p video số 1 rồi gửi content + 3 video), chưa ưng thì 🔄 Tạo lại cảnh, hoặc 🛑 Hủy.`,
    soloScenesKeyboard()
  );
}

// Content + hashtag để đăng: ưu tiên caption Flow trả về ở màn kết quả (nút COPY TOÀN BỘ).
// Flow không có thì bot tự soạn ngắn từ kết quả AI quét ảnh.
const SO_BASE_TAGS = ['#thoitrangnu', '#outfit', '#ootd', '#phoido', '#xuhuong'];
const SO_GARMENT_TAGS = [
  [/áo\s*khoác|jacket|coat/i, '#aokhoac'], [/áo\s*phao|phao/i, '#aophao'], [/cardigan|len\b|áo\s*len/i, '#aolen'],
  [/chân\s*váy/i, '#chanvay'], [/đầm|váy\s*liền/i, '#dam'], [/sơ\s*mi/i, '#somi'], [/quần/i, '#quan'], [/set\b|bộ\s*đồ/i, '#setdo']
];

// Content + hashtag do AI quét của Flow viết sẵn (khung "KẾT QUẢ AI QUÉT ẢNH"). Không có thì trả ''.
function soloScanCaption(scan) {
  const { content, hashtags } = soloSplitScan(scan?.productInfo);
  if (!content && !hashtags.length) return '';
  return [content, hashtags.join(' ')].filter(Boolean).join('\n\n').slice(0, 4000);
}

function soloCaptionText(captionText, scan) {
  // Ưu tiên content + hashtag AI quét viết sẵn
  const fromScan = soloScanCaption(scan);
  if (fromScan) return fromScan;
  const flowText = String(captionText || '').trim();
  if (flowText) {
    const tags = [...new Set(flowText.match(/#[\p{L}\p{N}_]+/gu) || [])];
    const body = flowText.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return [body, tags.join(' ')].filter(Boolean).join('\n\n').slice(0, 4000);
  }
  const info = String(scan?.productInfo || '').replace(/[*#>_`]+/g, ' ').replace(/\s+/g, ' ');
  const nameMatch = info.match(/(?:Tên|Loại)[^:]{0,20}:\s*([^.;]{5,120})/i);
  const name = (nameMatch?.[1] || scan?.productType || 'Outfit mới').trim();
  const text = `${name}\n${info}`;
  const tags = [...new Set([...SO_GARMENT_TAGS.filter(([re]) => re.test(text)).map(([, t]) => t), ...SO_BASE_TAGS])];
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ✨ Lên đồ xinh xỉu, mặc là auto nổi bần bật 💃\n` +
    'Ib ngay để chọn size & màu nha! 🛒\n\n' + tags.slice(0, 8).join(' ');
}

// Hậu kỳ: tăng tốc + chỉnh màu trung tính + làm nét. Lỗi thì trả null (vẫn gửi bản gốc).
// speed = 1: bản chuẩn giữ tốc độ gốc (chỉ chỉnh màu, làm nét). Mỗi tốc độ xuất ra file riêng.
async function soloPost(ctx, file, { speed = SO_SPEED, warnNoAudio = true } = {}) {
  try {
    // Giữ tiếng gốc (nhạc nền Flow tự sinh), tăng tốc nhưng giữ cao độ. SOLO_MUSIC=false thì bỏ tiếng như cũ.
    const keepAudio = process.env.SOLO_MUSIC !== 'false';
    const base = path.join(path.dirname(file), path.basename(file, path.extname(file)));
    const out = `${base}_chuan_${String(speed).replace('.', '_')}x.mp4`;
    const post = await postProcessDance(file, { speed, grade: 'neutral', keepAudio, out });
    if (warnNoAudio && keepAudio && !post.hasAudio) {
      await ctx.reply('🔇 Video Flow trả về KHÔNG có tiếng (Flow/model chưa sinh nhạc nền), bạn cần tự ghép nhạc khi đăng.').catch(() => {});
    }
    return post;
  } catch (e) {
    console.error('⚠️ Hậu kỳ lỗi:', e.message);
    await ctx.reply(`⚠️ Hậu kỳ lỗi, chỉ gửi bản gốc: ${String(e.message).slice(0, 500)}`).catch(() => {});
    return null;
  }
}

solo.action('so_create', (ctx) => soloAction(ctx, 'Đang tạo video...', async (s) => {
  const chatId = s.ctx.chat.id;
  if (!s.scenesReady) return s.ctx.reply('⚠️ Chưa có ảnh cảnh. Bấm Sản xuất trước.', soloReviewKeyboard(s.job));
  await s.ctx.reply(`🎬 Đã bấm TẠO VIDEO, đang đợi Flow render (thường vài phút, tối đa ${Number(process.env.RENDER_TIMEOUT_MIN) || 20} phút)...`);
  const r = await s.session.finalize({
    onProgress: progressNotifier(s.ctx),
    onScreenshot: (source, caption) => s.ctx.replyWithPhoto({ source }, { caption }).catch(() => {})
  });
  if (!r.success) {
    await s.ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`);
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
    }
    if (!r.clicked && !s.session.isClosed()) {
      await s.ctx.reply('Bạn muốn thử lại không?', soloScenesKeyboard());
      return;
    }
    if (r.clicked) await s.ctx.reply('ℹ️ Flow có thể vẫn đang render video này, bạn có thể vào tab Videos của project để kiểm tra.').catch(() => {});
    return endSoloSession(chatId);
  }

  const files = r.files || {};
  s.produced = true;
  // 1) Content + hashtag
  s.caption = soloCaptionText(files.captionText, r.scan);
  await s.ctx.reply(s.caption).catch(() => {});
  // 2) Tự nâng 1080p video số 1 (mới nhất trong tab Videos) -> 3 bản. Tài khoản không có 1080p thì Flow cho
  //    Original size -> bot tự chuẩn hóa lên 1080x1920. Tải lỗi hẳn thì dùng file render vừa tải về.
  await s.ctx.reply('⬆️ Đang nâng cấp video số 1 lên 1080p và tải về (khoảng 15-60 giây)...').catch(() => {});
  const up = await s.session.downloadUpscaled({ indexes: [0], onProgress: progressNotifier(s.ctx) });
  let ok = false;
  if (up.success && up.paths?.length) {
    ok = up.is1080p
      ? await soloDeliver1080(s, up.paths, [1])
      : await soloDeliverNormalized(s, up.paths, [1], { note: 'Tài khoản không nâng được 1080p trên Flow, bot tự chuẩn hóa lên 1080x1920.' });
  } else {
    console.warn('⚠️ Tự nâng 1080p lỗi:', up.message);
    if (files.video && fs.existsSync(files.video)) {
      ok = await soloDeliverNormalized(s, [files.video], [1], { note: `Không nâng được 1080p (${String(up.message || '').slice(0, 200)}), bot dùng video vừa render và tự chuẩn hóa lên 1080x1920.` });
    } else {
      if (up.screenshotPath && fs.existsSync(up.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: up.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      await s.ctx.reply(`⚠️ ${up.message || 'Không tải được video từ Flow'}`).catch(() => {});
    }
  }
  if (ok) return soloOfferTikTok(s);
  await s.ctx.reply('Bạn muốn chọn video khác trong tab Videos không?', soloDoneKeyboard());
}));

// Gửi 3 bản từ video 1080p Flow: gốc 1080p, chuẩn 1x, chuẩn SO_SPEEDx. Trả true nếu đã gửi.
async function soloDeliver1080(s, inputPaths, numbers) {
  const paths = [...new Set(inputPaths)];
  const finals = [];
  for (const [i, p] of paths.entries()) {
    const label = `Video số ${numbers[i] ?? i + 1}`;
    await s.ctx.reply(`✨ Đang hậu kỳ ${label}: bản chuẩn 1x và bản chuẩn ${SO_SPEED}x (chỉnh màu, làm nét)...`).catch(() => {});
    const std1 = await soloPost(s.ctx, p, { speed: 1 });
    const stdFast = SO_SPEED !== 1 ? await soloPost(s.ctx, p, { speed: SO_SPEED, warnNoAudio: false }) : null;
    let finalMsg = await sendMevabeVideo(s.ctx, p, `🎞️ ${label} — 1. BẢN GỐC 1080p`);
    if (std1) finalMsg = await sendMevabeVideo(s.ctx, std1.out, `✨ ${label} — 2. BẢN CHUẨN 1x 1080p (${std1.duration.toFixed(1)}s, chỉnh màu + làm nét)`);
    if (stdFast) await sendMevabeVideo(s.ctx, stdFast.out, `💃 ${label} — 3. BẢN CHUẨN ${SO_SPEED}x 1080p (${stdFast.duration.toFixed(1)}s, nhanh x${SO_SPEED}, chỉnh màu + làm nét)`);
    s.tiktokVideo = std1?.out || p; // TikTok đăng bản chuẩn 1x
    finals.push(finalMsg);
  }
  await publishResult(s, { label: '💃 Thời trang 1 người', photos: photosOf(s.job.imagePaths), messages: finals, text: s.caption });
  return true;
}

// Không có 1080p: chuẩn hóa (phóng 1080x1920, nối nếu nhiều video) rồi gửi 3 bản. Trả true nếu đã gửi.
async function soloDeliverNormalized(s, inputPaths, numbers, { note = '' } = {}) {
  const paths = [...new Set(inputPaths)];
  const label = paths.length > 1 ? `Video ${numbers.join(' + ')} (đã nối)` : `Video số ${numbers[0]}`;
  await s.ctx.reply(`${note ? `ℹ️ ${note}\n` : ''}🎞️ Đang chuẩn hóa${paths.length > 1 ? ` và nối ${paths.length} video theo thứ tự ${numbers.join(' → ')}` : ''}: phóng lên 1080x1920, chuẩn màu BT.709, bitrate cao...`).catch(() => {});
  let norm;
  try {
    norm = await normalizeJoinVideos(paths);
  } catch (e) {
    console.error('⚠️ Chuẩn hóa / nối lỗi:', e.message.split('\n').slice(-3).join(' '));
    await s.ctx.reply(`⚠️ Chuẩn hóa / nối lỗi: ${String(e.message).split('\n').slice(-2).join(' ').slice(0, 500)}\nGửi bản gốc từng video.`).catch(() => {});
    for (const [i, p] of paths.entries()) await sendMevabeVideo(s.ctx, p, `🎞️ Video số ${numbers[i] ?? i + 1} — BẢN GỐC`);
    return false;
  }
  await s.ctx.reply(`✨ Đang hậu kỳ ${label}: bản chuẩn 1x và bản chuẩn ${SO_SPEED}x (chỉnh màu, làm nét)...`).catch(() => {});
  const std1 = await soloPost(s.ctx, norm.standard, { speed: 1 });
  const stdFast = SO_SPEED !== 1 ? await soloPost(s.ctx, norm.standard, { speed: SO_SPEED, warnNoAudio: false }) : null;
  const src = norm.sourceHeight ? `${norm.sourceHeight}p` : 'gốc';
  await sendMevabeVideo(s.ctx, norm.original, `🎞️ ${label} — 1. BẢN GỐC (${src}${norm.joined ? ', đã nối' : ''})`);
  let finalMsg;
  if (std1) finalMsg = await sendMevabeVideo(s.ctx, std1.out, `✨ ${label} — 2. BẢN CHUẨN 1x ${norm.width}x${norm.height} (${std1.duration.toFixed(1)}s, chuẩn hóa + chỉnh màu + làm nét)`);
  else finalMsg = await sendMevabeVideo(s.ctx, norm.standard, `✨ ${label} — 2. BẢN CHUẨN HÓA ${norm.width}x${norm.height}`);
  if (stdFast) await sendMevabeVideo(s.ctx, stdFast.out, `💃 ${label} — 3. BẢN CHUẨN ${SO_SPEED}x ${norm.width}x${norm.height} (${stdFast.duration.toFixed(1)}s, nhanh x${SO_SPEED})`);
  s.tiktokVideo = std1?.out || norm.standard; // TikTok đăng bản chuẩn 1x
  await publishResult(s, { label: '💃 Thời trang 1 người', photos: photosOf(s.job.imagePaths), messages: [finalMsg], text: s.caption });
  return true;
}

function soloDoneKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('⬆️ Nâng cấp 1080p (3 credits)', 'so_up')],
    [Markup.button.callback('🎞️ Chuẩn hóa + nối video (không cần 1080p)', 'so_up')],
    [Markup.button.callback('✅ Hoàn thành', 'so_done')]
  ]);
}

function soloPickKeyboard(count, selected) {
  const nums = Array.from({ length: Math.min(count, 30) }, (_, i) => i + 1);
  const rows = [];
  for (let i = 0; i < nums.length; i += 5) {
    rows.push(nums.slice(i, i + 5).map((n) => Markup.button.callback(`${selected.includes(n) ? '✅' : ''}${n}`, `so_vpick:${n}`)));
  }
  const which = selected.length ? `video ${selected.join(', ')}` : '(chưa chọn)';
  rows.push([Markup.button.callback(`⬆️ Nâng cấp 1080p ${which}`, 'so_vgo')]);
  rows.push([Markup.button.callback(`🎞️ Chuẩn hóa${selected.length > 1 ? ' + nối' : ''} ${which} (không 1080p)`, 'so_vstd')]);
  rows.push([Markup.button.callback('🔄 Chụp lại', 'so_up'), Markup.button.callback('✅ Hoàn thành', 'so_done')]);
  return Markup.inlineKeyboard(rows);
}

solo.action('so_up', (ctx) => soloAction(ctx, 'Đang mở tab Videos...', async (s) => {
  if (!s.produced) return s.ctx.reply('⚠️ Chưa có video để nâng cấp. Bấm Sản xuất trước.');
  await s.ctx.reply('📸 Đang vào tab Videos và chụp màn hình để bạn chọn video cần nâng cấp...');
  const list = await s.session.listVideos();
  if (!list.success || !list.count) {
    if (list.screenshotPath && fs.existsSync(list.screenshotPath)) {
      await s.ctx.replyWithPhoto({ source: list.screenshotPath }, { caption: '📸 Tab Videos' }).catch(() => {});
    }
    await s.ctx.reply(`⚠️ ${list.success ? 'Không nhận diện được thẻ video nào trong tab Videos' : list.message}`, Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Thử lại', 'so_up')], [Markup.button.callback('✅ Hoàn thành', 'so_done')]
    ]));
    return;
  }
  s.pick = { count: list.count, selected: [], cardKeys: list.cardKeys };
  await s.ctx.replyWithPhoto({ source: list.screenshotPath }, {
    caption: `🎞️ Tab Videos có ${list.count} video (đã đánh số vàng).\nBấm số để chọn (bấm lại để bỏ chọn), rồi:\n` +
      '• ⬆️ Nâng cấp 1080p: Flow upscale (tốn credit).\n' +
      '• 🎞️ Chuẩn hóa / nối: tải bản gốc, bot tự phóng lên 1080x1920 + chuẩn màu; chọn nhiều video sẽ nối theo thứ tự số. Dùng cho tài khoản không lên được 1080p.',
    ...soloPickKeyboard(list.count, [])
  });
}));

solo.action(/^so_vpick:(\d+)$/, async (ctx) => {
  const s = soloSessions.get(ctx.chat.id);
  if (!s?.pick) return ctx.answerCbQuery('Danh sách video đã hết hạn, bấm Chụp lại.');
  if (s.busy) return ctx.answerCbQuery('Đang xử lý, vui lòng đợi...');
  touchSoloSession(ctx.chat.id);
  const n = Number(ctx.match[1]);
  const sel = s.pick.selected;
  s.pick.selected = sel.includes(n) ? sel.filter((x) => x !== n) : [...sel, n].sort((a, b) => a - b);
  await ctx.answerCbQuery(sel.includes(n) ? `Bỏ chọn video ${n}` : `Đã chọn video ${n}`).catch(() => {});
  await ctx.editMessageReplyMarkup(soloPickKeyboard(s.pick.count, s.pick.selected).reply_markup).catch(() => {});
});

solo.action('so_vgo', (ctx) => {
  const s = soloSessions.get(ctx.chat.id);
  if (s?.pick && !s.pick.selected.length) return ctx.answerCbQuery('Hãy bấm chọn ít nhất 1 video.');
  return soloAction(ctx, 'Đang nâng cấp lên 1080p...', async (s) => {
    if (!s.pick?.selected.length) return s.ctx.reply('⚠️ Danh sách video đã hết hạn, bấm Chụp lại.', soloDoneKeyboard());
    const numbers = [...s.pick.selected];
    await s.ctx.reply(`⏳ Đang nâng cấp và tải video ${numbers.join(', ')} bản 1080p Full HD... (mỗi video khoảng 15-60 giây)`);
    const up = await s.session.downloadUpscaled({
      indexes: numbers.map((n) => n - 1), cardKeys: s.pick.cardKeys, onProgress: progressNotifier(s.ctx)
    });
    if (!up.success || !up.paths?.length) {
      if (up.screenshotPath && fs.existsSync(up.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: up.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      await s.ctx.reply(`⚠️ ${up.message || 'Không tải được video 1080p từ Flow'}\nBạn có thể chụp lại tab Videos để chọn lại, hoặc bấm Hoàn thành.`, Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Chụp lại & chọn video', 'so_up')], [Markup.button.callback('✅ Hoàn thành', 'so_done')]
      ]));
      return;
    }
    await soloDeliver1080(s, up.paths, numbers);
    await soloOfferTikTok(s);
  });
});

// Chuẩn hóa + nối: không nâng cấp trên Flow, tải bản Original size rồi bot tự xử lý.
// Gửi 3 bản: gốc (đã nối nếu nhiều video), chuẩn 1x (1080x1920, chỉnh màu + làm nét), chuẩn SO_SPEEDx.
solo.action('so_vstd', (ctx) => {
  const s = soloSessions.get(ctx.chat.id);
  if (s?.pick && !s.pick.selected.length) return ctx.answerCbQuery('Hãy bấm chọn ít nhất 1 video.');
  return soloAction(ctx, 'Đang tải video gốc để chuẩn hóa...', async (s) => {
    if (!s.pick?.selected.length) return s.ctx.reply('⚠️ Danh sách video đã hết hạn, bấm Chụp lại.', soloDoneKeyboard());
    const numbers = [...s.pick.selected];
    await s.ctx.reply(`⏳ Đang tải bản gốc video ${numbers.join(', ')} (không nâng cấp 1080p)...`);
    const dl = await s.session.downloadUpscaled({
      indexes: numbers.map((n) => n - 1), cardKeys: s.pick.cardKeys, onProgress: progressNotifier(s.ctx), prefer1080p: false
    });
    if (!dl.success || !dl.paths?.length) {
      if (dl.screenshotPath && fs.existsSync(dl.screenshotPath)) {
        await s.ctx.replyWithPhoto({ source: dl.screenshotPath }, { caption: '📸 Trạng thái Flow khi lỗi' }).catch(() => {});
      }
      await s.ctx.reply(`⚠️ ${dl.message || 'Không tải được video từ Flow'}`, Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Chụp lại & chọn video', 'so_up')], [Markup.button.callback('✅ Hoàn thành', 'so_done')]
      ]));
      return;
    }
    if (!await soloDeliverNormalized(s, dl.paths, numbers)) {
      await s.ctx.reply('Bạn muốn làm gì tiếp?', soloDoneKeyboard());
      return;
    }
    await soloOfferTikTok(s);
  });
});

solo.action('so_done', async (ctx) => {
  const s = soloSessions.get(ctx.chat.id);
  if (s?.busy) return ctx.answerCbQuery('Bot đang xử lý, đợi chút nhé...').catch(() => {});
  const tt = soloTikTok.get(ctx.chat.id);
  if (tt?.busy) return ctx.answerCbQuery('Đang đăng TikTok, đợi chút nhé...').catch(() => {});
  soloTikTok.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hoàn thành.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await endSoloSession(ctx.chat.id);
  await ctx.reply('✅ Hoàn thành. Gửi ảnh mới để làm video tiếp.').catch(() => {});
});

// ===== Thời trang 1 người: đăng TikTok bản chuẩn 1x =====
// Có video -> hỏi Đăng TikTok / Hoàn thành. Chọn đăng -> người dùng gửi link sản phẩm (hoặc "bỏ") -> tự đăng.
// Flow đã đóng (nhả hàng đợi) trong lúc chờ link; chỉ giữ đường dẫn video + caption.
const soloTikTok = new Map(); // chatId -> { video, caption, awaitingLink, busy }

async function soloOfferTikTok(s) {
  const chatId = s.ctx.chat.id;
  const video = s.tiktokVideo;
  await endSoloSession(chatId);
  if (!video || !fs.existsSync(video)) {
    return s.ctx.reply('✅ Đã gửi content + video. Gửi ảnh mới để làm video tiếp.').catch(() => {});
  }
  soloTikTok.set(chatId, { video, caption: s.caption || '', awaitingLink: false, busy: false });
  await s.ctx.reply(`✅ Đã gửi content + 3 video.\nĐăng bản chuẩn 1x lên TikTok không?`, Markup.inlineKeyboard([
    [Markup.button.callback(`📤 Đăng TikTok (bản chuẩn 1x)`, 'so_tt')],
    [Markup.button.callback('✅ Hoàn thành', 'so_done')]
  ])).catch(() => {});
}

solo.action('so_tt', async (ctx) => {
  const tt = soloTikTok.get(ctx.chat.id);
  if (!tt) return ctx.answerCbQuery('Video này không còn chờ đăng. Gửi ảnh mới để làm video khác.', { show_alert: true }).catch(() => {});
  if (tt.busy) return ctx.answerCbQuery('Đang đăng TikTok, đợi chút nhé...').catch(() => {});
  tt.awaitingLink = true;
  tt.awaitingTime = false;
  tt.linkDone = false;
  await ctx.answerCbQuery().catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await ctx.reply('🔗 Gửi link sản phẩm TikTok Shop (hoặc dãy ID sản phẩm) để gắn giỏ hàng.\nGõ "bỏ" nếu muốn đăng không gắn sản phẩm.', Markup.inlineKeyboard([
    [Markup.button.callback('✅ Thôi, Hoàn thành', 'so_done')]
  ])).catch(() => {});
});

function soloTimeKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🚀 Đăng ngay', 'so_tw:0')],
    [Markup.button.callback('⏱️ Sau 30 phút', 'so_tw:30'), Markup.button.callback('⏱️ Sau 1 giờ', 'so_tw:60')],
    [Markup.button.callback('⏱️ Sau 2 giờ', 'so_tw:120'), Markup.button.callback('⏱️ Sau 4 giờ', 'so_tw:240')],
    [Markup.button.callback('✏️ Tự gõ giờ (VD: 20:30 hoặc 25/12 20:30)', 'so_twc')],
    [Markup.button.callback('✅ Thôi, Hoàn thành', 'so_done')]
  ]);
}

// "20:30" (hôm nay, qua rồi thì ngày mai) hoặc "25/12 20:30" / "25/12/2026 20:30"
function soloParseTime(text) {
  const m = String(text).trim().match(/^(?:(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\s+)?([01]?\d|2[0-3])[:hH.]([0-5]\d)$/);
  if (!m) return null;
  const now = new Date();
  const t = new Date(now);
  t.setSeconds(0, 0);
  t.setHours(Number(m[4]), Number(m[5]));
  if (m[1]) {
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : now.getFullYear();
    t.setFullYear(year, Number(m[2]) - 1, Number(m[1]));
    if (!m[3] && t < now) t.setFullYear(year + 1);
  } else if (t <= now) {
    t.setDate(t.getDate() + 1);
  }
  return t;
}

async function soloPostTikTok(ctx, tt, scheduleAt) {
  const chatId = ctx.chat.id;
  tt.busy = true;
  tt.awaitingTime = false;
  const product = tt.product;
  const what = product ? ` (gắn sản phẩm ${product.id}${product.title ? ` — ${product.title}` : ''})` : ' (không gắn sản phẩm)';
  await ctx.reply(scheduleAt
    ? `📤 Đang tải video 1x lên TikTok và hẹn giờ đăng lúc ${formatTime(scheduleAt)}${what}...`
    : `📤 Đang đăng video 1x lên TikTok${what}...`).catch(() => {});
  try {
    const r = await uploadToTikTok({ videoPath: tt.video, caption: tt.caption, product, scheduleAt, autoPost: true, onProgress: progressNotifier(ctx) });
    await ctx.reply(`${r.success ? '✅' : '⚠️'} ${r.message}`).catch(() => {});
    if (r.success) {
      soloTikTok.delete(chatId);
      return ctx.reply('🎉 Xong! Gửi ảnh mới để làm video tiếp.').catch(() => {});
    }
    if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 TikTok Studio' }).catch(() => {});
    }
  } catch (e) {
    console.error('Lỗi đăng TikTok Thời trang 1 người:', hideToken(String(e?.stack || e)));
    await ctx.reply(`⚠️ Lỗi đăng TikTok: ${String(e.message).slice(0, 500)}`).catch(() => {});
  } finally {
    tt.busy = false;
  }
  if (soloTikTok.get(chatId) === tt) {
    await ctx.reply('Bạn muốn thử đăng lại không?', Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Đăng lại (nhập link)', 'so_tt')], [Markup.button.callback('✅ Hoàn thành', 'so_done')]
    ])).catch(() => {});
  }
}

solo.action(/^so_tw:(\d+)$/, async (ctx) => {
  const tt = soloTikTok.get(ctx.chat.id);
  if (!tt) return ctx.answerCbQuery('Video này không còn chờ đăng.', { show_alert: true }).catch(() => {});
  if (tt.busy) return ctx.answerCbQuery('Đang đăng TikTok, đợi chút nhé...').catch(() => {});
  if (!tt.linkDone) return ctx.answerCbQuery('Gửi link sản phẩm (hoặc "bỏ") trước nhé.').catch(() => {});
  const minutes = Number(ctx.match[1]);
  await ctx.answerCbQuery(minutes ? `Hẹn sau ${minutes >= 60 ? `${minutes / 60} giờ` : `${minutes} phút`}` : 'Đăng ngay').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  soloPostTikTok(ctx, tt, minutes ? new Date(Date.now() + minutes * 60000) : null);
});

solo.action('so_twc', async (ctx) => {
  const tt = soloTikTok.get(ctx.chat.id);
  if (!tt || tt.busy) return ctx.answerCbQuery().catch(() => {});
  tt.awaitingTime = true;
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('✏️ Gõ giờ đăng, VD: 20:30 (hôm nay, qua rồi thì ngày mai) hoặc 25/12 20:30.\nTikTok cần cách lúc tải lên ít nhất 15 phút, tối đa 10 ngày.').catch(() => {});
});

solo.on('text', async (ctx, next) => {
  const chatId = ctx.chat.id;
  const tt = soloTikTok.get(chatId);
  if (!tt || (!tt.awaitingLink && !tt.awaitingTime)) return next();
  if (tt.busy) return ctx.reply('⏳ Đang đăng TikTok, đợi chút nhé...');
  const text = ctx.message.text.trim();

  if (tt.awaitingTime) {
    const when = soloParseTime(text);
    if (!when) return ctx.reply('⚠️ Không đọc được giờ. Gõ dạng 20:30 hoặc 25/12 20:30.');
    if (when.getTime() > Date.now() + 10 * 24 * 3600000) return ctx.reply('⚠️ TikTok chỉ cho hẹn tối đa 10 ngày. Gõ giờ khác nhé.');
    return soloPostTikTok(ctx, tt, when);
  }

  let product = null;
  if (!/^(bỏ|bo|không|khong|ko|skip)$/i.test(text)) {
    if (!findTikTokUrl(text) && !/^\d{15,22}$/.test(text)) {
      return ctx.reply('⚠️ Chưa thấy link TikTok trong tin này. Vào sản phẩm trên app TikTok → Chia sẻ → Sao chép liên kết rồi gửi lại (hoặc gõ "bỏ").');
    }
    product = await parseProductLink(text).catch(() => null);
    if (!product) return ctx.reply('⚠️ Không tìm thấy ID sản phẩm trong link này. Gửi lại link khác hoặc gõ "bỏ".');
  }
  tt.product = product;
  tt.awaitingLink = false;
  tt.linkDone = true;
  await ctx.reply(
    `${product ? `✅ Sản phẩm: ${product.id}${product.title ? `\n📦 ${product.title}` : ''}` : '✅ Đăng không gắn sản phẩm.'}\n\n⏰ Đăng lúc nào?`,
    soloTimeKeyboard()
  ).catch(() => {});
});

// ===== Flow Giày (Flow 5, applet "Ghép Sản Phẩm"): 👠 Giày cao gót / 🥿 Giày búp bê / 👟 Giày thể thao (group CHAT_SHOE_ID) =====
// Gửi ảnh sản phẩm (+ chi tiết) -> chọn loại giày -> chọn tài khoản -> bot mở applet (FLOW_TOOL_5_URL / FLOW_TOOL_5__N):
// ô 01 = ảnh mẫu của loại (shoe_presets.json: modelImage), ô 02 = sản phẩm, ô 03 = chi tiết -> Tạo ảnh 9:16 + Quét chi tiết
// -> gửi ảnh 9:16 + content & hashtag -> 🎬 Tạo video -> chọn tài khoản video (FLOW_VIDEO_URL / FLOW_VIDEO__N): ảnh 9:16 làm
// khung đầu, prompt chuyển động theo loại (shoe_prompt.js: buildShoePresetPrompt) -> tải 1080p -> hậu kỳ (shoe_post.js).
// Dùng chung hàng đợi (mỗi lúc chỉ 1 Chrome chạy Flow).
const shoe = new Composer();
const shoeDrafts = new Map(); // chatId -> { images, pendingDownloads, menuTimer, category, view, accounts, failedId }
const shoeFinished = new Map(); // chatId -> { flowFile, caption, category, post, video } để làm lại chữ / đăng TikTok
const shoeRetry = new Map(); // chatId -> { job, failedId }: bước tạo ảnh lỗi -> làm lại bằng tài khoản khác
// Sau khi có ảnh 9:16, Chrome của applet được giữ mở để bấm "Tạo lại" (applet xóa ảnh đã chọn mỗi lần mở lại).
// Phiên giữ hàng đợi (mỗi lúc 1 Chrome) nên tự đóng sau SHOE_SESSION_IDLE_MIN phút không thao tác (mặc định 10).
const shoeSessions = new Map(); // chatId -> { session, ctx, busy, timer }
const SHOE_SESSION_IDLE_MS = (Number(process.env.SHOE_SESSION_IDLE_MIN) || 10) * 60000;
const SH_LABELS = ['sản phẩm', 'chi tiết'];
const shoeSeconds = (category) => SHOE_PRESETS[category]?.seconds || 8;
const shoeLabel = (category) => SHOE_CATEGORIES[category] || '👟 Giày';

// 1 ảnh + content (chú thích ảnh hoặc tin chữ gửi kèm): dùng thẳng ảnh đó làm khung đầu video, bỏ bước ghép ảnh trên applet
const shoeDirect = (draft) => draft.images.length === 1 && !!draft.content?.trim();

function shoeMenu(draft) {
  const direct = shoeDirect(draft);
  const keys = Object.keys(SHOE_CATEGORIES);
  const rows = [];
  for (let i = 0; i < keys.length; i += 2) {
    rows.push(keys.slice(i, i + 2).map((k) => Markup.button.callback(SHOE_CATEGORIES[k], `sh_cat:${k}`)));
  }
  rows.push([Markup.button.callback('❌ Hủy', 'sh_cancel')]);
  return {
    caption: direct
      ? '👠🥿👟 VIDEO GIÀY — đã nhận 1 ảnh + content.\n' +
        'Bot dùng thẳng ảnh này làm khung đầu video (không ghép ảnh trên applet), content bạn gửi làm caption.\n' +
        'Chọn loại giày (chuyển động của video), sau đó chọn tài khoản tạo video.'
      : `👠🥿👟 VIDEO GIÀY — đã nhận ${draft.images.length} ảnh.\n` +
        'Chọn loại giày (mỗi loại có ảnh mẫu và chuyển động riêng), sau đó chọn tài khoản Flow.\n' +
        'Bot ghép giày vào ảnh mẫu thành ảnh 9:16 và quét ảnh chi tiết ra content & hashtag.\n' +
        '💡 Gửi 1 ảnh kèm content (chú thích ảnh hoặc tin nhắn chữ) thì bot tạo video thẳng từ ảnh đó.',
    keyboard: Markup.inlineKeyboard(rows)
  };
}

shoe.start((ctx) => ctx.reply(
  '👠🥿👟 Group tạo video Giày.\n\n' +
  `1. Gửi ảnh theo đúng thứ tự (album hoặc từng ảnh):\n${SH_LABELS.map((l, i) => `   Ảnh ${i + 1}: ${l}${i ? ' (không bắt buộc, không gửi thì quét ảnh sản phẩm)' : ''}`).join('\n')}\n` +
  `2. Chọn loại: ${Object.values(SHOE_CATEGORIES).join(' • ')} rồi chọn tài khoản (applet Ghép Sản Phẩm).\n` +
  '3. Bot ghép giày vào ảnh mẫu của loại đó (ảnh 9:16), quét ảnh chi tiết ra content & hashtag rồi gửi về.\n' +
  '4. Bấm 🎬 Tạo video và chọn tài khoản tạo video (FLOW_VIDEO_URL / FLOW_VIDEO__N): bot tạo video từ ảnh 9:16 theo chuyển động\n' +
  '   của loại giày, lấy bản 1080p, che dấu ✦, gắn logo nhỏ góc trên + thẻ slogan vài giây đầu rồi gửi video hoàn chỉnh.\n\n' +
  '⚡ Có sẵn ảnh 9:16: gửi 1 ảnh kèm content (chú thích ảnh, hoặc tin nhắn chữ ngay sau ảnh) -> chọn loại -> chọn tài khoản\n' +
  '   tạo video: bot bỏ bước ghép ảnh, dùng thẳng ảnh đó làm khung đầu và content đó làm caption.'
));

// Ảnh gửi dạng photo bị Telegram nén (tối đa 1280px); gửi dạng file thì giữ nguyên ảnh gốc như lúc làm tay
shoe.on('photo', (ctx) => addShoeImage(ctx, ctx.message.photo[ctx.message.photo.length - 1].file_id, '.jpg'));
shoe.on('document', async (ctx, next) => {
  const doc = ctx.message.document;
  if (!/^image\//i.test(doc?.mime_type || '')) return next();
  if (doc.file_size > 20 * 1024 * 1024) return ctx.reply('⚠️ File ảnh lớn hơn 20MB, Telegram không cho bot tải. Gửi ảnh nhỏ hơn nhé.');
  const ext = (path.extname(doc.file_name || '') || `.${doc.mime_type.split('/')[1] || 'jpg'}`).toLowerCase();
  return addShoeImage(ctx, doc.file_id, ext);
});

async function addShoeImage(ctx, fileId, ext) {
  const chatId = ctx.chat.id;
  let draft = shoeDrafts.get(chatId);
  if (!draft) {
    draft = { images: [], pendingDownloads: 0, menuTimer: null, category: SHOE_DEFAULT_CATEGORY };
    shoeDrafts.set(chatId, draft);
  }
  if (draft.images.length + draft.pendingDownloads >= SH_LABELS.length) {
    return ctx.reply(`⚠️ Mỗi video nhận tối đa ${SH_LABELS.length} ảnh (${SH_LABELS.join(', ')}). Bấm ❌ Hủy để gửi bộ ảnh mới.`);
  }
  draft.pendingDownloads++;
  clearTimeout(draft.menuTimer);
  try {
    const dest = path.join(DOWNLOAD_DIR, `shoe_${chatId}_${Date.now()}_${ctx.message.message_id}${ext}`);
    await downloadTelegramPhoto(ctx, fileId, dest);
    draft.images.push({ messageId: ctx.message.message_id, path: dest });
    const note = ctx.message.caption?.trim();
    if (note) draft.content = [draft.content, note].filter(Boolean).join('\n');
  } catch (err) {
    console.error('Lỗi nhận ảnh Giày:', hideToken(err.message));
    ctx.reply(`❌ Không tải được ảnh từ Telegram sau 4 lần thử, gửi lại ảnh này giúp mình: ${hideToken(err.message)}`);
  } finally {
    draft.pendingDownloads--;
  }
  if (shoeDrafts.get(chatId) !== draft) return;
  clearTimeout(draft.menuTimer);
  draft.menuTimer = setTimeout(async () => {
    if (shoeDrafts.get(chatId) !== draft || draft.pendingDownloads > 0 || !draft.images.length) return;
    draft.images.sort((a, b) => a.messageId - b.messageId);
    draft.view = 'menu';
    const menu = shoeMenu(draft);
    await ctx.reply(menu.caption, menu.keyboard).catch(() => {});
  }, 1500);
}

shoe.action(/^sh_cat:(\w+)$/, async (ctx) => {
  const draft = shoeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (!SHOE_CATEGORIES[ctx.match[1]]) return ctx.answerCbQuery('Loại giày này không còn, gửi ảnh mới nhé.', { show_alert: true });
  if (draft.pendingDownloads > 0) return ctx.answerCbQuery('Đang nhận ảnh, đợi chút...');
  if (!draft.images.length) return ctx.answerCbQuery('Cần ít nhất 1 ảnh sản phẩm.', { show_alert: true });
  draft.category = ctx.match[1];
  if (shoeDirect(draft)) return startShoeDirect(ctx, draft);
  const model = shoeModelImage(draft.category);
  if (!model || !fs.existsSync(model)) return ctx.answerCbQuery(`Không thấy ảnh mẫu của loại này (shoe_presets.json: modelImage): ${model}`, { show_alert: true });
  if (!listShoeAccounts().length) {
    return ctx.answerCbQuery('Chưa có link applet Ghép Sản Phẩm trong .env (FLOW_TOOL_5_URL / FLOW_TOOL_5__N)', { show_alert: true });
  }
  await ctx.answerCbQuery(shoeLabel(draft.category)).catch(() => {});
  await showShoeChooser(ctx, draft);
});

// Content gửi bằng tin nhắn chữ sau ảnh (trước khi chọn loại) -> ghi vào bộ ảnh đang chờ và hiện lại menu
shoe.on('text', async (ctx, next) => {
  const draft = shoeDrafts.get(ctx.chat.id);
  const f = shoeFinished.get(ctx.chat.id);
  const text = ctx.message.text.trim();
  if (!draft || draft.claimed || f?.awaitingLink || f?.awaitingTime || !text || text.startsWith('/')) return next();
  draft.content = [draft.content, text].filter(Boolean).join('\n');
  if (!draft.view) return; // menu chưa hiện: timer sau ảnh cuối sẽ hiện menu đúng chế độ
  draft.view = 'menu';
  const menu = shoeMenu(draft);
  await ctx.reply(`📝 Đã nhận content.\n\n${menu.caption}`, menu.keyboard).catch(() => {});
});

// Chế độ 1 ảnh + content: không mở applet, chuyển thẳng sang bước tạo video với chính ảnh đó
async function startShoeDirect(ctx, draft) {
  const chatId = ctx.chat.id;
  const imagePath = draft.images[0].path;
  if (!fs.existsSync(imagePath)) return ctx.answerCbQuery('Ảnh đã bị xóa khỏi máy. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  const quick = shoeQuickOnly(draft.category);
  if (!quick && !listVideoAccounts().length) {
    return ctx.answerCbQuery('Chưa có tài khoản tạo video trong .env (FLOW_VIDEO_URL / FLOW_VIDEO__N = link project Flow)', { show_alert: true }).catch(() => {});
  }
  if (!claimDraft(shoeDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery(shoeLabel(draft.category)).catch(() => {});
  clearTimeout(draft.menuTimer);
  shoeFinished.delete(chatId);
  // Ảnh mới thay cho ảnh 9:16 đang chờ: đóng Chrome của applet cũ để nhả hàng đợi
  await endShoeSession(chatId);
  const vd = {
    imagePath, caption: draft.content.trim(), overlays: null, category: draft.category,
    imagePaths: [imagePath], direct: true, view: 'ask', accounts: null
  };
  shoeVideoDrafts.set(chatId, vd);
  console.log(`⚡ [Giày • ${draft.category}] 1 ảnh + content: tạo video thẳng từ ${imagePath}`);
  if (quick) return ctx.editMessageText(shoeVideoAskText(vd), shoeVideoAskKeyboard(vd)).catch(() => {});
  await showShoeVideoChooser(ctx, vd);
}

shoe.action('sh_cancel', async (ctx) => {
  clearTimeout(shoeDrafts.get(ctx.chat.id)?.menuTimer);
  shoeDrafts.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hủy.').catch(() => {});
  await ctx.editMessageText('❌ Đã hủy. Gửi ảnh mới bất kỳ lúc nào.').catch(() => {});
});

function shoeChooser(draft) {
  const list = draft.accounts?.list || listShoeAccounts().map((acc) => ({ ...acc, credits: lastCredits.get(acc.dir) }));
  const loading = draft.accounts?.status !== 'ok';
  const rows = list.map((acc) => [Markup.button.callback(
    `${acc.id === draft.failedId ? '⚠️ ' : ''}${acc.id}. ${accountName(acc)} — ${mevabeCreditText(acc, { short: true })}${expiryLabel(acc, { short: true })}`, `sh_acc:${acc.id}`)]);
  rows.push([Markup.button.callback('🔄 Cập nhật credit', 'sh_credits'), Markup.button.callback('🔙 Quay lại', 'sh_back')]);
  const lines = list.map((acc) => `${acc.id}. ${escapeMd(accountName(acc))}\n     ${mevabeCreditText(acc)}${expiryLabel(acc)}`);
  return {
    caption: `👤 *CHỌN TÀI KHOẢN GHÉP ẢNH* — ${escapeMd(shoeLabel(draft.category))}${loading ? '\n⏳ đang cập nhật credit...' : ''}` +
      `${draft.failedId ? `\n⚠️ Tài khoản ${draft.failedId} vừa lỗi, nên chọn tài khoản khác.` : ''}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows)
  };
}

async function showShoeChooser(ctx, draft, { force = false } = {}) {
  draft.view = 'chooser';
  draft.accounts = { status: 'loading', list: draft.accounts?.list };
  const first = shoeChooser(draft);
  await ctx.editMessageText(first.caption, { parse_mode: 'Markdown', ...first.keyboard }).catch(() => {});
  const chatId = ctx.chat.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const list = await loadAccounts({ force, list: listShoeAccounts() }).catch(() => null);
  if (!list || shoeDrafts.get(chatId) !== draft || draft.view !== 'chooser') return;
  draft.accounts = { status: 'ok', list };
  const view = shoeChooser(draft);
  await ctx.telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
}

shoe.action('sh_credits', async (ctx) => {
  const draft = shoeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (draft.accounts?.status === 'loading') return ctx.answerCbQuery('Đang kiểm tra credit, đợi chút...');
  await ctx.answerCbQuery('Đang cập nhật credit...').catch(() => {});
  await showShoeChooser(ctx, draft, { force: true });
});

shoe.action('sh_back', async (ctx) => {
  const draft = shoeDrafts.get(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  if (!draft) return;
  draft.view = 'menu';
  const menu = shoeMenu(draft);
  await ctx.editMessageText(menu.caption, menu.keyboard).catch(() => {});
});

shoe.action(/^sh_acc:(\d+)$/, async (ctx) => {
  const draft = shoeDrafts.get(ctx.chat.id);
  if (!draft) return ctx.answerCbQuery('Không có tác vụ nào đang chờ. Hãy gửi ảnh mới!');
  if (!draft.images.length || draft.pendingDownloads > 0) return ctx.answerCbQuery('Đang nhận ảnh, đợi chút...');
  const account = listShoeAccounts().find((a) => a.id === ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Tài khoản này không còn link applet Ghép Sản Phẩm.', { show_alert: true });
  account.credits = draft.accounts?.list?.find((a) => a.id === account.id)?.credits || lastCredits.get(account.dir);
  const chatId = ctx.chat.id;
  if (!claimDraft(shoeDrafts, chatId, draft)) return ctx.answerCbQuery('Tác vụ này đã được bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  clearTimeout(draft.menuTimer);
  shoeFinished.delete(chatId);
  // Bộ ảnh mới thay cho ảnh 9:16 đang chờ: đóng Chrome của ảnh cũ để nhả hàng đợi
  shoeVideoDrafts.delete(chatId);
  await endShoeSession(chatId);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, việc này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🚀 BẮT ĐẦU ${shoeLabel(draft.category)}\n👤 ${accountName(account)}\n` +
    `📥 Bot tải ảnh mẫu + ${draft.images.length} ảnh của bạn lên applet, tạo ảnh 9:16 và quét content.${queued}`
  ).catch(() => {});
  queue.push({
    kind: 'shoe', ctx, account, category: draft.category,
    imagePaths: draft.images.sort((a, b) => a.messageId - b.messageId).map((i) => i.path).slice(0, SH_LABELS.length)
  });
  processQueue();
});

function shoeErrorKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🔁 Làm lại bằng tài khoản khác', 'sh_switch')],
    [Markup.button.callback('❌ Bỏ qua', 'sh_rcancel')]
  ]);
}

shoe.action('sh_switch', async (ctx) => {
  const chatId = ctx.chat.id;
  const retry = shoeRetry.get(chatId);
  if (!retry) return ctx.answerCbQuery('Không còn bộ ảnh để làm lại. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  if (shoeDrafts.has(chatId)) return ctx.answerCbQuery('Đang có bộ ảnh mới chờ chọn tài khoản.', { show_alert: true }).catch(() => {});
  const { job, failedId } = retry;
  const images = job.imagePaths.filter((p) => fs.existsSync(p));
  shoeRetry.delete(chatId);
  if (!images.length) return ctx.answerCbQuery('Ảnh gốc đã bị xóa khỏi máy. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  await ctx.answerCbQuery('Chọn tài khoản khác...').catch(() => {});
  const draft = {
    images: images.map((p, i) => ({ messageId: i, path: p })), pendingDownloads: 0, menuTimer: null,
    category: job.category, failedId
  };
  shoeDrafts.set(chatId, draft);
  await showShoeChooser(ctx, draft);
});

shoe.action('sh_rcancel', async (ctx) => {
  shoeRetry.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã bỏ qua.').catch(() => {});
  await ctx.editMessageText('⏭️ Đã bỏ qua. Gửi ảnh mới để làm sản phẩm khác.').catch(() => {});
});

async function runShoeJob(item) {
  const { ctx, account, category, imagePaths } = item;
  let r;
  try {
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    shoeRetry.set(ctx.chat.id, { job: item, failedId: account.id });
    console.log(`⏳ [Giày • ${category}] Tài khoản ${account.id}: ghép giày vào ảnh mẫu + quét chi tiết...`);
    r = await makeShoeImage(imagePaths, { category, userDataDir: account.dir, flowUrl: account.flowUrl, onProgress: progressNotifier(ctx), keepOpen: true });
    if (r.success && r.session) {
      shoeSessions.set(ctx.chat.id, { session: r.session, ctx, busy: false, timer: null });
      touchShoeSession(ctx.chat.id);
    }
  } catch (error) {
    r = { success: false, message: `Lỗi: ${error.message}` };
  } finally {
    // Lỗi -> applet đã đóng trong makeShoeImage, nhả hàng đợi. Thành công -> phiên giữ hàng đợi tới khi endShoeSession
    if (!shoeSessions.has(ctx.chat.id)) releaseQueue();
  }
  try {
    if (!r.success) {
      await ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`).catch(() => {});
      if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
        await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      await ctx.reply('Bạn muốn làm gì tiếp?', shoeErrorKeyboard()).catch(() => {});
      return;
    }
    shoeRetry.delete(ctx.chat.id);
    // Ảnh gửi dạng file để Telegram không nén
    await ctx.replyWithDocument({ source: r.imagePath }, { caption: `${shoeLabel(category)} • ảnh 9:16` }).catch(() => {});
    if (r.postText) await ctx.reply(r.postText.slice(0, 4096)).catch(() => {});
    else if (r.scanError) await ctx.reply(`⚠️ Chưa quét được content & hashtag: ${String(r.scanError).slice(0, 500)}`).catch(() => {});
    // Ưu tiên chữ applet trả riêng (overlays); chưa có thì rút gọn từ câu mở đầu + điểm nổi bật đã quét
    const overlays = r.content?.overlays?.length ? r.content.overlays : captionsFromScan(r.content);
    if (overlays.length) {
      await ctx.reply(`🔤 Chữ giới thiệu trên video (theo cảnh):\n${overlays.map((o, i) => `${i + 1}. ${[o.head, o.sub].filter(Boolean).join(' – ')}`).join('\n')}`).catch(() => {});
    }
    console.log(`✅ [Giày • ${category}] Đã gửi ảnh 9:16 + content${overlays.length ? ` + ${overlays.length} cụm chữ` : ''}`);
    const vd = { imagePath: r.imagePath, caption: r.postText || '', overlays, category, imagePaths, imageAccountId: account.id, view: 'ask', accounts: null };
    shoeVideoDrafts.set(ctx.chat.id, vd);
    await ctx.reply(shoeVideoAskText(vd), shoeVideoAskKeyboard(vd)).catch(() => {});
  } catch (error) {
    console.error('Lỗi gửi ảnh Giày:', hideToken(String(error?.stack || error)));
    await ctx.reply(`❌ Lỗi khi gửi ảnh: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  }
}

function touchShoeSession(chatId) {
  const s = shoeSessions.get(chatId);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (shoeSessions.get(chatId) !== s || s.busy) return;
    console.log(`⌛ [Giày] Quá ${SHOE_SESSION_IDLE_MS / 60000} phút không thao tác, đóng Chrome của applet`);
    endShoeSession(chatId);
  }, SHOE_SESSION_IDLE_MS);
}

// Đóng Chrome của applet (nếu còn) và nhả hàng đợi
async function endShoeSession(chatId) {
  const s = shoeSessions.get(chatId);
  if (!s) return;
  shoeSessions.delete(chatId);
  clearTimeout(s.timer);
  await s.session.close().catch(() => {});
  releaseQueue();
}

// ===== Bước tạo video từ ảnh 9:16 trên trang project Flow (FLOW_VIDEO_URL / FLOW_VIDEO__N) =====
const shoeVideoDrafts = new Map(); // chatId -> { imagePath, caption, category, imagePaths, imageAccountId, view, accounts, failedId }

// Loại quickOnly (🎞️ Video 0 credit): video do bot tự lia/zoom trên ảnh đã ghép, không dùng Flow tạo video
const shoeQuickOnly = (category) => !!SHOE_PRESETS[category]?.quickOnly;
const shoeVideoAskText = (vd) => {
  const src = vd.direct ? 'ảnh bạn gửi' : 'ảnh 9:16 vừa ghép';
  return (shoeQuickOnly(vd.category)
    ? `🎞️ TẠO VIDEO 0 CREDIT ${shoeSeconds(vd.category)}s từ ${src}?\n` +
      'Bot tự lia/zoom 4 cảnh trên ảnh này (không tốn credit Flow, khoảng 1–2 phút) rồi hậu kỳ.\n'
    : `🎬 TẠO VIDEO ${shoeLabel(vd.category)} ${shoeSeconds(vd.category)}s từ ${src}?\n`) +
    (vd.direct ? '' : 'Ảnh chưa ưng thì bấm 🔄 Tạo lại ảnh (ghép lại với cùng ảnh, giữ nguyên content).');
};

function shoeVideoAskKeyboard(vd) {
  const go = shoeQuickOnly(vd?.category)
    ? Markup.button.callback('🎞️ Tạo video 0 credit', 'sh_vquick')
    : Markup.button.callback('🎬 Tạo video', 'sh_vgo');
  return Markup.inlineKeyboard([
    vd?.direct ? [go] : [go, Markup.button.callback('🔄 Tạo lại ảnh', 'sh_regen')],
    [Markup.button.callback('❌ Không tạo video', 'sh_vcancel')]
  ]);
}

// 🎞️ Video 0 credit (loại quickOnly): không dùng Flow, bot tự lia/zoom trên chính ảnh 9:16 vừa ghép (4 cảnh quickShots
// của preset) rồi hậu kỳ như video Flow (logo, chữ theo cảnh hoặc thẻ slogan, nhạc). Không cần Chrome nên không xếp hàng.
shoe.action('sh_vquick', async (ctx) => {
  const chatId = ctx.chat.id;
  const vd = shoeVideoDrafts.get(chatId);
  if (!vd || !fs.existsSync(vd.imagePath)) return ctx.answerCbQuery('Không còn ảnh 9:16. Gửi ảnh mới để làm lại.', { show_alert: true }).catch(() => {});
  if (!shoeQuickOnly(vd.category)) return ctx.answerCbQuery('Loại giày này tạo video bằng Flow (🎬 Tạo video).', { show_alert: true }).catch(() => {});
  if (shoeSessions.get(chatId)?.busy) return ctx.answerCbQuery('Đang tạo lại ảnh, đợi chút nhé...').catch(() => {});
  if (!claimDraft(shoeVideoDrafts, chatId, vd)) return ctx.answerCbQuery('Đã bắt đầu tạo video rồi.').catch(() => {});
  await ctx.answerCbQuery('Đang dựng video nhanh...').catch(() => {});
  shoeFinished.delete(chatId);
  await endShoeSession(chatId);
  const seconds = shoeSeconds(vd.category);
  await ctx.editMessageText(`🎞️ VIDEO 0 CREDIT ${seconds}s\n` +
    '📥 Bot lia/zoom 4 cảnh trên ảnh 9:16 vừa ghép (khoảng 1 phút), rồi hậu kỳ.').catch(() => {});
  const out = path.join(__dirname, 'results', `quick_${vd.category}_${Date.now()}`, 'video_nhanh.mp4');
  let q;
  try {
    console.log(`⏳ [Giày • video 0 credit] Dựng từ ${vd.imagePath}`);
    q = await makeQuickVideo(vd.imagePath, out, { shots: SHOE_PRESETS[vd.category]?.quickShots, seconds });
  } catch (e) {
    console.error('⚠️ Video 0 credit lỗi:', e.message);
    await ctx.reply(`⚠️ Dựng video 0 credit lỗi: ${String(e.message).slice(0, 500)}`).catch(() => {});
    const again = { ...vd, claimed: false, view: 'ask' };
    shoeVideoDrafts.set(chatId, again);
    await ctx.reply(shoeVideoAskText(again), shoeVideoAskKeyboard(again)).catch(() => {});
    return;
  }
  const ok = await shoeDeliver(ctx, q.out, vd.caption, {
    category: vd.category, overlays: vd.overlays, post: { imagePaths: vd.imagePaths }, quick: { steps: q.steps }
  });
  await ctx.reply(ok ? '✅ Xong video 0 credit! Muốn đổi câu slogan khác thì bấm 🎲.' : 'Bạn muốn làm gì tiếp?', shoeFinishedKeyboard()).catch(() => {});
});

// 🔄 Tạo lại ảnh: còn Chrome của applet thì bấm "Tạo lại" ngay trên đó; đã đóng thì làm lại từ đầu
// (tải lại ảnh lên applet) bằng cùng tài khoản và cùng bộ ảnh.
shoe.action('sh_regen', async (ctx) => {
  const chatId = ctx.chat.id;
  const vd = shoeVideoDrafts.get(chatId);
  if (!vd || vd.view !== 'ask') return ctx.answerCbQuery('Không còn ảnh để tạo lại. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  if (vd.direct) return ctx.answerCbQuery('Ảnh này do bạn gửi, không ghép trên applet. Gửi ảnh khác nếu muốn đổi.', { show_alert: true }).catch(() => {});
  const s = shoeSessions.get(chatId);
  if (s) {
    if (s.busy) return ctx.answerCbQuery('Đang tạo lại, đợi chút nhé...').catch(() => {});
    s.busy = true;
    clearTimeout(s.timer);
    vd.view = 'regen';
    await ctx.answerCbQuery('Đang tạo lại ảnh...').catch(() => {});
    await ctx.editMessageText(`🔄 Đang tạo lại ảnh ${shoeLabel(vd.category)} trên applet (cùng ảnh mẫu, sản phẩm và ghi chú)...`).catch(() => {});
    let r;
    try {
      r = await s.session.regenerate({ onProgress: progressNotifier(ctx) });
    } catch (e) {
      r = { success: false, message: `Lỗi: ${e.message}` };
    } finally {
      s.busy = false;
    }
    if (r.success) {
      vd.imagePath = r.imagePath;
      await ctx.replyWithDocument({ source: r.imagePath }, { caption: `${shoeLabel(vd.category)} • ảnh 9:16 (tạo lại)` }).catch(() => {});
      console.log(`✅ [Giày • ${vd.category}] Đã gửi ảnh 9:16 tạo lại`);
    } else {
      await ctx.reply(`⚠️ Tạo lại chưa được: ${String(r.message).slice(0, 3000)}\nẢnh trước vẫn dùng được để tạo video.`).catch(() => {});
      if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
        await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      if (r.closed) await endShoeSession(chatId);
    }
    if (shoeSessions.get(chatId) === s) touchShoeSession(chatId);
    if (shoeVideoDrafts.get(chatId) === vd) {
      vd.view = 'ask';
      await ctx.reply(shoeVideoAskText(vd), shoeVideoAskKeyboard(vd)).catch(() => {});
    }
    return;
  }
  const account = listShoeAccounts().find((a) => a.id === vd.imageAccountId);
  const images = (vd.imagePaths || []).filter((p) => fs.existsSync(p));
  if (!account || !images.length) {
    return ctx.answerCbQuery('Không làm lại được (tài khoản hoặc ảnh gốc không còn). Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  }
  if (!claimDraft(shoeVideoDrafts, chatId, vd)) return ctx.answerCbQuery('Đã bắt đầu rồi.').catch(() => {});
  await ctx.answerCbQuery('Làm lại từ đầu...').catch(() => {});
  account.credits = lastCredits.get(account.dir);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, việc này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🔄 Chrome của applet đã đóng, bot làm lại từ đầu ${shoeLabel(vd.category)}\n👤 ${accountName(account)}\n` +
    `📥 Tải lại ảnh mẫu + ${images.length} ảnh lên applet, tạo ảnh 9:16 và quét content.${queued}`
  ).catch(() => {});
  queue.push({ kind: 'shoe', ctx, account, category: vd.category, imagePaths: images });
  processQueue();
});

function shoeVideoChooser(vd) {
  const list = vd.accounts?.list || listVideoAccounts().map((acc) => ({ ...acc, credits: lastCredits.get(acc.dir) }));
  const loading = vd.accounts?.status !== 'ok';
  const rows = list.map((acc) => [Markup.button.callback(
    `${acc.id === vd.failedId ? '⚠️ ' : ''}${acc.id}. ${accountName(acc)} — ${mevabeCreditText(acc, { short: true })}${expiryLabel(acc, { short: true })}`, `sh_vacc:${acc.id}`)]);
  rows.push([Markup.button.callback('🔄 Cập nhật credit', 'sh_vcredits'), Markup.button.callback('🔙 Quay lại', 'sh_vback')]);
  const lines = list.map((acc) => `${acc.id}. ${escapeMd(accountName(acc))}\n     ${mevabeCreditText(acc)}${expiryLabel(acc)}`);
  return {
    caption: `👤 *CHỌN TÀI KHOẢN TẠO VIDEO* — ${escapeMd(shoeLabel(vd.category))} ${shoeSeconds(vd.category)}s` +
      `${loading ? '\n⏳ đang cập nhật credit...' : ''}` +
      `${vd.failedId ? `\n⚠️ Tài khoản ${vd.failedId} vừa lỗi, nên chọn tài khoản khác.` : ''}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows)
  };
}

async function showShoeVideoChooser(ctx, vd, { force = false } = {}) {
  vd.view = 'chooser';
  vd.accounts = { status: 'loading', list: vd.accounts?.list };
  const first = shoeVideoChooser(vd);
  await ctx.editMessageText(first.caption, { parse_mode: 'Markdown', ...first.keyboard }).catch(() => {});
  const chatId = ctx.chat.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const list = await loadAccounts({ force, list: listVideoAccounts() }).catch(() => null);
  if (!list || shoeVideoDrafts.get(chatId) !== vd || vd.view !== 'chooser') return;
  vd.accounts = { status: 'ok', list };
  const view = shoeVideoChooser(vd);
  await ctx.telegram.editMessageText(chatId, messageId, undefined, view.caption, { parse_mode: 'Markdown', ...view.keyboard }).catch(() => {});
}

shoe.action(/^sh_(vgo|vretry)$/, async (ctx) => {
  const vd = shoeVideoDrafts.get(ctx.chat.id);
  if (!vd) return ctx.answerCbQuery('Không còn ảnh chờ tạo video. Gửi ảnh mới để làm lại.', { show_alert: true });
  if (shoeQuickOnly(vd.category)) return ctx.answerCbQuery('Loại 🎞️ Video 0 credit không dùng Flow tạo video, bấm 🎞️ Tạo video 0 credit.', { show_alert: true }).catch(() => {});
  if (!listVideoAccounts().length) {
    return ctx.answerCbQuery('Chưa có tài khoản tạo video trong .env (FLOW_VIDEO_URL / FLOW_VIDEO__N = link project Flow)', { show_alert: true });
  }
  await ctx.answerCbQuery().catch(() => {});
  await showShoeVideoChooser(ctx, vd);
});

shoe.action('sh_vcredits', async (ctx) => {
  const vd = shoeVideoDrafts.get(ctx.chat.id);
  if (!vd) return ctx.answerCbQuery('Không còn ảnh chờ tạo video.');
  if (vd.accounts?.status === 'loading') return ctx.answerCbQuery('Đang kiểm tra credit, đợi chút...');
  await ctx.answerCbQuery('Đang cập nhật credit...').catch(() => {});
  await showShoeVideoChooser(ctx, vd, { force: true });
});

shoe.action('sh_vback', async (ctx) => {
  const vd = shoeVideoDrafts.get(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => {});
  if (!vd) return;
  vd.view = 'ask';
  await ctx.editMessageText(shoeVideoAskText(vd), shoeVideoAskKeyboard(vd)).catch(() => {});
});

shoe.action('sh_vcancel', async (ctx) => {
  if (shoeSessions.get(ctx.chat.id)?.busy) return ctx.answerCbQuery('Đang tạo lại ảnh, đợi chút nhé...').catch(() => {});
  shoeVideoDrafts.delete(ctx.chat.id);
  await endShoeSession(ctx.chat.id);
  await ctx.answerCbQuery('Đã bỏ qua.').catch(() => {});
  await ctx.editMessageText('⏭️ Không tạo video. Gửi ảnh mới để làm sản phẩm khác.').catch(() => {});
});

shoe.action(/^sh_vacc:(\d+)$/, async (ctx) => {
  const chatId = ctx.chat.id;
  const vd = shoeVideoDrafts.get(chatId);
  if (!vd) return ctx.answerCbQuery('Không còn ảnh chờ tạo video. Gửi ảnh mới để làm lại.', { show_alert: true });
  const account = listVideoAccounts().find((a) => a.id === ctx.match[1]);
  if (!account) return ctx.answerCbQuery('Tài khoản này không còn link FLOW_VIDEO trong .env.', { show_alert: true });
  if (shoeSessions.get(chatId)?.busy) return ctx.answerCbQuery('Đang tạo lại ảnh, đợi chút nhé...').catch(() => {});
  if (!claimDraft(shoeVideoDrafts, chatId, vd)) return ctx.answerCbQuery('Đã bắt đầu tạo video rồi.').catch(() => {});
  await ctx.answerCbQuery('Đã kích hoạt!').catch(() => {});
  shoeFinished.delete(chatId);
  // Đóng Chrome của applet (nhả hàng đợi) trước khi xếp việc tạo video
  await endShoeSession(chatId);
  const seconds = shoeSeconds(vd.category);
  const queued = isProcessing ? '\n⏳ Bot đang chạy tác vụ khác, video này sẽ chạy ngay sau khi xong.' : '';
  await ctx.editMessageText(
    `🚀 TẠO VIDEO ${shoeLabel(vd.category)} ${seconds}s\n👤 ${accountName(account)}\n` +
    `📥 Bot mở project Flow, đặt ${vd.direct ? 'ảnh bạn gửi' : 'ảnh 9:16'} làm khung đầu, điền prompt chuyển động của ${shoeLabel(vd.category)} rồi bấm tạo.${queued}`
  ).catch(() => {});
  queue.push({ kind: 'shoeVideo', ctx, account, ...vd, seconds });
  processQueue();
});

async function runShoeVideoJob(item) {
  const { ctx, account, category, seconds, imagePath, caption, imagePaths, overlays, direct } = item;
  let r;
  try {
    activeProfileDir = account.dir;
    await waitCreditsIdle();
    console.log(`⏳ [Giày • video ${category} ${seconds}s] Tài khoản ${account.id}: tạo video từ ảnh 9:16...`);
    const { prompt } = buildShoePresetPrompt(category);
    // Link tool (…/tool/…) -> applet Omni 1.2 Flash (chạy Chrome ẩn được, 720p, 8s cố định);
    // link project -> thao tác thẳng trên trang project như cũ (phải mở Chrome có cửa sổ)
    const viaTool = isToolUrl(account.flowUrl);
    const run = (model) => (viaTool
      ? createVideoViaTool({ userDataDir: account.dir, flowUrl: account.flowUrl, imagePath, prompt, onProgress: progressNotifier(ctx) })
      : createVideoFromImage({
        userDataDir: account.dir, flowUrl: account.flowUrl, imagePath, prompt, seconds, onProgress: progressNotifier(ctx),
        try1080p: !only720(account.id), model
      }));
    r = await run(VIDEO_MODEL);
    // Flow chặn (bộ lọc "prominent person") -> thử lại 1 lần bằng mô hình khác, credit lần bị chặn được hoàn
    if (!viaTool && !r.success && r.blocked && FALLBACK_MODEL && FALLBACK_MODEL !== VIDEO_MODEL) {
      await ctx.reply(`⚠️ ${r.message}\n🔁 Đang thử lại bằng mô hình ${FALLBACK_MODEL}...`).catch(() => {});
      r = await run(FALLBACK_MODEL);
    }
  } catch (error) {
    r = { success: false, message: `Lỗi: ${error.message}` };
  } finally {
    // Flow đã đóng trong createVideoFromImage -> nhả hàng đợi, hậu kỳ chạy sau
    releaseQueue();
  }
  try {
    if (!r.success) {
      await ctx.reply(`⚠️ ${String(r.message).slice(0, 3500)}`).catch(() => {});
      if (r.screenshotPath && fs.existsSync(r.screenshotPath)) {
        await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 Trạng thái lúc lỗi' }).catch(() => {});
      }
      // Cho tạo lại bằng tài khoản khác với chính ảnh 9:16 này
      if (fs.existsSync(imagePath) && !shoeVideoDrafts.has(ctx.chat.id)) {
        shoeVideoDrafts.set(ctx.chat.id, { imagePath, caption, overlays, category, imagePaths, direct, view: 'retry', accounts: null, failedId: account.id });
        await ctx.reply('Bạn muốn làm gì tiếp?', Markup.inlineKeyboard([
          [Markup.button.callback('🔁 Tạo lại bằng tài khoản khác', 'sh_vretry')],
          [Markup.button.callback('❌ Không tạo video', 'sh_vcancel')]
        ])).catch(() => {});
      }
      return;
    }
    let note = '';
    if (r.tool) {
      note = 'Applet tạo video 720p, bot phóng lên 1080x1920 khi hậu kỳ.';
    } else if (!r.is1080p) {
      // Chỉ có 720p: gửi thêm file gốc từ Flow, video hoàn chỉnh bot tự phóng lên 1080x1920
      await ctx.replyWithDocument({ source: r.path }, { caption: '📎 File gốc 720p từ Flow (không lấy được bản 1080p)' }).catch(() => {});
      note = 'Không lấy được bản 1080p trên Flow, bot tự phóng bản 720p lên 1080x1920.';
    }
    const ok = await shoeDeliver(ctx, r.path, caption, { note, category, overlays, post: { imagePaths } });
    await ctx.reply(ok ? '✅ Xong! Muốn đổi câu slogan khác thì bấm 🎲.' : 'Bạn muốn làm gì tiếp?', shoeFinishedKeyboard()).catch(() => {});
  } catch (error) {
    console.error('Lỗi gửi video Giày:', hideToken(String(error?.stack || error)));
    await ctx.reply(`❌ Lỗi khi hậu kỳ / gửi video: ${String(error.message).slice(0, 1000)}`).catch(() => {});
  }
}

// Hậu kỳ + gửi video hoàn chỉnh kèm thông số. Trả true nếu đã gửi.
// overlays: chữ giới thiệu theo cảnh từ "Quét chi tiết"; có thì thay thẻ slogan (null/[] → thẻ slogan).
// quick: { steps } khi là video nhanh 0 credit → không cân màu/che dấu ✦, chữ canh theo cảnh của video nhanh.
async function shoeDeliver(ctx, flowFile, caption, { note = '', category = SHOE_DEFAULT_CATEGORY, post = {}, overlays = null, quick = null } = {}) {
  const what = overlays?.length ? 'chữ giới thiệu theo cảnh' : 'thẻ slogan';
  await ctx.reply(`${note ? `ℹ️ ${note}\n` : ''}✨ Đang hậu kỳ: che dấu ✦, cân màu, gắn logo + ${what}, ghép nhạc (khoảng 30 giây)...`).catch(() => {});
  let r;
  try {
    // Mọi loại giày dùng chung hậu kỳ Giày; cân màu theo ảnh mẫu của loại đó; chữ theo cảnh canh theo các bước của preset
    const p = SHOE_PRESETS[category] || {};
    const captionSteps = { steps: quick?.steps || p.generic?.steps || p.steps || [], pos: p.captionPos };
    r = await postProcessShoe(flowFile, { category: 'shoe', slogans: p.slogans, colorRef: shoeModelImage(category), overlays, captionSteps, clean: !!quick });
  } catch (e) {
    console.error('⚠️ Hậu kỳ Giày và Áo quần lỗi:', e.message);
    await ctx.reply(`⚠️ Hậu kỳ lỗi, gửi bản gốc từ Flow: ${String(e.message).slice(0, 500)}`).catch(() => {});
    await sendMevabeVideo(ctx, flowFile, '🎞️ BẢN GỐC TỪ FLOW');
    return false;
  }
  const videoMsg = await sendMevabeVideo(ctx, r.out, `${shoeLabel(category)} VIDEO HOÀN CHỈNH\n${specsText(r)}`.slice(0, 1000));
  // Làm lại chữ slogan: bản mới thay bản cũ trong group kết quả (cùng object post)
  await publishResult(post, { label: shoeLabel(category), photos: photosOf(post.imagePaths), messages: [videoMsg], text: caption });
  shoeFinished.set(ctx.chat.id, { flowFile, caption, category, post, video: r.out, overlays, quick });
  console.log(`✅ [Giày và Áo quần] Video hoàn chỉnh: ${r.out}`);
  return true;
}

function shoeFinishedKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📤 Đẩy lên TikTok', 'sh_tt')],
    [Markup.button.callback('🎲 Đổi câu slogan khác (không tạo lại video)', 'sh_retitle')],
    [Markup.button.callback('✅ Hoàn thành', 'sh_done')]
  ]);
}

// ----- Đẩy video hoàn chỉnh Giày / Áo quần lên TikTok: gửi link sản phẩm (hoặc "bỏ") -> chọn giờ -> đăng -----
function shoeTimeKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🚀 Đăng ngay', 'sh_tw:0')],
    [Markup.button.callback('⏱️ Sau 30 phút', 'sh_tw:30'), Markup.button.callback('⏱️ Sau 1 giờ', 'sh_tw:60')],
    [Markup.button.callback('⏱️ Sau 2 giờ', 'sh_tw:120'), Markup.button.callback('⏱️ Sau 4 giờ', 'sh_tw:240')],
    [Markup.button.callback('✏️ Tự gõ giờ (VD: 20:30 hoặc 25/12 20:30)', 'sh_twc')],
    [Markup.button.callback('✅ Thôi, Hoàn thành', 'sh_done')]
  ]);
}

shoe.action('sh_tt', async (ctx) => {
  const f = shoeFinished.get(ctx.chat.id);
  if (!f?.video || !fs.existsSync(f.video)) return ctx.answerCbQuery('Không còn video hoàn chỉnh để đăng. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  if (f.busy || f.ttBusy) return ctx.answerCbQuery('Bot đang xử lý video này, đợi chút nhé...').catch(() => {});
  f.awaitingLink = true;
  f.awaitingTime = false;
  f.linkDone = false;
  await ctx.answerCbQuery().catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await ctx.reply('🔗 Gửi link sản phẩm TikTok Shop (hoặc dãy ID sản phẩm) để gắn giỏ hàng.\nGõ "bỏ" nếu muốn đăng không gắn sản phẩm.', Markup.inlineKeyboard([
    [Markup.button.callback('✅ Thôi, Hoàn thành', 'sh_done')]
  ])).catch(() => {});
});

async function shoePostTikTok(ctx, f, scheduleAt) {
  f.ttBusy = true;
  f.awaitingTime = false;
  const product = f.product;
  const what = product ? ` (gắn sản phẩm ${product.id}${product.title ? ` — ${product.title}` : ''})` : ' (không gắn sản phẩm)';
  await ctx.reply(scheduleAt
    ? `📤 Đang tải video lên TikTok và hẹn giờ đăng lúc ${formatTime(scheduleAt)}${what}...`
    : `📤 Đang đăng video lên TikTok${what}...`).catch(() => {});
  let ok = false;
  try {
    const r = await uploadToTikTok({ videoPath: f.video, caption: f.caption || '', product, scheduleAt, autoPost: true, onProgress: progressNotifier(ctx) });
    await ctx.reply(`${r.success ? '✅' : '⚠️'} ${r.message}`).catch(() => {});
    ok = r.success;
    if (!ok && r.screenshotPath && fs.existsSync(r.screenshotPath)) {
      await ctx.replyWithPhoto({ source: r.screenshotPath }, { caption: '📸 TikTok Studio' }).catch(() => {});
    }
  } catch (e) {
    console.error('Lỗi đăng TikTok Giày và Áo quần:', hideToken(String(e?.stack || e)));
    await ctx.reply(`⚠️ Lỗi đăng TikTok: ${String(e.message).slice(0, 500)}`).catch(() => {});
  } finally {
    f.ttBusy = false;
  }
  if (ok) {
    if (shoeFinished.get(ctx.chat.id) === f) shoeFinished.delete(ctx.chat.id);
    return ctx.reply('🎉 Xong! Gửi ảnh mới để làm video tiếp.').catch(() => {});
  }
  if (shoeFinished.get(ctx.chat.id) === f) {
    await ctx.reply('Bạn muốn thử đăng lại không?', Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Đăng lại (nhập link)', 'sh_tt')], [Markup.button.callback('✅ Hoàn thành', 'sh_done')]
    ])).catch(() => {});
  }
}

shoe.action(/^sh_tw:(\d+)$/, async (ctx) => {
  const f = shoeFinished.get(ctx.chat.id);
  if (!f?.video) return ctx.answerCbQuery('Video này không còn chờ đăng.', { show_alert: true }).catch(() => {});
  if (f.ttBusy) return ctx.answerCbQuery('Đang đăng TikTok, đợi chút nhé...').catch(() => {});
  if (!f.linkDone) return ctx.answerCbQuery('Gửi link sản phẩm (hoặc "bỏ") trước nhé.').catch(() => {});
  const minutes = Number(ctx.match[1]);
  await ctx.answerCbQuery(minutes ? `Hẹn sau ${minutes >= 60 ? `${minutes / 60} giờ` : `${minutes} phút`}` : 'Đăng ngay').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  shoePostTikTok(ctx, f, minutes ? new Date(Date.now() + minutes * 60000) : null);
});

shoe.action('sh_twc', async (ctx) => {
  const f = shoeFinished.get(ctx.chat.id);
  if (!f?.video || f.ttBusy) return ctx.answerCbQuery().catch(() => {});
  f.awaitingTime = true;
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('✏️ Gõ giờ đăng, VD: 20:30 (hôm nay, qua rồi thì ngày mai) hoặc 25/12 20:30.\nTikTok cần cách lúc tải lên ít nhất 15 phút, tối đa 10 ngày.').catch(() => {});
});

shoe.on('text', async (ctx, next) => {
  const f = shoeFinished.get(ctx.chat.id);
  if (!f || (!f.awaitingLink && !f.awaitingTime)) return next();
  if (f.ttBusy) return ctx.reply('⏳ Đang đăng TikTok, đợi chút nhé...');
  const text = ctx.message.text.trim();

  if (f.awaitingTime) {
    const when = soloParseTime(text);
    if (!when) return ctx.reply('⚠️ Không đọc được giờ. Gõ dạng 20:30 hoặc 25/12 20:30.');
    if (when.getTime() > Date.now() + 10 * 24 * 3600000) return ctx.reply('⚠️ TikTok chỉ cho hẹn tối đa 10 ngày. Gõ giờ khác nhé.');
    return shoePostTikTok(ctx, f, when);
  }

  let product = null;
  if (!/^(bỏ|bo|không|khong|ko|skip)$/i.test(text)) {
    if (!findTikTokUrl(text) && !/^\d{15,22}$/.test(text)) {
      return ctx.reply('⚠️ Chưa thấy link TikTok trong tin này. Vào sản phẩm trên app TikTok → Chia sẻ → Sao chép liên kết rồi gửi lại (hoặc gõ "bỏ").');
    }
    product = await parseProductLink(text).catch(() => null);
    if (!product) return ctx.reply('⚠️ Không tìm thấy ID sản phẩm trong link này. Gửi lại link khác hoặc gõ "bỏ".');
  }
  f.product = product;
  f.awaitingLink = false;
  f.linkDone = true;
  await ctx.reply(
    `${product ? `✅ Sản phẩm: ${product.id}${product.title ? `\n📦 ${product.title}` : ''}` : '✅ Đăng không gắn sản phẩm.'}\n\n⏰ Đăng lúc nào?`,
    shoeTimeKeyboard()
  ).catch(() => {});
});

shoe.action('sh_retitle', async (ctx) => {
  const f = shoeFinished.get(ctx.chat.id);
  if (!f || !fs.existsSync(f.flowFile)) return ctx.answerCbQuery('Không còn video gốc để làm lại. Gửi ảnh mới nhé.', { show_alert: true }).catch(() => {});
  if (f.busy) return ctx.answerCbQuery('Đang hậu kỳ, đợi chút nhé...').catch(() => {});
  f.busy = true;
  await ctx.answerCbQuery('Đang làm lại chữ slogan...').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  try {
    // Bản đang có chữ theo cảnh → làm bản thẻ slogan (câu ngẫu nhiên); bản thẻ slogan → đổi câu khác
    await shoeDeliver(ctx, f.flowFile, f.caption, { category: f.category, post: f.post, quick: f.quick });
  } finally {
    f.busy = false;
  }
  await ctx.reply('Muốn thử kiểu khác nữa không?', shoeFinishedKeyboard()).catch(() => {});
});

shoe.action('sh_done', async (ctx) => {
  if (shoeFinished.get(ctx.chat.id)?.ttBusy) return ctx.answerCbQuery('Đang đăng TikTok, đợi chút nhé...').catch(() => {});
  shoeFinished.delete(ctx.chat.id);
  await ctx.answerCbQuery('Đã hoàn thành.').catch(() => {});
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await ctx.reply('✅ Hoàn thành. Gửi ảnh mới để làm video tiếp.').catch(() => {});
});

// Telegraf ném lại mọi lỗi từ handler nếu không có error handler. Callback Telegram
// chỉ hợp lệ trong thời gian ngắn; khi Telegram gửi lại update cũ sau lúc bot restart,
// answerCallbackQuery sẽ trả 400. Ghi log lỗi đó nhưng tuyệt đối không làm bot dừng.
bot.catch((error, ctx) => {
  const description = error?.response?.description || error?.message || String(error);
  const updateId = ctx?.update?.update_id || 'unknown';
  if (/query is too old|response timeout expired|query ID is invalid/i.test(description)) {
    console.warn(`⚠️ Bỏ qua callback đã hết hạn (update ${updateId}): ${description}`);
    return;
  }
  console.error(`❌ Lỗi khi xử lý Telegram update ${updateId}:`, error);
});

// Menu lệnh (nút "/" trong Telegram): chỉ group TikTok Lướt mới hiện /tiktok
const START_CMD = { command: 'start', description: 'Hướng dẫn sử dụng' };
const TIKTOK_CMD = { command: 'tiktok', description: 'Bật/tắt tự động lướt TikTok' };
(ROUTING_ENABLED
  ? Promise.all([
      bot.telegram.setMyCommands([START_CMD]),
      bot.telegram.setMyCommands([START_CMD, TIKTOK_CMD], { scope: { type: 'chat', chat_id: Number(CHAT_TIKTOK_WATCH_ID) } })
    ])
  : bot.telegram.setMyCommands([START_CMD, TIKTOK_CMD])
).catch((e) => console.warn('⚠️ Không đặt được menu lệnh Telegram:', e.message));

async function launchBot() {
  let delayMs = 3000;
  for (;;) {
    try {
      await bot.launch();
      console.log('--------------------------------------------------');
      console.log('🤖 Telegram Bot (Interactive & Scheduler) đã sẵn sàng!');
      console.log('--------------------------------------------------');
      return;
    } catch (error) {
      const reason = error?.code || error?.message || String(error);
      console.error(`⚠️ Không kết nối được Telegram (${reason}). Thử lại sau ${Math.round(delayMs / 1000)} giây...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 30000);
    }
  }
}

launchBot();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
