"""`SmolVlaActionChunkPolicy` wrapping Hugging Face LeRobot `SmolVLAPolicy`.

Source: Hugging Face LeRobot *SmolVLA* (`arXiv:2506.01844`,
`https://huggingface.co/HuggingFaceVLA/smolvla_libero`) — derived checkpoint loading,
`make_pre_post_processors` device override for Apple Silicon MPS / CPU, and full
`predict_action_chunk` chunk generation.
"""

from __future__ import annotations

import logging
import time
from typing import Any

import torch
from lerobot.policies.factory import make_pre_post_processors
from lerobot.policies.smolvla.modeling_smolvla import SmolVLAPolicy
from om_body_sdk import (
    ActionChunkPolicy,
    ActionChunkStepRequest,
    ActionChunkStepResponse,
    CerebellumConfidence,
    CerebellumEscalation,
)

from smolvla_cerebellum.config import SmolVlaConfig
from smolvla_cerebellum.preprocess import build_smolvla_observation

logger = logging.getLogger(__name__)


class SmolVlaActionChunkPolicy(ActionChunkPolicy):
    """Remote System-1 Cerebellum serving `HuggingFaceVLA/smolvla_libero` over HTTP."""

    def __init__(self, cfg: SmolVlaConfig) -> None:
        self.cfg = cfg
        self.device = cfg.resolve_device()
        self._chunk_seq = 0
        self._last_latency_ms = 0

        logger.info(
            "Loading SmolVLA checkpoint '%s' on device '%s'...",
            cfg.model_id,
            self.device,
        )
        t0 = time.perf_counter()
        self._policy = SmolVLAPolicy.from_pretrained(cfg.model_id)
        self._policy.to(self.device)
        self._policy.eval()

        # Upstream checkpoint's `policy_preprocessor.json` hardcodes `"device": "cuda"`;
        # explicitly override to the resolved local device (Apple Silicon MPS / CPU / CUDA).
        self._preprocessor, self._postprocessor = make_pre_post_processors(
            self._policy.config,
            pretrained_path=cfg.model_id,
            preprocessor_overrides={"device_processor": {"device": self.device}},
        )
        load_s = time.perf_counter() - t0
        logger.info(
            "Loaded SmolVLA '%s' on %s in %.2fs", cfg.model_id, self.device, load_s
        )
        self._warmup()

    def _warmup(self) -> None:
        """Runs one dummy chunk forward pass at startup to compile MPS/CUDA kernels."""
        t0 = time.perf_counter()
        dummy_img = torch.zeros(
            (3, self.cfg.image_size, self.cfg.image_size), dtype=torch.float32
        )
        raw_obs = {
            "observation.images.image": dummy_img,
            "observation.images.image2": dummy_img.clone(),
            "observation.state": torch.zeros((8,), dtype=torch.float32),
            "task": "warmup",
        }
        batch = self._preprocessor(raw_obs)
        with torch.inference_mode():
            _ = self._policy.predict_action_chunk(batch)
        self._policy.reset()
        logger.info(
            "SmolVLA warmup complete on %s in %.2fs",
            self.device,
            time.perf_counter() - t0,
        )

    def predict_chunk(self, req: ActionChunkStepRequest) -> ActionChunkStepResponse:
        t0 = time.perf_counter()
        raw_obs = build_smolvla_observation(req, image_size=self.cfg.image_size)
        batch = self._preprocessor(raw_obs)

        with torch.inference_mode():
            # Returns [B, chunk_size, action_dim] (e.g. [1, 50, 7]) in normalized space.
            raw_chunk = self._policy.predict_action_chunk(batch)

        if raw_chunk.ndim == 3:
            raw_chunk = raw_chunk[0]

        horizon = max(
            1, min(req.chunk_spec.horizon, self.cfg.max_chunk_steps, raw_chunk.shape[0])
        )
        steps: list[list[float]] = []
        for idx in range(horizon):
            step_tensor = raw_chunk[idx].unsqueeze(0)
            unnorm = self._postprocessor(step_tensor)
            vec = unnorm.squeeze(0).detach().to("cpu", dtype=torch.float32).tolist()
            steps.append([float(v) for v in vec[:7]])

        self._chunk_seq += 1
        self._last_latency_ms = int((time.perf_counter() - t0) * 1000)
        logger.info(
            "smolvla step=%d rev=%d pseq=%d frames=%s state=%s chunk=%s horizon=%d latency=%dms intent=%r",
            req.step_sequence,
            req.directive_revision,
            req.perception.sequence,
            [(f.stream_id, len(f.data_base64)) for f in req.perception.frames],
            [round(x, 3) for x in req.perception.tensors[0].values[:3]]
            if req.perception.tensors
            else [],
            f"smol_{self._chunk_seq}",
            len(steps),
            self._last_latency_ms,
            req.directive.intent[:60],
        )

        return ActionChunkStepResponse(
            chunk_id=f"smol_{self._chunk_seq}",
            dt_ms=req.chunk_spec.dt_ms,
            action_space_id=req.chunk_spec.action_space_id,
            steps=steps,
            stop_probability=0.0,
            confidence=CerebellumConfidence(top1_probability=0.95),
            escalation=CerebellumEscalation(),
        )

    def reset_session(self, session_id: str) -> None:
        logger.info(
            "smolvla resetting stateful policy queue for session=%s", session_id
        )
        self._policy.reset()

    def health_metadata(self) -> dict[str, Any]:
        return {
            "model": self.cfg.model_id,
            "device": self.device,
            "action_space_id": self.cfg.action_space_id,
            "last_latency_ms": self._last_latency_ms,
            "chunks_served": self._chunk_seq,
        }
