// Hậu kỳ video nhảy tải từ Flow: tăng tốc (cho động tác dứt khoát, khớp nhịp gốc hơn), chỉnh màu nhẹ,
// làm nét, và ghép nhạc. Chỉ dùng ffmpeg/ffprobe.
//
//   const { postProcessDance } = require('./dance_post');
//   const r = await postProcessDance('results/x/video.mp4', { speed: 1.25, music: 'music/bai.mp3', musicStart: 3.2 });
//
// Chạy thử:
//   node dance_post.js <video.mp4> [--speed 1.25] [--grade neutral|cool|none] [--music file.mp3] [--music-start 3.2]
//                      [--music-volume 1] [--keep-audio] [--out file.mp4]
//
// Ghi chú:
// - Tăng tốc KHÔNG chèn khung giả: giữ nguyên số khung, chỉ phát nhanh hơn (24fps x 1.25 = 30fps).
// - grade 'neutral' (mặc định): tăng tương phản nhẹ, KHÔNG đổi tông màu -> an toàn cho mọi sản phẩm.
//   grade 'cool': kéo vùng sáng về tông hồng tím lạnh (đã chỉnh riêng cho áo dài hồng) -> chỉ dùng khi sản phẩm đúng tông đó.
// - Nhạc: chỉ dùng nhạc có quyền sử dụng; nhạc thương mại ghép thẳng vào file dễ bị TikTok tắt tiếng.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${cmd} lỗi: ${(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    else resolve(stdout);
  });
});

async function probe(file) {
  const out = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
  const v = (out.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error(`Không thấy luồng video trong ${file}`);
  const [num, den] = String(v.r_frame_rate || '24/1').split('/').map(Number);
  return {
    width: v.width,
    height: v.height,
    fps: den ? num / den : num,
    duration: Number(out.format?.duration || v.duration || 0),
    hasAudio: (out.streams || []).some((s) => s.codec_type === 'audio')
  };
}

// Mức làm nét theo độ phân giải: video nhỏ cần mạnh hơn, 1080p chỉ cần nhẹ để không gắt tóc/viền.
function sharpenFilter(height) {
  if (height >= 1500) return 'unsharp=7:7:0.3';
  if (height >= 1000) return 'unsharp=5:5:0.45';
  return 'unsharp=5:5:0.7';
}

// Kéo giãn nhẹ tương phản dải sáng-trung (nếp vải rõ hơn), giữ điểm đen/trắng.
const CONTRAST_CURVE = "curves=master='0/0 0.45/0.44 0.66/0.63 0.86/0.88 1/1'";

function gradeFilters(grade, height) {
  const sharpen = sharpenFilter(height);
  if (grade === 'none') return [sharpen];
  if (grade === 'cool') {
    // Bão hòa thêm + đẩy về xanh dương chỉ ở vùng sáng (độ sáng > ~63%) -> váy hồng ngả tím, mặt (vùng trung) ít bị ảnh hưởng
    const mask = 'clip((lum(X,Y)-160)/40,0,1)';
    return [
      'format=yuv444p',
      CONTRAST_CURVE,
      `geq=lum='lum(X,Y)':cb='128+(cb(X,Y)-128)*(1+0.12*${mask})+4*${mask}':cr='128+(cr(X,Y)-128)*(1+0.12*${mask})'`,
      sharpen
    ];
  }
  return [CONTRAST_CURVE, sharpen]; // neutral
}

/**
 * @param {string} input
 * @param {object} [o]
 * @param {number} [o.speed=1.25]       hệ số tăng tốc (1 = giữ nguyên)
 * @param {'neutral'|'cool'|'none'} [o.grade='neutral']
 * @param {string} [o.music]            file nhạc ghép vào (thay tiếng gốc)
 * @param {number} [o.musicStart=0]     bắt đầu lấy nhạc từ giây thứ mấy của bài (để phách đầu trùng động tác đầu)
 * @param {number} [o.musicVolume=1]
 * @param {boolean} [o.keepAudio=false] không có nhạc mới thì giữ tiếng gốc (tăng tốc, giữ cao độ); mặc định bỏ tiếng
 * @param {string} [o.out]              file xuất (mặc định <tên>_final.mp4 cạnh file gốc)
 */
async function postProcessDance(input, { speed = 1.25, grade = 'neutral', music, musicStart = 0, musicVolume = 1, keepAudio = false, out } = {}) {
  if (!fs.existsSync(input)) throw new Error(`Không thấy file: ${input}`);
  if (music && !fs.existsSync(music)) throw new Error(`Không thấy file nhạc: ${music}`);
  if (!(speed >= 0.5 && speed <= 2)) throw new Error('speed phải trong khoảng 0.5 - 2');

  const info = await probe(input);
  const outFps = +(info.fps * speed).toFixed(3);
  const outDuration = info.duration / speed;
  out = out || path.join(path.dirname(input), `${path.basename(input, path.extname(input))}_final.mp4`);

  const vChain = [`setpts=PTS/${speed}`, ...gradeFilters(grade, info.height), 'format=yuv420p'].join(',');
  const args = ['-v', 'error', '-y', '-i', input];
  const filters = [`[0:v]${vChain}[v]`];
  const maps = ['-map', '[v]'];

  if (music) {
    args.push('-ss', String(musicStart), '-i', music);
    const fadeStart = Math.max(0, outDuration - 0.6).toFixed(2);
    filters.push(`[1:a]atrim=0:${outDuration.toFixed(3)},asetpts=PTS-STARTPTS,volume=${musicVolume},afade=t=in:d=0.15,afade=t=out:st=${fadeStart}:d=0.6[a]`);
    maps.push('-map', '[a]');
  } else if (keepAudio && info.hasAudio) {
    filters.push(`[0:a]atempo=${speed}[a]`);
    maps.push('-map', '[a]');
  }

  args.push('-filter_complex', filters.join(';'), ...maps, '-r', String(outFps),
    '-c:v', 'libx264', '-crf', '17', '-preset', 'slow', '-pix_fmt', 'yuv420p');
  if (maps.length > 2) args.push('-c:a', 'aac', '-b:a', '192k');
  else args.push('-an');
  args.push('-t', outDuration.toFixed(3), '-movflags', '+faststart', out);

  await run('ffmpeg', args);
  const result = await probe(out);
  return { out, ...result, speed, grade, music: music || null };
}

module.exports = { postProcessDance, probe };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const input = args[0];
  if (!input || input.startsWith('--')) {
    console.log('Cách dùng: node dance_post.js <video.mp4> [--speed 1.25] [--grade neutral|cool|none] [--music file.mp3] [--music-start 0] [--music-volume 1] [--keep-audio] [--out file.mp4]');
    process.exit(1);
  }
  postProcessDance(input, {
    speed: Number(get('--speed', 1.25)),
    grade: get('--grade', 'neutral'),
    music: get('--music'),
    musicStart: Number(get('--music-start', 0)),
    musicVolume: Number(get('--music-volume', 1)),
    keepAudio: args.includes('--keep-audio'),
    out: get('--out')
  }).then((r) => {
    console.log(`✅ ${r.out}\n   ${r.width}x${r.height}, ${r.fps.toFixed(2)} fps, ${r.duration.toFixed(2)}s, tiếng: ${r.hasAudio ? 'có' : 'không'}`);
  }).catch((e) => { console.error('❌', e.message); process.exit(1); });
}
