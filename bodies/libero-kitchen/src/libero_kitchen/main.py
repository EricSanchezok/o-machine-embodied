"""CLI entrypoint for `bodies/libero-kitchen`."""

from __future__ import annotations

import argparse
import asyncio
import logging
import signal
from pathlib import Path

from om_body_sdk import ReverseWsClient, StdioRunner, resolve_bearer_token

from libero_kitchen.adapter import LiberoKitchenAdapter
from libero_kitchen.world import SUPPORTED_SUITES, LiberoKitchenWorld


def main() -> None:
    parser = argparse.ArgumentParser(
        description="LIBERO 3D Household Kitchen Robot Body Adapter (om-body/0-alpha)"
    )
    parser.add_argument("--body-id", default="libero_kitchen")
    parser.add_argument(
        "--transport", choices=["reverse-ws", "stdio"], default="reverse-ws"
    )
    parser.add_argument("--ws-url", default="ws://127.0.0.1:9470/v1/body")
    parser.add_argument("--token", default=None)
    parser.add_argument("--token-env", default=None)
    parser.add_argument(
        "--suite", choices=list(SUPPORTED_SUITES), default="libero_spatial"
    )
    parser.add_argument("--task-id", type=int, default=0)
    parser.add_argument("--max-episode-steps", type=int, default=320)
    parser.add_argument("--chunk-horizon", type=int, default=10)
    parser.add_argument("--gripper-sign", type=float, default=1.0)
    parser.add_argument("--require-safety-unlock", action="store_true")
    parser.add_argument("--record-dir", type=Path, default=None)
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    world = LiberoKitchenWorld(
        initial_suite=args.suite,
        initial_task_id=args.task_id,
        max_episode_steps=args.max_episode_steps,
        gripper_sign=args.gripper_sign,
        record_dir=args.record_dir,
    )
    adapter = LiberoKitchenAdapter(
        world,
        body_id=args.body_id,
        require_safety_unlock=args.require_safety_unlock,
        chunk_horizon=args.chunk_horizon,
    )

    # Convert SIGTERM into clean SystemExit so `finally: world.close()` always finalizes MP4s.
    def _handle_sigterm(_signum: int, _frame: object) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _handle_sigterm)

    try:
        if args.transport == "stdio":
            asyncio.run(StdioRunner(adapter).run())
        else:
            token = resolve_bearer_token(args.token, args.token_env)
            asyncio.run(ReverseWsClient(adapter, args.ws_url, token).run())
    except KeyboardInterrupt:
        pass
    finally:
        world.close()


if __name__ == "__main__":
    main()
