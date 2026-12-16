#!/usr/bin/env python3
"""Ghép video quảng bá sản phẩm dọc 9:16 từ clip AI (Flow) + ảnh tĩnh + title + logo kết.

Dùng:  python3 make_product_video.py config.json

Cấu hình (JSON):
{
  "out": "videos/ket_qua.mp4",
  "music": "duong/dan/nhac.mp3",          // không bắt buộc; bỏ trống = video không nhạc
  "scenes": [
    {"type": "clip",  "src": "a.mp4", "segments": [[0, 1.0], [3.0, 4.0]]},
    {"type": "still", "src": "b.png", "dur": 1.3, "motion": "pan"},       // pan | zoom_in | zoom_out
    {"type": "title", "src": "c.png", "dur": 3.0,
     "lines": ["CAMÉ HOUSE", "Túi Chần Bông", "Dây Xích Nữ Tính"]},
    {"type": "clip",  "src": "videos/came_logo_outro.mp4"}
  ],
  "fps": 24,                  // nên = fps của video Flow (24) để không bị giật
  "transitions": ["flash", "fade", "fade", "fade", "fade_long"]
}
"transitions": kiểu chuyển giữa cảnh i và i+1: fade (hòa cảnh 0,25s) | fade_long (0,5s)
| flash (chớp trắng) | cut (cắt thẳng). Bỏ trống: tất cả "fade", riêng title → logo "fade_long".
"""
import json
import math
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

W, H = 1080, 1920
FPS = 24  # ghi đè bằng "fps" trong cấu hình
BROWN = (120, 72, 52)
# Font phải có đủ dấu tiếng Việt (ầ, ữ, ệ...): kiểm tra bằng  fc-list ":charset=1ea7 1eef"
FONT_BOLD = '/usr/share/fonts/truetype/fonts-yrsa-rasa/Rasa-SemiBold.ttf'
FONT_LIGHT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-ExtraLight.ttf'
FONT_ITALIC = '/usr/share/fonts/truetype/fonts-yrsa-rasa/Yrsa-Italic.ttf'


