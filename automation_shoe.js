// Flow 5 "Giày và Áo quần" (link FLOW_TOOL_5_URL / FLOW_TOOL_5__N trong .env).
// Giao diện applet giống Flow 4 "Thời trang 1 người" (3 ô ảnh Mẫu / Sản phẩm / Chi tiết, AI QUÉT ẢNH, SẢN XUẤT VIDEO
// (OMNI 1.2 FLASH), ô prompt tạo video) nên dùng chung bộ điều khiển của automation_solo.js, chỉ khác:
//   - 2 loại nội dung (category): 'shoe' 👟 Giày | 'fashion' 👗 Áo quần, chọn trong Telegram
//   - Ô 1 Mẫu: SHOE_MODEL_IMAGE (mặc định image/giay.png; none = người dùng tự gửi ảnh mẫu);
//     Áo quần: FASHION5_MODEL_IMAGE (mặc định image/aoquan.png; none = người dùng tự gửi ảnh mẫu)
//   - "2. CẤU TRÚC THỜI LƯỢNG VIDEO (6S / 8S)": 6 GIÂY (NHANH) hoặc 8 GIÂY (mặc định của bot: SHOE_DURATION, 6)
//   - Prompt: Giày = người mẫu ngắm giày (shoe_prompt.js); Áo quần = tạo dáng tại chỗ khoe đồ (fashion_prompt.js)
// Hậu kỳ (nối intro + chữ Tết + logo) do bot gọi shoe_post.js sau khi tải bản 1080p.
const path = require('path');
const { startSolo, splitScanText } = require('./automation_solo');
const { buildShoePrompt } = require('./shoe_prompt');
const { buildFashionPrompt } = require('./fashion_prompt');
require('dotenv').config();

const DURATIONS = {
  '6': { re: [/^\s*6\s*GIÂY/i, /^\s*6\s*S\s*\(?\s*NHANH/i], label: '6s nhanh', seconds: 6 },
  '8': { re: [/^\s*8\s*GIÂY/i, /^\s*8\s*S\s*\(?\s*MẶC\s*ĐỊNH/i], label: '8s đầy đủ', seconds: 8 }
};
const DEFAULT_DURATION = DURATIONS[String(process.env.SHOE_DURATION || '').trim()] ? String(process.env.SHOE_DURATION).trim() : '6';
const SHOE_MUSIC = process.env.SHOE_MUSIC !== 'false';

const DEFAULT_MODEL_IMAGE = 'image/giay.png';
const DEFAULT_FASHION_MODEL_IMAGE = 'image/aoquan.png';
const CATEGORIES = { shoe: '👟 Giày', fashion: '👗 Áo quần' };
const DEFAULT_CATEGORY = 'shoe';

function shoeModelImage(category = DEFAULT_CATEGORY) {
  const raw = category === 'fashion'
    ? (process.env.FASHION5_MODEL_IMAGE || '').trim() || DEFAULT_FASHION_MODEL_IMAGE
    : (process.env.SHOE_MODEL_IMAGE || '').trim() || DEFAULT_MODEL_IMAGE;
  if (/^(none|off|false|0)$/i.test(raw)) return null;
  return path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
}

function makeVariant(category) {
  const build = category === 'fashion' ? buildFashionPrompt : buildShoePrompt;
  return {
    name: 'Giày và Áo quần',
    prefix: category === 'fashion' ? 'aoquan' : 'shoe',
    flowEnv: 'FLOW_TOOL_5_URL / FLOW_TOOL_5__N',
    durations: DURATIONS,
    defaultDuration: DEFAULT_DURATION,
    modelImage: () => shoeModelImage(category),
    buildPrompt(scan, { duration = DEFAULT_DURATION } = {}) {
      const seconds = (DURATIONS[duration] || DURATIONS[DEFAULT_DURATION]).seconds;
      return build({ seconds, productType: scan?.productType, music: SHOE_MUSIC });
    }
  };
}
const VARIANTS = { shoe: makeVariant('shoe'), fashion: makeVariant('fashion') };
const SHOE_VARIANT = VARIANTS.shoe;

/** imagePaths: [sản phẩm, (chi tiết)] khi có ảnh mẫu cố định, ngược lại [mẫu, sản phẩm, (chi tiết)]. opts.category: shoe | fashion */
function startShoe(imagePaths, { category = DEFAULT_CATEGORY, ...opts } = {}) {
  return startSolo(imagePaths, { ...opts, variant: VARIANTS[category] || SHOE_VARIANT });
}

module.exports = { startShoe, shoeModelImage, splitScanText, DURATIONS, DEFAULT_DURATION, CATEGORIES, DEFAULT_CATEGORY, SHOE_VARIANT };

// Chạy thử không qua Telegram, DỪNG TRƯỚC khi bấm Sản xuất:
//   node automation_shoe.js <số tài khoản> [6|8] <sản phẩm> [chi tiết]   (Áo quần: SHOE_CATEGORY=fashion node ...)
if (require.main === module) {
  const { getGoogleAccount, shoeFlowUrlFor } = require('./accounts');
  const [id, maybeDur, ...rest] = process.argv.slice(2);
  const duration = DURATIONS[maybeDur] ? maybeDur : DEFAULT_DURATION;
  const images = DURATIONS[maybeDur] ? rest : [maybeDur, ...rest].filter(Boolean);
  const account = getGoogleAccount(id);
  if (!account || !images.length) {
    console.log('Cách dùng: node automation_shoe.js <số tài khoản> [6|8] <sản phẩm> [chi tiết]');
    process.exit(1);
  }
  startShoe(images, { userDataDir: account.dir, flowUrl: shoeFlowUrlFor(id), duration, category: process.env.SHOE_CATEGORY || DEFAULT_CATEGORY }).then(async (r) => {
    console.log(JSON.stringify({ ...r, session: undefined, dance: r.dance && { prompt: r.dance.prompt } }, null, 2));
    await r.session?.close();
    process.exit(r.success ? 0 : 1);
  });
}
