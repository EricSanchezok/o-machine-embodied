"""Zero-ML stub `ActionChunkPolicy` showing the exact remote Cerebellum seam."""

from __future__ import annotations

from typing import Any

from om_body_sdk import (
    ActionChunkPolicy,
    ActionChunkStepRequest,
    ActionChunkStepResponse,
    CerebellumConfidence,
    CerebellumEscalation,
)

from template_cerebellum.config import TemplateCerebellumConfig


class TemplateActionChunkPolicy(ActionChunkPolicy):
    def __init__(self, cfg: TemplateCerebellumConfig) -> None:
        self.cfg = cfg
        self._chunk_counter = 0

    def predict_chunk(self, req: ActionChunkStepRequest) -> ActionChunkStepResponse:
        self._chunk_counter += 1
        horizon = max(1, min(req.chunk_spec.horizon, self.cfg.default_horizon))
        steps = [[0.0] * self.cfg.action_dim for _ in range(horizon)]
        return ActionChunkStepResponse(
            chunk_id=f"tpl_{self._chunk_counter}",
            dt_ms=req.chunk_spec.dt_ms,
            action_space_id=req.chunk_spec.action_space_id,
            steps=steps,
            stop_probability=0.0,
            confidence=CerebellumConfidence(top1_probability=1.0),
            escalation=CerebellumEscalation(),
        )

    def reset_session(self, session_id: str) -> None:
        _ = session_id

    def health_metadata(self) -> dict[str, Any]:
        return {"model": "template-zero-policy", "action_dim": self.cfg.action_dim}
