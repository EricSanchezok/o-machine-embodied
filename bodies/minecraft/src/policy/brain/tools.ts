/**
 * Policy — System-2 Brain (`policy/brain/tools.ts`) — Domain tool dispatcher (`body.invoke_tool`)
 * for `@omachine/body-minecraft`.
 *
 * Responsibility: Route all 8 Brain tools (`join_server`, `leave_server`, `server_status`, `chat`,
 * `pin_waypoint`, `design_blueprint`, `query`, `act`) cleanly to `observation/read/query.ts`,
 * `action/arbiter.ts` (`runBrainAction`), `action/space.ts`, `action/skills/*`, and host callbacks.
 * Non-responsibility: Does NOT import `connection/`, `interface/`, `policy/reflex`, or
 * `policy/cerebellum`.
 */

import {
  type BodyInvokeToolCommand,
  type BodySessionHandle,
  type BodyToolResult,
  jsonPart,
  textPart,
  type ToolCancelToken,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import type { BodyArbiter } from "../../action/arbiter.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import type { BlueprintBuilder, BlueprintKind, VoxelSpec } from "../../action/skills/building.js";
import { sendChatMessage } from "../../action/skills/chat.js";
import {
  type AtomicActionName,
  type AtomicActionParams,
  executeAtomicAction,
} from "../../action/space.js";
import { syncInventoryWithServer } from "../../observation/ingest/inventory_resync.js";
import { executeWorldQuery, type QueryKind } from "../../observation/read/query.js";
import { captureHudSnapshot } from "../../observation/read/scans.js";
import { summarizeInventory } from "../../observation/read/sensors.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { SecretRedactor } from "../../shared/redaction.js";

export interface JoinServerParams {
  host?: string;
  port?: number;
  username?: string;
  auth?: "offline" | "microsoft";
  version?: string;
  server_password?: string;
  profile?: string;
  save_profile?: string;
}

export interface MinecraftToolHost {
  getBot(): Bot | null;
  getServerLabel(): string | null;
  getObservationStore(): ObservationStore;
  getArbiter(): BodyArbiter;
  getUnreachableBlocks(): UnreachableBlocks;
  getBlueprints(): BlueprintBuilder;
  listSavedProfiles(): string[];
  getRedactor(): SecretRedactor;
  getOnlinePlayers(): string[];
  isVisionReady(): boolean;
  getLastDisconnectReason(): string | null;
  sendCommandAndCapture(command: string, maxWaitMs?: number): Promise<string[]>;
  prunePlayerChatCues(): void;
  pushCue(text: string): void;
  notifyGiftTossed(): void;
  joinServer(
    params: JoinServerParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<Record<string, unknown>>;
  leaveServer(reason?: string): Promise<string>;
}

const VALID_QUERY_KINDS = new Set<QueryKind>([
  "recipes",
  "blocks",
  "entities",
  "containers",
  "inventory",
  "commands",
  "hud",
  "window",
]);

const VALID_ACTION_NAMES = new Set<AtomicActionName>([
  "interact",
  "dismount",
  "mine",
  "place",
  "craft",
  "smelt",
  "chest",
  "give",
  "drop",
  "equip",
  "use",
  "move_to",
  "window",
]);

function okToolResult(
  callId: string,
  summary: string,
  data?: Record<string, unknown>,
): BodyToolResult {
  const parts = [textPart(summary)];
  if (data !== undefined) {
    parts.push(jsonPart(data));
  }
  return { call_id: callId, parts, is_error: false };
}

function errorToolResult(callId: string, message: string): BodyToolResult {
  return { call_id: callId, parts: [textPart(message)], is_error: true };
}

function requireConnectedBot(host: MinecraftToolHost): Bot {
  const bot = host.getBot();
  if (!bot || !bot.entity) {
    throw new Error("You are in the lobby. A server connection is required to play.");
  }
  return bot;
}

function parseCoordinateArgument(
  raw: unknown,
): { x: number; y: number; z: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const x = Number(record["x"]);
  const y = Number(record["y"]);
  const z = Number(record["z"]);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return { x, y, z };
  }
  return undefined;
}

export async function dispatchMinecraftTool(
  command: BodyInvokeToolCommand,
  host: MinecraftToolHost,
  session: BodySessionHandle,
  cancelToken: ToolCancelToken,
): Promise<BodyToolResult> {
  const args = command.args ?? {};
  const redactor = host.getRedactor();

  const reportProgress = async (message: string) => {
    await session.emitToolProgress(command.call_id, redactor.scrub(message));
  };

  try {
    if (cancelToken.isCancelled) {
      return errorToolResult(command.call_id, `cancelled: ${cancelToken.reason ?? "aborted"}`);
    }

    switch (command.tool_name) {
      case "join_server": {
        const result = await host.joinServer(
          {
            host: typeof args["host"] === "string" ? args["host"] : undefined,
            port: typeof args["port"] === "number" ? args["port"] : undefined,
            username: typeof args["username"] === "string" ? args["username"] : undefined,
            auth: args["auth"] === "microsoft" ? "microsoft" : "offline",
            version: typeof args["version"] === "string" ? args["version"] : undefined,
            server_password:
              typeof args["server_password"] === "string" ? args["server_password"] : undefined,
            profile: typeof args["profile"] === "string" ? args["profile"] : undefined,
            save_profile:
              typeof args["save_profile"] === "string" ? args["save_profile"] : undefined,
          },
          reportProgress,
        );
        return okToolResult(
          command.call_id,
          redactor.scrub(
            `Connected to Minecraft server ${String(result["server"])} as ${String(result["username"])} (authme=${String(result["authme_action"])}).`,
          ),
          result,
        );
      }

      case "leave_server": {
        const reason = typeof args["reason"] === "string" ? args["reason"] : "requested by Brain";
        const note = await host.leaveServer(reason);
        return okToolResult(command.call_id, note, { connected: false });
      }

      case "server_status": {
        const bot = host.getBot();
        const savedProfiles = host.listSavedProfiles();
        const lastDisconnectReason = host.getLastDisconnectReason();
        if (!bot || !bot.entity) {
          const lobbySummary = lastDisconnectReason
            ? `Currently in Lobby (not connected; last disconnect: ${lastDisconnectReason}).`
            : "Currently in Lobby (not connected to a Minecraft server).";
          return okToolResult(command.call_id, lobbySummary, {
            connected: false,
            saved_profiles: savedProfiles,
            vision_ready: host.isVisionReady(),
            last_disconnect_reason: lastDisconnectReason,
          });
        }
        await syncInventoryWithServer(bot);
        const position = bot.entity.position;
        const blueprintProgress = host.getBlueprints().evaluateProgress(bot);
        const worldRecord = host.getObservationStore().worldRecord;
        const landmarks = worldRecord.listLandmarks().map((landmark) => ({
          name: landmark.name,
          kind: landmark.kind,
          pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
        }));
        const knownContainers = worldRecord.listKnownContainers().map((container) => ({
          pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
          items: container.items,
        }));
        const respawnLandmark = worldRecord.getLandmark("respawn");
        const { commands: availableCommands, totalCount: totalCommands } =
          host.getObservationStore().getAvailableCommands();
        const onlinePlayers = host.getOnlinePlayers();
        const hud = captureHudSnapshot(
          bot,
          host.getObservationStore().getLastActionBar(),
          Date.now(),
        );
        return okToolResult(
          command.call_id,
          `Connected to ${host.getServerLabel()} as ${bot.username} at (${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)}) hp=${Math.round(bot.health)}/20 food=${Math.round(bot.food)}/20 | online_players=${onlinePlayers.length} | commands=${availableCommands.length}/${totalCommands}.`,
          {
            connected: true,
            server: host.getServerLabel(),
            username: bot.username,
            version: bot.version,
            pos: {
              x: Math.round(position.x),
              y: Math.round(position.y),
              z: Math.round(position.z),
            },
            health: Math.round(bot.health),
            food: Math.round(bot.food),
            inventory: summarizeInventory(bot),
            online_players: onlinePlayers,
            available_commands: availableCommands,
            total_commands: totalCommands,
            respawn_point: respawnLandmark
              ? {
                  x: respawnLandmark.pos.x,
                  y: respawnLandmark.pos.y,
                  z: respawnLandmark.pos.z,
                }
              : null,
            known_containers: knownContainers,
            hud,
            vision_ready: host.isVisionReady(),
            active_blueprint: blueprintProgress,
            landmarks,
            saved_profiles: savedProfiles,
          },
        );
      }

      case "chat": {
        const bot = requireConnectedBot(host);
        const rawMessage = String(args["message"] ?? "").trim();
        if (!rawMessage) {
          return errorToolResult(command.call_id, "chat requires a non-empty message.");
        }
        const safeMessage = redactor.scrub(rawMessage).slice(0, 200);
        if (safeMessage.startsWith("/")) {
          const serverResponse = await host.sendCommandAndCapture(safeMessage, 650);
          const summary =
            serverResponse.length > 0
              ? `Executed command '${safeMessage}'. Server response:\n${serverResponse.join("\n")}`
              : `Executed command '${safeMessage}' (no immediate text response from server).`;
          return okToolResult(command.call_id, summary, {
            sent: safeMessage,
            is_command: true,
            server_response: serverResponse,
          });
        }
        sendChatMessage(bot, safeMessage);
        host.prunePlayerChatCues();
        return okToolResult(command.call_id, `Sent chat message: ${safeMessage}`, {
          sent: safeMessage,
          is_command: false,
        });
      }

      case "query": {
        const bot = requireConnectedBot(host);
        const kind = String(args["kind"] ?? "").trim() as QueryKind;
        if (!VALID_QUERY_KINDS.has(kind)) {
          return errorToolResult(
            command.call_id,
            `Invalid query kind '${kind}'. Use one of: recipes, blocks, entities, containers, inventory, commands, hud, window.`,
          );
        }
        const result = await executeWorldQuery(
          {
            kind,
            query: typeof args["query"] === "string" ? args["query"] : undefined,
            radius: typeof args["radius"] === "number" ? args["radius"] : undefined,
            craftable_only:
              typeof args["craftable_only"] === "boolean" ? args["craftable_only"] : undefined,
            interactable_only:
              typeof args["interactable_only"] === "boolean"
                ? args["interactable_only"]
                : undefined,
            limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
          },
          {
            bot,
            store: host.getObservationStore(),
          },
        );
        return okToolResult(command.call_id, redactor.scrub(result.summary), result.data);
      }

      case "act": {
        const bot = requireConnectedBot(host);
        const action = String(args["action"] ?? "").trim() as AtomicActionName;
        if (!VALID_ACTION_NAMES.has(action)) {
          return errorToolResult(
            command.call_id,
            `Invalid act action '${action}'. Use one of: interact, dismount, mine, place, craft, smelt, chest, give, drop, equip, use, move_to, window.`,
          );
        }

        const actionParams: AtomicActionParams = {
          action,
          target: typeof args["target"] === "string" ? args["target"] : undefined,
          player: typeof args["player"] === "string" ? args["player"] : undefined,
          pos: parseCoordinateArgument(args["pos"]),
          entity_id:
            typeof args["entity_id"] === "number" ? Math.round(args["entity_id"]) : undefined,
          count: typeof args["count"] === "number" ? Math.round(args["count"]) : undefined,
          mode: typeof args["mode"] === "string" ? args["mode"] : undefined,
          slot:
            typeof args["slot"] === "string" || typeof args["slot"] === "number"
              ? args["slot"]
              : undefined,
          fuel: typeof args["fuel"] === "string" ? args["fuel"] : undefined,
          replant: typeof args["replant"] === "boolean" ? args["replant"] : undefined,
          item: typeof args["item"] === "string" ? args["item"] : undefined,
        };

        const outcome = await host.getArbiter().runBrainAction(
          bot,
          `${action}${actionParams.target ? `:${actionParams.target}` : ""}`,
          async (isCancelled) =>
            executeAtomicAction(bot, actionParams, {
              worldRecord: host.getObservationStore().worldRecord,
              unreachable: host.getUnreachableBlocks(),
              isCancelled,
              onCue: (text) => host.pushCue(text),
              onGiftTossed: () => host.notifyGiftTossed(),
            }),
          () => cancelToken.isCancelled,
        );

        const cleanSummary = redactor.scrub(outcome.summary);
        if (!outcome.ok) {
          return errorToolResult(command.call_id, cleanSummary);
        }
        return okToolResult(command.call_id, cleanSummary, outcome.data);
      }

      case "pin_waypoint": {
        const bot = requireConnectedBot(host);
        const name = String(args["name"] ?? "").trim();
        const x = Number(args["x"]);
        const z = Number(args["z"]);
        const y =
          typeof args["y"] === "number" ? Number(args["y"]) : Math.round(bot.entity.position.y);
        if (!name || !Number.isFinite(x) || !Number.isFinite(z)) {
          return errorToolResult(
            command.call_id,
            "pin_waypoint requires non-empty name and numeric x, z.",
          );
        }
        const note = typeof args["note"] === "string" ? args["note"].trim() : undefined;
        const landmark = host
          .getObservationStore()
          .worldRecord.setLandmark(name, new Vec3(x, y, z), "waypoint", note);
        return okToolResult(
          command.call_id,
          `Pinned waypoint '${landmark.name}' at (${landmark.pos.x}, ${landmark.pos.y}, ${landmark.pos.z}). Cerebellum can now select travel_to:${landmark.name}.`,
          {
            name: landmark.name,
            pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
            option_id: `travel_to:${landmark.name}`,
          },
        );
      }

      case "design_blueprint": {
        const bot = requireConnectedBot(host);
        const kind = String(args["kind"] ?? "starter_house") as BlueprintKind;
        const name =
          typeof args["name"] === "string" && args["name"].trim() ? args["name"].trim() : kind;
        const material = typeof args["material"] === "string" ? args["material"].trim() : undefined;
        const originX =
          typeof args["origin_x"] === "number" ? Math.round(args["origin_x"]) : undefined;
        const originY =
          typeof args["origin_y"] === "number" ? Math.round(args["origin_y"]) : undefined;
        const originZ =
          typeof args["origin_z"] === "number" ? Math.round(args["origin_z"]) : undefined;
        const length = typeof args["length"] === "number" ? args["length"] : undefined;

        let voxels: VoxelSpec[] | undefined;
        if (Array.isArray(args["voxels"])) {
          voxels = [];
          for (const rawVoxel of args["voxels"]) {
            if (rawVoxel && typeof rawVoxel === "object") {
              const record = rawVoxel as Record<string, unknown>;
              const dx = Number(record["dx"]);
              const dy = Number(record["dy"]);
              const dz = Number(record["dz"]);
              if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
                voxels.push({
                  dx: Math.round(dx),
                  dy: Math.round(dy),
                  dz: Math.round(dz),
                  block: typeof record["block"] === "string" ? record["block"].trim() : undefined,
                });
              }
            }
          }
        }

        const blueprint = host.getBlueprints().registerBlueprint(bot, {
          name,
          kind,
          material,
          originX,
          originY,
          originZ,
          length,
          voxels,
        });
        const progress = host.getBlueprints().evaluateProgress(bot)!;

        return okToolResult(
          command.call_id,
          `Registered blueprint '${blueprint.name}' (${blueprint.kind}, ${progress.total} blocks) at (${progress.origin.x}, ${progress.origin.y}, ${progress.origin.z}). The plan is saved. Construction has not started.`,
          {
            ...progress,
            option_id: `build_next:${blueprint.name}`,
          },
        );
      }

      default:
        return errorToolResult(command.call_id, `Unknown Minecraft domain tool '${command.tool_name}'.`);
    }
  } catch (error) {
    const message = redactor.scrub(error instanceof Error ? error.message : String(error));
    return errorToolResult(command.call_id, message);
  }
}
