/**
 * Policy — System-2 Brain (`policy/brain/tools.ts`) — Domain tool dispatcher (`body.invoke_tool`)
 * for `@omachine/body-minecraft`.
 *
 * Responsibility: Route Brain tools (`join_server`, `leave_server`, `server_status`, `chat`,
 * `command`, `update_project`, `pin_waypoint`, `design_blueprint`, `materials`, `inspect_blueprint`,
 * `query`, `act`) with strict runtime validation, symmetric scrubbed outputs, and zero casual-chat
 * interruption of explicit Brain `act` calls.
 * Non-responsibility: Does NOT import `connection/`, `interface/`, `policy/reflex`, or
 * `policy/cerebellum`.
 */

import {
  type BodyInvokeToolCommand,
  type BodySessionHandle,
  type BodyToolPart,
  type BodyToolResult,
  jsonPart,
  mediaPart,
  readToolBlobJson,
  textPart,
  type ToolCancelToken,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import type { BodyArbiter } from "../../action/arbiter.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import type { BlueprintBuilder } from "../../action/skills/building.js";
import { sendChatMessage, sendWhisperMessage } from "../../action/skills/chat.js";
import { executeAtomicAction } from "../../action/space.js";
import { getReverseSmeltingMap } from "../../knowledge/items.js";
import { estimateMaterials } from "../../knowledge/materials.js";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { publicEvidence } from "../../observation/decode/evidence.js";
import { readInventory } from "../../observation/read/inventory.js";
import { executeWorldQuery } from "../../observation/read/query.js";
import { captureHudSnapshot } from "../../observation/read/scans.js";
import { readServerOverview } from "../../observation/read/server.js";
import { readWorldSnapshot } from "../../observation/read/snapshot.js";
import type { ObservationStore } from "../../observation/record/store.js";
import {
  projectLastDeathSummary,
  projectThreats,
} from "../../projection/perception_frame.js";
import {
  renderBlueprintAsciiSummary,
  renderBlueprintPreviewPng,
} from "../../observation/view/blueprint_preview.js";
import type { AtomicActionName, AtomicActionParams } from "../../shared/actions.js";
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
  project: {
    summary(): unknown;
    update(note: string, reviewed?: string): void;
    submit(bot: Bot, params: AtomicActionParams): (confirmed: boolean, summary: string) => void;
    saveDesign(plans: BlueprintBuilder): void;
    remember(store: ObservationStore): void;
  };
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
  flushPendingDialogue(): Promise<void>;
  prunePlayerChatCues(): void;
  pushCue(text: string): void;
  notifyGiftTossed(): void;
  joinServer(
    params: JoinServerParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<Record<string, unknown>>;
  leaveServer(reason?: string): Promise<string>;
}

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
  "look",
  "defend",
  "extinguish",
  "consume",
  "equip_gear",
  "recover_corpse",
  "aid_heal",
  "mount",
  "pearl",
  "glide",
  "portal",
]);

/**
 * World- and inventory-mutating `act` sub-actions subject to pre-commit `checkAction` dialogue
 * gating. Survival (`defend`), positioning (`move_to`, `look`, `equip`, `dismount`), read-only
 * tools, and `chat` are explicitly exempt so fleeing or defending is never interrupted by speech.
 */
const GATED_ACT_ACTIONS = new Set<AtomicActionName>([
  "mine",
  "place",
  "craft",
  "smelt",
  "chest",
  "give",
  "drop",
  "interact",
  "use",
  "window",
]);

const VALID_WHISPER_TARGET_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

const SENSITIVE_COMMAND_PATTERN =
  /^\/(?:\w+:)?(?:login|l|register|reg|changepassword|cp|password|authme|unregister|email)\b/i;

function formatUtcIso(ms: number): string {
  try {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    return String(ms);
  }
}

/**
 * Single authoritative pre-commit `checkAction` dialogue watermark gate.
 * Covers Body debounce buffer, WS in-flight transit, and upstream LLM thinking windows in one
 * check because every utterance originates at the Body first.
 */
