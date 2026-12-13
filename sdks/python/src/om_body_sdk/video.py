"""Multi-camera + Dual-Brain telemetry HUD `.mp4` recorder piped to `ffmpeg`.

Renders an annotated 768x512 composite frame:
- Left  (512x512): Primary external 3D scene camera
- Right-top (256x256): Secondary / wrist eye-in-hand camera
- Right-bottom (256x256): Live System-2 Brain / System-1 Cerebellum / System-0 Body telemetry HUD
"""

from __future__ import annotations

import logging
import shutil
import subprocess
import textwrap
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

logger = logging.getLogger(__name__)


@dataclass
class DualBrainHudState:
    task_name: str = "idle"
    brain_directive: str = "(waiting for Brain Directive)"
    directive_revision: int = 0
    cerebellum_label: str = "Cerebellum"
    body_label: str = "S0 BODY"
    primary_camera_label: str = "PRIMARY CAM"
    secondary_camera_label: str = "SECONDARY CAM"
    chunk_id: str = "-"
    cerebellum_latency_ms: int = 0
    chunk_step_idx: int = 0
    chunk_len: int = 0
    sim_step: int = 0
    actuator_state: str = "-"
    status_badge: str = "READY"
    status_color: tuple[int, int, int] = (72, 199, 142)


class DualBrainVideoRecorder:
    """Streams composite RGB frames directly into H.264 MP4 via `ffmpeg`."""

    WIDTH = 768
    HEIGHT = 512

    def __init__(self, output_path: Path, fps: int = 20) -> None:
        self.output_path = Path(output_path)
        self.fps = max(1, fps)
        self._proc: subprocess.Popen[bytes] | None = None
        self._frame_count = 0
        self._font_title = ImageFont.load_default()
        self._font_body = ImageFont.load_default()

    @property
    def frame_count(self) -> int:
        return self._frame_count

    def start(self) -> None:
        if self._proc is not None:
            return
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg is None:
            raise RuntimeError("ffmpeg binary not found on PATH; cannot record MP4 video")
        self.output_path.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-vcodec",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{self.WIDTH}x{self.HEIGHT}",
            "-r",
            str(self.fps),
            "-i",
            "-",
            "-an",
            "-vcodec",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "fast",
            "-crf",
            "20",
            "-movflags",
            "+faststart",
            str(self.output_path),
        ]
        self._proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
        self._frame_count = 0

    def compose_frame(
        self,
        primary_img: Image.Image,
        wrist_img: Image.Image | None,
        hud: DualBrainHudState,
    ) -> Image.Image:
        canvas = Image.new("RGB", (self.WIDTH, self.HEIGHT), (18, 22, 29))

        left = primary_img.convert("RGB").resize((512, 512), Image.Resampling.BILINEAR)
        canvas.paste(left, (0, 0))

        draw = ImageDraw.Draw(canvas)
        # Camera label pills
        draw.rectangle([(8, 8), (195, 28)], fill=(15, 19, 26))
        draw.text((14, 12), hud.primary_camera_label, fill=(230, 238, 248), font=self._font_title)

        if wrist_img is not None:
            right_top = wrist_img.convert("RGB").resize((256, 256), Image.Resampling.BILINEAR)
            canvas.paste(right_top, (512, 0))
            draw.rectangle([(520, 8), (680, 28)], fill=(15, 19, 26))
            draw.text(
                (526, 12), hud.secondary_camera_label, fill=(230, 238, 248), font=self._font_title
            )
        else:
            draw.rectangle([(512, 0), (768, 256)], fill=(25, 30, 40))
            draw.text((580, 120), "NO SECONDARY CAM", fill=(140, 150, 165), font=self._font_body)

        # Divider lines
        draw.line([(512, 0), (512, 512)], fill=(55, 65, 81), width=2)
        draw.line([(512, 256), (768, 256)], fill=(55, 65, 81), width=2)

        # Right-bottom Dual-Brain Telemetry HUD (512..768, 256..512)
        x0 = 522
        y = 264
        draw.rectangle([(x0, y), (758, y + 22)], fill=hud.status_color)
        draw.text(
            (x0 + 6, y + 5),
            f"STATUS: {hud.status_badge}  |  STEP {hud.sim_step}",
            fill=(15, 19, 26),
            font=self._font_title,
        )
        y += 30

        draw.text((x0, y), "S2 BRAIN DIRECTIVE", fill=(116, 185, 255), font=self._font_title)
        y += 14
        wrapped_dir = textwrap.wrap(hud.brain_directive, width=36)[:4]
        for line in wrapped_dir:
            draw.text((x0, y), line, fill=(235, 241, 248), font=self._font_body)
            y += 13
        draw.text(
            (x0, y),
            f"rev: {hud.directive_revision}",
            fill=(154, 168, 188),
            font=self._font_body,
        )
        y += 18

        draw.text(
            (x0, y),
            f"S1 CEREBELLUM ({hud.cerebellum_label})",
            fill=(253, 203, 110),
            font=self._font_title,
        )
        y += 14
        draw.text(
            (x0, y),
            f"chunk: {hud.chunk_id}  rtt: {hud.cerebellum_latency_ms}ms",
            fill=(235, 241, 248),
            font=self._font_body,
        )
        y += 14
        # Chunk progress bar
        bar_w = 232
        draw.rectangle([(x0, y), (x0 + bar_w, y + 10)], outline=(90, 102, 120), fill=(28, 34, 46))
        if hud.chunk_len > 0:
            frac = max(0.0, min(1.0, hud.chunk_step_idx / float(hud.chunk_len)))
            fill_w = int(bar_w * frac)
            draw.rectangle([(x0 + 1, y + 1), (x0 + fill_w, y + 9)], fill=(253, 203, 110))
        y += 18

        draw.text((x0, y), hud.body_label, fill=(129, 236, 236), font=self._font_title)
        y += 14
        wrapped_task = textwrap.wrap(f"scene: {hud.task_name}", width=36)[:2]
        for line in wrapped_task:
            draw.text((x0, y), line, fill=(210, 222, 235), font=self._font_body)
            y += 13
        draw.text(
            (x0, y),
            f"actuator: {hud.actuator_state}",
            fill=(210, 222, 235),
            font=self._font_body,
        )

        return canvas

    def write_frame(
        self,
        primary_img: Image.Image,
        wrist_img: Image.Image | None,
        hud: DualBrainHudState,
        *,
        save_keyframe_path: Path | None = None,
    ) -> None:
        if self._proc is None:
            self.start()
        frame = self.compose_frame(primary_img, wrist_img, hud)
        if save_keyframe_path is not None:
            save_keyframe_path.parent.mkdir(parents=True, exist_ok=True)
            frame.save(save_keyframe_path)
        assert self._proc is not None and self._proc.stdin is not None
        self._proc.stdin.write(frame.tobytes())
        self._frame_count += 1

    def close(self) -> Path:
        if self._proc is not None:
            try:
                if self._proc.stdin is not None:
                    self._proc.stdin.close()
                self._proc.wait(timeout=30)
            finally:
                self._proc = None
        return self.output_path
