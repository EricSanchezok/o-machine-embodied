"""CLI entrypoint for `bodies/template-python`."""

from __future__ import annotations

import argparse
import asyncio
import logging

from om_body_sdk import ReverseWsClient, StdioRunner, resolve_bearer_token

from template_body.adapter import TemplateBodyAdapter


def main() -> None:
    parser = argparse.ArgumentParser(description="O-Machine blank starter Body Adapter")
    parser.add_argument("--body-id", default="template_body")
    parser.add_argument(
        "--transport", choices=["reverse-ws", "stdio"], default="reverse-ws"
    )
    parser.add_argument("--ws-url", default="ws://127.0.0.1:9470/v1/body")
    parser.add_argument("--token", default=None)
    parser.add_argument("--token-env", default=None)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO)
    adapter = TemplateBodyAdapter(body_id=args.body_id)

    if args.transport == "stdio":
        asyncio.run(StdioRunner(adapter).run())
    else:
        token = resolve_bearer_token(args.token, args.token_env)
        asyncio.run(ReverseWsClient(adapter, args.ws_url, token).run())


if __name__ == "__main__":
    main()
