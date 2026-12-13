"""System-0 MuJoCo LIBERO 3D household world controller and MP4 HUD video recorder.

Source: LIBERO benchmark (`https://github.com/Lifelong-Robot-Learning/LIBERO`) &
Hugging Face LeRobot LIBERO evaluation convention — derived 180-degree OpenGL camera flip
(`img[::-1, ::-1]`), 8-DoF proprioceptive state projection (`eef_pos[3] + quat2axisangle[3]
+ gripper_qpos[2]`), and initial post-reset settle steps (`[0,0,0,0,0,0,-1]`).
"""

from __future__ import annotations

import asyncio
import contextlib
import importlib.util
import io
import logging
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import yaml
from om_body_sdk import DualBrainHudState, DualBrainVideoRecorder
from PIL import Image

logger = logging.getLogger(__name__)

SUPPORTED_SUITES = ("libero_spatial", "libero_object", "libero_goal", "libero_10")
SETTLE_STEPS = 10
DUMMY_ACTION = np.array([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, -1.0], dtype=np.float64)


@dataclass(frozen=True)
class TaskDescriptor:
    suite: str
    task_id: int
    name: str
    canonical_instruction: str


def _slugify(raw: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", raw).strip("_")
    return slug[:64] or "task"


def _quat2axisangle(quat: np.ndarray) -> np.ndarray:
    """Converts `[x, y, z, w]` quaternion into a 3D axis-angle vector (robosuite convention)."""
    x, y, z, w = float(quat[0]), float(quat[1]), float(quat[2]), float(quat[3])
    w = max(-1.0, min(1.0, w))
    den = float(np.sqrt(max(0.0, 1.0 - w * w)))
    if den < 1e-6:
        return np.zeros(3, dtype=np.float32)
    angle = 2.0 * float(np.arccos(w))
    return (np.array([x, y, z], dtype=np.float32) * (angle / den)).astype(np.float32)


def _flip_libero_rgb(raw_img: np.ndarray) -> Image.Image:
    """Applies the canonical 180-degree LIBERO OpenGL orientation flip (`[::-1, ::-1]`)."""
    upright = np.ascontiguousarray(raw_img[::-1, ::-1])
    return Image.fromarray(upright.astype(np.uint8), mode="RGB")


def _encode_jpeg(img: Image.Image, quality: int = 85) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def _ensure_libero_config() -> None:
    """Bootstraps LIBERO's `config.yaml` non-interactively before importing `libero.libero`.

    Upstream `libero.libero.__init__` calls `input()` on stdin when `config.yaml` is missing,
    which crashes headless daemons with `EOFError`.
    """
    cfg_dir = Path(os.environ.get("LIBERO_CONFIG_PATH", str(Path.home() / ".libero")))
    cfg_file = cfg_dir / "config.yaml"
    if cfg_file.exists():
        return
    spec = importlib.util.find_spec("libero")
    if spec is None or not spec.submodule_search_locations:
        return
    pkg_root = Path(next(iter(spec.submodule_search_locations)))
    benchmark_root = pkg_root / "libero"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    default_paths = {
        "benchmark_root": str(benchmark_root),
        "bddl_files": str(benchmark_root / "bddl_files"),
        "init_states": str(benchmark_root / "init_files"),
        "datasets": str(pkg_root / "datasets"),
        "assets": str(benchmark_root / "assets"),
    }
    cfg_file.write_text(
        yaml.safe_dump(default_paths, sort_keys=False), encoding="utf-8"
    )


class LiberoKitchenWorld:
    """Manages one active LIBERO 3D household simulation scene and optional MP4 recording."""

    def __init__(
        self,
        *,
        initial_suite: str = "libero_spatial",
        initial_task_id: int = 0,
        camera_size: int = 256,
        max_episode_steps: int = 320,
        gripper_sign: float = 1.0,
        record_dir: Path | None = None,
    ) -> None:
        self.camera_size = camera_size
        self.max_episode_steps = max_episode_steps
        self.gripper_sign = gripper_sign
        self.record_dir = Path(record_dir) if record_dir is not None else None

        self._env: Any = None
        self._obs: dict[str, Any] | None = None
        self._suite: str = initial_suite
        self._task_id: int = initial_task_id
        self._task_desc: TaskDescriptor | None = None
        self._sim_step: int = 0
        self._succeeded: bool = False
        self._stopped: bool = False
        self._last_gripper: float = -1.0

        self._hud = DualBrainHudState(
            cerebellum_label="SmolVLA 450M",
            body_label="S0 BODY (LIBERO MuJoCo)",
            primary_camera_label="EXT CAM (agentview)",
            secondary_camera_label="WRIST CAM (eye_in_hand)",
            actuator_state="gripper: open",
        )
        self._recorder: DualBrainVideoRecorder | None = None
        self._episode_counter: int = 0
        self._last_video_path: Path | None = None
        self._saved_mid_keyframe: bool = False

        # Ensure LIBERO uses local offscreen rendering cleanly on macOS / Linux.
        os.environ.setdefault(
            "MUJOCO_GL", "cgl" if os.uname().sysname == "Darwin" else "egl"
        )
        _ensure_libero_config()

        self.load_task(initial_suite, initial_task_id)

    def list_tasks(self, suite: str = "libero_spatial") -> list[TaskDescriptor]:
        if suite not in SUPPORTED_SUITES:
            raise ValueError(
                f"unsupported suite '{suite}' (allowed: {', '.join(SUPPORTED_SUITES)})"
            )
        from libero.libero import benchmark

        bench_cls = benchmark.get_benchmark_dict()[suite]
        task_suite = bench_cls()
        out: list[TaskDescriptor] = []
        for idx in range(task_suite.n_tasks):
            task = task_suite.get_task(idx)
            out.append(
                TaskDescriptor(
                    suite=suite,
                    task_id=idx,
                    name=str(task.name),
                    canonical_instruction=str(task.language),
                )
            )
        return out

    def load_task(
        self,
        suite: str,
        task_id: int,
        *,
        recording_name: str | None = None,
    ) -> TaskDescriptor:
        if suite not in SUPPORTED_SUITES:
            raise ValueError(
                f"unsupported suite '{suite}' (allowed: {', '.join(SUPPORTED_SUITES)})"
            )

        from libero.libero import benchmark, get_libero_path
        from libero.libero.envs import OffScreenRenderEnv

        bench_cls = benchmark.get_benchmark_dict()[suite]
        task_suite = bench_cls()
        if task_id < 0 or task_id >= task_suite.n_tasks:
            raise ValueError(
                f"task_id {task_id} out of range 0..{task_suite.n_tasks - 1}"
            )

        task = task_suite.get_task(task_id)
        bddl_path = os.path.join(
            get_libero_path("bddl_files"), task.problem_folder, task.bddl_file
        )
        init_states = task_suite.get_task_init_states(task_id)

        self._close_recorder()
        if self._env is not None:
            with contextlib.suppress(RuntimeError, OSError, AttributeError, ValueError):
                self._env.close()
            self._env = None

        env = OffScreenRenderEnv(
            bddl_file_name=bddl_path,
            camera_heights=self.camera_size,
            camera_widths=self.camera_size,
        )
        env.seed(0)
        env.reset()
        obs = env.set_init_state(init_states[0])
        for _ in range(SETTLE_STEPS):
            obs, _, _, _ = env.step(DUMMY_ACTION.copy())

        self._env = env
        self._obs = obs
        self._suite = suite
        self._task_id = task_id
        self._task_desc = TaskDescriptor(
            suite=suite,
            task_id=task_id,
            name=str(task.name),
            canonical_instruction=str(task.language),
        )
        self._sim_step = 0
        self._succeeded = False
        self._stopped = False
        self._last_gripper = -1.0
        self._saved_mid_keyframe = False

        self._hud = DualBrainHudState(
            task_name=f"{suite}[{task_id}]: {task.language}",
            brain_directive=str(task.language),
            directive_revision=0,
            cerebellum_label="SmolVLA 450M",
            body_label="S0 BODY (LIBERO MuJoCo)",
            primary_camera_label="EXT CAM (agentview)",
            secondary_camera_label="WRIST CAM (eye_in_hand)",
            chunk_id="-",
            cerebellum_latency_ms=0,
            chunk_step_idx=0,
            chunk_len=0,
            sim_step=0,
            actuator_state="gripper: open",
            status_badge="READY",
            status_color=(72, 199, 142),
        )

        if self.record_dir is not None:
            self._episode_counter += 1
            stem = (
                recording_name
                or f"ep{self._episode_counter:02d}_{suite}_{task_id}_{_slugify(task.name)}"
            )
            out_mp4 = self.record_dir / f"{stem}.mp4"
            self._recorder = DualBrainVideoRecorder(out_mp4, fps=20)
            self._recorder.start()
            self._last_video_path = out_mp4
            # Write initial settled frames + start keyframe PNG
            primary, wrist = self.render_pil_frames()
            key_start = self.record_dir / f"{stem}_01_start.png"
            for i in range(6):
                self._recorder.write_frame(
                    primary,
                    wrist,
                    self._hud,
                    save_keyframe_path=key_start if i == 0 else None,
                )

        logger.info(
            "Loaded LIBERO scene %s[%d]: %r (video=%s)",
            suite,
            task_id,
            task.language,
            self._last_video_path,
        )
        return self._task_desc

    def reset_task(self) -> TaskDescriptor:
        return self.load_task(self._suite, self._task_id)

    def update_hud_directive(
        self, directive_text: str, directive_revision: int
    ) -> None:
        self._hud.brain_directive = directive_text
        self._hud.directive_revision = directive_revision

    def update_hud_status(
        self,
        badge: str,
        color: tuple[int, int, int] = (72, 199, 142),
    ) -> None:
        self._hud.status_badge = badge
        self._hud.status_color = color

    async def execute_action_chunk(
        self,
        *,
        chunk_id: str,
        steps: list[list[float]],
        directive_revision: int,
        estimated_rtt_ms: int = 0,
    ) -> tuple[int, bool, bool]:
        """Executes a continuous 7-DoF action chunk in MuJoCo.

        Returns `(steps_executed, succeeded, reached_max_steps)`.
        """
        if self._env is None or self._obs is None:
            raise RuntimeError("LIBERO environment not initialized")
        if self._succeeded:
            return 0, True, False

        self._stopped = False
        self._hud.directive_revision = directive_revision
        self._hud.chunk_id = chunk_id
        self._hud.cerebellum_latency_ms = estimated_rtt_ms
        self._hud.chunk_len = len(steps)
        self._hud.status_badge = "CEREBELLUM ACTIVE"
        self._hud.status_color = (253, 203, 110)

        executed = 0
        for idx, raw_vec in enumerate(steps):
            # Let control messages interrupt between simulator steps on the GL thread.
            await asyncio.sleep(0)
            if self._stopped or self._sim_step >= self.max_episode_steps:
                break
            act = np.asarray(raw_vec[:7], dtype=np.float64).copy()
            if act.shape[0] < 7:
                padded = np.zeros(7, dtype=np.float64)
                padded[: act.shape[0]] = act
                act = padded
            act[6] = float(np.clip(act[6] * self.gripper_sign, -1.0, 1.0))
            self._last_gripper = float(act[6])

            obs, _, done, _ = self._env.step(act)
            self._obs = obs
            self._sim_step += 1
            executed += 1

            self._hud.chunk_step_idx = idx + 1
            self._hud.sim_step = self._sim_step
            self._hud.actuator_state = (
                f"gripper: {'closed' if self._last_gripper > 0.0 else 'open'}"
            )

            succeeded = bool(self._env.check_success())
            if succeeded:
                self._succeeded = True
                self._hud.status_badge = "TASK SUCCEEDED!"
                self._hud.status_color = (46, 213, 115)

            if self._recorder is not None:
                primary, wrist = self.render_pil_frames()
                key_path: Path | None = None
                if (
                    not self._saved_mid_keyframe
                    and self._sim_step >= 50
                    and self._last_video_path
                ):
                    self._saved_mid_keyframe = True
                    key_path = self._last_video_path.with_name(
                        f"{self._last_video_path.stem}_02_mid.png"
                    )
                if self._succeeded and self._last_video_path:
                    key_path = self._last_video_path.with_name(
                        f"{self._last_video_path.stem}_03_success.png"
                    )
                self._recorder.write_frame(
                    primary, wrist, self._hud, save_keyframe_path=key_path
                )

            if self._succeeded or done:
                if self._succeeded and self._recorder is not None:
                    # Hold final success frame for 1.0s (20 frames) so viewer clearly sees result.
                    primary, wrist = self.render_pil_frames()
                    for _ in range(20):
                        self._recorder.write_frame(primary, wrist, self._hud)
                break

        reached_limit = (not self._succeeded) and (
            self._sim_step >= self.max_episode_steps
        )
        if (
            reached_limit
            and self._recorder is not None
            and self._last_video_path is not None
        ):
            self._hud.status_badge = "STEP LIMIT"
            self._hud.status_color = (255, 118, 117)
            primary, wrist = self.render_pil_frames()
            key_end = self._last_video_path.with_name(
                f"{self._last_video_path.stem}_03_final.png"
            )
            for i in range(10):
                self._recorder.write_frame(
                    primary,
                    wrist,
                    self._hud,
                    save_keyframe_path=key_end if i == 0 else None,
                )
        return executed, self._succeeded, reached_limit

    def stop(self, mode: str, reason: str) -> None:
        self._stopped = True
        is_emerg = mode == "emergency_hold"
        self._hud.status_badge = "EMERGENCY HOLD" if is_emerg else "PAUSED"
        self._hud.status_color = (255, 71, 87) if is_emerg else (116, 185, 255)
        if self._recorder is not None and self._obs is not None:
            primary, wrist = self.render_pil_frames()
            for _ in range(10):
                self._recorder.write_frame(primary, wrist, self._hud)
        logger.info("LIBERO world stopped (mode=%s, reason=%s)", mode, reason)

    def proprioception_8dof(self) -> list[float]:
        assert self._obs is not None
        eef_pos = np.asarray(self._obs["robot0_eef_pos"], dtype=np.float32)
        eef_axis = _quat2axisangle(
            np.asarray(self._obs["robot0_eef_quat"], dtype=np.float32)
        )
        gripper = np.asarray(self._obs["robot0_gripper_qpos"], dtype=np.float32)
        state = np.concatenate([eef_pos, eef_axis, gripper]).astype(np.float32)
        return [float(x) for x in state.tolist()]

    def render_pil_frames(self) -> tuple[Image.Image, Image.Image]:
        assert self._obs is not None
        primary = _flip_libero_rgb(self._obs["agentview_image"])
        wrist = _flip_libero_rgb(self._obs["robot0_eye_in_hand_image"])
        return primary, wrist

    def render_jpeg_frames(self) -> tuple[bytes, bytes]:
        primary, wrist = self.render_pil_frames()
        return _encode_jpeg(primary), _encode_jpeg(wrist)

    def status_dict(self) -> dict[str, Any]:
        desc = self._task_desc
        proprio = self.proprioception_8dof() if self._obs is not None else []
        return {
            "suite": self._suite,
            "task_id": self._task_id,
            "task_name": desc.name if desc else "",
            "canonical_instruction": desc.canonical_instruction if desc else "",
            "sim_step": self._sim_step,
            "max_episode_steps": self.max_episode_steps,
            "succeeded": self._succeeded,
            "stopped": self._stopped,
            "eef_pos": [round(x, 4) for x in proprio[:3]],
            "gripper_qpos": [round(x, 4) for x in proprio[6:8]],
            "video_path": str(self._last_video_path) if self._last_video_path else None,
            "recorded_frames": self._recorder.frame_count if self._recorder else 0,
            "timestamp_ms": int(time.time() * 1000),
        }

    def _close_recorder(self) -> None:
        if self._recorder is not None:
            out = self._recorder.close()
            logger.info("Finalized MP4 recording: %s", out)
            self._recorder = None

    def close(self) -> None:
        self._close_recorder()
        if self._env is not None:
            with contextlib.suppress(RuntimeError, OSError, AttributeError, ValueError):
                self._env.close()
            self._env = None
