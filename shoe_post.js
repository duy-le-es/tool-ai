// Hậu kỳ Flow 5 "Giày và Áo quần": video 1080p tải từ Flow -> 1 video hoàn chỉnh để đăng.
//   1. Chuẩn hóa video Flow về 1080x1920, giữ nguyên nhịp khung của Flow (24fps; đổi lên 30 sẽ nhân đôi khung -> giật nhẹ); che dấu ✦ góc phải dưới (đắp mảng sàn sạch bên cạnh, viền mờ dần)
//   2. Giày: nối SAU đoạn intro mờ SHOE_INTRO_VIDEO (mặc định videos/fb/reel_4s_A_new_blur.mp4, không tiếng -> chèn im lặng)
//      Áo quần: 3s video THẬT của shop FASHION5_SOURCE_VIDEO (mặc định videos/fb/aoquan_goc_shop1.mp4), mờ hẳn chỉ còn
//      màu, logo + chữ slogan nổi lên trên -> mờ dần sang cảnh đồ ngủ FASHION5_SCENE1_VIDEO (mặc định
//      videos/fb/intro_aoquan_dongu.mp4 = result1, cắt ở giây 3,0 lúc tay áp lên đầu) -> hiệu ứng "zoom nhòe"
//      (cảnh đồ ngủ phóng to + nhòe, trang phục mới hiện ra từ khung phóng to rồi thu về rõ) -> video Flow.
//   3. Gắn chữ slogan + logo Camé House lên đoạn mờ (make_tet_title.py: random style + câu;
//      Giày: slogans_tet.json | Áo quần: slogans_thoitrang.json)
//   3b. Cân màu video Flow (color_match.py) theo nền tham chiếu để các video ra đồng đều:
//      Giày: ảnh mẫu SHOE_MODEL_IMAGE (mặc định image/giay.png) | Áo quần: video thật của shop. Tắt: SHOE_COLOR_MATCH=false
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
const REMOVE_WATERMARK = process.env.SHOE_REMOVE_WATERMARK !== 'false';
const COLOR_MATCH = process.env.SHOE_COLOR_MATCH !== 'false';
// Tham chiếu màu bên Giày: SHOE_COLOR_REF, không có thì ảnh mẫu ô 1 (cảnh Flow được tạo từ ảnh này)
const SHOE_COLOR_REF = (() => {
  const raw = (process.env.SHOE_COLOR_REF || '').trim() || (process.env.SHOE_MODEL_IMAGE || '').trim() || 'image/giay.png';
  return /^(none|off|false|0)$/i.test(raw) ? null : resolvePath(raw);
})();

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
async function colorMatch(flowVideo, category, introFile) {
  if (!COLOR_MATCH) return null;
  const ref = category === 'fashion' ? FASHION_SCENE1 : SHOE_COLOR_REF;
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

async function joinIntro(flowVideo, out, introFile, cm) {
  if (!fs.existsSync(introFile)) throw new Error(`Không thấy video intro (SHOE_INTRO_VIDEO / FASHION5_INTRO_VIDEO): ${introFile}`);
  const intro = await probe(introFile);
  const main = await probe(flowVideo);
  const FPS = outFps(main);
  const scale = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
  const mainChain = `[1:v]${scale}${colorChain(cm)}${REMOVE_WATERMARK ? `,${WATERMARK_PATCH}` : ''},fps=${FPS},setsar=1,format=yuv420p[v1]`;
  const args = ['-v', 'error', '-y', '-i', introFile, '-i', flowVideo,
    '-f', 'lavfi', '-t', intro.duration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo'];
  let mainAudio = '[a1]';
  let audioChain = '[1:a]aresample=48000,aformat=channel_layouts=stereo[a1]';
  if (!main.hasAudio) {
    args.push('-f', 'lavfi', '-t', main.duration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');
    mainAudio = '[3:a]';
    audioChain = null;
  }
  const fc = [
    `[0:v]${scale},fps=${FPS},setsar=1,format=yuv420p[v0]`,
    mainChain,
    audioChain,
    `[v0][2:a][v1]${mainAudio}concat=n=2:v=1:a=1[v][a]`
  ].filter(Boolean).join(';');
  await run('ffmpeg', [...args, '-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-map_metadata', '-1',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
  return { intro, main };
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

async function addTitle(input, out, { until, style, slogan, category = 'shoe', dy = 0 } = {}) {
  const args = [path.join(__dirname, 'make_tet_title.py'), '--slogans', SLOGAN_FILES[category] || SLOGAN_FILES.shoe,
    ...(dy ? ['--dy', String(dy)] : []),
    'video', input, out, '--until', until.toFixed(2)];
  if (style) args.push('--style', style);
  if (slogan) args.push('--slogan', String(slogan));
  const stdout = await run('python3', args);
  return {
    style: (stdout.match(/style\s*:\s*(\S+)/) || [])[1] || null,
    slogan: (stdout.match(/câu\s*\d+\s*:\s*(.+)/) || [])[1]?.trim() || null
  };
}

/**
 * @returns {Promise<{out, specs, style, slogan, introDuration, mainDuration, source, titleError}>}
 */
async function postProcessShoe(flowVideo, { out, style, slogan, category = 'shoe' } = {}) {
  const base = path.join(path.dirname(flowVideo), path.basename(flowVideo, path.extname(flowVideo)));
  out = out || `${base}_hoanchinh.mp4`;
  const joined = `${base}_noi_intro.mp4`;
  const introFile = introFor(category);
  const color = await colorMatch(flowVideo, category, introFile);
  const { intro, main, scene1Duration } = category === 'fashion'
    ? await joinFashion(flowVideo, joined, introFile, color)
    : await joinIntro(flowVideo, joined, introFile, color);
  let title = { style: null, slogan: null };
  let titleError = null;
  if (TITLE_ON) {
    try {
      title = await addTitle(joined, out, { until: intro.duration, style, slogan, category });
    } catch (e) {
      titleError = e.message;
      console.warn('⚠️ Gắn chữ Tết lỗi, dùng bản nối intro không chữ:', e.message);
      fs.copyFileSync(joined, out);
    }
  } else {
    fs.copyFileSync(joined, out);
  }
  fs.rmSync(joined, { force: true });
  return {
    out, specs: await probe(out), style: title.style, slogan: title.slogan, titleError, color,
    introDuration: intro.duration, scene1Duration, mainDuration: main.duration, source: main
  };
}

// Dòng thông số gọn cho Telegram
function specsText(r) {
  const s = r.specs;
  const src = r.source;
  return [
    `📐 ${s.width}x${s.height} • ${Math.round(s.fps)}fps • ${s.duration.toFixed(1)}s (intro ${r.introDuration.toFixed(1)}s${r.scene1Duration ? ` + đồ ngủ ${r.scene1Duration.toFixed(1)}s` : ''} + video ${r.mainDuration.toFixed(1)}s)`,
    `🎞️ ${String(s.videoCodec).toUpperCase()} ${s.videoKbps ? `${(s.videoKbps / 1000).toFixed(1)} Mbps` : ''} • ${s.hasAudio ? `🔊 ${String(s.audioCodec).toUpperCase()} ${s.audioKbps || ''}kbps ${s.sampleRate / 1000}kHz` : '🔇 không tiếng'} • 💾 ${s.sizeMb.toFixed(1)} MB`,
    `📥 Nguồn Flow: ${src.width}x${src.height} ${Math.round(src.fps)}fps${src.hasAudio ? '' : ' (không tiếng)'}${REMOVE_WATERMARK ? ' • đã che dấu ✦' : ''}`,
    r.color?.filter
      ? `🌈 Cân màu theo ${path.basename(r.color.ref)}: R×${r.color.gains[0]} G×${r.color.gains[1]} B×${r.color.gains[2]}`
      : (r.color ? '🌈 Màu đã khớp tham chiếu, không cần chỉnh' : ''),
    r.style ? `🎨 Kiểu chữ: ${r.style}\n💬 "${r.slogan}"` : (r.titleError ? `⚠️ Chưa gắn được chữ slogan: ${String(r.titleError).slice(0, 200)}` : '')
  ].filter(Boolean).join('\n');
}

module.exports = { postProcessShoe, specsText, probe, INTRO, introFor };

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
