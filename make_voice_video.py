import asyncio
import os
import subprocess
import sys
import edge_tts

async def synthesize(text, voice, out_path, max_retries=4):
    for attempt in range(max_retries):
        try:
            comm = edge_tts.Communicate(text, voice)
            await comm.save(out_path)
            return True
        except Exception as e:
            print(f"[{attempt+1}/{max_retries}] Retry generating audio for '{text}': {e}")
            await asyncio.sleep(1.5)
    raise RuntimeError(f"Failed to generate audio for: {text}")

def get_duration(file_path):
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        file_path
    ]
    res = subprocess.check_output(cmd).decode().strip()
    return float(res)

async def create_video_with_voice(input_video, segments, output_video, voice="vi-VN-HoaiMyNeural"):
    """
    segments: list of dicts:
      [
        {"start": 0, "end": 4, "text": "..."},
        {"start": 4, "end": 8, "text": "..."},
        ...
      ]
    """
    tmp_files = []
    part_wavs = []

    try:
        video_dur = get_duration(input_video)
        print(f"Input video duration: {video_dur:.2f}s")

        for idx, seg in enumerate(segments):
            seg_mp3 = f"_tmp_seg_{idx}.mp3"
            part_wav = f"_tmp_part_{idx}.wav"
            tmp_files.extend([seg_mp3, part_wav])
            part_wavs.append(part_wav)

            expected_dur = seg["end"] - seg["start"]
            print(f"Generating segment {idx+1} ({seg['start']}s - {seg['end']}s): {seg['text']}")
            await synthesize(seg["text"], voice, seg_mp3)

            # Pad segment audio to expected_dur
            cmd_pad = [
                "ffmpeg", "-y", "-i", seg_mp3,
                "-af", f"apad=whole_dur={expected_dur}",
                "-c:a", "pcm_s16le",
                part_wav
            ]
            subprocess.run(cmd_pad, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # Concat all parts
        full_wav = "_tmp_full_voice.wav"
        tmp_files.append(full_wav)
        filter_inputs = "".join(f"[{i}:0]" for i in range(len(part_wavs)))
        filter_complex = f"{filter_inputs}concat=n={len(part_wavs)}:v=0:a=1[a]"

        cmd_concat = ["ffmpeg", "-y"]
        for p in part_wavs:
            cmd_concat.extend(["-i", p])
        cmd_concat.extend(["-filter_complex", filter_complex, "-map", "[a]", full_wav])
        subprocess.run(cmd_concat, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # Merge with video
        cmd_merge = [
            "ffmpeg", "-y",
            "-i", input_video,
            "-i", full_wav,
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "192k",
            output_video
        ]
        subprocess.run(cmd_merge, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(f"Successfully created: {output_video}")

    finally:
        for f in tmp_files:
            if os.path.exists(f):
                os.remove(f)

if __name__ == "__main__":
    # Test execution or library import
    pass

