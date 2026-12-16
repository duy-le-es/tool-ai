// Dựng prompt video nhảy TikTok (Flow / Omni) từ mô tả sản phẩm do "AI QUÉT ẢNH" của applet trả về.
// Phần cố định (camera, chất lượng) giữ nguyên; phần thay đổi: mô tả đồ, nhịp (BPM), và các động tác
// chọn ngẫu nhiên từ dance_moves.json (mỗi đoạn ~3s), lọc theo loại đồ và tránh lặp với các video trước.
//
// Thứ tự trong prompt rút ra từ thử nghiệm: model chú ý đầu prompt nhiều hơn, nên ĐỘNG TÁC đặt ngay đầu,
// mô tả sản phẩm ngắn ở cuối (ảnh khung đầu đã mặc đúng đồ). Mô tả áo dài đặt trước làm model bỏ qua động tác.
//
//   const { buildDancePrompt, recordDanceHistory } = require('./dance_prompt');
//   const r = buildDancePrompt({ productInfo, productType, bpm: 125 });
//   // ... tạo video với r.prompt; khi người dùng duyệt video thì:
//   recordDanceHistory(r);
//
// Chạy thử: node dance_prompt.js --type "áo dài" --info "Áo dài lụa hồng..." [--bpm 125] [--seconds 12] [--seed 42] [--preset mo_loi_cho_em] [--save]
const fs = require('fs');
const path = require('path');

const MOVES_FILE = path.join(__dirname, 'dance_moves.json');
const HISTORY_FILE = path.join(__dirname, 'logs', 'dance-history.json');
const HISTORY_KEEP = 100;
// Một động tác giữa đã dùng trong N video gần nhất thì bị hạ điểm, để các video kế tiếp khác nhau
const RECENT_WINDOW = 4;
const INFO_MAX_CHARS = 350;
// Mỗi đoạn động tác dài khoảng chừng này giây (ngắn hơn thì model bỏ bớt động tác)
const SEGMENT_SECONDS = 3;
// Động tác khoe chi tiết sản phẩm (túi, cổ áo) được cộng điểm để hay được chọn khi sản phẩm có chi tiết đó
const DETAIL_BONUS = 0.35;

// ---------- Nhận diện loại đồ từ kết quả quét ----------
const FLOWY_RE = /váy|đầm|áo\s*dài|dress|skirt|gown|maxi|babydoll|yếm/i;
const PANTS_RE = /quần|pants|trousers|jeans|shorts?\b|jogger|legging/i;
// Có chi tiết ở thân trên -> tránh động tác lấy tay che ngực
const CHEST_DETAIL_RE = /ngực|họa\s*tiết|hoạ\s*tiết|logo|in\s*chữ|chữ\s*in|thêu|đính|hoa\s*nổi|nơ|cúc\s*trang\s*trí|graphic|print|embroider|applique|appliqué/i;
// Túi phía trước (không tính "túi xách" đi kèm)
const POCKETS_RE = /túi\s*(ốp|hộp|chéo|sườn|trước|hai\s*bên|2\s*bên|ngực|áo|quần)|(\d|hai|2)\s*túi(?!\s*xách)|pocket/i;
const COLLAR_RE = /cổ\s*(áo|bẻ|đức|nhung|sen|lông|lật|vest|polo|sơ\s*mi)|collar|lapel/i;

function detectGarment(productType = '', productInfo = '') {
  const text = `${productType}\n${productInfo}`;
  // "quần áo" / "áo quần" là cụm chung (vd ô Loại đồ vật: "áo quần thời trang nữ"), không có nghĩa là có quần
  const pantsText = text.replace(/quần\s*áo|áo\s*quần/gi, '');
  return {
    flowy: FLOWY_RE.test(text),
    pants: PANTS_RE.test(pantsText),
    chestDetail: CHEST_DETAIL_RE.test(text),
    pockets: POCKETS_RE.test(text.replace(/túi\s*xách/gi, '')),
    collar: COLLAR_RE.test(text)
  };
}

// ---------- Ngẫu nhiên có seed (để chạy lại ra đúng kịch bản khi cần) ----------
function makeRng(seed) {
  if (seed === undefined || seed === null || seed === '') return Math.random;
  let s = (Number(seed) >>> 0) || 1;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadMoves() {
  return JSON.parse(fs.readFileSync(MOVES_FILE, 'utf8')).moves;
}

function readHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; }
}

