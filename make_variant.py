#!/usr/bin/env python3
"""Tạo bản video mới (khác file/khác hash/khác khung hình) từ 1 video gốc.

Dùng:  python3 make_variant.py <input.mp4> [output.mp4] [--count N] [--no-flip]
Mỗi lần chạy random: lật ngang, zoom/crop, xoay nhẹ, màu sắc, tốc độ, nhiễu hạt,
bitrate/GOP, và xóa toàn bộ metadata gốc.
"""
import argparse
import json
import random
import subprocess
from pathlib import Path


def probe(path):
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_streams", "-show_format", str(path)])
    info = json.loads(out)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    has_audio = any(s["codec_type"] == "audio" for s in info["streams"])
    return int(v["width"]), int(v["height"]), has_audio


def build(inp, out, flip=True):
    w, h, has_audio = probe(inp)
    r = random.uniform
    zoom = r(1.07, 1.10)                    # phóng to rồi crop lại
    cx, cy = r(0.4, 0.6), r(0.4, 0.6)       # vị trí crop lệch tâm
    angle = r(-1.0, 1.0)                    # xoay nhẹ (độ)
    speed = r(0.95, 1.05)                   # tốc độ phát
    brightness = r(-0.04, 0.04)
    contrast = r(0.95, 1.08)
    saturation = r(0.9, 1.15)
    gamma = r(0.95, 1.05)
    hue = r(-6, 6)
    noise = random.randint(3, 7)
    do_flip = flip and random.random() < 0.6

    zw, zh = int(w * zoom) // 2 * 2, int(h * zoom) // 2 * 2
    vf = [
        f"setpts=PTS/{speed:.4f}",
        "hflip" if do_flip else None,
        f"scale={zw}:{zh}:flags=lanczos",
        f"rotate={angle:.3f}*PI/180:fillcolor=black@0:ow={zw}:oh={zh}",
        f"crop={w}:{h}:{(zw - w) * cx:.0f}:{(zh - h) * cy:.0f}",
        f"eq=brightness={brightness:.3f}:contrast={contrast:.3f}:"
        f"saturation={saturation:.3f}:gamma={gamma:.3f}",
        f"hue=h={hue:.2f}",
        f"noise=alls={noise}:allf=t",
        "unsharp=3:3:0.3",
        "fps=30",
        "format=yuv420p",
    ]
    vf = ",".join(x for x in vf if x)

    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(inp),
           "-map_metadata", "-1", "-map_chapters", "-1",
           "-vf", vf, "-c:v", "libx264", "-preset", "slow",
           "-crf", str(random.randint(18, 21)),
           "-g", str(random.choice([30, 45, 60])),
           "-x264-params", f"keyint_min={random.randint(10, 25)}",
           "-movflags", "+faststart",
           "-metadata", "encoder=", "-fflags", "+bitexact"]
    if has_audio:
        cmd += ["-af", f"atempo={speed:.4f},volume={r(0.92, 1.05):.3f}",
                "-c:a", "aac", "-b:a", random.choice(["128k", "160k", "192k"])]
    cmd.append(str(out))
    subprocess.run(cmd, check=True)
    print(f"✔ {out}  flip={do_flip} zoom={zoom:.3f} rot={angle:.2f}° "
          f"speed={speed:.3f} hue={hue:.1f} noise={noise}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output", nargs="?")
    ap.add_argument("--count", type=int, default=1)
    ap.add_argument("--no-flip", action="store_true")
    a = ap.parse_args()
    inp = Path(a.input)
    for i in range(1, a.count + 1):
        if a.output and a.count == 1:
            out = Path(a.output)
        else:
            out = inp.with_name(f"{inp.stem}_v{random.randint(1000, 9999)}.mp4")
        build(inp, out, flip=not a.no_flip)


if __name__ == "__main__":
    main()
