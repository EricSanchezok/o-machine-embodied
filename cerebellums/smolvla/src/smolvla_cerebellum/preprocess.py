"""Input preprocessing bridging `ActionChunkStepRequest` to `HuggingFaceVLA/smolvla_libero`.

Source: Hugging Face LeRobot `HuggingFaceVLA/smolvla_libero` checkpoint specification
(`https://huggingface.co/HuggingFaceVLA/smolvla_libero/raw/main/config.json`) —
derived camera key mapping (`agentview` -> `observation.images.image`,
`eye_in_hand` -> `observation.images.image2`), `[3, 256, 256]` float32 `[0, 1]` scaling,
and 8-DoF `observation.state` tensor extraction.
"""

from __future__ import annotations

import base64
import io
from typing import Any

import numpy as np
import torch
from om_body_sdk import ActionChunkStepRequest, CerebellumMediaFrame
from PIL import Image

PRIMARY_STREAM_ALIASES = (
    "agentview",
    "observation.images.image",
    "primary_rgb",
    "front_cam",
)
WRIST_STREAM_ALIASES = (
    "eye_in_hand",
    "wrist",
    "observation.images.image2",
    "wrist_rgb",
)


def _decode_frame_to_chw_tensor(
    frame: CerebellumMediaFrame, image_size: int
) -> torch.Tensor:
    raw = base64.b64decode(frame.data_base64)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    if img.size != (image_size, image_size):
        img = img.resize((image_size, image_size), Image.Resampling.BILINEAR)
    arr = np.asarray(img, dtype=np.float32) / 255.0
    # HWC -> CHW float32 in [0.0, 1.0]
    chw = np.transpose(arr, (2, 0, 1))
    return torch.from_numpy(np.ascontiguousarray(chw))


def build_smolvla_observation(
    req: ActionChunkStepRequest,
    *,
    image_size: int = 256,
) -> dict[str, Any]:
    """Converts a canonical `ActionChunkStepRequest` into a LeRobot SmolVLA observation dict."""
    by_stream = {f.stream_id: f for f in req.perception.frames}

    primary_frame: CerebellumMediaFrame | None = None
    for alias in PRIMARY_STREAM_ALIASES:
        if alias in by_stream:
            primary_frame = by_stream[alias]
            break
    if primary_frame is None and req.perception.frames:
        primary_frame = req.perception.frames[0]

    wrist_frame: CerebellumMediaFrame | None = None
    for alias in WRIST_STREAM_ALIASES:
        if alias in by_stream:
            wrist_frame = by_stream[alias]
            break
    if wrist_frame is None and len(req.perception.frames) >= 2:
        wrist_frame = req.perception.frames[1]

    if primary_frame is not None:
        img_primary = _decode_frame_to_chw_tensor(primary_frame, image_size)
    else:
        img_primary = torch.zeros((3, image_size, image_size), dtype=torch.float32)

    if wrist_frame is not None:
        img_wrist = _decode_frame_to_chw_tensor(wrist_frame, image_size)
    else:
        img_wrist = img_primary.clone()

    state_vals: list[float] | None = None
    for tensor in req.perception.tensors:
        if tensor.name in ("observation.state", "state", "proprio"):
            state_vals = tensor.values
            break
    if state_vals is None or len(state_vals) < 8:
        state_arr = np.zeros((8,), dtype=np.float32)
    else:
        state_arr = np.asarray(state_vals[:8], dtype=np.float32)

    task_text = req.directive.intent.strip() or "hold position"
    return {
        "observation.images.image": img_primary,
        "observation.images.image2": img_wrist,
        "observation.state": torch.from_numpy(state_arr),
        "task": task_text,
    }
