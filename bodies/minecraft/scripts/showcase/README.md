# `@omachine/body-minecraft` Showcase & Promotional Trailer Toolkit

Reusable 30 FPS recording, original soundtrack generation, and dual-output video editing scripts for creating both:

1. **Pure Silent `1×` Real-Time Archive (`omachine_minecraft_demo_1x_full.mp4`)** + 6 standalone `1×` scene clips
2. **Scored Promotional Trailer (`omachine_minecraft_trailer.mp4`)** — beat-synced highlight reel with stereo soundtrack

## Scripts

- [`record_showcase.mjs`](record_showcase.mjs): Drift-compensated **30 FPS CFR** headless Chrome CDP recorder driving `@omachine/body-minecraft`'s 60 FPS cinema camera gimbal (`first_person`, whip-free `third_person`, parametric 60 FPS `orbit_overview`) with a minimalist pure-English HUD and live top-right VLM Vision PiP.
- [`compose_trailer_bgm.swift`](compose_trailer_bgm.swift): Original 4-movement, 96 BPM royalty-free stereo soundtrack rendered offline via macOS CoreAudio's built-in studio instrument bank (`AVAudioUnitSampler` + `gs_instruments.dls`: Acoustic Grand Piano, Marimba, Warm Strings, Fingered Bass, Celesta, Soft Percussion).
- [`edit_showcase_and_trailer.py`](edit_showcase_and_trailer.py): Reads a JSON edit manifest and produces the silent `1×` full archive, standalone clips, and the stereo-mastered (`-14 LUFS`, 48 kHz AAC 192 kbps) promotional trailer in one command.

## Quick Start

```bash
# 1. Start the 30 FPS recorder pointed at your running Minecraft Body viewer
node scripts/showcase/record_showcase.mjs \
  --viewer http://127.0.0.1:3009 \
  --port 3099 \
  --fps 30 \
  --hud-file /tmp/om-mc-demo/hud_state.json

# 2. Switch cinema camera modes & record clean per-scene 1x clips via HTTP
curl -X POST http://127.0.0.1:3099/camera \
  -H 'Content-Type: application/json' \
  -d '{"mode":"orbit_overview","orbitCenter":{"x":340,"y":72,"z":232},"orbitRadius":12.5,"orbitHeight":8.0}'
curl -X POST http://127.0.0.1:3099/start-clip \
  -H 'Content-Type: application/json' \
  -d '{"outFile":"/tmp/om-mc-demo/clips/scene_04_build_under_fire.mp4"}'
# ... play live co-op ...
curl -X POST http://127.0.0.1:3099/stop-clip -d '{}'

# 3. Produce BOTH the silent 1x full archive AND the scored promotional trailer
python3 scripts/showcase/edit_showcase_and_trailer.py \
  --clips-dir /tmp/om-mc-demo/clips \
  --out-dir ./showcase-out \
  --manifest ./edit_manifest.json

# Optional: drop in any custom MP3/WAV soundtrack instead of the built-in CoreAudio score
python3 scripts/showcase/edit_showcase_and_trailer.py \
  --clips-dir /tmp/om-mc-demo/clips \
  --out-dir ./showcase-out \
  --manifest ./edit_manifest.json \
  --music /path/to/your_track.mp3
```