function recordDanceHistory(result) {
  const history = readHistory();
  history.push({
    at: new Date().toISOString(), moves: result.moves.map((m) => m.id), productType: result.productType || '',
    ...(result.lyricsAuto ? { lyrics: result.lyrics } : {})
  });
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(-HISTORY_KEEP), null, 1));
}

function allowed(move, garment) {
  if (move.needs === 'flowy' && !garment.flowy) return false;
  if (move.needs === 'pants' && !garment.pants) return false;
  if (move.needs === 'pockets' && !garment.pockets) return false;
  if (move.needs === 'collar' && !garment.collar) return false;
  if (move.hidesChest && garment.chestDetail) return false;
  return true;
}

// Chọn `count` động tác: điểm = ngẫu nhiên - phạt nếu vừa dùng gần đây. Không trùng nhau trong 1 video.
function pick(pool, count, rng, recentCounts, bonus = () => 0) {
  const scored = pool.map((m) => ({ m, score: rng() - 0.6 * (recentCounts[m.id] || 0) + bonus(m) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, count).map((x) => x.m);
}

function fmt(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

// Chia đều thời lượng cho các đoạn (làm tròn 0.5s), đoạn cuối nhận phần dư.
function buildTimeline(moves, seconds) {
  const each = Math.round((seconds / moves.length) * 2) / 2;
  const lines = [];
  let t = 0;
  moves.forEach((m, i) => {
    const d = i === moves.length - 1 ? seconds - t : each;
    lines.push(`${fmt(t)}–${fmt(t + d)}s: ${m.text}.`);
    t += d;
  });
  return lines;
}

// Mô tả AI quét thường dạng markdown dài, mở đầu bằng câu dẫn ("Dưới đây là ...:") -> bỏ markdown, câu dẫn, cắt ngắn.
function cleanInfo(info) {
  const text = String(info || '')
    .replace(/[*#>_`]+/g, ' ')
    .replace(/^\s*(dưới\s*đây|sau\s*đây)[^:]{0,120}:\s*/i, '')
    .replace(/^\s*mô\s*tả[^:]{0,40}:\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  if (text.length <= INFO_MAX_CHARS) return text;
  const cut = text.slice(0, INFO_MAX_CHARS);
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return (lastStop > INFO_MAX_CHARS * 0.6 ? cut.slice(0, lastStop + 1) : cut).trim();
}

/**
 * @param {object} o
 * @param {string} o.productInfo  mô tả sản phẩm (ô mô tả sau khi AI quét)
 * @param {string} [o.productType] dạng sản phẩm AI đọc được
 * @param {number} [o.bpm=125]    nhịp bài nhạc sẽ ghép
 * @param {number} [o.seconds=12] thời lượng video yêu cầu
 * @param {number} [o.midCount]   số động tác giữa (mặc định: số đoạn ~3s trừ mở + kết, 12s -> 2)
 * @param {number|string} [o.seed] cố định ngẫu nhiên
 */
// ---------- Lời nhép ----------
// Người dùng gửi lời (mỗi dòng 1 câu) để khớp với bài nhạc ghép sẵn: giữ NGUYÊN lời, KHÔNG chia mốc thời gian,
// KHÔNG nghỉ giữa các câu, KHÔNG ép nhịp từng chữ -> nhân vật nhép liền một mạch từ đầu đến cuối video.
function splitLyrics(text) {
  return String(text || '').split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').replace(/^["“”']+|["“”']+$/g, '').trim())
    .filter(Boolean);
}

// Không có lời người dùng -> tự chọn lời tiếng Anh trong lyrics_bank.json (lời tự viết, không phải bài có thật).
// Lấy các cặp câu (tránh cặp vừa dùng gần đây) sao cho ~1.5-2.2 từ/giây; thiếu thì lặp lại câu đầu làm điệp khúc.
const LYRICS_BANK_FILE = path.join(__dirname, 'lyrics_bank.json');
function autoLyrics(seconds, rng) {
  let couplets = [];
  try { couplets = JSON.parse(fs.readFileSync(LYRICS_BANK_FILE, 'utf8')).couplets || []; } catch { return []; }
  if (!couplets.length) return [];
  const recent = new Set(readHistory().slice(-RECENT_WINDOW).flatMap((h) => h.lyrics || []));
  const fresh = couplets.filter((c) => !c.some((l) => recent.has(l)));
  const pool = [...(fresh.length ? fresh : couplets)];
  const words = (lines) => lines.join(' ').split(/\s+/).length;
  const max = seconds * 2.2;
  const lines = [];
  while (pool.length) {
    const c = pool.splice(Math.floor(rng() * pool.length), 1)[0];
    if (lines.length && words([...lines, ...c]) > max) break;
    lines.push(...c);
    if (words(lines) >= seconds * 1.5) break;
  }
  if (words(lines) < seconds * 1.5 && words([...lines, lines[0]]) <= max) lines.push(lines[0]);
  return lines;
}

// Ngôn ngữ lời: có dấu tiếng Việt -> Vietnamese, ngược lại English.
const lyricLang = (lines) => (/[ăâđêôơưàáạảãèéẹẻẽìíịỉĩòóọỏõùúụủũỳýỵỷỹ]/i.test(lines.join(' ')) ? 'Vietnamese' : 'English');

// Một đoạn duy nhất 0 -> hết video, chứa toàn bộ lời nối liền.
function lyricsTimeline(lines, seconds) {
  if (!lines?.length) return [];
  const line = lines.join(' ');
  return [{ from: 0, to: seconds, line, words: line.split(' ').length }];
}

function lyricsLines(lines, seconds) {
  return lyricsTimeline(lines, seconds)
    .map((x) => `${fmt(x.from)}–${fmt(x.to)}s she lip-syncs the whole lyric in one continuous flow, no pauses, no stops between words: "${x.line}"`);
}

// Bản rút gọn của câu động tác cho prompt ngắn: bỏ phần biểu cảm phía sau, chỉ giữ hành động chính.
const SHORT_CUT_RE = /,\s*(?:with|smiling|winking|keeps|bright|big|eyebrows|raised|head|teasing|playful|leaning|nodding|finishes)\b/i;
function shortMove(text) {
  let t = String(text).split(/;\s*/)[0].split(SHORT_CUT_RE)[0].replace(/^She\s+/i, '').trim();
  if (t.length > 120) {
    // Ưu tiên cắt trước vế biểu cảm " with ..."; không có thì cắt ở dấu phẩy / khoảng trắng gần 120 ký tự (không cắt giữa từ)
    const w = t.indexOf(' with ', 40);
    const c = t.lastIndexOf(',', 120);
    t = t.slice(0, w > 0 && w <= 120 ? w : c > 40 ? c : t.lastIndexOf(' ', 120)).trim();
  }
  return t;
}

// Tên sản phẩm ngắn từ mô tả AI quét ("Tên/Loại sản phẩm: ...") cho prompt ngắn.
function shortProduct(productType, productInfo) {
  const info = String(productInfo || '').replace(/[*#>_`]+/g, ' ').replace(/\s+/g, ' ');
  const name = info.match(/(?:Tên|Loại)[^:]{0,20}:\s*([^.;]{5,90})/i)?.[1]?.trim();
  return (name || String(productType || '')).replace(/\s*\([^)]*\)\s*/g, ' ').trim();
}

// Prompt NGẮN (mặc định khi video <= 10s, ~600-750 ký tự): một số tài khoản/model không xử lý được prompt dài.
// Video sẽ được LẶP 2 LẦN cho dài ra -> giây cuối bắt buộc thả tay về đúng tư thế ảnh gốc (khung cuối = khung đầu)
// để chỗ nối không bị giật.
const LOOP_END_SECONDS = 1.5;
function compactPrompt({ seconds, bpm, chosen, productType, productInfo, music, lipSync, lyrics = [] }) {
  const lang = lyricLang(lyrics);
  const danceEnd = seconds - LOOP_END_SECONDS;
  const each = Math.round((danceEnd / chosen.length) * 2) / 2;
  let t = 0;
  const timeline = chosen.map((m, i) => {
    const d = i === chosen.length - 1 ? danceEnd - t : each;
    const line = `${fmt(t)}–${fmt(t + d)}s: ${shortMove(m.text)}.`;
    t += d;
    return line;
  });
  timeline.push(`${fmt(danceEnd)}–${fmt(seconds)}s: she drops both hands down relaxed at her sides and settles back into the exact pose of the starting image, facing the camera; the last frame matches the first frame.`);
  const product = shortProduct(productType, productInfo);
  const voice = lyrics.length
    ? `, lip-syncing this ${lang} lyric nonstop: "${lyrics.join(' ')}"`
    : lipSync ? ', lip-syncing to the song' : ', smiling, no singing';
  return [
    `${seconds}s vertical 9:16 TikTok video, one take, static camera, starting from the starting image.`,
    `The young woman dances on a ${Math.round(bpm)} BPM beat${voice}.`,
    ...timeline,
    `Keep her face, outfit${product ? ` (${product})` : ''} and background unchanged. Photorealistic, no text, no zoom, no cuts.`,
    music ? (lyrics.length || lipSync
      ? 'Audio: upbeat dance-pop song with clear female vocals singing only that lyric, no speech.'
      : 'Audio: upbeat instrumental EDM, no vocals, no speech.') : null
  ].filter(Boolean).join('\n');
}

// ---------- Vũ đạo cố định (dance_presets.json) ----------
// Chép lại đúng động tác + biểu cảm của 1 video mẫu. Mốc thời gian trong file tính theo video gốc,
// co giãn theo thời lượng cần tạo (prompt ngắn: chừa LOOP_END_SECONDS cuối để thả tay về tư thế ảnh gốc).
const PRESETS_FILE = path.join(__dirname, 'dance_presets.json');
function loadPreset(name) {
  if (!name) return null;
  let all = {};
  try { all = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8')); } catch (e) { throw new Error(`Không đọc được ${PRESETS_FILE}: ${e.message}`); }
  const p = all[name];
  if (!p || !Array.isArray(p.steps)) {
    throw new Error(`Không có vũ đạo "${name}" trong dance_presets.json (có: ${Object.keys(all).filter((k) => !k.startsWith('_')).join(', ')})`);
  }
  return { id: name, ...p };
}

function presetPrompt({ preset, seconds, productType, productInfo, music, lipSync, lyrics = [], compact }) {
  const danceEnd = compact ? seconds - LOOP_END_SECONDS : seconds;
  const src = preset.sourceSeconds || preset.steps[preset.steps.length - 1].to;
  const at = (t) => Math.round((t / src) * danceEnd * 2) / 2;
  const timeline = preset.steps.map((s, i) => {
    const to = i === preset.steps.length - 1 ? danceEnd : at(s.to);
    return `${fmt(at(s.from))}–${fmt(to)}s: ${s.text}.`;
  });
  if (compact) {
    timeline.push(`${fmt(danceEnd)}–${fmt(seconds)}s: she lowers both hands relaxed at her sides and settles back into the exact pose of the starting image, facing the camera with a soft smile; the last frame matches the first frame.`);
  }
  const product = shortProduct(productType, productInfo);
  const voice = lyrics.length
    ? `She lip-syncs this ${lyricLang(lyrics)} lyric nonstop: "${lyrics.join(' ')}".`
    : lipSync ? 'She lip-syncs softly to the song.' : 'She does not sing or talk.';
  const audio = !music ? null
    : lyrics.length || lipSync ? 'Audio: soft romantic pop ballad with clear female vocals singing only that lyric, no speech.'
      : `Audio: ${preset.audio || 'soft romantic instrumental, no vocals, no speech'}.`;
  return [
    `${seconds}s vertical 9:16 TikTok video, one take, static camera, starting from the starting image.`,
    `The young woman performs ${preset.style} (around ${Math.round(preset.bpm || 90)} BPM), copying this exact choreography:`,
    ...timeline,
    `Face: ${preset.face}. ${voice}`,
    `Keep her face, hair, outfit${product ? ` (${product})` : ''} and background unchanged. Photorealistic, realistic hands with five fingers, no text, no zoom, no cuts.`,
    audio
  ].filter(Boolean).join('\n');
}

// preset: tên vũ đạo trong dance_presets.json -> nhảy đúng theo video mẫu thay vì chọn động tác ngẫu nhiên
// music: true -> yêu cầu video tự sinh nhạc nền sôi động (tắt bằng SOLO_MUSIC=false trong .env)
// compact: prompt ngắn (mặc định bật khi seconds <= 10)
// lipSync: nhân vật nhép miệng theo nhịp nhạc suốt video (khớp GẦN ĐÚNG khi gắn sound TikTok cùng nhịp lúc đăng)
// lyrics: mảng câu lời (splitLyrics) -> nhân vật nhép liền một mạch toàn bộ lời suốt video; có lời thì tự bật lipSync
// autoSing: không có lời thì tự sinh lời tiếng Anh (mặc định bật)
function buildDancePrompt({ productInfo = '', productType = '', bpm = 125, seconds = 12, midCount, seed, music = true, compact, lipSync = false, lyrics = [], autoSing = true, preset } = {}) {
  if (compact === undefined) compact = seconds <= 10;
  const choreo = loadPreset(preset);
  if (choreo) {
    // Biểu cảm phải giống video mẫu: không tự sinh lời hát (preset sing:false), chỉ nhép khi người dùng gửi lời
    lyrics = lyrics?.length ? lyrics : [];
    if (lyrics.length) lipSync = true;
    else if (choreo.sing === false) lipSync = false;
    const prompt = presetPrompt({ preset: choreo, seconds, productType, productInfo, music, lipSync, lyrics, compact });
    const moves = choreo.steps.map((s, i) => ({ id: `${choreo.id}#${i + 1}`, text: s.text }));
    return { prompt, moves, preset: choreo.id, garment: detectGarment(productType, productInfo), productType, bpm: choreo.bpm || bpm, seconds, music, compact, lipSync, lyrics, lyricsAuto: false };
  }
  const rng = makeRng(seed);
  // Không có lời người dùng -> tự chọn lời tiếng Anh để người mẫu hát (autoSing=false: nhạc không lời như cũ)
  let lyricsAuto = false;
  if (!lyrics?.length && autoSing && music) {
    lyrics = autoLyrics(seconds, rng);
    lyricsAuto = lyrics.length > 0;
  }
  if (lyrics?.length) lipSync = true;
  else lyrics = [];
  const garment = detectGarment(productType, productInfo);
  const moves = loadMoves().filter((m) => allowed(m, garment));

  const recent = readHistory().slice(-RECENT_WINDOW);
  const recentCounts = {};
  for (const h of recent) for (const id of h.moves) recentCounts[id] = (recentCounts[id] || 0) + 1;

  const byslot = (s) => moves.filter((m) => m.slot === s);
  // Váy: ưu tiên mở đầu nắm vạt váy (khớp tư thế ảnh khung đầu đã thử thành công)
  const open = pick(byslot('open'), 1, rng, recentCounts, (m) => (garment.flowy && m.id === 'skirt_sway' ? 0.3 : 0));
  // Cảnh kết ưu tiên thấy trọn bộ đồ
  const close = pick(byslot('close'), 1, rng, recentCounts, (m) => (m.showsOutfit ? 0.25 : 0));
  const nMid = midCount || Math.max(1, Math.round(seconds / SEGMENT_SECONDS) - 2);
  let mids = pick(byslot('mid'), nMid, rng, recentCounts, (m) => (m.detail ? DETAIL_BONUS : 0));
  // Ít nhất 1 động tác khoe dáng đồ ở giữa. Chỉ thay động tác thường, không thay động tác khoe chi tiết
  // (túi, cổ áo): video 10s chỉ có 1 động tác giữa, thay nó thì không bao giờ ra động tác khoe chi tiết.
  // Cảnh kết đã ưu tiên động tác thấy trọn bộ đồ nên vẫn đủ phần khoe dáng.
  const replaceIdx = mids.map((m, i) => (m.detail ? -1 : i)).filter((i) => i >= 0).pop();
  if (!mids.some((m) => m.showsOutfit) && replaceIdx !== undefined) {
    const show = pick(byslot('mid').filter((m) => m.showsOutfit && !mids.includes(m)), 1, rng, recentCounts);
    if (show.length) mids[replaceIdx] = show[0];
  }
  // Không lặp đúng tổ hợp của video trước
  const chosen = [...open, ...mids, ...close];
  const sig = chosen.map((m) => m.id).join(',');
  if (recent.some((h) => h.moves.join(',') === sig) && seed === undefined) {
    return buildDancePrompt({ productInfo, productType, bpm, seconds, midCount, music, compact, lipSync, autoSing, lyrics: lyricsAuto ? [] : lyrics, seed: Math.floor(rng() * 1e9) });
  }

  if (compact) {
    const prompt = compactPrompt({ seconds, bpm, chosen, productType, productInfo, music, lipSync, lyrics });
    return { prompt, moves: chosen, garment, productType, bpm, seconds, music, compact, lipSync, lyrics, lyricsAuto };
  }

  const info = cleanInfo(productInfo);
  const timeline = buildTimeline(chosen, seconds);

  const product = [productType, info].filter(Boolean).join('. ');
  const prompt = [
    `${seconds}-second vertical 9:16 TikTok dance video, one continuous take, static camera, starting from the starting image.`,
    `The young woman dances energetically to a fast upbeat ${lipSync ? 'pop song' : 'instrumental beat'} (around ${Math.round(bpm)} BPM), knees bouncing on every beat,`,
    'big clear arm moves that snap on the beat, with a playful, lively face and expressions that change every second.',
    lyrics.length
      ? `She lip-syncs the ${lyricLang(lyrics)} lyric below continuously from the first to the last second, as if singing along to the song: mouth shapes follow every word in one smooth flow, no pauses, no stopping between lines.`
      : lipSync
      ? 'She lip-syncs to the song the whole time, as if singing the catchy chorus: mouth opening and closing in rhythm on every beat, natural and expressive, with smiles between the lines.'
      : 'She does not sing, talk or lip-sync: her lips stay relaxed in a smile, mouth closed or slightly open.',
    '',
    ...timeline,
    ...(lyrics.length ? ['', `Lyric (${lyricLang(lyrics)}, sung straight through, clear lip-sync):`, ...lyricsLines(lyrics, seconds)] : []),
    '',
    'Keep her face, hair, the outfit and the background exactly as in the starting image, unchanged in every frame:',
    'same design, true color, pattern, material and details, with the fabric texture clearly visible.',
    product ? `Outfit: ${product}` : '',
    lipSync ? 'Photorealistic iPhone look, sharp, realistic hands with five fingers, natural lip-sync.' : 'Photorealistic iPhone look, sharp, realistic hands with five fingers.',
    'No camera movement, no zoom, no cuts, no text, no subtitles, no watermark.',
    music ? '' : null,
    music && lyrics.length ? `Audio: lively, energetic upbeat dance-pop song with a strong punchy beat (around ${Math.round(bpm)} BPM) in which she sings `
      + `exactly the ${lyricLang(lyrics)} lyric above straight through from start to end without pauses, clear female vocals, no other words, no speech, no narration.` : null,
    music && lipSync && !lyrics.length ? `Audio: lively, energetic upbeat dance-pop song with a strong punchy beat (around ${Math.round(bpm)} BPM), `
      + 'playing loud and clear from the first to the last frame, her lip-sync and moves on the beat. No speech, no narration, no voice-over.' : null,
    music && !lipSync ? `Audio: INSTRUMENTAL ONLY. Lively, energetic upbeat EDM / dance-pop instrumental background music with a strong punchy beat (around ${Math.round(bpm)} BPM), `
      + 'driven by drums, bass and synths, playing loud and clear from the first to the last frame, her moves hitting the beat. '
      + 'Absolutely NO vocals: no singing, no lyrics, no humming, no vocal chops, no rap, no speech, no narration, no voice-over, no dialogue.' : null
  ].filter((line) => line !== null).filter((line, i, arr) => !(line === '' && arr[i - 1] === '')).join('\n').replace(/\n{3,}/g, '\n\n');

  return { prompt, moves: chosen, garment, productType, bpm, seconds, music, compact: false, lipSync, lyrics, lyricsAuto };
}

module.exports = { buildDancePrompt, recordDanceHistory, detectGarment, splitLyrics, lyricsTimeline, HISTORY_FILE };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const r = buildDancePrompt({
    productInfo: get('--info', ''),
    productType: get('--type', ''),
    bpm: Number(get('--bpm', 125)),
    seconds: Number(get('--seconds', 12)),
    seed: get('--seed'),
    preset: get('--preset')
  });
  console.log(r.prompt);
  console.error(`\n# Loại đồ: ${JSON.stringify(r.garment)} | Động tác: ${r.moves.map((m) => m.id).join(' → ')}`);
  if (args.includes('--save')) {
    recordDanceHistory(r);
    console.error(`# Đã lưu vào ${HISTORY_FILE}`);
  }
}
