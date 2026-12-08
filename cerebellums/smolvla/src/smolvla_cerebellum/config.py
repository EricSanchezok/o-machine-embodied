"""Device resolution and configuration for `cerebellums/smolvla`."""

from __future__ import annotations

from dataclasses import dataclass

import torch


@dataclass(frozen=True)
class SmolVlaConfig:
    model_id: str = "HuggingFaceVLA/smolvla_libero"
    device: str = "auto"
    host: str = "127.0.0.1"
    port: int = 8765
    max_chunk_steps: int = 20
    image_size: int = 256
    action_space_id: str = "libero_7dof_ee"

    def resolve_device(self) -> str:
        req = self.device.strip().lower()
        if req != "auto":
            return req
        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
        return "cpu"
