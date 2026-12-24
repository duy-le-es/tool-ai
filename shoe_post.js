// Hậu kỳ Flow 5 "Giày và Áo quần": video 1080p tải từ Flow -> 1 video hoàn chỉnh để đăng.
//   1. Chuẩn hóa video Flow về 1080x1920, giữ nguyên nhịp khung của Flow (24fps; đổi lên 30 sẽ nhân đôi khung -> giật nhẹ); che dấu ✦ góc phải dưới (đắp mảng sàn sạch bên cạnh, viền mờ dần)
//   2. Giày: KHÔNG nối intro, dùng thẳng video Flow (chuẩn hóa + cân màu + che ✦)
//      Áo quần: 3s video THẬT của shop FASHION5_SOURCE_VIDEO (mặc định videos/fb/aoquan_goc_shop1.mp4), mờ hẳn chỉ còn
//      màu, logo + chữ slogan nổi lên trên -> mờ dần sang cảnh đồ ngủ FASHION5_SCENE1_VIDEO (mặc định
//      videos/fb/intro_aoquan_dongu.mp4 = result1, cắt ở giây 3,0 lúc tay áp lên đầu) -> hiệu ứng "zoom nhòe"
//      (cảnh đồ ngủ phóng to + nhòe, trang phục mới hiện ra từ khung phóng to rồi thu về rõ) -> video Flow.
//   3. Giày: logo Camé House nhỏ góc trái trên suốt video + thẻ slogan bên cạnh SHOE_SLOGAN_SEC giây đầu
//      (make_tet_title.py badge, câu random trong slogans_tet.json)
//      Áo quần: chữ slogan + logo to lên đoạn mờ (make_tet_title.py video: random style + câu, slogans_thoitrang.json)
//   3b. Cân màu video Flow (color_match.py) theo nền tham chiếu để các video ra đồng đều:
//      Giày: ảnh mẫu SHOE_MODEL_IMAGE (mặc định image/giay.png) | Áo quần: video thật của shop. Tắt: SHOE_COLOR_MATCH=false
//   3c. Tắt hết tiếng gốc, ghép 1 bài nhạc nền ngẫu nhiên trong SHOE_BGM_DIR (mặc định music/bgm), nhỏ dần ở cuối
//   4. Đo thông số file cuối (độ phân giải, fps, thời lượng, bitrate, dung lượng, tiếng) để báo về Telegram
//
// Chạy thử: node shoe_post.js <video_flow.mp4> [--out file.mp4] [--style 2_tet_do_vang] [--slogan 1] [--category fashion]
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const W = 1080;
const H = 1920;
// Nhịp khung đầu ra = nhịp của video Flow (thường 24). SHOE_FPS để ép số khác; nguồn lạ thì dùng 24.
const outFps = (src) => {
  const forced = Number(process.env.SHOE_FPS);
  if (forced > 0) return forced;
  const r = Math.round(src?.fps || 0);
  return r >= 20 && r <= 60 ? r : 24;
};
const resolvePath = (raw) => (path.isAbsolute(raw) ? raw : path.join(__dirname, raw));
const INTRO = resolvePath((process.env.SHOE_INTRO_VIDEO || '').trim() || 'videos/fb/reel_4s_A_new_blur.mp4');
// Áo quần: video thật của shop (đoạn đầu người mẫu mặc đồ ngủ) dùng làm đoạn mờ mở đầu
const FASHION_SOURCE = resolvePath((process.env.FASHION5_SOURCE_VIDEO || '').trim() || 'videos/fb/aoquan_goc_shop1.mp4');
// Vùng chữ có sẵn trong video thật (x:y:w:h ở khung 1080x1920) bị xoá trước khi làm mờ để không lộ vệt chữ;
// mặc định là dòng "Đi đám cưới NYC..." của video shop 1 (đo được x 137-918, y 770-984). none = không xoá.
const FASHION_DELOGO = (() => {
  const raw = (process.env.FASHION5_SOURCE_DELOGO || '').trim() || '120:750:820:255';
  if (/^(none|off|false|0)$/i.test(raw)) return null;
  const [x, y, w, h] = raw.split(':').map(Number);
  return [x, y, w, h].every((n) => Number.isFinite(n) && n >= 0) ? { x, y, w, h } : null;
})();
// Cảnh đồ ngủ (AI) nối sau đoạn mờ, trước video Flow
const FASHION_SCENE1 = resolvePath((process.env.FASHION5_SCENE1_VIDEO || '').trim() || 'videos/fb/intro_aoquan_dongu.mp4');
// SRC_LEN: lấy bao nhiêu giây đầu video thật (2,4s = trước lúc chớp sang váy trong video gốc), kéo chậm thành
// BLUR_LEN giây; BLUR_SHOW: đoạn mờ hiện riêng (chữ slogan tắt lúc này) rồi mờ dần FADE_D giây sang cảnh đồ ngủ;
// BLUR: độ mờ (lớn = mờ hẳn, chỉ còn mảng màu); SCENE1_CUT: cắt cảnh đồ ngủ ở giây này (tay vừa áp lên đầu)
const FASHION = {
  SRC_LEN: 2.4, BLUR_SHOW: 3.0, FADE_D: 0.4, BLUR: 70,
  SCENE1_CUT: Number(process.env.FASHION5_SCENE1_CUT) || 3.0
};
// Hiệu ứng chuyển đồ ngủ -> trang phục: zoomblur (mặc định, tự dựng) hoặc tên hiệu ứng xfade của ffmpeg
// (hblur, fadewhite, dissolve, circleopen, radial, smoothup...)
const FASHION_TRANSITION = (process.env.FASHION5_TRANSITION || '').trim() || 'zoomblur';
const SLOGAN_FILES = { shoe: 'slogans_tet.json', fashion: 'slogans_thoitrang.json' };
const introFor = (category) => (category === 'fashion' ? FASHION_SOURCE : INTRO);
const TITLE_ON = process.env.SHOE_TITLE !== 'false';
// Giày: thẻ slogan hiện bao nhiêu giây đầu (logo nhỏ thì hiện suốt video)
const SHOE_SLOGAN_SEC = Number(process.env.SHOE_SLOGAN_SEC) || 4;
const REMOVE_WATERMARK = process.env.SHOE_REMOVE_WATERMARK !== 'false';
const COLOR_MATCH = process.env.SHOE_COLOR_MATCH !== 'false';
// Tham chiếu màu bên Giày: SHOE_COLOR_REF, không có thì ảnh mẫu ô 1 (cảnh Flow được tạo từ ảnh này)
const SHOE_COLOR_REF = (() => {
  const raw = (process.env.SHOE_COLOR_REF || '').trim() || (process.env.SHOE_MODEL_IMAGE || '').trim() || 'image/giay.png';
  return /^(none|off|false|0)$/i.test(raw) ? null : resolvePath(raw);
})();
// Nhạc nền: tắt hết tiếng gốc, thay bằng 1 bài ngẫu nhiên trong SHOE_BGM_DIR (mặc định music/bgm).
// Thư mục trống / không có -> giữ tiếng gốc. Tắt hẳn: SHOE_BGM_DIR=none
const BGM_DIR = (() => {
  const raw = (process.env.SHOE_BGM_DIR || '').trim() || 'music/bgm';
  return /^(none|off|false|0)$/i.test(raw) ? null : resolvePath(raw);
})();
const BGM_FADE_OUT = 1.0; // giây nhỏ dần ở cuối video

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${cmd} lỗi: ${(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    else resolve(stdout);
  });
});

