#!/usr/bin/env python3
"""Tạo đoạn video logo kết (outro) dọc 9:16 từ logo tròn của cửa hàng.

Dùng: python3 make_logo_outro.py [logo.jpg] [output.mp4] [--duration 3]
"""
import argparse
import math
import subprocess

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

W, H, FPS = 1080, 1920, 24

# Bảng màu lấy theo logo CAMÉ HOUSE
BG_TOP = (255, 248, 243)
BG_BOTTOM = (250, 226, 216)
BLUSH = (244, 178, 160)
BROWN = (139, 90, 66)


def ease_out_back(t, s=1.6):
    t = min(max(t, 0.0), 1.0) - 1
    return t * t * ((s + 1) * t + s) + 1


def ease_out_cubic(t):
    t = min(max(t, 0.0), 1.0)
    return 1 - (1 - t) ** 3


def seg(t, a, b):
    """Tiến độ 0..1 của t trong khoảng [a, b]."""
    return min(max((t - a) / (b - a), 0.0), 1.0)


def find_circle(img):
    """Tìm tâm và bán kính vòng tròn logo trên nền trắng."""
    a = np.asarray(img.convert('RGB')).astype(int)
    bg = a[2:6, 2:6].reshape(-1, 3).mean(0)
    mask = np.abs(a - bg).sum(2) > 12
    # bỏ viền nhiễu sát mép ảnh
    mask[:3, :] = mask[-3:, :] = False
    mask[:, :3] = mask[:, -3:] = False
    cols = np.where(mask.sum(0) > 3)[0]
    rows = np.where(mask.sum(1) > 3)[0]
    cx = (cols.min() + cols.max()) / 2
    r = (cols.max() - cols.min()) / 2
    cy = rows.min() + r
    return cx, cy, r


def cut_logo(path, size):
    img = Image.open(path).convert('RGB')
    cx, cy, r = find_circle(img)
    r += 2
    box = (int(cx - r), int(cy - r), int(cx + r), int(cy + r))
    crop = img.crop(box).resize((size, size), Image.LANCZOS)
    # mặt nạ tròn khử răng cưa (vẽ lớn rồi thu nhỏ)
    big = Image.new('L', (size * 4, size * 4), 0)
    ImageDraw.Draw(big).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    mask = big.resize((size, size), Image.LANCZOS)
    logo = crop.convert('RGBA')
    logo.putalpha(mask)
    return logo


def make_background():
    y = np.linspace(0, 1, H)[:, None, None]
    top = np.array(BG_TOP)[None, None, :]
    bot = np.array(BG_BOTTOM)[None, None, :]
    grad = top * (1 - y) + bot * y
    grad = np.repeat(grad, W, axis=1)
    # quầng sáng mềm ở giữa
    yy, xx = np.mgrid[0:H, 0:W]
    d = np.sqrt((xx - W / 2) ** 2 + ((yy - H * 0.47) * 0.8) ** 2)
    glow = np.clip(1 - d / 700, 0, 1)[..., None] ** 2
    grad = grad * (1 - glow * 0.6) + np.array([255, 252, 249]) * glow * 0.6
    return Image.fromarray(grad.astype(np.uint8), 'RGB').convert('RGBA')


def sparkle(draw, x, y, s, color, alpha):
    """Ngôi sao 4 cánh."""
    c = color + (int(255 * alpha),)
    pts = [(x, y - s), (x + s * 0.22, y - s * 0.22), (x + s, y), (x + s * 0.22, y + s * 0.22),
           (x, y + s), (x - s * 0.22, y + s * 0.22), (x - s, y), (x - s * 0.22, y - s * 0.22)]
    draw.polygon(pts, fill=c)


# vị trí sao lấp lánh: (góc độ, khoảng cách so với bán kính, kích thước, thời điểm bắt đầu)
SPARKLES = [(-55, 1.2, 46, 0.9), (25, 1.16, 30, 1.1), (145, 1.22, 40, 1.25),
            (205, 1.14, 28, 1.4), (-125, 1.28, 24, 1.55), (80, 1.3, 22, 1.7)]