async function checkActionDialogueGate(
  command: BodyInvokeToolCommand,
  actionLabel: string,
  host: MinecraftToolHost,
): Promise<BodyToolResult | null> {
  if (typeof command.dialogue_watermark !== "number") return null;
  const dialogue = host.getObservationStore().dialogue;
  if (dialogue.latestRelevantSeq <= command.dialogue_watermark) return null;

  await host.flushPendingDialogue().catch(() => {});
  const redactor = host.getRedactor();
  const newer = dialogue.relevantSince(command.dialogue_watermark);
  const hasWhisper = newer.some((u) => u.channel === "whisper");
  const lines = newer.map((u) => {
    const utc = formatUtcIso(u.received_at_ms);
    const text = redactor.scrub(u.text);
    if (u.channel === "whisper") {
      const peer = u.peer ?? u.speaker;
      return `- [${utc} #${u.sequence} PRIVATE WHISPER from ${peer}] ${text}`;
    }
    return `- [${utc} #${u.sequence}] ${u.speaker}: ${text}`;
  });
  const detail =
    lines.length > 0
      ? `\n${lines.join("\n")}\n`
      : "\n(New relevant player dialogue arrived; check recent conversation.)\n";
  const privacyReminder = hasWhisper
    ? " Keep private whisper content out of public chat and reply privately with whisper_to."
    : "";

  return {
    call_id: command.call_id,
    is_error: true,
    dialogue_watermark: dialogue.latestRelevantSeq,
    parts: [
      textPart(
        `[dialogue_interrupted] ${actionLabel} was NOT executed because newer relevant dialogue arrived after you began this step:${detail}Review the new message above before deciding whether to revise, cancel, or retry.${privacyReminder}`,
      ),
    ],
  };
}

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

function parseCoordinateArgument(raw: unknown): { x: number; y: number; z: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Coordinate 'pos' must be an object with finite numeric x, y, z.");
  }
  const record = raw as Record<string, unknown>;
  const x = Number(record["x"]);
  const y = Number(record["y"]);
  const z = Number(record["z"]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error("Coordinate 'pos' requires finite numeric x, y, z.");
  }
  return { x, y, z };
}

function parseIngredientsArgument(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("'ingredients' must be an object mapping item names to positive integers.");
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error(`Invalid ingredient count for '${key}': expected positive integer.`);
    }
    out[key] = value;
  }
  return out;
}