async function probe(file) {
  const out = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
  const v = (out.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error(`Không thấy luồng video trong ${file}`);
  const a = (out.streams || []).find((s) => s.codec_type === 'audio');
  const [num, den] = String(v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate).split('/').map(Number);
  return {
    width: v.width,
    height: v.height,
    fps: den ? num / den : num,
    duration: Number(out.format?.duration || v.duration || 0),
    videoCodec: v.codec_name,
    videoKbps: Math.round(Number(v.bit_rate || 0) / 1000) || null,
    totalKbps: Math.round(Number(out.format?.bit_rate || 0) / 1000) || null,
    hasAudio: Boolean(a),
    audioCodec: a?.codec_name || null,
    audioKbps: a ? Math.round(Number(a.bit_rate || 0) / 1000) || null : null,
    sampleRate: a ? Number(a.sample_rate) : null,
    sizeMb: fs.statSync(file).size / 1024 / 1024
  };
}

// Dấu ✦ của Flow ở 1080x1920: tâm ~(900,1745), 2 lớp chồng xê dịch nhẹ -> đắp mảng sàn 128x128 lấy ngay bên phải.
const watermarkPatch = (t = '') =>
  `split[wm_m${t}][wm_p${t}];[wm_p${t}]crop=128:128:952:1684,format=yuva420p,` +
  `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='255*clip((64-hypot(X-64,Y-64))/16,0,1)'[wm_pt${t}];` +
  `[wm_m${t}][wm_pt${t}]overlay=836:1684`;
const WATERMARK_PATCH = watermarkPatch();

// Cân màu video Flow theo tham chiếu; lỗi thì bỏ qua (trả null), không làm hỏng cả hậu kỳ.
async function colorMatch(flowVideo, category, introFile, colorRef = null) {
  if (!COLOR_MATCH) return null;
  const ref = category === 'fashion' ? FASHION_SCENE1 : (process.env.SHOE_COLOR_REF || '').trim() ? SHOE_COLOR_REF : (colorRef || SHOE_COLOR_REF);
  if (!ref || !fs.existsSync(ref)) return null;
  const args = ['-I', path.join(__dirname, 'color_match.py'), flowVideo, ref];
  if (category === 'fashion') args.push('--ref-until', String(FASHION.SCENE1_CUT - 0.5));
  try {
    const r = JSON.parse(String(await run('python3', args)).trim().split('\n').pop());
    return { ...r, ref };
  } catch (e) {
    console.warn('⚠️ Cân màu lỗi, giữ màu gốc:', e.message);
    return null;
  }
}
const colorChain = (cm) => (cm?.filter ? `,${cm.filter}` : '');

// Giày: chỉ chuẩn hóa video Flow (1080x1920, cân màu, che ✦, giữ fps), không nối intro. Không có tiếng -> chèn im lặng.
// clean=true: video tự dựng (0 credit) không có dấu ✦ của Flow → không che dấu.
async function prepShoe(flowVideo, out, cm, clean = false) {
  const main = await probe(flowVideo);
  const FPS = outFps(main);
  const scale = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
  const args = ['-v', 'error', '-y', '-i', flowVideo];
  if (!main.hasAudio) args.push('-f', 'lavfi', '-t', main.duration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');
  const fc = [
    `[0:v]${scale}${colorChain(cm)}${REMOVE_WATERMARK && !clean ? `,${WATERMARK_PATCH}` : ''},fps=${FPS},setsar=1,format=yuv420p[v]`,
    `[${main.hasAudio ? 0 : 1}:a]aresample=48000,aformat=channel_layouts=stereo[a]`
  ].join(';');
  await run('ffmpeg', [...args, '-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-map_metadata', '-1', '-shortest',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
  return { intro: { duration: 0 }, main };
}

// Zoom nhòe: phóng to (eased) + nhòe dần ở CUỐI đoạn (out=true) hoặc từ phóng to + nhòe về bình thường ở ĐẦU đoạn.
// Phóng to trên khung 2x để zoompan không bị rung hình.
const zoomBlur = (inLabel, outLabel, { out, at = 0, len = 0.55, fps }) => {
  const k = out ? `min(max((in/${fps}-${at})/${len},0),1)` : `(1-min(in/${fps}/${len},1))`;
  const m = out ? `min(max((T-${(at + 0.1).toFixed(3)})/${(len - 0.1).toFixed(3)},0),1)` : `(1-min(T/${(len - 0.1).toFixed(3)},1))`;
  return `${inLabel}scale=${W * 2}:${H * 2}:flags=bicubic,` +
    `zoompan=z='1+0.35*pow(${k},2)':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${W}x${H}:fps=${fps},` +
    `split[${outLabel}s1][${outLabel}s2];[${outLabel}s2]gblur=sigma=40[${outLabel}bl];` +
    `[${outLabel}s1][${outLabel}bl]blend=all_expr='A+(B-A)*${m}',setsar=1,format=yuv420p,settb=1/${fps}[${outLabel}]`;
};

// Áo quần: video thật của shop mờ hẳn (logo + chữ) -> cảnh đồ ngủ -> zoom nhòe -> video Flow
async function joinFashion(flowVideo, out, sourceFile, cm) {
  if (!fs.existsSync(sourceFile)) throw new Error(`Không thấy video thật FASHION5_SOURCE_VIDEO: ${sourceFile}`);
  if (!fs.existsSync(FASHION_SCENE1)) throw new Error(`Không thấy cảnh đồ ngủ FASHION5_SCENE1_VIDEO: ${FASHION_SCENE1}`);
  const real = await probe(sourceFile);
  const scene1 = await probe(FASHION_SCENE1);
  const main = await probe(flowVideo);
  const FPS = outFps(main);
  const F = FASHION;
  const srcLen = Math.min(F.SRC_LEN, real.duration);
  const blurLen = F.BLUR_SHOW + F.FADE_D;              // độ dài đoạn mờ (gồm phần chồng lên cảnh đồ ngủ)
  const cut = Math.min(F.SCENE1_CUT, scene1.duration);
  const zoom = FASHION_TRANSITION === 'zoomblur';
  const d2 = zoom ? 0.25 : 0.5;                         // thời gian chồng 2 cảnh ở chỗ biến hình
  const off1 = F.BLUR_SHOW;
  const off2 = off1 + cut - d2;
  const scale = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
  const d = FASHION_DELOGO;
  const delogo = d ? `,delogo=x=${d.x}:y=${d.y}:w=${d.w}:h=${d.h}` : '';
  const wm = (t) => (REMOVE_WATERMARK ? `,${watermarkPatch(t)}` : '');
  const args = ['-v', 'error', '-y',
    '-t', srcLen.toFixed(3), '-i', sourceFile,
    '-t', cut.toFixed(3), '-i', FASHION_SCENE1,
    '-i', flowVideo,
    '-f', 'lavfi', '-t', blurLen.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo'];
  let nextIn = 4;
  const audioIn = (info, len) => {
    if (info.hasAudio) return null;
    args.push('-f', 'lavfi', '-t', len.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');
    return `[${nextIn++}:a]`;
  };
  const a1 = audioIn(scene1, cut) || '[1:a]';
  const a2 = audioIn(main, main.duration) || '[2:a]';
  const fc = [
    // Đoạn mờ: kéo chậm cho đủ dài, mờ hẳn (gblur nhiều bước cho mịn), hơi nhạt màu để logo + chữ nổi
    `[0:v]${scale}${delogo},setpts=PTS*${(blurLen / srcLen).toFixed(4)},fps=${FPS},` +
      `gblur=sigma=${F.BLUR}:steps=3,eq=saturation=0.8,trim=duration=${blurLen.toFixed(3)},setsar=1,format=yuv420p,settb=1/${FPS}[v0]`,
    // Cảnh đồ ngủ
    `[1:v]${scale}${wm('b')},fps=${FPS}${zoom ? '[b0]' : `,setsar=1,format=yuv420p,settb=1/${FPS}[v1]`}`,
    zoom ? zoomBlur('[b0]', 'v1', { out: true, at: cut - 0.55, fps: FPS }) : null,
    // Video Flow (chỉ 0,6s đầu chạy zoom nhòe, phần sau giữ nguyên cho nhanh)
    `[2:v]${scale}${colorChain(cm)}${wm('c')},fps=${FPS}${zoom ? ',split[ch][ct]' : `,setsar=1,format=yuv420p,settb=1/${FPS}[v2]`}`,
    zoom ? `[ch]trim=end=0.6,setpts=PTS-STARTPTS[ch0]` : null,
    zoom ? zoomBlur('[ch0]', 'ch1', { out: false, fps: FPS }) : null,
    zoom ? `[ct]trim=start=0.6,setpts=PTS-STARTPTS,setsar=1,format=yuv420p,settb=1/${FPS}[ct1]` : null,
    zoom ? `[ch1][ct1]concat=n=2:v=1:a=0,settb=1/${FPS}[v2]` : null,
    `[v0][v1]xfade=transition=fade:duration=${F.FADE_D}:offset=${off1.toFixed(3)}[v01]`,
    `[v01][v2]xfade=transition=${zoom ? 'fade' : FASHION_TRANSITION}:duration=${d2}:offset=${off2.toFixed(3)}[v]`,
    `[3:a]aformat=sample_rates=48000:channel_layouts=stereo[a0]`,
    `${a1}asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a1]`,
    `${a2}asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a2]`,
    `[a0][a1]acrossfade=d=${F.FADE_D}[a01]`,
    `[a01][a2]acrossfade=d=${d2}[a]`
  ].filter(Boolean).join(';');
  await run('ffmpeg', [...args, '-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-map_metadata', '-1',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
  // intro = đoạn mờ (chữ slogan tắt lúc này); phần trước video Flow gồm đoạn mờ + cảnh đồ ngủ
  return { intro: { ...real, duration: off1 }, main, scene1Duration: off2 - off1 + d2 };
}

function pickBgm() {
  if (!BGM_DIR || !fs.existsSync(BGM_DIR)) return null;
  const list = fs.readdirSync(BGM_DIR).filter((f) => /\.(mp3|m4a|aac|wav|ogg)$/i.test(f));
  return list.length ? path.join(BGM_DIR, list[Math.floor(Math.random() * list.length)]) : null;
}

// Bỏ tiếng gốc, ghép nhạc nền (lặp lại nếu ngắn hơn video), nhỏ dần ở cuối. Video copy nguyên, không nén lại.
async function replaceAudio(input, out, music) {
  const dur = (await probe(input)).duration;
  const fadeAt = Math.max(0, dur - BGM_FADE_OUT);
  await run('ffmpeg', ['-v', 'error', '-y', '-i', input, '-stream_loop', '-1', '-i', music,
    '-filter_complex', `[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${dur.toFixed(3)},` +
      `afade=t=out:st=${fadeAt.toFixed(3)}:d=${BGM_FADE_OUT}[a]`,
    '-map', '0:v', '-map', '[a]', '-map_metadata', '-1',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', out]);
}

// Chữ giới thiệu theo cảnh: số cụm bằng số bước của preset thì mỗi cụm theo đúng 1 bước,
// không thì chia đều thời lượng video. Vị trí: step.caption > preset.captionPos > góc trái dưới logo.
const CAPTION_POS = { x: 90, y: 380, align: 'left' };
function captionPlan(overlays, { steps = [], pos } = {}, duration) {
  const n = overlays.length;
  const byStep = steps.length === n;
  const end = duration - 0.1;
  return overlays.map((o, i) => {
    const s = byStep ? steps[i] : { from: (duration * i) / n, to: (duration * (i + 1)) / n };
    return {
      ...o,
      start: +Math.max(i === 0 ? 0.2 : 0, Number(s.from)).toFixed(2),
      end: +Math.min(end, Number(s.to)).toFixed(2),
      ...CAPTION_POS, ...(pos || {}), ...((byStep && s.caption) || {})
    };
  });
}

async function addTitle(input, out, { until, style, slogan, slogans, category = 'shoe', dy = 0, captions = null } = {}) {
  const badge = category !== 'fashion';
  const args = [path.join(__dirname, 'make_tet_title.py'), '--slogans', slogans || SLOGAN_FILES[category] || SLOGAN_FILES.shoe,
    ...(dy ? ['--dy', String(dy)] : []),
    badge ? 'badge' : 'video', input, out, '--until', until.toFixed(2)];
  if (style && !badge) args.push('--style', style);
  if (slogan) args.push('--slogan', String(slogan));
  let capFile = null;
  if (badge && captions?.length) {
    capFile = `${out}.captions.json`;
    fs.writeFileSync(capFile, JSON.stringify(captions));
    args.push('--captions', capFile);
  }
  const stdout = await run('python3', args).finally(() => capFile && fs.rmSync(capFile, { force: true }));
  if (capFile) return { style: 'captions', slogan: captions.map((c) => [c.head, c.sub].filter(Boolean).join(' – ')).join(' | ') };
  return {
    style: (stdout.match(/style\s*:\s*(\S+)/) || [])[1] || null,
    slogan: (stdout.match(/câu\s*\d+\s*:\s*(.+)/) || [])[1]?.trim() || null
  };
}

/**
 * @returns {Promise<{out, specs, style, slogan, introDuration, mainDuration, source, titleError}>}
 */
// colorRef: ảnh tham chiếu màu bên Giày (ảnh mẫu của loại giày); SHOE_COLOR_REF trong .env được ưu tiên hơn
// overlays: [{head, sub}] chữ giới thiệu từ applet; captionSteps: { steps:[{from,to,caption?}], pos } của preset.
// Có overlays thì thay thẻ slogan bằng chữ theo cảnh (logo vẫn giữ).
// slogans: file câu slogan riêng của preset (vd túi xách); không có thì theo category.
// clean=true: video "nhanh 0 credit" dựng từ chính ảnh 9:16 → không cân màu, không che dấu ✦.
async function postProcessShoe(flowVideo, { out, style, slogan, slogans, category = 'shoe', colorRef = null, overlays = null, captionSteps = {}, clean = false } = {}) {
  const base = path.join(path.dirname(flowVideo), path.basename(flowVideo, path.extname(flowVideo)));
  out = out || `${base}_hoanchinh.mp4`;
  const joined = `${base}_noi_intro.mp4`;
  const introFile = introFor(category);
  const color = clean ? null : await colorMatch(flowVideo, category, introFile, colorRef);
  const { intro, main, scene1Duration } = category === 'fashion'
    ? await joinFashion(flowVideo, joined, introFile, color)
    : await prepShoe(flowVideo, joined, color, clean);
  let title = { style: null, slogan: null };
  let titleError = null;
  if (TITLE_ON) {
    try {
      const until = category === 'fashion' ? intro.duration : Math.min(SHOE_SLOGAN_SEC, main.duration);
      const captions = category !== 'fashion' && overlays?.length ? captionPlan(overlays, captionSteps, main.duration) : null;
      title = await addTitle(joined, out, { until, style, slogan, slogans, category, captions });
    } catch (e) {
      titleError = e.message;
      console.warn('⚠️ Gắn chữ Tết lỗi, dùng bản nối intro không chữ:', e.message);
      fs.copyFileSync(joined, out);
    }
  } else {
    fs.copyFileSync(joined, out);
  }
  fs.rmSync(joined, { force: true });
  let music = pickBgm();
  let musicError = null;
  if (music) {
    const withMusic = `${base}_nhac.mp4`;
    try {
      await replaceAudio(out, withMusic, music);
      fs.renameSync(withMusic, out);
    } catch (e) {
      musicError = e.message;
      console.warn('⚠️ Ghép nhạc nền lỗi, giữ tiếng gốc:', e.message);
      fs.rmSync(withMusic, { force: true });
      music = null;
    }
  }
  return {
    out, specs: await probe(out), style: title.style, slogan: title.slogan, titleError, color, music, musicError,
    introDuration: intro.duration, scene1Duration, mainDuration: main.duration, source: main, clean
  };
}

// Dòng thông số gọn cho Telegram
function specsText(r) {
  const s = r.specs;
  const src = r.source;
  return [
    `📐 ${s.width}x${s.height} • ${Math.round(s.fps)}fps • ${s.duration.toFixed(1)}s` +
      (r.introDuration ? ` (intro ${r.introDuration.toFixed(1)}s${r.scene1Duration ? ` + đồ ngủ ${r.scene1Duration.toFixed(1)}s` : ''} + video ${r.mainDuration.toFixed(1)}s)` : ''),
    `🎞️ ${String(s.videoCodec).toUpperCase()} ${s.videoKbps ? `${(s.videoKbps / 1000).toFixed(1)} Mbps` : ''} • ${s.hasAudio ? `🔊 ${String(s.audioCodec).toUpperCase()} ${s.audioKbps || ''}kbps ${s.sampleRate / 1000}kHz` : '🔇 không tiếng'} • 💾 ${s.sizeMb.toFixed(1)} MB`,
    r.clean ? `📥 Video nhanh dựng từ ảnh 9:16 (0 credit): ${src.width}x${src.height} ${Math.round(src.fps)}fps`
      : `📥 Nguồn Flow: ${src.width}x${src.height} ${Math.round(src.fps)}fps${src.hasAudio ? '' : ' (không tiếng)'}${REMOVE_WATERMARK ? ' • đã che dấu ✦' : ''}`,
    r.color?.filter
      ? `🌈 Cân màu theo ${path.basename(r.color.ref)}: R×${r.color.gains[0]} G×${r.color.gains[1]} B×${r.color.gains[2]}`
      : (r.color ? '🌈 Màu đã khớp tham chiếu, không cần chỉnh' : ''),
    r.music ? `🎵 Nhạc nền: ${path.basename(r.music)} (đã tắt tiếng gốc)`
      : (r.musicError ? `⚠️ Chưa ghép được nhạc nền, giữ tiếng gốc: ${String(r.musicError).slice(0, 200)}` : ''),
    r.style === 'captions' ? `🎨 Logo góc trên + chữ giới thiệu theo cảnh\n💬 ${r.slogan}`
      : r.style ? `🎨 ${r.style === 'badge' ? 'Logo góc trên + thẻ slogan' : `Kiểu chữ: ${r.style}`}\n💬 "${r.slogan}"` : (r.titleError ? `⚠️ Chưa gắn được chữ slogan: ${String(r.titleError).slice(0, 200)}` : '')
  ].filter(Boolean).join('\n');
}

// Video nhanh 0 credit: lia/zoom trên ảnh 9:16 theo các cảnh quickShots của preset (quick_video.py).
// Trả { out, duration, steps } — steps dùng để canh chữ giới thiệu đúng từng cảnh.
async function makeQuickVideo(image, out, { shots = null, seconds = 8 } = {}) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const args = [path.join(__dirname, 'quick_video.py'), image, out, '--seconds', String(seconds)];
  if (shots?.length) args.push('--shots', JSON.stringify(shots));
  const stdout = await run('python3', args);
  return JSON.parse(String(stdout).trim().split('\n').pop());
}

module.exports = { postProcessShoe, specsText, probe, INTRO, introFor, captionPlan, makeQuickVideo };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const input = argv[0];
  if (!input) {
    console.log('Cách dùng: node shoe_post.js <video_flow.mp4> [--out file.mp4] [--style 2_tet_do_vang] [--slogan 1] [--category fashion]');
    process.exit(1);
  }
  postProcessShoe(input, { out: opt('--out'), style: opt('--style'), slogan: opt('--slogan'), category: opt('--category') || 'shoe' })
    .then((r) => { console.log(`✔ ${r.out}\n${specsText(r)}`); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
