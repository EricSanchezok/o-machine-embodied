#!/usr/bin/env node
/**
 * CLI entrypoint (`om-body-minecraft` -> `dist/main.js`) for `@omachine/body-minecraft`.
 *
 * Supports:
 *   --transport reverse-ws | stdio          (default: reverse-ws)
 *   --ws-url <ws://host:9470/v1/body>       (env: OMACHINE_BODY_WS_URL)
 *   --body-id <id>                          (default: minecraft; env: OMACHINE_BODY_ID)
 *   --token-env <ENV_VAR>                   (default: OMACHINE_BODY_TOKEN)
 *   --profiles-file <path>
 *   --viewer-port <port>                    (optional live 3D prismarine-viewer HTTP port)
 *   --camera first_person|overview|third_person|orbit_overview
 *   --first-person                          (shorthand for --camera first_person)
 *   --no-vision                             (disable built-in lazy headless Chrome vision)
 *   --chrome-bin <path>                     (explicit Chrome/Chromium path for built-in vision)
 */

import {
  resolveBearerToken,
  ReverseWsClient,
  StdioTransport,
} from "@omachine/body-sdk";

import { MinecraftBodyAdapter } from "./interface/adapter.js";
import type { ViewerCameraMode } from "./observation/view/viewer.js";

function parseCliArgs(argv: string[]): {
  transport: "reverse-ws" | "stdio";
  wsUrl: string;
  bodyId: string;
  tokenEnv: string;
  profilesFile?: string;
  viewerPort?: number;
  defaultCamera: ViewerCameraMode;
  enableVision: boolean;
  auxiliaryViews: boolean;
  s1Vision: boolean;
  chromeBin?: string;
} {
  let transport: "reverse-ws" | "stdio" = "reverse-ws";
  let wsUrl = process.env["OMACHINE_BODY_WS_URL"] ?? "ws://127.0.0.1:9470/v1/body";
  let bodyId = process.env["OMACHINE_BODY_ID"] ?? "minecraft";
  let tokenEnv = "OMACHINE_BODY_TOKEN";
  let profilesFile: string | undefined;
  let viewerPort: number | undefined;
  let defaultCamera: ViewerCameraMode = "first_person";
  let enableVision = true;
  let auxiliaryViews = false;
  let s1Vision = false;
  let chromeBin: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const nextValue = argv[index + 1];
    switch (arg) {
      case "--transport":
        if (nextValue === "reverse-ws" || nextValue === "stdio") {
          transport = nextValue;
          index++;
        } else {
          throw new Error(`Invalid --transport '${String(nextValue)}' (expected reverse-ws|stdio).`);
        }
        break;
      case "--ws-url":
        if (nextValue) {
          wsUrl = nextValue;
          index++;
        }
        break;
      case "--body-id":
        if (nextValue) {
          bodyId = nextValue;
          index++;
        }
        break;
      case "--token-env":
        if (nextValue) {
          tokenEnv = nextValue;
          index++;
        }
        break;
      case "--profiles-file":
        if (nextValue) {
          profilesFile = nextValue;
          index++;
        }
        break;
      case "--viewer-port": {
        if (!nextValue || !/^\d+$/.test(nextValue)) {
          throw new Error(`Invalid --viewer-port '${String(nextValue)}' (expected integer 0..65535).`);
        }
        const parsed = Number.parseInt(nextValue, 10);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
          throw new Error(`--viewer-port ${parsed} out of valid range 0..65535.`);
        }
        viewerPort = parsed;
        index++;
        break;
      }
      case "--camera":
        if (
          nextValue === "first_person" ||
          nextValue === "overview" ||
          nextValue === "third_person" ||
          nextValue === "orbit_overview"
        ) {
          defaultCamera = nextValue;
          index++;
        } else {
          throw new Error(
            `Invalid --camera '${String(nextValue)}' (expected first_person|overview|third_person|orbit_overview).`,
          );
        }
        break;
      case "--first-person":
        defaultCamera = "first_person";
        break;
      case "--auxiliary-views":
        auxiliaryViews = true;
        break;
      case "--s1-vision":
        s1Vision = true;
        break;
      case "--no-vision":
        enableVision = false;
        break;
      case "--chrome-bin":
        if (nextValue) {
          chromeBin = nextValue;
          index++;
        }
        break;
      case "--help":
      case "-h":
        console.error(
          "Usage: om-body-minecraft [--transport reverse-ws|stdio] [--ws-url URL] [--body-id ID] [--token-env ENV] [--profiles-file PATH] [--viewer-port PORT] [--camera first_person|overview|third_person|orbit_overview] [--first-person] [--no-vision] [--auxiliary-views] [--s1-vision] [--chrome-bin PATH]",
        );
        process.exit(0);
    }
  }

  return {
    transport,
    wsUrl,
    bodyId,
    tokenEnv,
    profilesFile,
    viewerPort,
    defaultCamera,
    enableVision, auxiliaryViews, s1Vision,
    chromeBin,
  };
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const adapter = new MinecraftBodyAdapter({
    bodyId: options.bodyId,
    profilesFile: options.profilesFile,
    viewerPort: options.viewerPort,
    defaultCamera: options.defaultCamera,
    enableVision: options.enableVision,
    auxiliaryViews: options.auxiliaryViews,
    s1Vision: options.s1Vision,
    chromeBin: options.chromeBin,
  });

  const abortController = new AbortController();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    abortController.abort();
    void adapter
      .leaveServer("process shutdown")
      .catch(() => {})
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (options.transport === "stdio") {
    const transport = new StdioTransport(adapter);
    await transport.run(abortController.signal);
    return;
  }

  const bearerToken = resolveBearerToken(options.tokenEnv);
  const client = new ReverseWsClient(adapter, {
    wsUrl: options.wsUrl,
    bearerToken,
  });
  await client.run(abortController.signal);
}

void main().catch((error) => {
  console.error(
    "[om-body-minecraft] Fatal error:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
