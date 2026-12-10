#!/usr/bin/env python3
"""
Reusable Dual-Output Showcase & Promotional Trailer Editor for `@omachine/body-minecraft`.

From one set of raw 30 FPS 1x real-time scene clips, produces:
  1. `omachine_minecraft_demo_1x_full.mp4` — Pure SILENT 1x Real-Time full chaptered archive
     (zero speedups, Apple-keynote English chapter cards, 30 FPS CFR).
  2. `scene_01_*_1x.mp4` .. `scene_06_*_1x.mp4` — 6 standalone silent 1x clips.
  3. `omachine_minecraft_trailer.mp4` — Flagship shareable promotional trailer (~75–85s, 30 FPS CFR)
     with punchy Keynote hook/beat cards, tasteful speed ramps ONLY where configured (e.g. 1.5x–1.7x
     on slow block-by-block progress), and a mastered stereo soundtrack (`-14 LUFS`, 48kHz AAC 192k).

Soundtrack options:
  - Default (macOS): automatically renders an original 4-movement studio-sampled score via
    `compose_trailer_bgm.swift` (CoreAudio Acoustic Piano, Marimba, Strings, Bass, Celesta) and
    masters it through `ffmpeg` (hall reverb + warm compression + loudness normalization).
  - Custom drop-in: pass `--music /path/to/any_song.mp3` (or `.wav`) to score with any track.

Usage:
  python3 edit_showcase_and_trailer.py \\
      --clips-dir /tmp/om-mc-demo/clips \\
      --out-dir ./out \\
      --manifest /tmp/om-mc-demo/edit_manifest.json \\
      [--music /path/to/custom.mp3] \\
      [--fps 30]
"""

import argparse
import html as html_lib
import json
import os
import shutil
import subprocess
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

DEFAULT_CHROME_CANDIDATES = [
    os.environ.get("CHROME_BIN", ""),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
]


def detect_chrome() -> str:
    for c in DEFAULT_CHROME_CANDIDATES:
        if c and os.path.exists(c):
            return c
    raise RuntimeError("No Chrome/Chromium binary found (set CHROME_BIN to override).")


def probe_duration(media_path: str) -> float:
    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            media_path,
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return float(res.stdout.strip())