function parsePropertiesArgument(
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("'properties' must be an object of string, integer, or boolean block states.");
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isInteger(value))
    ) {
      throw new Error(`Invalid block state property '${key}'.`);
    }
    out[key] = value;
  }
  return out;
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
        // Preserve saved profile's `auth` mode (`microsoft` vs `offline`) when `auth` is omitted.
        const explicitAuth =
          args["auth"] === "microsoft" || args["auth"] === "offline"
            ? args["auth"]
            : undefined;
        const result = await host.joinServer(
          {
            host: typeof args["host"] === "string" ? args["host"] : undefined,
            port: typeof args["port"] === "number" ? args["port"] : undefined,
            username: typeof args["username"] === "string" ? args["username"] : undefined,
            auth: explicitAuth,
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
          publicEvidence(result, redactor) as Record<string, unknown>,
        );
      }

      case "leave_server": {
        const reason = typeof args["reason"] === "string" ? args["reason"] : "requested by Brain";
        const note = await host.leaveServer(reason);
        return okToolResult(command.call_id, redactor.scrub(note), { connected: false });
      }

      case "server_status": {
        const bot = host.getBot();
        const savedProfiles = host.listSavedProfiles();
        const lastDisconnectReason = host.getLastDisconnectReason();
        if (!bot || !bot.entity) {
          const lobbySummary = lastDisconnectReason
            ? `Currently in Lobby (not connected; last disconnect: ${redactor.scrub(lastDisconnectReason)}).`
            : "Currently in Lobby (not connected to a Minecraft server).";
          return okToolResult(command.call_id, lobbySummary, {
            connected: false,
            saved_profiles: savedProfiles,
            vision_ready: host.isVisionReady(),
            last_disconnect_reason: lastDisconnectReason ? redactor.scrub(lastDisconnectReason) : null,
          });
        }

        const store = host.getObservationStore();
        const snapshot = readWorldSnapshot({
          sequence: 0,
          bot,
          serverLabel: host.getServerLabel(),
          store,
        });
        const blueprintProgress = host.getBlueprints().evaluateProgress(bot, store);
        const worldRecord = store.worldRecord;
        const landmarks = worldRecord.listLandmarks().map((landmark) => ({
          name: landmark.name,
          kind: landmark.kind,
          pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
        }));
        const knownContainers = worldRecord.listKnownContainers().map((container) => ({
          pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
          items: { ...container.items },
        }));
        const respawnLandmark = worldRecord.getLandmark("respawn");
        const overview = readServerOverview(store, host.getOnlinePlayers());
        const hud = captureHudSnapshot(bot, store, Date.now());
        const position = bot.entity.position;

        const serializedBlueprint = blueprintProgress
          ? (() => {
              const {
                footprint: _omitFootprint,
                solidFootprint: _omitSolidFootprint,
                ...rest
              } = blueprintProgress;
              return { ...rest, cells: blueprintProgress.cells.slice(0, 12) };
            })()
          : null;

        const payload: Record<string, unknown> = {
          connected: true,
          server: host.getServerLabel(),
          username: bot.username,
          version: bot.version,
          dimension: snapshot.connected ? snapshot.dimension : (bot.game?.dimension ?? null),
          pos: { x: position.x, y: position.y, z: position.z },
          feet_cell: snapshot.connected ? snapshot.feetCell : position.floored(),
          facing: snapshot.connected ? snapshot.facing : null,
          time_phase: snapshot.connected ? snapshot.timePhase : "unknown",
          time_of_day: snapshot.connected ? snapshot.timeOfDay : null,
          weather: snapshot.connected ? snapshot.weather : "unknown",
          biome: snapshot.connected ? snapshot.biome : "unknown",
          health: bot.health ?? null,
          ...(snapshot.connected && snapshot.absorption > 0 ? { absorption: snapshot.absorption } : {}),
          food: bot.food ?? null,
          saturation: snapshot.connected ? snapshot.saturation : null,
          oxygen: snapshot.connected ? snapshot.oxygen : null,
          ...(snapshot.connected && snapshot.onFire ? { on_fire: true } : {}),
          ...(snapshot.connected && snapshot.activeEffects.length > 0
            ? { active_effects: snapshot.activeEffects }
            : {}),
          ...(snapshot.connected && snapshot.shieldCooldownMs > 0
            ? { shield_cooldown_ms: snapshot.shieldCooldownMs }
            : {}),
          breathing: snapshot.connected ? snapshot.breathing : null,
          hazards: snapshot.connected ? snapshot.hazards : [],
          threats: snapshot.connected ? projectThreats(snapshot.hostiles, 6) : [],
          ...(snapshot.connected && snapshot.companionUnderAttack
            ? { companion_under_attack: snapshot.companionUnderAttack }
            : {}),
          held_item: snapshot.connected ? snapshot.heldItem : (bot.heldItem?.name ?? null),
          offhand_item: snapshot.connected ? snapshot.offhandItem : null,
          armor: snapshot.connected ? snapshot.armorEquipped : [],
          weapon: snapshot.connected ? snapshot.bestWeapon : null,
          best_pickaxe: snapshot.connected ? snapshot.bestPickaxe : null,
          free_slots: snapshot.connected ? snapshot.freeSlots : null,
          open_window: snapshot.connected ? snapshot.openWindowTitle : null,
          inventory: snapshot.connected ? snapshot.inventoryCounts : {},
          ...overview,
          respawn_point: respawnLandmark
            ? {
                x: respawnLandmark.pos.x,
                y: respawnLandmark.pos.y,
                z: respawnLandmark.pos.z,
              }
            : null,
          last_death: snapshot.connected && snapshot.lastDeath
            ? projectLastDeathSummary(snapshot.lastDeath)
            : store.lastDeath,
          project: host.project.summary(),
          known_containers: knownContainers,
          hud,
          vision_ready: host.isVisionReady(),
          active_blueprint: serializedBlueprint,
          landmarks,
          saved_profiles: savedProfiles,
        };

        return okToolResult(
          command.call_id,
          redactor.scrub(
            `Connected to ${host.getServerLabel()} as ${bot.username} at (${Math.floor(position.x)}, ${Math.floor(position.y)}, ${Math.floor(position.z)}) hp=${bot.health ?? "?"} food=${bot.food ?? "?"} | listed players=${overview.listed_players} | advertised command roots=${overview.advertised_roots}.`,
          ),
          publicEvidence(payload, redactor) as Record<string, unknown>,
        );
      }

      case "update_project": {
        requireConnectedBot(host);
        host.project.update(
          redactor.scrub(String(args.note ?? "")),
          typeof args.reviewed === "string" ? args.reviewed : undefined,
        );
        return okToolResult(
          command.call_id,
          "Recorded for this world.",
          publicEvidence(host.project.summary(), redactor) as Record<string, unknown>,
        );
      }

      case "command": {
        requireConnectedBot(host);
        const line = String(args.command ?? "").trim();
        if (
          !/^\/[^/\s][^\r\n]{0,198}$/.test(line) ||
          redactor.scrub(line) !== line ||
          SENSITIVE_COMMAND_PATTERN.test(line)
        ) {
          throw new Error("Provide one non-sensitive server command.");
        }
        const interrupted = await checkActionDialogueGate(command, `Command '${line}'`, host);
        if (interrupted) return interrupted;
        const replies = await host.sendCommandAndCapture(line, 650);
        return okToolResult(
          command.call_id,
          "Sent the command. Check the server response and resulting state.",
          { replies: replies.map((r) => redactor.scrub(r)) },
        );
      }

      case "chat": {
        const bot = requireConnectedBot(host);
        const rawMessage = String(args["message"] ?? "").trim();
        if (!rawMessage) {
          return errorToolResult(command.call_id, "chat requires a non-empty message.");
        }
        const safeMessage = redactor.scrub(rawMessage).slice(0, 200);
        if (safeMessage.startsWith("/") || /[\r\n]/.test(safeMessage)) {
          throw new Error("Use plain single-line chat. Server commands need a separate request.");
        }
        const dialogue = host.getObservationStore().dialogue;
        const rawWhisperTo =
          typeof args["whisper_to"] === "string" ? args["whisper_to"].trim() : "";

        if (rawWhisperTo) {
          if (!VALID_WHISPER_TARGET_PATTERN.test(rawWhisperTo)) {
            return errorToolResult(
              command.call_id,
              "whisper_to must be a single valid player username (letters, digits, underscores; no spaces).",
            );
          }
          if (bot.username && rawWhisperTo.toLowerCase() === bot.username.toLowerCase()) {
            return errorToolResult(command.call_id, "Cannot send a private whisper to yourself.");
          }
          const online = host.getOnlinePlayers();
          const matchedPlayer = online.find(
            (player) => player.toLowerCase() === rawWhisperTo.toLowerCase(),
          );
          if (online.length > 0 && !matchedPlayer) {
            return errorToolResult(
              command.call_id,
              `Cannot whisper '${rawWhisperTo}': player is not currently online. Online players: ${online.join(", ")}.`,
            );
          }
          const targetPlayer = matchedPlayer ?? rawWhisperTo;
          const advertised = host.getObservationStore().getAvailableCommands().commands;
          const whisperCmd = sendWhisperMessage(bot, targetPlayer, safeMessage, advertised);
          dialogue.markWhisperReplied();
          return okToolResult(
            command.call_id,
            `Sent private whisper to ${targetPlayer}: ${safeMessage}`,
            {
              sent: safeMessage,
              channel: "whisper",
              peer: targetPlayer,
              command: whisperCmd,
              is_command: false,
            },
          );
        }

        const leakGuard = dialogue.checkWhisperLeakGuard();
        const confirmPublic = args["confirm_public"] === true;
        if (leakGuard.blocked && !confirmPublic) {
          const peer = leakGuard.peer ?? "the player";
          return errorToolResult(
            command.call_id,
            `[whisper_privacy_guard] Public chat was NOT sent because the latest unread conversation is a private whisper from '${peer}'. Reply privately with whisper_to='${peer}', or pass confirm_public=true only if you intentionally want to address public chat without revealing private details.`,
          );
        }
        if (leakGuard.blocked && confirmPublic) {
          dialogue.acknowledgePublicAfterWhisper();
        }

        sendChatMessage(bot, safeMessage);
        host.prunePlayerChatCues();
        return okToolResult(command.call_id, `Sent public chat message: ${safeMessage}`, {
          sent: safeMessage,
          channel: "public",
          is_command: false,
        });
      }

      case "query": {
        const bot = requireConnectedBot(host);
        const result = executeWorldQuery(args, { bot, store: host.getObservationStore() });
        const summary = result.ascii
          ? `${redactor.scrub(result.summary)}\n\n${redactor.scrub(result.ascii)}`
          : redactor.scrub(result.summary);
        return okToolResult(command.call_id, summary, result.data);
      }

      case "act": {
        const bot = requireConnectedBot(host);
        const action = String(args["action"] ?? "").trim() as AtomicActionName;
        if (!VALID_ACTION_NAMES.has(action)) {
          return errorToolResult(
            command.call_id,
            `Invalid act action '${action}'. Use one of: ${[...VALID_ACTION_NAMES].join(", ")}.`,
          );
        }

        if (
          args["entity_id"] !== undefined &&
          (typeof args["entity_id"] !== "number" || !Number.isInteger(args["entity_id"]))
        ) {
          return errorToolResult(command.call_id, "'entity_id' must be an integer.");
        }
        if (
          args["yaw"] !== undefined &&
          (typeof args["yaw"] !== "number" || !Number.isFinite(args["yaw"]))
        ) {
          return errorToolResult(command.call_id, "'yaw' must be a finite number (radians).");
        }
        if (
          args["pitch"] !== undefined &&
          (typeof args["pitch"] !== "number" || !Number.isFinite(args["pitch"]))
        ) {
          return errorToolResult(command.call_id, "'pitch' must be a finite number (radians).");
        }

        const actionParams: AtomicActionParams = {
          action,
          target: typeof args["target"] === "string" ? args["target"] : undefined,
          expected_block:
            typeof args["expected_block"] === "string" ? args["expected_block"] : undefined,
          player: typeof args["player"] === "string" ? args["player"] : undefined,
          pos: parseCoordinateArgument(args["pos"]),
          entity_id: typeof args["entity_id"] === "number" ? args["entity_id"] : undefined,
          count: typeof args["count"] === "number" ? Math.round(args["count"]) : undefined,
          mode: typeof args["mode"] === "string" ? args["mode"] : undefined,
          slot:
            typeof args["slot"] === "string" || typeof args["slot"] === "number"
              ? args["slot"]
              : undefined,
          fuel: typeof args["fuel"] === "string" ? args["fuel"] : undefined,
          replant: typeof args["replant"] === "boolean" ? args["replant"] : undefined,
          recursive: typeof args["recursive"] === "boolean" ? args["recursive"] : undefined,
          reclaim_boat: typeof args["reclaim_boat"] === "boolean" ? args["reclaim_boat"] : undefined,
          held_item: typeof args.held_item === "string" ? args.held_item : undefined,
          ingredients: parseIngredientsArgument(args.ingredients),
          properties: parsePropertiesArgument(args.properties),
          yaw: typeof args["yaw"] === "number" ? args["yaw"] : undefined,
          pitch: typeof args["pitch"] === "number" ? args["pitch"] : undefined,
        };

        if (GATED_ACT_ACTIONS.has(action)) {
          const interrupted = await checkActionDialogueGate(command, `Action '${action}'`, host);
          if (interrupted) return interrupted;
        }

        const observed = host.getObservationStore();
        const world = observed.world;
        const health = bot.health;
        let receipt: ReturnType<MinecraftToolHost["project"]["submit"]> | undefined;
        let receiptSettled = false;
        let outcome: Awaited<ReturnType<typeof executeAtomicAction>>;
        // Combat, self-preservation, and mobility actions MUST NOT self-cancel on 1 tick of scratch damage!
        const cancelOnDamage = ![
          "defend",
          "extinguish",
          "consume",
          "equip_gear",
          "recover_corpse",
          "aid_heal",
          "use",
          "move_to",
          "dismount",
          "mount",
          "pearl",
          "glide",
          "portal",
        ].includes(action);
        try {
          outcome = await host.getArbiter().runBrainAction(
            bot,
            `${action}${actionParams.target ? `:${actionParams.target}` : ""}`,
            async (isCancelled, markProgress) =>
              executeAtomicAction(bot, actionParams, {
                worldRecord: observed.worldRecord,
                unreachable: host.getUnreachableBlocks(),
                store: observed,
                markProgress,
                onSubmitted: () => {
                  receipt ??= host.project.submit(bot, actionParams);
                },
                isCancelled,
                onTemporaryBlockPlaced: (tempPos) => {
                  const bp = host.getBlueprints();
                  if (bp.getActive()) {
                    bp.recordScaffoldCell(tempPos);
                    host.project.saveDesign(bp);
                  }
                },
                onCue: (text) => host.pushCue(text),
                onGiftTossed: () => host.notifyGiftTossed(),
              }),
            () =>
              cancelToken.isCancelled ||
              (cancelOnDamage &&
                !(action === "move_to" && bot.inventory?.slots?.[6]?.name === "elytra") &&
                bot.health < health) ||
              (action !== "portal" && observed.world !== world),
          );
        } catch (error) {
          if (receipt && !receiptSettled) {
            receiptSettled = true;
            receipt(
              false,
              redactor.scrub(error instanceof Error ? error.message : String(error)),
            );
          }
          throw error;
        }

        const cleanSummary = redactor.scrub(outcome.summary);
        const confirmed =
          action === "give"
            ? outcome.ok && outcome.deliveryStatus === "confirmed_received"
            : outcome.ok;
        if (receipt && !receiptSettled) {
          receiptSettled = true;
          receipt(confirmed, cleanSummary);
        }
        if (!outcome.ok) {
          return errorToolResult(command.call_id, cleanSummary);
        }
        return okToolResult(command.call_id, cleanSummary, outcome.data);
      }

      case "pin_waypoint": {
        requireConnectedBot(host);
        const name = String(args["name"] ?? "").trim();
        const pos = parseCoordinateArgument(args["pos"]);
        if (!name || !pos) {
          return errorToolResult(
            command.call_id,
            "pin_waypoint requires non-empty 'name' and coordinate object 'pos' ({ x, y, z }).",
          );
        }
        const note = typeof args["note"] === "string" ? redactor.scrub(args["note"].trim()) : undefined;
        const landmark = host
          .getObservationStore()
          .worldRecord.setLandmark(name, new Vec3(pos.x, pos.y, pos.z), "waypoint", note);
        host.project.remember(host.getObservationStore());
        return okToolResult(
          command.call_id,
          `Pinned waypoint '${landmark.name}' at (${landmark.pos.x}, ${landmark.pos.y}, ${landmark.pos.z}).`,
          {
            name: landmark.name,
            pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
          },
        );
      }

      case "design_blueprint": {
        const bot = requireConnectedBot(host);
        const store = host.getObservationStore();
        const origin = parseCoordinateArgument(args.origin);
        if (!origin) {
          throw new Error("Provide 'origin' as an integer coordinate object { x, y, z }.");
        }
        const blobId =
          typeof args.blueprint_blob === "string" && args.blueprint_blob.trim()
            ? args.blueprint_blob.trim()
            : null;
        if (blobId && (args.shapes || args.voxels || args.layers)) {
          throw new Error("Use either one attachment or inline geometry (shapes, layers, voxels).");
        }
        let geometry: Record<string, unknown> = args;
        if (blobId) {
          const decoded = readToolBlobJson<unknown>(command, blobId);
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            throw new Error("The blueprint attachment must be a JSON object.");
          }
          geometry = decoded as Record<string, unknown>;
          const allowedBlobKeys = new Set(["shapes", "layers", "voxels", "mode", "material"]);
          if (Object.keys(geometry).some((key) => !allowedBlobKeys.has(key))) {
            throw new Error(
              "The attachment may contain only shapes, layers, voxels, mode, and material.",
            );
          }
        }
        const builder = host.getBlueprints();
        const plan = builder.registerBlueprint(bot, {
          name: args.name,
          originX: origin.x,
          originY: origin.y,
          originZ: origin.z,
          mode: geometry.mode ?? args.mode,
          material: geometry.material ?? args.material,
          shapes: geometry.shapes,
          layers: geometry.layers,
          voxels: geometry.voxels,
          editRevision: args.edit_revision,
        } as Parameters<BlueprintBuilder["registerBlueprint"]>[1]);
        host.project.saveDesign(builder);
        const progress = builder.evaluateProgress(bot, store)!;
        const lint = builder.lintActive(bot, store)!;
        const previewInput = {
          name: plan.name,
          revision: plan.revision,
          mode: plan.mode,
          voxels: plan.voxels,
        };
        const asciiPreview = renderBlueprintAsciiSummary(previewInput);
        const {
          footprint: _omitFootprint,
          solidFootprint: _omitSolidFootprint,
          ...progressRest
        } = progress;

        const [dimW, dimH, dimD] = lint.metrics.bounds.size;
        const lintSummary =
          lint.errors.length > 0
            ? `LINT ERRORS (${lint.errors.length}): ${lint.errors.join(" | ")}`
            : lint.warnings.length > 0
              ? `Lint warnings (${lint.warnings.length}): ${lint.warnings.join(" | ")}`
              : "Lint clean (0 errors, 0 warnings).";
        const shortageEntries = Object.entries(lint.materials.raw_shortage);
        const materialsSummary =
          shortageEntries.length === 0
            ? "All required materials covered by carried inventory, known chests, or craftables."
            : `Raw shortage: ${shortageEntries.map(([k, v]) => `${k}×${v}`).join(", ")}`;
        const summaryLines = [
          `Saved ${plan.name}, revision ${plan.revision}. ${progress.total} cells (${plan.mode}, ${dimW}W×${dimH}H×${dimD}D). No blocks changed yet.`,
          lintSummary,
          materialsSummary,
          `To execute, call set_directive with params={ build_revision: ${plan.revision}, until: { built: true } } (omit allowed unless restricting actions; temporary scaffolding, chest restock, and multi-sector travel run automatically).`,
          "",
          asciiPreview,
        ];

        const parts: BodyToolPart[] = [textPart(redactor.scrub(summaryLines.join("\n")))];
        if (args.preview !== false) {
          const preview = renderBlueprintPreviewPng(previewInput);
          parts.push(
            mediaPart({
              frame_id: `blueprint_rev_${plan.revision}_${Date.now()}`,
              stream_id: "blueprint_preview",
              mime: "image/png",
              width: preview.width,
              height: preview.height,
              data_base64: preview.png.toString("base64"),
            }),
          );
        }
        parts.push(
          jsonPart({
            ...progressRest,
            cells: progress.cells.slice(0, 12),
            lint,
          }),
        );
        return { call_id: command.call_id, parts, is_error: false };
      }

      case "materials": {
        const bot = requireConnectedBot(host);
        const store = host.getObservationStore();
        const plan = args.goals ? null : host.getBlueprints().evaluateProgress(bot, store);
        const goals = (args.goals ?? plan?.missing) as Record<string, number>;
        if (!goals) throw new Error("Supply item goals or save a design first.");
        const inventory = readInventory(bot, store.inventory, store.getServerItemRegistries()).totals;
        const serverRecipes = store.serverRecipes.list();
        const smelting = getReverseSmeltingMap(bot, serverRecipes);
        const tableId = getMinecraftRegistry(bot)?.blocksByName?.["crafting_table"]?.id;
        const hasNearbyCraftingTable = Boolean(
          tableId !== undefined && bot.findBlock({ matching: tableId, maxDistance: 8 }),
        );
        const { results } = searchAllRecipes(bot, serverRecipes, {
          inventoryCounts: inventory,
          detail: true,
          limit: Number.MAX_SAFE_INTEGER,
          hasNearbyCraftingTable,
          serverRecipesVersion: store.serverRecipes.version,
          itemTags: store.getItemTags(getMinecraftRegistry(bot)),
        });
        const estimate = estimateMaterials(
          goals,
          inventory,
          (args.reserve ?? {}) as Record<string, number>,
          results,
          smelting,
          args.sources as string[] | undefined,
        );
        return okToolResult(
          command.call_id,
          "One estimated route. Unknown cells, access structures, station construction and fuel are not included in raw shortages.",
          { ...estimate, unknown: plan?.unknown, revision: plan?.revision },
        );
      }

      case "inspect_blueprint": {
        const bot = requireConnectedBot(host);
        const store = host.getObservationStore();
        const builder = host.getBlueprints();
        const plan = builder.getActive();
        if (!plan) throw new Error("No design is active.");
        const offset = Math.max(0, Number(args.offset ?? 0));
        const limit = Math.min(128, Math.max(1, Number(args.limit ?? 32)));
        const progress = builder.evaluateProgress(bot, store, {
          offset,
          limit,
        })!;
        const lint = builder.lintActive(bot, store)!;
        const {
          footprint: _omitFootprint,
          solidFootprint: _omitSolidFootprint,
          ...progressRest
        } = progress;
        const summaryText = `${progress.placed}/${progress.total} match. ${progress.unknown} unknown. ${progress.scaffoldCount} temporary scaffold(s) active.`;
        const parts: BodyToolPart[] = [textPart(summaryText)];
        if (args.include_preview === true) {
          const preview = renderBlueprintPreviewPng({
            name: plan.name,
            revision: plan.revision,
            mode: plan.mode,
            voxels: plan.voxels,
          });
          parts.push(
            mediaPart({
              frame_id: `blueprint_inspect_rev_${plan.revision}_${Date.now()}`,
              stream_id: "blueprint_preview",
              mime: "image/png",
              width: preview.width,
              height: preview.height,
              data_base64: preview.png.toString("base64"),
            }),
          );
        }
        parts.push(
          jsonPart({
            ...progressRest,
            lint,
            offset,
            expected: plan.voxels.slice(offset, offset + limit),
            next_offset: offset + limit < progress.total ? offset + limit : null,
          }),
        );
        return { call_id: command.call_id, parts, is_error: false };
      }

      default:
        return errorToolResult(
          command.call_id,
          `Unknown Minecraft domain tool '${command.tool_name}'.`,
        );
    }
  } catch (error) {
    const message = redactor.scrub(error instanceof Error ? error.message : String(error));
    return errorToolResult(command.call_id, message);
  }
}
