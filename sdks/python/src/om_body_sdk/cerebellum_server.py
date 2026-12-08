"""FastAPI remote Cerebellum HTTP server shell for `action_chunk` policies.

Matches `o-machine/extensions/embodied/src/cerebellum/driver/action_chunk.rs`:
- `POST /step`   -> `ActionChunkStepRequest` -> `ActionChunkStepResponse`
- `POST /reset`  -> `CerebellumResetRequest` -> `{ "ok": true }`
- `GET  /health` -> `{ "ok": true, ... }`
"""

from __future__ import annotations

import abc
import asyncio
import logging
from typing import Any

from fastapi import FastAPI, HTTPException

from om_body_sdk.contract import (
    ActionChunkStepRequest,
    ActionChunkStepResponse,
    CerebellumResetRequest,
)

logger = logging.getLogger(__name__)


class ActionChunkPolicy(abc.ABC):
    """Abstract base class for remote continuous `action_chunk` VLA/RL policies."""

    @abc.abstractmethod
    def predict_chunk(self, req: ActionChunkStepRequest) -> ActionChunkStepResponse:
        """Runs synchronous or compute-bound policy inference for one step request."""

    def reset_session(self, session_id: str) -> None:
        """Resets any per-session internal state (queues, recurrent memory) for `session_id`."""
        _ = session_id

    def health_metadata(self) -> dict[str, Any]:
        """Returns diagnostic metadata served on `GET /health`."""
        return {}


def create_action_chunk_app(
    policy: ActionChunkPolicy, title: str = "O-Machine Cerebellum"
) -> FastAPI:
    """Creates a FastAPI application serving `POST /step`, `POST /reset`, and `GET /health`."""
    app = FastAPI(title=title)
    infer_lock = asyncio.Lock()

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, **policy.health_metadata()}

    @app.post("/step", response_model=ActionChunkStepResponse)
    async def step(req: ActionChunkStepRequest) -> ActionChunkStepResponse:
        try:
            async with infer_lock:
                return await asyncio.to_thread(policy.predict_chunk, req)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err)) from err
        except Exception as err:
            logger.exception("action_chunk /step inference failed")
            raise HTTPException(status_code=500, detail=str(err)) from err

    @app.post("/reset")
    async def reset(req: CerebellumResetRequest) -> dict[str, Any]:
        async with infer_lock:
            await asyncio.to_thread(policy.reset_session, req.session_id)
        return {"ok": True, "session_id": req.session_id}

    return app
