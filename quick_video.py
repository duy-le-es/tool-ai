#!/usr/bin/env python3
"""Video nhanh 0 credit: lia/zoom chậm trên 1 tấm ảnh 9:16 (ảnh giày đã ghép) thành video dọc 1080x1920.

Mỗi cảnh: zoom z0 -> z1 và dời tâm c0 -> c1 (tọa độ 0..1 trên ảnh), chuyển động tăng/giảm tốc êm,
nối các cảnh bằng mờ chéo. Khung hình vẽ bằng PIL (tọa độ lẻ) nên không rung như zoompan.
Không có tiếng: hậu kỳ (shoe_post) tự thêm nhạc nền.

  python3 quick_video.py anh.png out.mp4 --shots '[{"z":[1,1.1],"c":[[0.5,0.5],[0.5,0.48]]}, ...]' [--seconds 8]
In ra JSON {"out", "duration", "steps": [{"from","to"}]} để canh chữ theo cảnh.
"""
import argparse
import json
import subprocess

from PIL import Image

W, H, FPS = 1080, 1920, 30
FADE = 0.35  # giây mờ chéo giữa 2 cảnh

DEFAULT_SHOTS = [
    {"z": [1.0, 1.10], "c": [[0.5, 0.5], [0.5, 0.48]]},
    {"z": [1.9, 2.1], "c": [[0.45, 0.55], [0.55, 0.52]]},
    {"z": [2.1, 2.3], "c": [[0.6, 0.62], [0.5, 0.65]]},
    {"z": [1.8, 1.05], "c": [[0.5, 0.7], [0.5, 0.5]]},
]


def ease(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


def cover_9x16(im):
    """Cắt giữa ảnh về đúng 9:16 rồi phóng lên ~2x khung ra để cảnh cận còn nét."""
    w, h = im.size
    if w / h > W / H:
        nw = round(h * W / H)
        im = im.crop(((w - nw) // 2, 0, (w - nw) // 2 + nw, h))
    else:
        nh = round(w * H / W)
        im = im.crop((0, (h - nh) // 2, w, (h - nh) // 2 + nh))
    return im.resize((W * 2, H * 2), Image.LANCZOS)


def remove_sparkle(im):
    """Che dấu ✦ của Flow/Gemini ở góc phải dưới ảnh (tâm ~83% ngang, ~90.7% dọc): đắp mảng nền ngay phía trên
    vào, mép mờ dần. Làm trên ảnh tĩnh trước khi lia/zoom để dấu không trôi theo khung."""
    from PIL import ImageDraw, ImageFilter
    w, h = im.size
    r = round(w * 0.05)
    cx, cy = round(w * 0.832), round(h * 0.907)
    box = (cx - r, cy - r, cx + r, cy + r)
    src = im.crop((cx - r, cy - 3 * r, cx + r, cy - r))
    mask = Image.new("L", (2 * r, 2 * r), 0)
    ImageDraw.Draw(mask).ellipse((r * 0.25, r * 0.25, r * 1.75, r * 1.75), fill=255)
    im.paste(src, box, mask.filter(ImageFilter.GaussianBlur(r * 0.2)))
    return im


def frame(base, z, cx, cy):
    bw, bh = base.size
    cw, ch = bw / z, bh / z
    x0 = min(max(cx * bw - cw / 2, 0), bw - cw)
    y0 = min(max(cy * bh - ch / 2, 0), bh - ch)
    s = cw / W
    return base.transform((W, H), Image.AFFINE, (s, 0, x0, 0, s, y0), resample=Image.BICUBIC)


def shot_frames(base, shot, n):
    (z0, z1), ((x0, y0), (x1, y1)) = shot["z"], shot["c"]
    for i in range(n):
        e = ease(i / max(1, n - 1))
        yield frame(base, z0 + (z1 - z0) * e, x0 + (x1 - x0) * e, y0 + (y1 - y0) * e)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("output")
    ap.add_argument("--shots", help="JSON danh sách cảnh {z:[z0,z1], c:[[x0,y0],[x1,y1]]}")
    ap.add_argument("--seconds", type=float, default=8.0)
    ap.add_argument("--keep-sparkle", action="store_true", help="không che dấu ✦ (ảnh không phải từ Flow)")
    a = ap.parse_args()
    shots = json.loads(a.shots) if a.shots else DEFAULT_SHOTS
    n = len(shots)
    # mỗi cảnh dài bằng nhau, cộng phần chồng mờ chéo để tổng đúng --seconds
    shot_len = (a.seconds + FADE * (n - 1)) / n
    nf, nfade = round(shot_len * FPS), round(FADE * FPS)
    src = Image.open(a.image).convert("RGB")
    base = cover_9x16(src if a.keep_sparkle else remove_sparkle(src))
    ff = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
                           "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "medium", "-crf", "17",
                           "-pix_fmt", "yuv420p", "-movflags", "+faststart", a.output], stdin=subprocess.PIPE)
    tail = []  # nfade khung cuối của cảnh trước, chờ trộn với đầu cảnh sau
    steps, t = [], 0.0
    for k, shot in enumerate(shots):
        nxt = []
        for i, f in enumerate(shot_frames(base, shot, nf)):
            if k > 0 and i < nfade:
                f = Image.blend(tail[i], f, ease((i + 1) / (nfade + 1)))
            if k < n - 1 and i >= nf - nfade:
                nxt.append(f)
                continue
            ff.stdin.write(f.tobytes())
        tail = nxt
        step_len = (nf - (nfade if k < n - 1 else 0)) / FPS
        steps.append({"from": round(t, 2), "to": round(t + step_len, 2)})
        t += step_len
    ff.stdin.close()
    if ff.wait() != 0:
        raise SystemExit("ffmpeg lỗi khi ghi video")
    print(json.dumps({"out": a.output, "duration": round(t, 2), "steps": steps}, ensure_ascii=False))


if __name__ == "__main__":
    main()
