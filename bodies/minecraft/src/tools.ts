/**
 * Lean System-2 Brain tool dispatcher (`body.invoke_tool`) for `@omachine/body-minecraft` v0.2.
 *
 * Intentionally limited to 6 instant, non-blocking tools (`join_server`, `leave_server`,
 * `server_status`, `chat`, `pin_waypoint`, `design_blueprint`). All physical in-world actions
 * (following, combat, mining, crafting, item handovers, sleeping, torching, building, travel)
 * execute inside System-1 Cerebellum (`CerebellumActive`) steered by pure natural-language
 * `set_directive(intent)` so TypeSafe Jev stays awake and can preempt on threats every tick.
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

import type { AuthMode, ProfileStore, SecretRedactor } from "./auth.js";
import type { BlueprintKind, BlueprintManager, VoxelSpec } from "./blueprint.js";
import type { WorldMemory } from "./memory.js";
import { summarizeInventory } from "./perception.js";

export interface JoinServerParams {
  host?: string;
  port?: number;
  username?: string;
  auth?: AuthMode;
  version?: string;
  server_password?: string;
  profile?: string;
  save_profile?: string;
}

export interface MinecraftToolHost {
  getBot(): Bot | null;
  getServerLabel(): string | null;
  getMemory(): WorldMemory;
  getBlueprints(): BlueprintManager;
  getProfiles(): ProfileStore;
  getRedactor(): SecretRedactor;
  getAvailableCommands(): { commands: string[]; totalCount: number };
  getOnlinePlayers(): string[];
  isVisionReady(): boolean;
  getLastDisconnectReason(): string | null;
  sendCommandAndCapture(command: string, maxWaitMs?: number): Promise<string[]>;
  pushCue(text: string): void;
  joinServer(
    params: JoinServerParams,
    onProgress: (msg: string) => Promise<void>,
  ): Promise<Record<string, unknown>>;
  leaveServer(reason?: string): Promise<string>;
}

function okResult(callId: string, summary: string, data?: Record<string, unknown>): BodyToolResult {
  const parts = [textPart(summary)];
  if (data !== undefined) {
    parts.push(jsonPart(data));
  }
  return { call_id: callId, parts, is_error: false };
}

function errResult(callId: string, message: string): BodyToolResult {
  return { call_id: callId, parts: [textPart(message)], is_error: true };
}

function requireBot(host: MinecraftToolHost): Bot {
  const bot = host.getBot();
  if (!bot || !bot.entity) {
    throw new Error(
      "Minecraft Body is currently in Lobby (not connected to any server). Call join_server first.",
    );
  }
  return bot;
}

export async function dispatchMinecraftTool(
  cmd: BodyInvokeToolCommand,
  host: MinecraftToolHost,
  session: BodySessionHandle,
  cancel: ToolCancelToken,
): Promise<BodyToolResult> {
  const args = cmd.args ?? {};
  const redactor = host.getRedactor();

  const progress = async (msg: string) => {
    await session.emitToolProgress(cmd.call_id, redactor.scrub(msg));
  };

  try {
    if (cancel.isCancelled) {
      return errResult(cmd.call_id, `cancelled: ${cancel.reason ?? "aborted"}`);
    }

    switch (cmd.tool_name) {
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
          progress,
        );
        return okResult(
          cmd.call_id,
          redactor.scrub(
            `Connected to Minecraft server ${String(result["server"])} as ${String(result["username"])} (authme=${String(result["authme_action"])}).`,
          ),
          result,
        );
      }

      case "leave_server": {
        const reason = typeof args["reason"] === "string" ? args["reason"] : "requested by Brain";
        const msg = await host.leaveServer(reason);
        return okResult(cmd.call_id, msg, { connected: false });
      }

      case "server_status": {
        const bot = host.getBot();
        const profiles = Object.keys(host.getProfiles().loadAll());
        const lastDisconnect = host.getLastDisconnectReason();
        if (!bot || !bot.entity) {
          const lobbyNote = lastDisconnect
            ? `Currently in Lobby (not connected; last disconnect: ${lastDisconnect}).`
            : "Currently in Lobby (not connected to a Minecraft server).";
          return okResult(cmd.call_id, lobbyNote, {
            connected: false,
            saved_profiles: profiles,
            vision_ready: host.isVisionReady(),
            last_disconnect_reason: lastDisconnect,
          });
        }
        const pos = bot.entity.position;
        const bp = host.getBlueprints().evaluateProgress(bot);
        const landmarks = host.getMemory().listLandmarks().map((lm) => ({
          name: lm.name,
          kind: lm.kind,
          pos: { x: lm.pos.x, y: lm.pos.y, z: lm.pos.z },
        }));
        const respawnLm = host.getMemory().getLandmark("respawn");
        const { commands: availableCommands, totalCount: totalCommands } =
          host.getAvailableCommands();
        const onlinePlayers = host.getOnlinePlayers();
        return okResult(
          cmd.call_id,
          `Connected to ${host.getServerLabel()} as ${bot.username} at (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}) hp=${Math.round(bot.health)}/20 food=${Math.round(bot.food)}/20 | online_players=${onlinePlayers.length} | commands=${availableCommands.length}.`,
          {
            connected: true,
            server: host.getServerLabel(),
            username: bot.username,
            version: bot.version,
            pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
            health: Math.round(bot.health),
            food: Math.round(bot.food),
            inventory: summarizeInventory(bot),
            online_players: onlinePlayers,
            available_commands: availableCommands,
            total_commands: totalCommands,
            respawn_point: respawnLm
              ? { x: respawnLm.pos.x, y: respawnLm.pos.y, z: respawnLm.pos.z }
              : null,
            vision_ready: host.isVisionReady(),
            active_blueprint: bp,
            landmarks,
            saved_profiles: profiles,
          },
        );
      }

      case "chat": {
        const bot = requireBot(host);
        const rawMessage = String(args["message"] ?? "").trim();
        if (!rawMessage) {
          return errResult(cmd.call_id, "chat requires a non-empty message.");
        }
        const safeMessage = redactor.scrub(rawMessage).slice(0, 200);
        if (safeMessage.startsWith("/")) {
          const serverResponse = await host.sendCommandAndCapture(safeMessage, 650);
          const summary =
            serverResponse.length > 0
              ? `Executed command '${safeMessage}'. Server response:\n${serverResponse.join("\n")}`
              : `Executed command '${safeMessage}' (no immediate text response from server).`;
          return okResult(cmd.call_id, summary, {
            sent: safeMessage,
            is_command: true,
            server_response: serverResponse,
          });
        }
        bot.chat(safeMessage);
        return okResult(cmd.call_id, `Sent chat message: ${safeMessage}`, {
          sent: safeMessage,
          is_command: false,
        });
      }

      case "pin_waypoint": {
        requireBot(host);
        const name = String(args["name"] ?? "").trim();
        const x = Number(args["x"]);
        const z = Number(args["z"]);
        const bot = host.getBot()!;
        const y = typeof args["y"] === "number" ? Number(args["y"]) : Math.round(bot.entity.position.y);
        if (!name || !Number.isFinite(x) || !Number.isFinite(z)) {
          return errResult(cmd.call_id, "pin_waypoint requires non-empty name and numeric x, z.");
        }
        const note = typeof args["note"] === "string" ? args["note"].trim() : undefined;
        const lm = host.getMemory().setLandmark(name, new Vec3(x, y, z), "waypoint", note);
        return okResult(
          cmd.call_id,
          `Pinned waypoint '${lm.name}' at (${lm.pos.x}, ${lm.pos.y}, ${lm.pos.z}). Cerebellum can now select travel_to:${lm.name}.`,
          {
            name: lm.name,
            pos: { x: lm.pos.x, y: lm.pos.y, z: lm.pos.z },
            option_id: `travel_to:${lm.name}`,
          },
        );
      }

      case "design_blueprint": {
        const bot = requireBot(host);
        const kind = String(args["kind"] ?? "starter_house") as BlueprintKind;
        const name = typeof args["name"] === "string" && args["name"].trim() ? args["name"].trim() : kind;
        const material = typeof args["material"] === "string" ? args["material"].trim() : undefined;
        const originX = typeof args["origin_x"] === "number" ? Math.round(args["origin_x"]) : undefined;
        const originY = typeof args["origin_y"] === "number" ? Math.round(args["origin_y"]) : undefined;
        const originZ = typeof args["origin_z"] === "number" ? Math.round(args["origin_z"]) : undefined;
        const length = typeof args["length"] === "number" ? args["length"] : undefined;

        let voxels: VoxelSpec[] | undefined;
        if (Array.isArray(args["voxels"])) {
          voxels = [];
          for (const raw of args["voxels"]) {
            if (raw && typeof raw === "object") {
              const r = raw as Record<string, unknown>;
              const dx = Number(r["dx"]);
              const dy = Number(r["dy"]);
              const dz = Number(r["dz"]);
              if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
                voxels.push({
                  dx: Math.round(dx),
                  dy: Math.round(dy),
                  dz: Math.round(dz),
                  block: typeof r["block"] === "string" ? r["block"].trim() : undefined,
                });
              }
            }
          }
        }

        const bp = host.getBlueprints().registerBlueprint(bot, {
          name,
          kind,
          material,
          originX,
          originY,
          originZ,
          length,
          voxels,
        });
        const prog = host.getBlueprints().evaluateProgress(bot)!;

        return okResult(
          cmd.call_id,
          `Registered blueprint '${bp.name}' (${bp.kind}, ${prog.total} blocks) at (${prog.origin.x}, ${prog.origin.y}, ${prog.origin.z}). Set a natural-language directive so Jev builds it incrementally via build_next:${bp.name}.`,
          {
            ...prog,
            option_id: `build_next:${bp.name}`,
          },
        );
      }

      default:
        return errResult(cmd.call_id, `Unknown Minecraft domain tool '${cmd.tool_name}'.`);
    }
  } catch (err) {
    const msg = redactor.scrub(err instanceof Error ? err.message : String(err));
    return errResult(cmd.call_id, msg);
  }
}
