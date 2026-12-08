"""CLI + Uvicorn entrypoint for `cerebellums/smolvla`."""

from __future__ import annotations

import argparse
import logging

import uvicorn
from om_body_sdk import create_action_chunk_app

from smolvla_cerebellum.config import SmolVlaConfig
from smolvla_cerebellum.policy import SmolVlaActionChunkPolicy


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Remote SmolVLA (450M) ActionChunk Cerebellum HTTP server for O-Machine"
    )
    parser.add_argument("--model-id", default="HuggingFaceVLA/smolvla_libero")
    parser.add_argument(
        "--device", default="auto", choices=["auto", "mps", "cuda", "cpu"]
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--max-chunk-steps", type=int, default=20)
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        force=True,
    )
    cfg = SmolVlaConfig(
        model_id=args.model_id,
        device=args.device,
        host=args.host,
        port=args.port,
        max_chunk_steps=args.max_chunk_steps,
    )
    policy = SmolVlaActionChunkPolicy(cfg)
    app = create_action_chunk_app(policy, title="O-Machine SmolVLA Cerebellum")
    uvicorn.run(app, host=cfg.host, port=cfg.port)


if __name__ == "__main__":
    main()