def ease(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


def cover(img, w=W, h=H):
    """Cắt ảnh lấp đầy khung w×h (giữ tỉ lệ, cắt phần thừa ở giữa)."""
    s = max(w / img.width, h / img.height)
    img = img.resize((math.ceil(img.width * s), math.ceil(img.height * s)), Image.LANCZOS)
    x, y = (img.width - w) // 2, (img.height - h) // 2
    return img.crop((x, y, x + w, y + h))


# ---------- nguồn khung hình ----------

def clip_frames(src, segments=None):
    """Đọc clip (đã cắt theo segments) thành list khung RGB 1080×1920 @30fps."""
    probe = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                            '-of', 'csv=p=0', src], capture_output=True, text=True, check=True)
    dur = float(probe.stdout.strip())
    segments = segments or [[0, dur]]
    frames = []
    for a, b in segments:
        b = min(b, dur)
        cmd = ['ffmpeg', '-v', 'error', '-ss', str(a), '-t', str(b - a), '-i', src,
               '-vf', f'fps={FPS},scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,'
                      f'crop={W}:{H}',
               '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
        raw = subprocess.run(cmd, capture_output=True, check=True).stdout
        n = len(raw) // (W * H * 3)
        arr = np.frombuffer(raw[:n * W * H * 3], np.uint8).reshape(n, H, W, 3)
        frames.extend(arr)
    return frames


def still_frames(src, dur, motion='zoom_in'):
    """Ảnh tĩnh có chuyển động máy quay nhẹ (Ken Burns), mượt nhờ nội suy subpixel."""
    base = cover(Image.open(src).convert('RGB'), int(W * 1.12), int(H * 1.12))
    n = int(round(dur * FPS))
    out = []
    for i in range(n):
        # chuyển động ĐỀU (không chậm dần ở cuối) để lúc chuyển cảnh không bị khựng
        p = i / max(n - 1, 1)
        if motion == 'pan':
            z, dx = 1.06, (-0.5 + p) * 0.05
        elif motion == 'zoom_out':
            z, dx = 1.12 - 0.08 * p, 0
        else:  # zoom_in
            z, dx = 1.0 + 0.08 * p, 0
        cw, ch = W / z, H / z  # vùng cắt (base lớn hơn khung 12% nên luôn đủ chỗ)
        cx = base.width / 2 + dx * base.width
        cy = base.height / 2
        box = (cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2)
        frame = base.transform((W, H), Image.EXTENT, box, Image.BICUBIC)
        out.append(np.asarray(frame))
    return out


def title_frames(src, dur, lines):
    """Ảnh sản phẩm zoom nhẹ + chữ tiêu đề hiện dần ở phần trên khung."""
    bg = still_frames(src, dur, 'zoom_in')
    f_small = ImageFont.truetype(FONT_LIGHT, 36)
    f_big = ImageFont.truetype(FONT_BOLD, 118)
    f_sub = ImageFont.truetype(FONT_ITALIC, 64)
    fonts = [f_small, f_big, f_sub, f_sub]

    def text_layer(alpha, rise):
        layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        y = 250 + rise
        for k, line in enumerate(lines):
            f = fonts[min(k, len(fonts) - 1)]
            if k == 0:  # dòng nhỏ: giãn chữ
                line = ' '.join(line.upper())
            box = d.textbbox((0, 0), line, font=f)
            tw, th = box[2] - box[0], box[3] - box[1]
            d.text(((W - tw) / 2, y), line, font=f, fill=BROWN + (int(255 * alpha),))
            y += th + (40 if k == 0 else 28)
        # gạch trang trí dưới tiêu đề
        d.line([(W / 2 - 90, y + 20), (W / 2 + 90, y + 20)], fill=BROWN + (int(180 * alpha),), width=3)
        # dải sáng mềm chạy hết chiều ngang phía sau chữ (không viền) để chữ dễ đọc trên mọi nền
        y0, y1 = 120 + rise, y + 140
        ys = np.arange(H)[:, None]
        band = np.clip((ys - y0) / (y1 - y0), 0, 1)
        a = (np.sin(np.pi * band) ** 0.8) * 170 * alpha * ((ys >= y0) & (ys <= y1))
        glow = np.zeros((H, W, 4), np.uint8)
        glow[..., :3] = (255, 250, 246)
        glow[..., 3] = np.broadcast_to(a, (H, W)).astype(np.uint8)
        glow = Image.fromarray(glow, 'RGBA')
        return Image.alpha_composite(glow, layer)

    out = []
    for i, fr in enumerate(bg):
        t = i / FPS
        p = ease((t - 0.15) / 0.6)
        img = Image.fromarray(fr).convert('RGBA')
        img = Image.alpha_composite(img, text_layer(p, int(30 * (1 - p))))
        out.append(np.asarray(img.convert('RGB')))
    return out


# ---------- chuyển cảnh + ghi video (từng cảnh một để tiết kiệm RAM) ----------

TAIL = 12  # số khung giữ lại cuối mỗi cảnh để làm chuyển cảnh với cảnh sau


def white_flash(a_tail, b, n_out=4, n_in=5):
    """Cuối cảnh trước sáng dần lên trắng, đầu cảnh sau từ trắng hiện ra."""
    white = np.full((H, W, 3), 255, np.float32)
    for k in range(n_out):
        p = (k + 1) / n_out
        i = len(a_tail) - n_out + k
        a_tail[i] = (a_tail[i] * (1 - p) + white * p).astype(np.uint8)
    for k in range(n_in):
        p = 1 - k / n_in
        b[k] = (b[k] * (1 - p) + white * p).astype(np.uint8)


def crossfade(a_tail, b, n):
    """Hòa cảnh: n khung cuối cảnh trước chồng lên n khung đầu cảnh sau (video ngắn đi n khung)."""
    n = min(n, len(a_tail), len(b))
    start = len(a_tail) - n
    for k in range(n):
        p = ease((k + 1) / (n + 1))
        b[k] = (a_tail[start + k] * (1 - p) + b[k] * p).astype(np.uint8)
    del a_tail[start:]
    return n


def scene_frames(sc):
    t = sc['type']
    if t == 'clip':
        fr = clip_frames(sc['src'], sc.get('segments'))
    elif t == 'still':
        fr = still_frames(sc['src'], sc['dur'], sc.get('motion', 'zoom_in'))
    elif t == 'title':
        fr = title_frames(sc['src'], sc['dur'], sc['lines'])
    else:
        raise ValueError(f'Loại cảnh không hợp lệ: {t}')
    return [np.array(f) for f in fr]


def build(cfg):
    global FPS
    FPS = cfg.get('fps', 24)
    scenes = cfg['scenes']
    trans = cfg.get('transitions')
    if not trans:
        trans = ['fade'] * (len(scenes) - 1)
        if len(scenes) > 1 and scenes[-2]['type'] == 'title':
            trans[-1] = 'fade_long'
        for i in cfg.get('flash_after', []):  # tương thích cấu hình cũ
            trans[i] = 'flash'
    out = cfg['out']
    raw_path = out + '.video.mp4'
    proc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
                             '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-', '-c:v', 'libx264', '-crf', '18',
                             '-preset', 'medium', '-pix_fmt', 'yuv420p', raw_path], stdin=subprocess.PIPE)
    write = lambda f: proc.stdin.write(np.ascontiguousarray(f, np.uint8).tobytes())

    tail, total = [], 0
    for i, sc in enumerate(scenes):
        fr = scene_frames(sc)
        print(f'  + {sc["type"]:5s} {sc["src"]}: {len(fr) / FPS:.2f}s')
        if i > 0:
            kind = trans[i - 1]
            if kind == 'flash':
                white_flash(tail, fr)
            elif kind == 'fade':
                total -= crossfade(tail, fr, round(0.25 * FPS))
            elif kind == 'fade_long':
                total -= crossfade(tail, fr, round(0.5 * FPS))
        for f in tail:
            write(f)
        tail = fr[-TAIL:]
        for f in fr[:-TAIL]:
            write(f)
        total += len(fr)
        del fr
    for f in tail:
        write(f)
    proc.stdin.close()
    if proc.wait() != 0:
        raise SystemExit('ffmpeg lỗi (video)')

    dur = total / FPS
    cmd = ['ffmpeg', '-v', 'error', '-y', '-i', raw_path]
    if cfg.get('music'):
        cmd += ['-i', cfg['music'], '-filter_complex',
                f'[1:a]atrim=0:{dur},asetpts=PTS-STARTPTS,afade=t=in:d=0.3,'
                f'afade=t=out:st={max(dur - 1.2, 0)}:d=1.2[a]', '-map', '0:v', '-map', '[a]']
    else:
        cmd += ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-map', '0:v', '-map', '1:a']
    cmd += ['-t', f'{dur:.3f}', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]
    subprocess.run(cmd, check=True)
    import os
    os.remove(raw_path)
    print(f'Đã tạo {out} ({dur:.1f}s)')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    with open(sys.argv[1], encoding='utf-8') as fh:
        build(json.load(fh))
