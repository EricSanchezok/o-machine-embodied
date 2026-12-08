"""CLI + Uvicorn entrypoint for `cerebellums/template-python`."""

from __future__ import annotations

import argparse

import uvicorn
from om_body_sdk import create_action_chunk_app

from template_cerebellum.config import TemplateCerebellumConfig
from template_cerebellum.policy import TemplateActionChunkPolicy


def main() -> None:
    parser = argparse.ArgumentParser(
        description="O-Machine starter remote Cerebellum server"
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--action-dim", type=int, default=7)
    args = parser.parse_args()

    cfg = TemplateCerebellumConfig(
        host=args.host, port=args.port, action_dim=args.action_dim
    )
    app = create_action_chunk_app(
        TemplateActionChunkPolicy(cfg), title="O-Machine Template Cerebellum"
    )
    uvicorn.run(app, host=cfg.host, port=cfg.port)


if __name__ == "__main__":
    main()
