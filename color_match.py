#!/usr/bin/env python3
"""Cân màu video Flow theo một ảnh/video tham chiếu để các video ra đồng đều nhau.

Chỉ đo màu ở 2 dải nền hai bên khung (tường, cửa, sàn), bỏ phần giữa có người mẫu: nếu đo cả khung thì
quần áo (váy trắng, đồ ngủ nâu...) làm lệch kết quả. Tính hệ số nhân cho từng kênh R, G, B để trung bình
nền của video khớp với nền tham chiếu (vừa cân trắng vừa cân độ sáng), áp nhẹ tay (STRENGTH) và giới hạn
trong [MIN_GAIN, MAX_GAIN] để không bao giờ đổi màu quá đà.

Dùng:
  python3 color_match.py <video_cần_chỉnh.mp4> <tham_chiếu.mp4|.png|.jpg> [--ref-until 3.1] [--strength 0.8]
  -> in 1 dòng JSON: {"filter": "colorchannelmixer=rr=..:gg=..:bb=..", "gains": [r, g, b], ...}
     filter rỗng khi lệch không đáng kể (dưới 1.5%).
"""
import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageStat

STRENGTH = 0.8
MIN_GAIN, MAX_GAIN = 0.85, 1.18
SIDE = 0.18          # mỗi dải nền chiếm 18% bề ngang
SAMPLE_W = 270       # thu nhỏ khung khi đo cho nhanh


def duration(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True, check=True).stdout.strip()
    return float(out or 0)


def frames(path, until=None, n=6):
    """Lấy n khung rải đều (bỏ 5% đầu/cuối); ảnh tĩnh thì trả chính nó."""
    path = Path(path)
    if path.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"):
        return [Image.open(path).convert("RGB")]
    d = duration(path)
    if until:
        d = min(d, until)
    out = []
    with tempfile.TemporaryDirectory() as td:
        for i in range(n):
            t = d * (0.05 + 0.9 * i / max(1, n - 1))
            f = Path(td) / f"{i}.png"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", str(path), "-frames:v", "1",
                            "-vf", f"scale={SAMPLE_W}:-2", str(f)], check=True)
            if f.exists():
                out.append(Image.open(f).convert("RGB").copy())
    if not out:
        raise SystemExit(f"Không lấy được khung nào từ {path}")
    return out


def background_mean(images):
    """Trung bình R, G, B của 2 dải nền hai bên, gộp mọi khung."""
    sums, count = [0.0, 0.0, 0.0], 0
    for im in images:
        im = im.resize((SAMPLE_W, round(SAMPLE_W * im.height / im.width)))
        w, h = im.size
        sw = max(1, int(w * SIDE))
        for box in ((0, 0, sw, h), (w - sw, 0, w, h)):
            st = ImageStat.Stat(im.crop(box))
            px = st.count[0]
            for c in range(3):
                sums[c] += st.mean[c] * px
            count += px
    return [s / count for s in sums]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("reference")
    ap.add_argument("--ref-until", type=float, help="chỉ đo tham chiếu (video) tới giây này")
    ap.add_argument("--strength", type=float, default=STRENGTH)
    a = ap.parse_args()

    src = background_mean(frames(a.source))
    ref = background_mean(frames(a.reference, a.ref_until))
    gains = []
    for s, r in zip(src, ref):
        g = 1 + (r / max(s, 1) - 1) * a.strength
        gains.append(round(min(MAX_GAIN, max(MIN_GAIN, g)), 3))
    significant = any(abs(g - 1) >= 0.015 for g in gains)
    flt = f"colorchannelmixer=rr={gains[0]}:gg={gains[1]}:bb={gains[2]}" if significant else ""
    print(json.dumps({"filter": flt, "gains": gains, "source_mean": [round(x, 1) for x in src],
                      "reference_mean": [round(x, 1) for x in ref]}))


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(f"ffmpeg lỗi: {e}")
