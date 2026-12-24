// Prompt Flow 5 "Giày và Áo quần": người mẫu đứng nghiêng 3/4, khoanh tay, cúi ngắm đôi giày,
// nhón gót xoay mũi giày, quay đầu nhìn kệ, vén tóc. Chép nhịp từ video mẫu (videos/fb/fb_reel_4949585661951234.mp4, giây 4-8).
// Bản 6s đã duyệt (videos/fb/result3.mp4). Bản 8s thêm một lượt xoay mũi giày + dồn trọng tâm để không đứng yên.
//
//   const { buildShoePrompt } = require('./shoe_prompt');
//   const r = buildShoePrompt({ seconds: 6, productType: 'Giày sneaker', music: true });  // r.prompt, r.moves, r.seconds

const INTRO = [
  'The young woman stands in a relaxed three-quarter side view, arms crossed under her chest, looking down at her own sneakers most of the time.',
  'All movements are small, slow and casual, like quietly checking out her new shoes, not posing.',
  'Both soles stay on the floor; she never lifts or kicks a whole foot off the ground.',
  'Her body stays in the same three-quarter side angle for the entire video.'
];

const STEPS = {
  heel_swivel: 'she raises only the heel of her front foot, keeping the toe of the sneaker pressed on the floor, and gently swivels it left and right, knees softly bending, weight shifting gently',
  weight_shift: 'she sets the heel back down flat and shifts her weight onto the back leg with a small relaxed knee pop, still looking down at the shoes',
  look_shelf: 'she lifts her head and turns only her head to the side, looking at the shoe shelves for a moment, her body angle unchanged, front foot tilting slightly at the ankle with the toe still on the floor',
  hair_tuck: 'without turning her body, she uncrosses her right arm, tucks her hair behind her ear, then crosses her arms again and looks back down at her shoes',
  heel_again: 'she raises the heel of her front foot again, toe on the floor, and slowly swivels it once more, admiring the sneaker',
  settle: 'she sets the foot down, shifts her weight softly from one leg to the other and stays looking down at her shoes, arms crossed'
};

// Mốc thời gian theo số giây video (Flow 5 có 6s và 8s)
const TIMELINES = {
  6: [[0, 2.5, 'heel_swivel'], [2.5, 3.5, 'weight_shift'], [3.5, 4.5, 'look_shelf'], [4.5, 6, 'hair_tuck']],
  8: [[0, 2.5, 'heel_swivel'], [2.5, 3.5, 'weight_shift'], [3.5, 4.5, 'look_shelf'], [4.5, 6, 'hair_tuck'], [6, 7, 'heel_again'], [7, 8, 'settle']]
};

const fmt = (n) => String(Number(n.toFixed(1)));

function buildShoePrompt({ seconds = 6, productType = '', music = true } = {}) {
  const key = TIMELINES[seconds] ? seconds : 6;
  const steps = TIMELINES[key];
  const product = String(productType || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prompt = [
    `${key}s vertical 9:16 video, one continuous take, static camera, starting from the starting image.`,
    'Low camera angle at knee height, wide lens, full body from head to toe, shoe store background with shelves of sneakers.',
    ...INTRO,
    ...steps.map(([a, b, id]) => `${fmt(a)}–${fmt(b)}s: ${STEPS[id]}.`),
    'Calm, neutral expression, lips closed, not smiling. She never looks at the camera; her chest and face never face the camera. She does not talk or sing.',
    `Keep her face, hair, outfit, the sneakers${product ? ` (${product})` : ''} and the background exactly as in the starting image, unchanged in every frame. ` +
      'Photorealistic iPhone look, sharp, realistic hands with five fingers.',
    'No camera movement, no zoom, no cuts, no text, no subtitles, no watermark.',
    music ? 'Audio: soft, trendy, chill background music, no vocals, no speech, no narration.' : 'Audio: quiet store ambience only, no music, no speech.'
  ].join('\n');
  return { prompt, seconds: key, moves: steps.map(([, , id]) => ({ id })), lyrics: [], music };
}

// Prompt video theo preset trong shoe_presets.json (giay_cao_got | giay_bup_be | giay_the_thao_vay).
// Dùng phần "generic" (tả giày chung chung) đè lên bản đã chạy thử, vì ảnh khung đầu đã được thay giày của khách.
// Thứ tự ghép: preset.order, không có thì camera, subject, style, rule, steps, keep, look, negative, audio.
const SHOE_PRESETS = require('./shoe_presets.json');
const DEFAULT_ORDER = ['camera', 'subject', 'style', 'rule', 'steps', 'keep', 'look', 'negative', 'audio'];

function buildShoePresetPrompt(key, { generic = true } = {}) {
  const base = SHOE_PRESETS[key];
  if (!base || key.startsWith('_')) throw new Error(`Không có preset giày "${key}" trong shoe_presets.json`);
  // exactPrompt: gửi nguyên văn prompt đã chạy thử, không ghép lại từ các phần
  if (base.exactPrompt) return { prompt: base.prompt, seconds: base.seconds, preset: key };
  const p = generic ? { ...base, ...base.generic } : base;
  const prompt = [
    // intro: dòng mở đầu riêng (vd video 2 cảnh); không có thì là 1 cảnh quay liền
    p.intro || `${p.seconds}s vertical ${p.aspect} video, one continuous take, starting from the starting image.`,
    ...(p.order || DEFAULT_ORDER).flatMap((k) => (k === 'steps'
      ? p.steps.map((s) => `${s.label ? `${s.label}, ` : ''}${s.from}–${s.to}s: ${s.move}.`)
      : [p[k]].filter(Boolean)))
  ].join('\n');
  return { prompt, seconds: p.seconds, preset: key };
}

const shoePresetKeys = () => Object.keys(SHOE_PRESETS).filter((k) => !k.startsWith('_'));

module.exports = { buildShoePrompt, TIMELINES, buildShoePresetPrompt, shoePresetKeys, SHOE_PRESETS };

// node shoe_prompt.js [6|8] [loại]            -> prompt ngắm giày cũ
// node shoe_prompt.js giay_cao_got [--tested] -> prompt video theo preset (--tested: bản gốc đã chạy thử)
if (require.main === module) {
  const [a, b] = process.argv.slice(2);
  if (SHOE_PRESETS[a]) console.log(buildShoePresetPrompt(a, { generic: b !== '--tested' }).prompt);
  else console.log(buildShoePrompt({ seconds: Number(a) || 6, productType: b || '' }).prompt);
}
