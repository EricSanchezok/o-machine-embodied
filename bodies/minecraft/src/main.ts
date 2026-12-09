#!/usr/bin/env node
/**
 * CLI entrypoint (`om-body-minecraft`) for `@omachine/body-minecraft`.
 *
 * Supports:
 *   --transport reverse-ws | stdio   (default: reverse-ws)
 *   --ws-url <ws://host:9470/v1/body>
 *   --body-id <id>                   (default: minecraft)
 *   --token-env <ENV_VAR>            (default: OM_BODY_TOKEN)
 *   --profiles-file <path>
 *   --viewer-port <port>             (optional live 3D prismarine-viewer HTTP port)
 *   --first-person                   (use first-person camera in viewer instead of third-person)
 */

import { existsSync, readFileSync } from "node:fs";
import {
  resolveBearerToken,
  ReverseWsClient,
  StdioTransport,
} from "@omachine/body-sdk";

import { MinecraftBodyAdapter } from "./adapter.js";

function parseArgs(argv: string[]): {
  transport: "reverse-ws" | "stdio";
  wsUrl: string;
  bodyId: string;
  tokenEnv: string;
  profilesFile?: string;
  viewerPort?: number;
  firstPerson: boolean;
  povImageFile?: string;
} {
  let transport: "reverse-ws" | "stdio" = "reverse-ws";
  let wsUrl = process.env["OM_WS_URL"] ?? "ws://127.0.0.1:9470/v1/body";
  let bodyId = process.env["OM_BODY_ID"] ?? "minecraft";
  let tokenEnv = "OM_BODY_TOKEN";
  let profilesFile: string | undefined;
  let viewerPort: number | undefined;
  let firstPerson = false;
  let povImageFile: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--transport":
        if (next === "reverse-ws" || next === "stdio") {
          transport = next;
          i++;
        }
        break;
      case "--ws-url":
        if (next) {
          wsUrl = next;
          i++;
        }
        break;
      case "--body-id":
        if (next) {
          bodyId = next;
          i++;
        }
        break;
      case "--token-env":
        if (next) {
          tokenEnv = next;
          i++;
        }
        break;
      case "--profiles-file":
        if (next) {
          profilesFile = next;
          i++;
        }
        break;
      case "--viewer-port":
        if (next) {
          viewerPort = Number.parseInt(next, 10);
          i++;
        }
        break;
      case "--first-person":
        firstPerson = true;
        break;
      case "--pov-image-file":
        if (next) {
          povImageFile = next;
          i++;
        }
        break;
      case "--help":
      case "-h":
        console.error(
          "Usage: om-body-minecraft [--transport reverse-ws|stdio] [--ws-url URL] [--body-id ID] [--token-env ENV] [--profiles-file PATH] [--viewer-port PORT] [--first-person]",
        );
        process.exit(0);
    }
  }

  return { transport, wsUrl, bodyId, tokenEnv, profilesFile, viewerPort, firstPerson, povImageFile };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const adapter = new MinecraftBodyAdapter({
    bodyId: opts.bodyId,
    profilesFile: opts.profilesFile,
    viewerPort: opts.viewerPort,
    firstPerson: opts.firstPerson,
    povCaptureFn: opts.povImageFile
      ? async () => {
          const p = opts.povImageFile!;
          if (!existsSync(p)) return null;
          return readFileSync(p);
        }
      : undefined,
  });

  const abort = new AbortController();
  const shutdown = () => {
    if (!abort.signal.aborted) {
      console.error("[om-body-minecraft] Shutting down cleanly...");
      abort.abort();
      void adapter.leaveServer("shutdown");
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (opts.transport === "stdio") {
    const stdio = new StdioTransport(adapter);
    await stdio.run(abort.signal);
    return;
  }

  const bearerToken = resolveBearerToken(opts.tokenEnv);
  const client = new ReverseWsClient(adapter, {
    wsUrl: opts.wsUrl,
    bearerToken,
    reconnect: true,
  });
  await client.run(abort.signal);
}

void main().catch((err) => {
  console.error(`[om-body-minecraft] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