def render_keynote_card_png(
    chrome_bin: str,
    tag: str,
    title: str,
    subtitle: str,
    footer: str,
    out_png: str,
    accent: str = "#38bdf8",
    compact: bool = False,
):
    title_size = "50px" if compact else "58px"
    sub_size = "22px" if compact else "25px"
    doc = f"""<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{
    width: 1280px; height: 720px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", system-ui, sans-serif;
    background: radial-gradient(ellipse 80% 65% at 50% 45%, #16233d 0%, #0b1120 68%, #070b14 100%);
    color: #f8fafc;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    -webkit-font-smoothing: antialiased;
  }}
  .tag {{
    display: inline-flex; align-items: center; gap: 10px;
    padding: 7px 18px; border-radius: 999px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.36);
    color: #7dd3fc; font-size: 15px; font-weight: 700; letter-spacing: 2.2px;
    margin-bottom: 24px;
  }}
  .dot {{ width: 8px; height: 8px; border-radius: 50%; background: #34d399; box-shadow: 0 0 10px #34d399; }}
  h1 {{
    font-size: {title_size}; font-weight: 700; letter-spacing: -0.9px;
    color: #ffffff; text-align: center; max-width: 1060px; line-height: 1.12;
    margin-bottom: 18px;
  }}
  .bar {{
    width: 72px; height: 4px; border-radius: 999px;
    background: linear-gradient(90deg, {accent}, #34d399);
    margin-bottom: 20px;
  }}
  p.sub {{
    font-size: {sub_size}; font-weight: 400; color: #94a3b8;
    text-align: center; max-width: 920px; line-height: 1.4;
  }}
  .foot {{
    position: fixed; bottom: 48px;
    font-size: 14px; font-weight: 500; letter-spacing: 1.5px; text-transform: uppercase;
    color: #64748b;
  }}
</style>
</head>
<body>
  <div class="tag"><span class="dot"></span><span>{html_lib.escape(tag)}</span></div>
  <h1>{html_lib.escape(title)}</h1>
  <div class="bar"></div>
  <p class="sub">{html_lib.escape(subtitle)}</p>
  <div class="foot">{html_lib.escape(footer)}</div>
</body>
</html>"""
    html_path = out_png + ".html"
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(doc)
    subprocess.run(
        [
            chrome_bin,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--hide-scrollbars",
            "--window-size=1280,720",
            f"--screenshot={out_png}",
            f"file://{html_path}",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def render_card_mp4(png_path: str, out_mp4: str, duration: float, fps: int):
    fade_d = min(0.28, duration * 0.25)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loop",
            "1",
            "-t",
            f"{duration:.3f}",
            "-framerate",
            str(fps),
            "-i",
            png_path,
            "-vf",
            f"fade=t=in:st=0:d={fade_d:.2f},fade=t=out:st={max(0.0, duration - fade_d):.2f}:d={fade_d:.2f}",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-maxrate",
            "4500k",
            "-bufsize",
            "9000k",
            "-pix_fmt",
            "yuv420p",
            "-r",
            str(fps),
            "-an",
            out_mp4,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def render_segment_mp4(
    src_mp4: str,
    dst_mp4: str,
    start: float,
    end: float,
    speed: float,
    fps: int,
    fade_in: float = 0.20,
    fade_out: float = 0.22,
    crf: int = 21,
) -> float:
    raw_dur = probe_duration(src_mp4)
    st = max(0.0, float(start))
    en = min(raw_dur, float(end))
    src_len = max(0.25, en - st)
    spd = max(0.5, float(speed))
    out_len = src_len / spd

    filters = []
    if abs(spd - 1.0) > 0.01:
        filters.append(f"setpts=PTS/{spd:.4f}")
    filters.append(f"fps={fps}")
    if fade_in > 0:
        filters.append(f"fade=t=in:st=0:d={min(fade_in, out_len * 0.35):.2f}")
    if fade_out > 0:
        fo = min(fade_out, out_len * 0.35)
        filters.append(f"fade=t=out:st={max(0.0, out_len - fo):.2f}:d={fo:.2f}")

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-ss",
            f"{st:.3f}",
            "-t",
            f"{src_len:.3f}",
            "-i",
            src_mp4,
            "-vf",
            ",".join(filters),
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            str(crf),
            "-maxrate",
            "4500k",
            "-bufsize",
            "9000k",
            "-pix_fmt",
            "yuv420p",
            "-r",
            str(fps),
            "-movflags",
            "+faststart",
            "-an",
            dst_mp4,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return probe_duration(dst_mp4)


def concat_video_parts(parts: list[str], out_mp4: str):
    list_path = out_mp4 + ".concat.txt"
    with open(list_path, "w") as f:
        f.writelines(f"file '{p}'\n" for p in parts)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            list_path,
            "-c:v",
            "copy",
            "-movflags",
            "+faststart",
            out_mp4,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    os.remove(list_path)


def build_mastered_soundtrack(
    target_duration: float,
    custom_music: str | None,
    work_dir: str,
) -> str:
    master_wav = os.path.join(work_dir, "trailer_master.wav")
    if custom_music:
        raw_audio = custom_music
        filter_chain = (
            f"atrim=0:{target_duration:.3f},asetpts=PTS-STARTPTS,"
            f"afade=t=in:st=0:d=0.6,afade=t=out:st={max(0.0, target_duration - 2.4):.3f}:d=2.4,"
            f"loudnorm=I=-14:TP=-1.5:LRA=11"
        )
    else:
        raw_audio = os.path.join(work_dir, "raw_score.wav")
        swift_composer = os.path.join(SCRIPT_DIR, "compose_trailer_bgm.swift")
        if not os.path.exists(swift_composer):
            raise RuntimeError(f"Missing default composer script: {swift_composer}")
        subprocess.run(
            ["swift", swift_composer, raw_audio, f"{target_duration + 1.0:.2f}"],
            check=True,
        )
        # Studio mastering: gentle sub-rumble cut, lush hall reverb, warm glue compressor,
        # loudness normalization (-14 LUFS), clean fade-in/out!
        filter_chain = (
            f"atrim=0:{target_duration:.3f},asetpts=PTS-STARTPTS,"
            f"highpass=f=35,"
            f"aecho=0.82:0.86:52|88:0.24|0.16,"
            f"acompressor=threshold=-16dB:ratio=2.4:attack=12:release=140:makeup=2,"
            f"afade=t=in:st=0:d=0.45,afade=t=out:st={max(0.0, target_duration - 2.6):.3f}:d=2.6,"
            f"alimiter=limit=0.89,"
            f"loudnorm=I=-14:TP=-1.5:LRA=9"
        )

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-i",
            raw_audio,
            "-af",
            filter_chain,
            "-ar",
            "48000",
            "-ac",
            "2",
            master_wav,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return master_wav


def verify_zero_decode_errors(mp4_path: str):
    chk = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", mp4_path, "-f", "null", "-"],
        check=False,
        capture_output=True,
        text=True,
    )
    if chk.stderr.strip():
        raise RuntimeError(f"Decode errors detected in {mp4_path}:\n{chk.stderr}")


def main():
    parser = argparse.ArgumentParser(
        description="Edit silent 1x full showcase + scored promotional trailer."
    )
    parser.add_argument(
        "--clips-dir", required=True, help="Directory with raw 1x scene MP4 clips."
    )
    parser.add_argument(
        "--out-dir", required=True, help="Output directory for final MP4s."
    )
    parser.add_argument(
        "--manifest",
        required=True,
        help="JSON edit manifest for long archive & trailer.",
    )
    parser.add_argument(
        "--music", default=None, help="Optional custom MP3/WAV soundtrack for trailer."
    )
    parser.add_argument(
        "--fps", type=int, default=30, help="Target CFR frame rate (default: 30)."
    )
    args = parser.parse_args()

    chrome_bin = detect_chrome()
    os.makedirs(args.out_dir, exist_ok=True)
    with open(args.manifest, encoding="utf-8") as f:
        manifest = json.load(f)

    work_dir = tempfile.mkdtemp(prefix="om-mc-edit-")
    try:
        # ------------------------------------------------------------------
        # 1. Pure SILENT 1x Long-Form Archive + 6 Standalone 1x Scene Clips
        # ------------------------------------------------------------------
        long_parts: list[str] = []
        for scene in manifest.get("long_scenes", []):
            slug = scene["slug"]
            raw = os.path.join(args.clips_dir, f"{slug}.mp4")
            if not os.path.exists(raw):
                print(f"[warn] skipping missing raw clip: {raw}")
                continue

            card_png = os.path.join(work_dir, f"long_{slug}_card.png")
            card_mp4 = os.path.join(work_dir, f"long_{slug}_card.mp4")
            render_keynote_card_png(
                chrome_bin,
                tag=f"O-MACHINE  ·  SCENE {scene['num']}",
                title=scene["title"],
                subtitle=scene["subtitle"],
                footer="Live 1× Real-Time Gameplay",
                out_png=card_png,
            )
            render_card_mp4(
                card_png, card_mp4, float(scene.get("card_dur", 1.5)), args.fps
            )

            segs = scene.get("segments") or [[0.0, probe_duration(raw)]]
            seg_files = []
            for idx, (st, en) in enumerate(segs):
                seg_mp4 = os.path.join(work_dir, f"long_{slug}_s{idx}.mp4")
                render_segment_mp4(
                    raw,
                    seg_mp4,
                    st,
                    en,
                    speed=1.0,  # Long archive is ALWAYS strictly 1.0x real-time!
                    fps=args.fps,
                    fade_in=0.22 if idx == 0 else 0.14,
                    fade_out=0.30 if idx == len(segs) - 1 else 0.14,
                    crf=22,
                )
                seg_files.append(seg_mp4)

            standalone = os.path.join(args.out_dir, f"{slug}_1x.mp4")
            if len(seg_files) == 1:
                shutil.copy2(seg_files[0], standalone)
            else:
                concat_video_parts(seg_files, standalone)
            verify_zero_decode_errors(standalone)
            print(
                f"[long] published silent 1x scene: {os.path.basename(standalone)} ({probe_duration(standalone):.1f}s)"
            )

            long_parts.append(card_mp4)
            long_parts.append(standalone)

        if long_parts:
            end_png = os.path.join(work_dir, "long_end.png")
            end_mp4 = os.path.join(work_dir, "long_end.mp4")
            render_keynote_card_png(
                chrome_bin,
                tag="O-MACHINE",
                title="O-Machine",
                subtitle="An Open-Source Companion for Real Worlds & Games",
                footer="Open-Source AI Companion",
                out_png=end_png,
            )
            render_card_mp4(end_png, end_mp4, 2.0, args.fps)
            long_parts.append(end_mp4)

            long_out = os.path.join(args.out_dir, "omachine_minecraft_demo_1x_full.mp4")
            concat_video_parts(long_parts, long_out)
            verify_zero_decode_errors(long_out)
            print(
                f"\n[LONG ARCHIVE READY] {long_out} "
                f"({probe_duration(long_out):.1f}s, {os.path.getsize(long_out) / (1024 * 1024):.1f} MB, silent 1x @ {args.fps} FPS)\n"
            )

        # ------------------------------------------------------------------
        # 2. Flagship Promotional Trailer (Beat-Synced Cuts + Mastered Score)
        # ------------------------------------------------------------------
        trailer_parts: list[str] = []
        preview_card_copied = False
        for idx, item in enumerate(manifest.get("trailer_sequence", [])):
            kind = item["kind"]
            if kind == "card":
                png = os.path.join(work_dir, f"tr_card_{idx:02d}.png")
                mp4 = os.path.join(work_dir, f"tr_card_{idx:02d}.mp4")
                render_keynote_card_png(
                    chrome_bin,
                    tag=item.get("tag", "O-MACHINE"),
                    title=item["title"],
                    subtitle=item.get("subtitle", ""),
                    footer=item.get("footer", "O-Machine Minecraft Companion"),
                    out_png=png,
                    accent=item.get("accent", "#38bdf8"),
                    compact=bool(item.get("compact", False)),
                )
                if not preview_card_copied:
                    shutil.copy2(
                        png, os.path.join(args.out_dir, "trailer_hook_card.png")
                    )
                    preview_card_copied = True
                render_card_mp4(png, mp4, float(item.get("duration", 1.3)), args.fps)
                trailer_parts.append(mp4)
            elif kind == "shot":
                raw = os.path.join(args.clips_dir, f"{item['slug']}.mp4")
                if not os.path.exists(raw):
                    print(f"[warn] trailer shot missing: {raw}")
                    continue
                mp4 = os.path.join(work_dir, f"tr_shot_{idx:02d}.mp4")
                d = render_segment_mp4(
                    raw,
                    mp4,
                    float(item["start"]),
                    float(item["end"]),
                    speed=float(item.get("speed", 1.0)),
                    fps=args.fps,
                    fade_in=float(item.get("fade_in", 0.16)),
                    fade_out=float(item.get("fade_out", 0.16)),
                    crf=20,
                )
                print(
                    f"[trailer] shot {idx:02d}: {item['slug']} "
                    f"[{item['start']}s..{item['end']}s @ {item.get('speed', 1.0)}x -> {d:.2f}s]"
                )
                trailer_parts.append(mp4)

        if trailer_parts:
            trailer_video_only = os.path.join(work_dir, "trailer_video_only.mp4")
            concat_video_parts(trailer_parts, trailer_video_only)
            tr_dur = probe_duration(trailer_video_only)
            print(
                f"\n[trailer] video cut duration: {tr_dur:.2f}s — rendering & mastering stereo soundtrack..."
            )

            master_wav = build_mastered_soundtrack(tr_dur, args.music, work_dir)
            trailer_out = os.path.join(args.out_dir, "omachine_minecraft_trailer.mp4")
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-i",
                    trailer_video_only,
                    "-i",
                    master_wav,
                    "-map",
                    "0:v:0",
                    "-map",
                    "1:a:0",
                    "-c:v",
                    "copy",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "192k",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-shortest",
                    "-movflags",
                    "+faststart",
                    trailer_out,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            verify_zero_decode_errors(trailer_out)
            print(
                f"\n[TRAILER READY] {trailer_out} "
                f"({probe_duration(trailer_out):.1f}s, {os.path.getsize(trailer_out) / (1024 * 1024):.1f} MB, "
                f"stereo AAC 192k @ {args.fps} FPS)\n"
            )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
