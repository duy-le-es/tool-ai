#!/usr/bin/env python3
"""Chữ slogan Tết + logo Camé House cho đoạn đầu video, random style & câu mỗi lần.

Câu lấy từ slogans_tet.json (giày), hoặc file khác qua --slogans, ví dụ
slogans_thoitrang.json (áo quần, váy). Mỗi câu tự tách: phần trước dấu phẩy đầu tiên là tiêu đề
(chữ lớn), phần còn lại là thân (tự xuống dòng, tự co cỡ chữ cho vừa khung).

Dùng:
  python3 make_tet_title.py [--slogans slogans_thoitrang.json] [--dy 430] video <vào.mp4> <ra.mp4> [--style 2_tet_do_vang] [--slogan 1] [--until 3.97]
      -> random style + câu (nếu không chỉ định), ghép vào đầu video, có hiệu ứng hiện/ẩn
  python3 make_tet_title.py preview <nền.png>
      -> videos/fb/title_styles/preview_all.png (file câu khác: preview_<tên file>.png): mọi style x mọi câu
  python3 make_tet_title.py render <style> <số câu> <ra.png>
      -> 1 lớp overlay PNG trong suốt 1080x1920
"""
import argparse
import json
import random
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent
FONTS = ROOT / "fonts"
SLOGANS = ROOT / "slogans_tet.json"
W, H = 1080, 1920

# Màu lấy từ logo Camé House
BROWN = (122, 74, 53)
PEACH = (244, 168, 150)
CREAM = (255, 244, 236)
RED = (200, 30, 45)
GOLD = (245, 196, 80)
WHITE = (255, 255, 255)


# ---------------- tiện ích ----------------

def font(name, size, variation=None):
    f = ImageFont.truetype(str(FONTS / name), size, layout_engine=ImageFont.LAYOUT_RAQM)
    if variation:
        f.set_variation_by_name(variation)
    return f


def text_w(f, s, stroke=0):
    l, _, r, _ = f.getbbox(s, stroke_width=stroke)
    return r - l


def load_slogans():
    return json.loads(SLOGANS.read_text(encoding="utf-8"))


DY = 0   # dời cả khối logo + chữ xuống (px), dùng khi nền là người mẫu rõ mặt (không mờ)


def shifted(img):
    if not DY:
        return img
    out = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    out.alpha_composite(img, (0, DY))
    return out


def set_slogans(path):
    global SLOGANS
    p = Path(path)
    SLOGANS = p if p.is_absolute() else ROOT / p


def split_slogan(s):
    """'Tết 2027, giày mới phải có, outfit xinh phải lên!' -> ('Tết 2027', ['giày mới phải có,', 'outfit xinh phải lên!'])"""
    head, _, body = s.partition(",")
    parts = [p.strip() for p in body.split(",") if p.strip()]
    segs = [p + "," for p in parts[:-1]] + parts[-1:]
    return head.strip(), segs


def wrap(segs, f, maxw, stroke=0):
    """Mỗi đoạn (theo dấu phẩy) 1 dòng; đoạn nào quá dài thì chia 2 dòng cân nhau."""
    lines = []
    for seg in segs:
        if text_w(f, seg, stroke) <= maxw:
            lines.append(seg)
            continue
        words = seg.split()
        best = min(range(1, len(words)), key=lambda i: max(
            text_w(f, " ".join(words[:i]), stroke), text_w(f, " ".join(words[i:]), stroke)))
        lines += [" ".join(words[:best]), " ".join(words[best:])]
    return lines


class Spec:
    """Font/cỡ chữ của 1 style; tự co cho vừa maxw."""

    def __init__(self, head_font, head_size, body_font, body_size, maxw=880,
                 head_var=None, body_var=None, head_stroke=0, body_stroke=0, gap=1.18):
        self.__dict__.update(locals())

    def fit(self, slogan):
        head, segs = split_slogan(slogan)
        hs = self.head_size
        while True:
            fh = font(self.head_font, hs, self.head_var)
            if text_w(fh, head, self.head_stroke) <= self.maxw or hs < 60:
                break
            hs -= 4
        bs = self.body_size
        while True:
            fb = font(self.body_font, bs, self.body_var)
            lines = wrap(segs, fb, self.maxw, self.body_stroke)
            if (len(lines) <= 3 and all(text_w(fb, l, self.body_stroke) <= self.maxw for l in lines)) or bs < 40:
                break
            bs -= 3
        return head, lines, fh, fb, int(bs * self.gap)


