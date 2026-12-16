// Prompt Flow 5 "Giày và Áo quần", chế độ 👗 Áo quần: người mẫu mặc sản phẩm đứng tạo dáng TẠI CHỖ để khoe đồ.
// Chép từ bản đã duyệt khi làm lại video "đồ ngủ -> váy" (videos/downloads/video2.mp4, ảnh anh2.png). Rút ra từ các lần thử:
//   - Cho bước tới gần camera thì mặt to ra, Flow tự vẽ thêm chi tiết nên mặt bị biến -> đứng tại chỗ.
//   - Xoay nghiêng hẳn (profile) rồi quay lại cũng làm đổi mặt; Flow hay xoay lố 1 bậc -> chỉ xin xoay 3/4.
//   - Chữ "sleepy"/"calm eyes" làm người mẫu nhắm mắt -> luôn ghi rõ mắt mở, nhìn camera.
//   - Hướng trái/phải chỉ ghi theo khung hình ("right side of the frame"), không ghi "her right".
//   - Đồ cầm tay (túi, ví) hay bị đổi tay -> dặn giữ nguyên một tay.
//
//   const { buildFashionPrompt } = require('./fashion_prompt');
//   const r = buildFashionPrompt({ seconds: 8, productType: 'Váy lụa dự tiệc', music: true });  // r.prompt, r.moves, r.seconds

const INTRO = [
  'Graceful, confident fashion-model movement, showing off the outfit; the fabric moves naturally and catches the light.',
  'She stays in the same spot for the whole video: she never walks toward or away from the camera.',
  'Her face stays exactly the same as in the starting image the whole time: same face shape, same eye shape, same makeup, same features.',
  'Her eyes stay open, looking at the camera; within the first second any big smile softens into a confident closed-lip smile.',
  'Anything she holds stays in the same hand the whole time.'
];

const STEPS = {
  hair_touch: 'she lifts her free hand, slides her fingers through the side of her hair, then lowers it',
  turn_34: 'she turns slightly toward the right side of the frame into a three-quarter view to show the outfit silhouette, keeping her face toward the camera, then turns back to face the camera',
  smooth: 'she shifts her weight and sways her hips gently, smoothing the fabric of the outfit at her waist with her free hand',
  head_tilt: 'she tilts her head slightly to one side with a playful, elegant smile, eyes open looking at the camera',
  settle: 'she sways gently and holds a soft smile, eyes open'
};

// Mốc thời gian theo số giây video (Flow 5 có 6s và 8s)
const TIMELINES = {
  6: [[0, 1.2, 'hair_touch'], [1.2, 2.8, 'turn_34'], [2.8, 4.5, 'smooth'], [4.5, 6, 'head_tilt']],
  8: [[0, 1.2, 'hair_touch'], [1.2, 2.8, 'turn_34'], [2.8, 4.5, 'smooth'], [4.5, 6, 'head_tilt'], [6, 8, 'settle']]
};

const fmt = (n) => String(Number(n.toFixed(1)));

function buildFashionPrompt({ seconds = 6, productType = '', music = true } = {}) {
  const key = TIMELINES[seconds] ? seconds : 6;
  const steps = TIMELINES[key];
  const product = String(productType || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prompt = [
    `${key}s vertical 9:16 video, one continuous take, static camera, starting from the starting image.`,
    'Camera at chest height; the framing stays exactly the same as in the starting image the whole time.',
    ...INTRO,
    ...steps.map(([a, b, id]) => `${fmt(a)}–${fmt(b)}s: ${STEPS[id]}.`),
    'She does not walk, does not turn into full profile, does not turn her back, does not close her eyes, does not wave, does not switch hands. She does not talk or sing.',
    `Keep her face, hair, the outfit${product ? ` (${product})` : ''} and the background exactly as in the starting image, unchanged in every frame. ` +
      'Photorealistic iPhone look, sharp, realistic hands with five fingers.',
    'No camera movement, no zoom, no cuts, no text, no subtitles, no watermark.',
    music ? 'Audio: soft, trendy, chill background music, no vocals, no speech, no narration.' : 'Audio: quiet room ambience only, no music, no speech.'
  ].join('\n');
  return { prompt, seconds: key, moves: steps.map(([, , id]) => ({ id })), lyrics: [], music };
}

module.exports = { buildFashionPrompt, TIMELINES };

if (require.main === module) {
  console.log(buildFashionPrompt({ seconds: Number(process.argv[2]) || 6, productType: process.argv[3] || '' }).prompt);
}