def render(logo_path, out_path, duration):
    logo_size = 760
    logo = cut_logo(logo_path, logo_size)
    bg = make_background()
    cx, cy = W // 2, int(H * 0.47)
    R = logo_size / 2

    # bóng đổ mềm
    shadow = Image.new('RGBA', (logo_size + 200, logo_size + 200), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse((100, 120, 100 + logo_size, 120 + logo_size), fill=BROWN + (70,))
    shadow = shadow.filter(ImageFilter.GaussianBlur(40))

    # vệt sáng chéo (dùng chung, cắt theo hình tròn)
    shine_w = logo_size * 3
    shine = Image.new('L', (shine_w, logo_size), 0)
    sd = ImageDraw.Draw(shine)
    for i in range(160):
        a = int(235 * math.sin(math.pi * i / 160))
        sd.line([(shine_w // 2 - 80 + i, 0), (shine_w // 2 - 80 + i, logo_size)], fill=a)
    shine = shine.filter(ImageFilter.GaussianBlur(18)).rotate(-25, resample=Image.BICUBIC)

    n = int(duration * FPS)
    proc = subprocess.Popen([
        'ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}',
        '-r', str(FPS), '-i', '-', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
        '-t', str(duration), '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest', out_path,
    ], stdin=subprocess.PIPE)

    for f in range(n):
        t = f / FPS
        frame = bg.copy()

        # 1) Logo hiện ra: phóng to nảy nhẹ + rõ dần (0 - 0.7s), sau đó "thở" nhẹ
        p = seg(t, 0.0, 0.7)
        scale = 0.6 + 0.4 * ease_out_back(p)
        scale *= 1 + 0.012 * math.sin(max(t - 0.7, 0) * 2.2)
        alpha = ease_out_cubic(seg(t, 0.0, 0.45))

        # 2) Vòng sóng lan ra (0.35 - 1.5s)
        q = seg(t, 0.35, 1.5)
        if 0 < q < 1:
            layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
            rr = R * (1.0 + 0.45 * ease_out_cubic(q))
            ImageDraw.Draw(layer).ellipse((cx - rr, cy - rr, cx + rr, cy + rr),
                                          outline=BLUSH + (int(200 * (1 - q)),), width=6)
            frame = Image.alpha_composite(frame, layer)

        size = max(int(logo_size * scale), 2)
        if alpha > 0:
            sh = shadow.resize((int(shadow.width * scale), int(shadow.height * scale)), Image.BILINEAR)
            sh_a = sh.getchannel('A').point(lambda v: int(v * alpha))
            sh.putalpha(sh_a)
            frame.alpha_composite(sh, (cx - sh.width // 2, cy - sh.height // 2))

            lg = logo.copy()

            # 3) Vệt sáng lướt qua (0.95 - 1.75s)
            s = seg(t, 0.9, 1.7)
            if 0 < s < 1:
                # vệt sáng đi từ trái sang phải, qua hết mặt logo
                c0, c1 = shine.width // 2 + logo_size * 0.75, shine.width // 2 - logo_size * 0.75
                off = int(c0 + (c1 - c0) * s - logo_size / 2)
                band = shine.crop((off, 0, off + logo_size, logo_size))
                white = Image.new('RGBA', (logo_size, logo_size), (255, 255, 255, 0))
                band = Image.composite(band, Image.new('L', band.size, 0), logo.getchannel('A'))
                white.putalpha(band)
                lg = Image.alpha_composite(lg, white)

            lg = lg.resize((size, size), Image.LANCZOS)
            la = lg.getchannel('A').point(lambda v: int(v * alpha))
            lg.putalpha(la)
            frame.alpha_composite(lg, (cx - size // 2, cy - size // 2))

        # 4) Sao lấp lánh quanh logo
        layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for ang, dist, sz, start in SPARKLES:
            k = t - start
            if k <= 0:
                continue
            tw = 0.55 + 0.45 * math.sin(k * 5 + ang)
            grow = ease_out_back(seg(k, 0, 0.35))
            a = math.radians(ang)
            x = cx + math.cos(a) * R * dist
            y = cy + math.sin(a) * R * dist
            sparkle(d, x, y, sz * grow * (0.8 + 0.2 * tw), BLUSH, 0.85 * tw)
            sparkle(d, x, y, sz * 0.5 * grow * (0.8 + 0.2 * tw), (255, 255, 255), tw)
        frame = Image.alpha_composite(frame, layer)

        proc.stdin.write(frame.convert('RGB').tobytes())

    proc.stdin.close()
    proc.wait()
    if proc.returncode != 0:
        raise SystemExit('ffmpeg lỗi')
    print(f'Đã tạo {out_path} ({duration}s)')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('logo', nargs='?', default='image/logo.jpg')
    ap.add_argument('out', nargs='?', default='videos/came_logo_outro.mp4')
    ap.add_argument('--duration', type=float, default=3.0)
    ap.add_argument('--fps', type=int, default=24)
    args = ap.parse_args()
    FPS = args.fps
    render(args.logo, args.out, args.duration)