def logo(diameter):
    src = Image.open(ROOT / "image/logo.jpg").convert("RGB")
    cx, cy, r = 765, 225, 218
    im = src.crop((cx - r, cy - r, cx + r, cy + r)).resize((diameter, diameter), Image.LANCZOS)
    big = Image.new("L", (diameter * 4, diameter * 4), 0)
    ImageDraw.Draw(big).ellipse((0, 0, diameter * 4 - 1, diameter * 4 - 1), fill=255)
    im.putalpha(big.resize((diameter, diameter), Image.LANCZOS))
    return im


def shadow_layer(draw_fn, blur, offset=(0, 6), color=(0, 0, 0, 140)):
    m = Image.new("L", (W, H), 0)
    draw_fn(ImageDraw.Draw(m), 255)
    sh = Image.new("RGBA", (W, H), color[:3] + (255,))
    sh.putalpha(m.point(lambda v: v * color[3] // 255))
    sh = sh.filter(ImageFilter.GaussianBlur(blur))
    out = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    out.alpha_composite(sh, offset)
    return out


def centered(d, y, s, f, fill, stroke=0, stroke_fill=None):
    d.text((W / 2, y), s, font=f, fill=fill, anchor="ma", stroke_width=stroke, stroke_fill=stroke_fill)


def put_logo(canvas, size, y, ring=None):
    lg = logo(size)
    x = (W - size) // 2
    sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(sh).ellipse((x, y + 10, x + size, y + size + 10), fill=(0, 0, 0, 90))
    canvas.alpha_composite(sh.filter(ImageFilter.GaussianBlur(18)))
    if ring:
        ImageDraw.Draw(canvas).ellipse((x - 8, y - 8, x + size + 8, y + size + 8), fill=ring)
    canvas.alpha_composite(lg, (x, y))


def sparkle(d, x, y, r, fill):
    d.polygon([(x, y - r), (x + r * .22, y - r * .22), (x + r, y), (x + r * .22, y + r * .22),
               (x, y + r), (x - r * .22, y + r * .22), (x - r, y), (x - r * .22, y - r * .22)], fill=fill)


def side_sparkles(d, fh, head, y, r, fill, margin):
    """Ngôi sao 2 bên tiêu đề, chỉ vẽ khi còn chỗ (không đè chữ)."""
    x = W / 2 + text_w(fh, head) / 2 + r + 22
    if x + r <= W - margin:
        sparkle(d, x, y, r, fill)
        sparkle(d, W - x, y, r, fill)


def head_h(fh):
    a, d = fh.getmetrics()
    return int((a + d) * 0.95)


# ---------------- 5 style ----------------

def s1_pastel(slogan):
    """Pastel đồng bộ logo: thẻ kem bo góc, chữ nâu tròn, tiêu đề chữ ký hồng đào."""
    head, lines, fh, fb, lh = Spec("DancingScript[wght].ttf", 120, "Baloo2[wght].ttf", 82,
                                   maxw=780, head_var="Bold", body_var="ExtraBold", head_stroke=3).fit(slogan)
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    put_logo(c, 340, 330)
    top = 720
    bot = top + 40 + head_h(fh) + 10 + lh * len(lines) + 30
    c.alpha_composite(shadow_layer(lambda d, v: d.rounded_rectangle((90, top, W - 90, bot), 60, fill=v), 22))
    d = ImageDraw.Draw(c)
    d.rounded_rectangle((90, top, W - 90, bot), 60, fill=CREAM + (240,), outline=PEACH, width=6)
    d.rounded_rectangle((112, top + 22, W - 112, bot - 22), 46, outline=PEACH + (200,), width=2)
    centered(d, top + 30, head, fh, PEACH, 3, BROWN)
    y = top + 40 + head_h(fh) + 10
    for l in lines:
        centered(d, y, l, fb, BROWN)
        y += lh
    side_sparkles(d, fh, head, top + 30 + head_h(fh) // 2, 22, PEACH, 100)
    return c


def s2_tet_do_vang(slogan):
    """Tết truyền thống: tiêu đề vàng viền đỏ, thân chữ trắng viền đỏ, lấp lánh."""
    head, lines, fh, fb, lh = Spec("Pacifico-Regular.ttf", 150, "BeVietnamPro-ExtraBold.ttf", 78,
                                   maxw=900, head_stroke=10, body_stroke=9, gap=1.28).fit(slogan)
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    put_logo(c, 320, 300, ring=GOLD + (255,))
    y0 = 700
    yb = y0 + head_h(fh) + 30

    def body(d, v):
        centered(d, y0, head, fh, v, 14, v)
        for i, l in enumerate(lines):
            centered(d, yb + i * lh, l, fb, v, 12, v)
    c.alpha_composite(shadow_layer(body, 14, (0, 10), (0, 0, 0, 150)))
    d = ImageDraw.Draw(c)
    centered(d, y0, head, fh, GOLD, 10, RED)
    for i, l in enumerate(lines):
        centered(d, yb + i * lh, l, fb, WHITE, 9, RED)
    side_sparkles(d, fh, head, y0 + head_h(fh) // 2, 28, GOLD, 30)
    return c


def s3_sang_trong(slogan):
    """Sang trọng: tiêu đề chữ ký vàng, thân serif nghiêng trắng trên dải tối mờ, đường kẻ mảnh."""
    head, lines, fh, fb, lh = Spec("GreatVibes-Regular.ttf", 170, "PlayfairDisplay-Italic[wght].ttf", 76,
                                   maxw=880, body_var="SemiBold Italic", gap=1.25).fit(slogan)
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    put_logo(c, 300, 330)
    y0 = 690
    yl = y0 + head_h(fh) + 20
    yb = yl + 25
    band = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(band).rectangle((0, y0 - 10, W, yb + lh * len(lines) + 20), fill=(40, 22, 14, 110))
    c.alpha_composite(band.filter(ImageFilter.GaussianBlur(40)))

    def body(d, v):
        centered(d, y0, head, fh, v)
        for i, l in enumerate(lines):
            centered(d, yb + i * lh, l, fb, v)
    c.alpha_composite(shadow_layer(body, 10, (0, 4), (60, 30, 10, 220)))
    d = ImageDraw.Draw(c)
    centered(d, y0, head, fh, GOLD)
    d.line((200, yl, W / 2 - 30, yl), fill=GOLD, width=3)
    d.line((W / 2 + 30, yl, W - 200, yl), fill=GOLD, width=3)
    sparkle(d, W / 2, yl, 14, GOLD)
    for i, l in enumerate(lines):
        centered(d, yb + i * lh, l, fb, WHITE)
    return c


def s4_sticker(slogan):
    """Kiểu TikTok/Reels: mỗi dòng thân nằm trên dải màu bo góc như sticker."""
    head, lines, fh, fb, lh = Spec("Lobster-Regular.ttf", 140, "PaytoneOne-Regular.ttf", 70,
                                   maxw=840, head_stroke=8, gap=1.8).fit(slogan)
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    put_logo(c, 320, 320)
    d = ImageDraw.Draw(c)
    y0 = 700
    centered(d, y0, head, fh, WHITE, 8, BROWN)
    yy = y0 + head_h(fh) + 30
    colors = [(PEACH, BROWN), (BROWN, WHITE)]
    bh = int(fb.size * 1.45)
    for i, l in enumerate(lines):
        bg, fg = colors[i % 2]
        tw = text_w(fb, l)
        box = (W / 2 - tw / 2 - 40, yy - 8, W / 2 + tw / 2 + 40, yy - 8 + bh)
        c.alpha_composite(shadow_layer(lambda dd, v: dd.rounded_rectangle(box, 30, fill=v), 10, (0, 6)))
        d = ImageDraw.Draw(c)
        d.rounded_rectangle(box, 30, fill=bg)
        centered(d, yy + 6, l, fb, fg)
        yy += bh + 18
    return c


def s5_viet_tay(slogan):
    """Viết tay mềm mại: chữ script trắng, bóng nâu đậm, logo nhỏ phía trên."""
    head, lines, fh, fb, lh = Spec("Charm-Bold.ttf", 150, "DancingScript[wght].ttf", 96,
                                   maxw=900, body_var="Bold", head_stroke=4, body_stroke=3).fit(slogan)
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    put_logo(c, 280, 360)
    y0 = 690
    yb = y0 + head_h(fh) + 20
    band = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(band).rectangle((0, y0, W, yb + lh * len(lines) + 10), fill=(60, 30, 15, 90))
    c.alpha_composite(band.filter(ImageFilter.GaussianBlur(45)))

    def body(d, v):
        centered(d, y0, head, fh, v, 4, v)
        for i, l in enumerate(lines):
            centered(d, yb + i * lh, l, fb, v, 3, v)
    c.alpha_composite(shadow_layer(body, 10, (4, 8), BROWN + (240,)))
    d = ImageDraw.Draw(c)
    centered(d, y0, head, fh, CREAM, 3, PEACH)
    for i, l in enumerate(lines):
        centered(d, yb + i * lh, l, fb, WHITE)
    side_sparkles(d, fh, head, y0 + head_h(fh) // 2, 22, PEACH, 30)
    return c


STYLES = {
    "1_pastel": s1_pastel,
    "2_tet_do_vang": s2_tet_do_vang,
    "3_sang_trong": s3_sang_trong,
    "4_sticker": s4_sticker,
    "5_viet_tay": s5_viet_tay,
}


# ---------------- lệnh ----------------

def preview(bg_path):
    out_dir = ROOT / "videos/fb/title_styles"
    out_dir.mkdir(parents=True, exist_ok=True)
    bg = Image.open(bg_path).convert("RGBA").resize((W, H))
    slogans = load_slogans()
    tw, th = 270, 480
    lab = font("BeVietnamPro-ExtraBold.ttf", 28)
    sheet = Image.new("RGB", (40 + len(STYLES) * (tw + 12), 60 + len(slogans) * (th + 12)), (30, 30, 30))
    d = ImageDraw.Draw(sheet)
    for i, name in enumerate(STYLES):
        d.text((40 + i * (tw + 12), 12), name, font=lab, fill=(255, 220, 120))
        for j, s in enumerate(slogans):
            frame = bg.copy()
            frame.alpha_composite(shifted(STYLES[name](s)))
            sheet.paste(frame.convert("RGB").resize((tw, th), Image.LANCZOS), (40 + i * (tw + 12), 60 + j * (th + 12)))
    for j in range(len(slogans)):
        d.text((8, 60 + j * (th + 12) + 8), str(j + 1), font=lab, fill=(255, 220, 120))
    name = "preview_all.png" if SLOGANS.name == "slogans_tet.json" else f"preview_{SLOGANS.stem}.png"
    sheet.save(out_dir / name)
    print(out_dir / name)


def video(inp, out, style=None, slogan=None, until=None):
    slogans = load_slogans()
    style = style or random.choice(list(STYLES))
    idx = slogan if slogan is not None else random.randrange(len(slogans))
    text = slogans[idx]
    if until is None:   # mặc định: phủ 4s đầu (đoạn intro)
        until = 4.0
    fin, fout = 0.6, 0.4
    with tempfile.TemporaryDirectory() as td:
        ov = Path(td) / "overlay.png"
        shifted(STYLES[style](text)).save(ov)
        fc = (f"[1:v]format=rgba,fade=in:st=0.15:d={fin}:alpha=1,"
              f"fade=out:st={until - fout:.3f}:d={fout}:alpha=1[ov];"
              f"[0:v][ov]overlay=0:'max(0,70*(1-t/0.75))':eof_action=pass:format=auto,format=yuv420p[v]")
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(inp), "-loop", "1", "-t", f"{until:.3f}", "-i", str(ov),
               "-filter_complex", fc, "-map", "[v]", "-map", "0:a?", "-map_metadata", "-1",
               "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-c:a", "copy",
               "-movflags", "+faststart", str(out)]
        subprocess.run(cmd, check=True)
    print(f"✔ {out}\n  style : {style}\n  câu {idx + 1}: {text}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slogans", default="slogans_tet.json",
                    help="file câu (mặc định slogans_tet.json; áo quần váy: slogans_thoitrang.json)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("video")
    v.add_argument("input")
    v.add_argument("output")
    v.add_argument("--style", choices=list(STYLES))
    v.add_argument("--slogan", type=int, help="số thứ tự câu (1..n) trong file câu")
    v.add_argument("--until", type=float, help="chữ hiện tới giây thứ mấy (mặc định 4.0)")
    p = sub.add_parser("preview")
    p.add_argument("background")
    r = sub.add_parser("render")
    r.add_argument("style", choices=list(STYLES))
    r.add_argument("slogan", type=int)
    r.add_argument("output")
    ap.add_argument("--dy", type=int, default=0,
                    help="dời khối tiêu đề xuống bao nhiêu px (video người mẫu rõ mặt: 430)")
    a = ap.parse_args()
    set_slogans(a.slogans)
    global DY
    DY = a.dy
    if a.cmd == "video":
        video(a.input, a.output, a.style, a.slogan - 1 if a.slogan else None, a.until)
    elif a.cmd == "preview":
        preview(a.background)
    else:
        shifted(STYLES[a.style](load_slogans()[a.slogan - 1])).save(a.output)
        print(a.output)


if __name__ == "__main__":
    main()
