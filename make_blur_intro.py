#!/usr/bin/env python3
"""Gắn đoạn mở đầu ~4s kiểu "mờ + vòng sáng bokeh -> tối dần" vào trước video của bạn.

Đoạn mờ được tạo từ CHÍNH video của bạn (làm nhòe vài giây trong video), vòng sáng
do script tự vẽ: không dùng hình của video nào khác.

Dùng:
  python3 make_blur_intro.py VIDEO_CUA_BAN.mp4 [--out videos/ket_qua.mp4]
         [--intro-from 0] [--intro-src clip_khac.mp4] [--intro-len 4] [--text "..."]
         [--keep-audio] [--seed 7]

  --intro-from  lấy đoạn mờ từ giây thứ mấy của video (mặc định 0). Nên chọn đoạn có
                người chuyển động (đứng dậy, xoay người...) để đoạn mờ sinh động.
  --intro-src   lấy đoạn mờ từ một clip khác của bạn thay vì chính video chính.
  --intro-len   độ dài đoạn mở đầu (giây), mặc định 4. Khoảng 35% cuối là tối dần.
  --text        chữ cố định trên đoạn mở đầu (bỏ trống = không chữ).
  --keep-audio  giữ tiếng của video chính (đoạn mở đầu im lặng). Mặc định bỏ hết tiếng
                để chọn nhạc trong app khi đăng.

Video kết quả: 1080x1920, 30fps, H.264.
"""
import argparse
import math
import os
import random
import subprocess
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

W, H, FPS = 1080, 1920, 30
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'  # đủ dấu tiếng Việt
FIT = (f'scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},'
       f'fps={FPS},setsar=1')


def ease(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


def make_bokeh(rng, n=55):
    return [dict(x=rng.uniform(0, W), y=rng.uniform(0, H * 0.75), r=rng.uniform(18, 46),
                 a=rng.uniform(0.35, 0.85), vx=rng.uniform(-12, 12), vy=rng.uniform(-18, 6),
                 ph=rng.uniform(0, 6.28)) for _ in range(n)]


def draw_bokeh(rings, t, strength):
    """Vòng sáng rỗng ruột (viền sáng, lõi trong) trôi chậm, như ống kính bị nhòe."""
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for b in rings:
        x, y = b['x'] + b['vx'] * t, b['y'] + b['vy'] * t
        a = b['a'] * strength * (0.75 + 0.25 * math.sin(t * 2.2 + b['ph']))
        r, w = b['r'], max(3, int(b['r'] * 0.22))
        d.ellipse((x - r, y - r, x + r, y + r), fill=(255, 250, 235, int(40 * a)),
                  outline=(255, 252, 240, int(230 * a)), width=w)
    return layer.filter(ImageFilter.GaussianBlur(2.2))


def text_layer(text):
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    if not text:
        return None
    d = ImageDraw.Draw(layer)
    font = ImageFont.truetype(FONT, 50)
    l, t, r, b = d.textbbox((0, 0), text, font=font)
    x, y = (W - (r - l)) // 2, int(H * 0.54)
    d.text((x, y), text, font=font, fill=(255, 255, 255, 255),
           stroke_width=2, stroke_fill=(60, 40, 40, 170))
    return layer


def has_audio(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries',
                          'stream=index', '-of', 'csv=p=0', path], capture_output=True, text=True)
    return bool(out.stdout.strip())


def render_intro(src, start, length, text, seed, out):
    rng = random.Random(seed)
    rings = make_bokeh(rng)
    txt = text_layer(text)
    black = Image.new('RGB', (W, H), (0, 0, 0))
    t_dark0 = length * 0.65  # bắt đầu tối dần
    n = int(round(length * FPS))

    # Đọc khung hình đã làm nhòe sẵn (gblur trong ffmpeg nhanh hơn PIL nhiều),
    # phóng 1.08x rồi trôi chậm để có cảm giác máy quay chuyển động.
    reader = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-ss', str(start), '-i', src, '-t', str(length + 0.5),
         '-vf', FIT + ',gblur=sigma=28,eq=brightness=0.05:saturation=0.8',
         '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdout=subprocess.PIPE)
    writer = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}',
         '-r', str(FPS), '-i', '-', '-c:v', 'libx264', '-crf', '16', '-preset', 'medium',
         '-pix_fmt', 'yuv420p', out], stdin=subprocess.PIPE)

    last = black
    for i in range(n):
        t = i / FPS
        buf = reader.stdout.read(W * H * 3)
        if len(buf) == W * H * 3:  # clip nguồn ngắn hơn đoạn mở đầu: giữ khung cuối
            last = Image.frombuffer('RGB', (W, H), buf)
        p = t / length
        z = 1.08 + 0.05 * p
        cw, ch = W / z, H / z
        cx, cy = W / 2 - 20 * p, H / 2 - 35 * p
        frame = last.resize((W, H), Image.BILINEAR,
                            box=(cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2))
        dark = ease((t - t_dark0) / (length - t_dark0))
        frame = ImageEnhance.Color(frame).enhance(1 - 0.9 * dark).convert('RGBA')
        frame = Image.alpha_composite(frame, draw_bokeh(rings, t, 1 - 0.7 * dark))
        if txt:
            frame = Image.alpha_composite(frame, txt)
        frame = Image.blend(frame.convert('RGB'), black, 0.97 * dark)
        writer.stdin.write(np.asarray(frame, dtype=np.uint8).tobytes())
    reader.stdout.read()  # đọc hết phần dư để ffmpeg không báo "Broken pipe"
    reader.wait()
    writer.stdin.close()
    if writer.wait() != 0:
        raise SystemExit('ffmpeg lỗi khi ghi đoạn mở đầu')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('video')
    ap.add_argument('--out')
    ap.add_argument('--intro-from', type=float, default=0.0)
    ap.add_argument('--intro-src')
    ap.add_argument('--intro-len', type=float, default=4.0)
    ap.add_argument('--text', default='')
    ap.add_argument('--keep-audio', action='store_true')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--intro-only', action='store_true',
                    help='chỉ xuất riêng đoạn mở đầu, không nối video chính')
    a = ap.parse_args()
    out = a.out or os.path.splitext(a.video)[0] + '_blur_intro.mp4'
    if a.intro_only:
        render_intro(a.intro_src or a.video, a.intro_from, a.intro_len, a.text, a.seed, out)
        print('Xong:', out)
        return

    with tempfile.TemporaryDirectory() as tmp:
        intro = os.path.join(tmp, 'intro.mp4')
        render_intro(a.intro_src or a.video, a.intro_from, a.intro_len, a.text, a.seed, intro)

        # Video chính hiện ra từ đen trong 0,25s, nối ngay sau đoạn tối của intro
        main_v = f'[1:v]{FIT},fade=t=in:st=0:d=0.25[m]'
        if a.keep_audio and has_audio(a.video):
            fc = (f'{main_v};anullsrc=r=44100:cl=stereo,atrim=0:{a.intro_len}[sil];'
                  f'[1:a]aresample=44100[ma];[0:v][sil][m][ma]concat=n=2:v=1:a=1[v][au]')
            maps = ['-map', '[v]', '-map', '[au]', '-c:a', 'aac', '-b:a', '160k']
        else:
            fc = f'{main_v};[0:v][m]concat=n=2:v=1:a=0[v]'
            maps = ['-map', '[v]', '-an']
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', intro, '-i', a.video,
                        '-filter_complex', fc, *maps, '-c:v', 'libx264', '-crf', '18',
                        '-preset', 'medium', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                        out], check=True)
    print('Xong:', out)


if __name__ == '__main__':
    main()
