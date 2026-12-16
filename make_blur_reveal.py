#!/usr/bin/env python3
"""Video dọc 9:16 kiểu "mờ bokeh -> tối dần -> hiện rõ" dựng hoàn toàn từ ảnh của mình.

Không dùng hình/nhạc của video nào khác: nền mờ lấy từ ảnh đầu vào, vòng sáng bokeh
do script tự sinh ngẫu nhiên, chữ tự đặt.

Dùng:
  python3 make_blur_reveal.py ANH_RO [--blur-src ANH_MO] [--text "Giày hot 4 mùa"]
                              [--music nhac.mp3] [--out videos/blur_reveal.mp4] [--seed 7]

  ANH_RO      ảnh hiện ra ở đoạn rõ nét (cuối video)
  --blur-src  ảnh dùng cho đoạn mờ đầu video (mặc định = ANH_RO). Dùng ảnh khác
              (vd cảnh ngồi) để có cảm giác "đổi tư thế" như video mẫu.
  --music     nhạc của bạn (có bản quyền/nhạc free). Bỏ trống = video không tiếng,
              rồi chọn nhạc thịnh hành trực tiếp trong app TikTok/Reels khi đăng.

Dòng thời gian (giây): 0-2.6 mờ + bokeh, camera trôi chậm | 2.6-4.3 tối dần |
4.3-8.8 hiện rõ, đung đưa nhẹ | 8.8-9.0 đen (để vòng lặp liền).
"""
import argparse
import math
import random
import subprocess

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

W, H, FPS = 1080, 1920, 30
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'  # đủ dấu tiếng Việt

T_BLUR_END = 2.6   # hết đoạn mờ sáng
T_DARK = 4.3       # thời điểm tối hẳn rồi chuyển sang ảnh rõ
T_SHARP_END = 8.8
T_TOTAL = 9.0


def ease(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


def cover(img, w, h):
    s = max(w / img.width, h / img.height)
    img = img.resize((math.ceil(img.width * s), math.ceil(img.height * s)), Image.LANCZOS)
    x, y = (img.width - w) // 2, (img.height - h) // 2
    return img.crop((x, y, x + w, y + h))


def view(big, zoom, dx=0.0, dy=0.0):
    """Cắt khung W×H từ ảnh lớn `big` (đã phóng 1.15x) theo zoom (1 = rộng nhất) và lệch dx, dy (px)."""
    cw, ch = big.width / zoom, big.height / zoom
    cx, cy = big.width / 2 + dx, big.height / 2 + dy
    box = (cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2)
    return big.resize((W, H), Image.BILINEAR, box=box)


def make_bokeh(rng, n=55):
    """Các vòng sáng rỗng ruột (viền sáng, lõi trong) trôi chậm, giống ống kính bị nhòe."""
    rings = []
    for _ in range(n):
        rings.append(dict(
            x=rng.uniform(0, W), y=rng.uniform(0, H * 0.75),
            r=rng.uniform(18, 46), a=rng.uniform(0.35, 0.85),
            vx=rng.uniform(-12, 12), vy=rng.uniform(-18, 6),
            ph=rng.uniform(0, 6.28)))
    return rings


def draw_bokeh(rings, t, strength):
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for b in rings:
        x = b['x'] + b['vx'] * t
        y = b['y'] + b['vy'] * t
        a = b['a'] * strength * (0.75 + 0.25 * math.sin(t * 2.2 + b['ph']))
        r, w = b['r'], max(3, int(b['r'] * 0.22))
        d.ellipse((x - r, y - r, x + r, y + r), fill=(255, 250, 235, int(40 * a)),
                  outline=(255, 252, 240, int(230 * a)), width=w)
    return layer.filter(ImageFilter.GaussianBlur(2.2))


def text_layer(text):
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    if not text:
        return layer
    d = ImageDraw.Draw(layer)
    font = ImageFont.truetype(FONT, 50)
    l, t, r, b = d.textbbox((0, 0), text, font=font)
    x, y = (W - (r - l)) // 2 + int(W * 0.12), int(H * 0.54)  # hơi lệch phải, giữa màn hình
    shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).text((x + 2, y + 3), text, font=font, fill=(0, 0, 0, 150))
    layer = Image.alpha_composite(layer, shadow.filter(ImageFilter.GaussianBlur(3)))
    ImageDraw.Draw(layer).text((x, y), text, font=font, fill=(255, 255, 255, 255),
                               stroke_width=2, stroke_fill=(60, 40, 40, 170))  # đọc được cả trên nền trắng
    return layer


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('sharp')
    ap.add_argument('--blur-src')
    ap.add_argument('--text', default='Giày hot 4 mùa')
    ap.add_argument('--music')
    ap.add_argument('--out', default='videos/blur_reveal.mp4')
    ap.add_argument('--seed', type=int, default=7)
    a = ap.parse_args()

    rng = random.Random(a.seed)
    big_w, big_h = int(W * 1.15), int(H * 1.15)
    sharp = cover(Image.open(a.sharp).convert('RGB'), big_w, big_h)
    blur_src = cover(Image.open(a.blur_src or a.sharp).convert('RGB'), big_w, big_h)
    # Đoạn mờ: nhòe mạnh, sáng và nhạt màu hơn một chút như ống kính bị lóa
    blurred = blur_src.filter(ImageFilter.GaussianBlur(26))
    blurred = ImageEnhance.Brightness(blurred).enhance(1.12)
    blurred = ImageEnhance.Color(blurred).enhance(0.8)
    rings = make_bokeh(rng)
    txt = text_layer(a.text)
    black = Image.new('RGB', (W, H), (0, 0, 0))

    cmd = ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
           '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-']
    if a.music:
        cmd += ['-i', a.music, '-map', '0:v', '-map', '1:a', '-c:a', 'aac', '-b:a', '160k',
                '-af', f'afade=t=out:st={T_TOTAL - 0.6}:d=0.6', '-shortest']
    cmd += ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart', a.out]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)

    n = int(T_TOTAL * FPS)
    for i in range(n):
        t = i / FPS
        if t < T_DARK:
            # Mờ: camera trôi lên + zoom chậm, bokeh mạnh rồi tắt dần khi tối đi
            p = t / T_DARK
            frame = view(blurred, 1.0 + 0.06 * p, dx=-25 * p, dy=-40 * p)
            dark = ease((t - T_BLUR_END) / (T_DARK - T_BLUR_END))
            frame = ImageEnhance.Color(frame).enhance(1 - 0.9 * dark)
            frame = frame.convert('RGBA')
            frame = Image.alpha_composite(frame, draw_bokeh(rings, t, 1 - 0.7 * dark)).convert('RGB')
            frame = Image.blend(frame, black, 0.97 * dark)
        elif t < T_SHARP_END:
            # Rõ: hiện ra từ đen nhanh, đung đưa nhẹ như người đang nhún theo nhạc
            s = t - T_DARK
            sway = math.sin(s * 2 * math.pi / 1.6)
            frame = view(sharp, 1.04 + 0.015 * s / (T_SHARP_END - T_DARK) + 0.006 * abs(sway),
                         dx=10 * sway, dy=4 * abs(sway))
            frame = Image.blend(black, frame, ease(s / 0.25))
        else:
            frame = black.copy()
        frame = Image.alpha_composite(frame.convert('RGBA'), txt).convert('RGB')
        proc.stdin.write(np.asarray(frame, dtype=np.uint8).tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise SystemExit('ffmpeg lỗi')
    print('Xong:', a.out)


if __name__ == '__main__':
    main()
