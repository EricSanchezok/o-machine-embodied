/**
 * Policy — System-2 Brain (`policy/brain/tools.ts`) — Domain tool dispatcher (`body.invoke_tool`)
 * for `@omachine/body-minecraft`.
 *
 * Responsibility: Route Brain tools across four focused handlers (`handleConnectionTool`,
 * `handleCommunicationTool`, `handleAtomicActTool`, `handleBlueprintTool`) deriving all action
 * validation, dialogue gating, damage-cancellation, and respawn policies from `ATOMIC_ACTION_SPEC`.
 * Non-responsibility: Does NOT import `connection/`, `interface/`, `policy/reflex`, or
 * `policy/cerebellum`.
 */
import { withReviewedImpact } from "../../action/removal.js";

import {
  type BodyInvokeToolCommand,
  type BodySessionHandle,
  type BodyToolPart,
  type BodyToolResult,
  type ToolResponse,
  jsonPart,
  mediaPart,
  textPart,
  type ToolCancelToken,
} from "@omachine/body-sdk";

import { handleVisualQuery } from "./tool_vision.js";
import { parseNumericInventorySlot } from "../../action/skills/logistics/inventory_ops.js";
import { sendChatMessage, sendWhisperMessage } from "../../action/skills/social/chat.js";
import { actionEffect, rejectAction } from "../../action/evidence.js";
import { executeAtomicAction } from "../../action/space.js";
import { watchVisibleChanges } from "../../observation/read/changes.js";
import { executeWorldQuery } from "../../observation/read/query.js";
import {
  CANCEL_ON_DAMAGE_ACTION_SET,
  DIALOGUE_GATED_ACTION_SET,
  SURVIVES_WORLD_TRANSITION_SET,
  VALID_ATOMIC_ACTION_SET,
  type AtomicActionName,
  type AtomicActionParams,
} from "../../shared/actions.js";
import { handleBlueprintTool } from "./tool_blueprint.js";
import { handleConnectionTool } from "./tool_connection.js";
import {
  errorToolResult,
  okToolResult,
  parseCoordinateArgument,
  parseIngredientsArgument,
  parsePropertiesArgument,
  requireConnectedBot,
  type MinecraftToolHost,
} from "./tool_helpers.js";

export type { JoinServerParams, MinecraftToolHost } from "./tool_helpers.js";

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

const DIALOGUE_YIELDABLE_SYNC_ACTIONS = new Set<AtomicActionName>(["farm", "move_to"]);

function formatNewDialogueNotice(
  host: MinecraftToolHost,
  sinceWatermark: number,
): { detail: string; privacyReminder: string; latestRelevantSeq: number } {
  const dialogue = host.getObservationStore().dialogue;
  const redactor = host.getRedactor();
  const newer = dialogue.relevantSince(sinceWatermark);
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
  return { detail, privacyReminder, latestRelevantSeq: dialogue.latestRelevantSeq };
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
  const { detail, privacyReminder, latestRelevantSeq } = formatNewDialogueNotice(
    host,
    command.dialogue_watermark,
  );

  return {
    call_id: command.call_id,
    is_error: true,
    dialogue_watermark: latestRelevantSeq,
    parts: [
      textPart(
        `[dialogue_interrupted] ${actionLabel} was NOT executed because newer relevant dialogue arrived after you began this step:${detail}Review the new message above before deciding whether to revise, cancel, or retry.${privacyReminder}`,
      ),
    ],
  };
}

export async function dispatchMinecraftTool(
  command: BodyInvokeToolCommand,
  host: MinecraftToolHost,
  session: BodySessionHandle,
  cancelToken: ToolCancelToken,
): Promise<ToolResponse> {
  const args = command.args ?? {};
  const redactor = host.getRedactor();

  const reportProgress = async (message: string) => {
    await session.emitToolProgress(command.call_id, redactor.scrub(message));
  };

  try {
    if (cancelToken.isCancelled) {
      return {
        result: errorToolResult(command.call_id, `cancelled: ${cancelToken.reason ?? "aborted"}`),
      };
    }

    switch (command.tool_name) {
      case "join_server":
      case "leave_server":
      case "server_status":
      case "update_project":
      case "pin_waypoint":
        return { result: await handleConnectionTool(command, args, host, reportProgress) };

      case "command":
      case "chat":
      case "query":
        if (command.tool_name === "query" && args.kind === "vision") {
          return await handleVisualQuery(command, host, cancelToken);
        }
        return await handleCommunicationTool(command, args, host);

      case "act":
        return { result: await handleAtomicActTool(command, args, host, cancelToken) };

      case "design_blueprint":
      case "materials":
      case "inspect_blueprint":
        return await handleBlueprintTool(command, args, host);

      default:
        return {
          result: errorToolResult(
            command.call_id,
            `Unknown Minecraft domain tool '${command.tool_name}'.`,
          ),
        };
    }
  } catch (error) {
    const message = redactor.scrub(error instanceof Error ? error.message : String(error));
    return { result: errorToolResult(command.call_id, message) };
  }
}

function visibleFeedback(readChanges: ReturnType<typeof watchVisibleChanges>) {
  const observations = readChanges();
  if (!observations.length) return { note: "", data: {} };
  const reads = observations.map(({ read }) =>
    `query(kind="changes", query="${read.query}", since_revision=${read.since_revision}, limit=1)`,
  );
  return {
    note: " Observed during this request, possibly unrelated. Read privately with " + reads.join(" or ") + ".",
    data: { observed_changes: observations },
  };
}

async function handleCommunicationTool(
  command: BodyInvokeToolCommand,
  args: Record<string, unknown>,
  host: MinecraftToolHost,
): Promise<ToolResponse> {
  const redactor = host.getRedactor();

  if (command.tool_name === "command") {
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
    if (interrupted) return { result: interrupted };
    const rawWait = typeof args.wait_ms === "number" && Number.isFinite(args.wait_ms)
      ? Math.round(args.wait_ms)
      : 650;
    const waitMs = Math.max(150, Math.min(5_000, rawWait));
    const readChanges = watchVisibleChanges(host.getObservationStore());
    const replies = await host.sendCommandAndCapture(line, waitMs);
    const feedback = visibleFeedback(readChanges);
    return {
      result: okToolResult(
        command.call_id,
        "Sent the command. Check the server response and resulting state." + feedback.note,
        { replies: replies.map((r) => redactor.scrub(r)), ...feedback.data },
      ),
    };
  }

  if (command.tool_name === "query") {
    const bot = requireConnectedBot(host);
    const result = executeWorldQuery(args, { bot, store: host.getObservationStore() });
    const attachments = result.attachments;
    const mediaParts: BodyToolPart[] = (attachments ?? []).map((att) =>
      mediaPart({
        frame_id: att.frameId,
        stream_id: att.streamId,
        mime: att.mime,
        ...(att.width !== undefined ? { width: att.width } : {}),
        ...(att.height !== undefined ? { height: att.height } : {}),
      }),
    );
    if (result.rawJsonOnly) {
      return {
        result: {
          call_id: command.call_id,
          parts: [jsonPart(result.data), ...mediaParts],
          is_error: false,
        },
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
    }
    const summary = result.ascii
      ? `${redactor.scrub(result.summary)}\n\n${redactor.scrub(result.ascii)}`
      : redactor.scrub(result.summary);
    const base = okToolResult(command.call_id, summary, result.data);
    return {
      result: { ...base, parts: [...(base.parts ?? []), ...mediaParts] },
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };
  }

  const bot = requireConnectedBot(host);
  const rawMessage = String(args["message"] ?? "").trim();
  if (!rawMessage) {
    return { result: errorToolResult(command.call_id, "chat requires a non-empty message.") };
  }
  const safeMessage = redactor.scrub(rawMessage).slice(0, 200);
  if (safeMessage.startsWith("/") || /[\r\n]/.test(safeMessage)) {
    throw new Error("Use plain single-line chat. Server commands need a separate request.");
  }
  const dialogue = host.getObservationStore().dialogue;
  const rawWhisperTo = typeof args["whisper_to"] === "string" ? args["whisper_to"].trim() : "";

  if (rawWhisperTo) {
    if (!VALID_WHISPER_TARGET_PATTERN.test(rawWhisperTo)) {
      return {
        result: errorToolResult(
          command.call_id,
          "whisper_to must be a single valid player username (letters, digits, underscores; no spaces).",
        ),
      };
    }
    if (bot.username && rawWhisperTo.toLowerCase() === bot.username.toLowerCase()) {
      return {
        result: errorToolResult(command.call_id, "Cannot send a private whisper to yourself."),
      };
    }
    const online = host.getOnlinePlayers();
    const matchedPlayer = online.find(
      (player) => player.toLowerCase() === rawWhisperTo.toLowerCase(),
    );
    if (online.length > 0 && !matchedPlayer) {
      return {
        result: errorToolResult(
          command.call_id,
          `Cannot whisper '${rawWhisperTo}': player is not currently online. Online players: ${online.join(", ")}.`,
        ),
      };
    }
    const targetPlayer = matchedPlayer ?? rawWhisperTo;
    const advertised = host.getObservationStore().getAvailableCommands().commands;
    const whisperCmd = sendWhisperMessage(bot, targetPlayer, safeMessage, advertised);
    dialogue.markWhisperReplied();
    return {
      result: okToolResult(command.call_id, `Sent private whisper to ${targetPlayer}: ${safeMessage}`, {
        sent: safeMessage,
        channel: "whisper",
        peer: targetPlayer,
        command: whisperCmd,
        is_command: false,
      }),
    };
  }

  const leakGuard = dialogue.checkWhisperLeakGuard();
  const confirmPublic = args["confirm_public"] === true;
  if (leakGuard.blocked && !confirmPublic) {
    const peer = leakGuard.peer ?? "the player";
    return {
      result: errorToolResult(
        command.call_id,
        `[whisper_privacy_guard] Public chat was NOT sent because the latest unread conversation is a private whisper from '${peer}'. Reply privately with whisper_to='${peer}', or pass confirm_public=true only if you intentionally want to address public chat without revealing private details.`,
      ),
    };
  }
  if (leakGuard.blocked && confirmPublic) {
    dialogue.acknowledgePublicAfterWhisper();
  }

  sendChatMessage(bot, safeMessage);
  host.prunePlayerChatCues();
  return {
    result: okToolResult(command.call_id, `Sent public chat message: ${safeMessage}`, {
      sent: safeMessage,
      channel: "public",
      is_command: false,
    }),
  };
}

async function handleAtomicActTool(
  command: BodyInvokeToolCommand,
  args: Record<string, unknown>,
  host: MinecraftToolHost,
  cancelToken: ToolCancelToken,
): Promise<BodyToolResult> {
  const redactor = host.getRedactor();
  const bot = requireConnectedBot(host);
  const action = String(args["action"] ?? "").trim() as AtomicActionName;
  if (!VALID_ATOMIC_ACTION_SET.has(action)) {
    return errorToolResult(
      command.call_id,
      `Invalid act action '${action}'. Use one of: ${[...VALID_ATOMIC_ACTION_SET].join(", ")}.`,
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

  if (args.count !== undefined && typeof args.count !== "number") {
    return errorToolResult(command.call_id, "Use a positive integer for count.");
  }
  if (action === "station" || action === "smelt") {
    const known = new Set([
      "action",
      "target",
      "count",
      "pos",
      "mode",
      "slot",
      "held_item",
      "fuel",
      "items",
      "ingredients",
      "properties",
      "pages",
    ]);
    if (Object.keys(args).some((key) => !known.has(key)))
      return errorToolResult(
        command.call_id,
        "Unknown station or furnace argument. Set target and mode. Put station options inside properties.",
      );
  }
  const actionParams: AtomicActionParams = {
    action,
    target: typeof args["target"] === "string" ? args["target"] : undefined,
    expected_block:
      typeof args["expected_block"] === "string" ? args["expected_block"] : undefined,
    player: typeof args["player"] === "string" ? args["player"] : undefined,
    pos: parseCoordinateArgument(args["pos"]),
    entity_id: typeof args["entity_id"] === "number" ? args["entity_id"] : undefined,
    count: typeof args["count"] === "number" ? args["count"] : undefined,
    mode: typeof args["mode"] === "string" ? args["mode"] : undefined,
    slot:
      typeof args["slot"] === "string" || typeof args["slot"] === "number"
        ? (parseNumericInventorySlot(args["slot"]) ?? args["slot"])
        : undefined,
    fuel: typeof args["fuel"] === "string" ? args["fuel"] : undefined,
    replant: typeof args["replant"] === "boolean" ? args["replant"] : undefined,
    recursive: typeof args["recursive"] === "boolean" ? args["recursive"] : undefined,
    reclaim_boat: typeof args["reclaim_boat"] === "boolean" ? args["reclaim_boat"] : undefined,
    sneak: typeof args["sneak"] === "boolean" ? args["sneak"] : undefined,
    held_item: typeof args.held_item === "string" ? args.held_item : undefined,
    ingredients: parseIngredientsArgument(args.ingredients),
    items: parseIngredientsArgument(args.items),
    sign_text: Array.isArray(args.sign_text)
      ? args.sign_text.filter((line): line is string => typeof line === "string").slice(0, 4)
      : undefined,
    pages: Array.isArray(args.pages)
      ? args.pages.filter((page): page is string => typeof page === "string").slice(0, 100)
      : undefined,
    properties: parsePropertiesArgument(args.properties),
    yaw: typeof args["yaw"] === "number" ? args["yaw"] : undefined,
    pitch: typeof args["pitch"] === "number" ? args["pitch"] : undefined,
  };

  const rejected = rejectAction(bot, actionParams) ?? host.project.duplicateReason?.(actionParams);
  if (rejected) return errorToolResult(command.call_id, rejected, { effect: "not_submitted" });
  if (DIALOGUE_GATED_ACTION_SET.has(action)) {
    const interrupted = await checkActionDialogueGate(command, `Action '${action}'`, host);
    if (interrupted) return interrupted;
  }

  const observed = host.getObservationStore();
  const readChanges = watchVisibleChanges(observed);
  const world = observed.world;
  const health = bot.health;
  const startDialogueSeq = observed.dialogue.latestRelevantSeq;
  const shouldYieldForDialogue = DIALOGUE_YIELDABLE_SYNC_ACTIONS.has(action)
    ? () => observed.dialogue.latestRelevantSeq > startDialogueSeq
    : undefined;
  let receipt: ReturnType<MinecraftToolHost["project"]["submit"]> | undefined;
  let receiptSettled = false;
  let outcome: Awaited<ReturnType<typeof executeAtomicAction>>;
  const cancelOnDamage = CANCEL_ON_DAMAGE_ACTION_SET.has(action);
  const survivesTransition = SURVIVES_WORLD_TRANSITION_SET.has(action);

  try {
    outcome = await host.getArbiter().runBrainAction(
      bot,
      `${action}${actionParams.target ? `:${actionParams.target}` : ""}`,
      async (isCancelled, markProgress) =>
        withReviewedImpact(
          bot,
          action === "mine" ? actionParams.properties?.reviewed_impact : undefined,
          actionParams.pos,
          () =>
            executeAtomicAction(bot, actionParams, {
              worldRecord: observed.worldRecord,
              unreachable: host.getUnreachableBlocks(),
              store: observed,
              blueprintMissing:
                action === "chest" && actionParams.mode === "restock" && !actionParams.items
                  ? host.getBlueprints().evaluateProgress(bot, observed)?.missing
                  : undefined,
              markProgress,
              onSubmitted: () => {
                receipt ??= host.project.submit(bot, actionParams);
              },
              isCancelled,
              shouldYieldForDialogue,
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
        ),
      () => {
        if (cancelToken.isCancelled) {
          const reason = cancelToken.reason?.trim() || "stopped by caller or timeout";
          return `Action interrupted before completion (${reason}).`;
        }
        if (
          cancelOnDamage &&
          !(action === "move_to" && bot.inventory?.slots?.[6]?.name === "elytra") &&
          bot.health < health
        ) {
          const hpBefore = Number(health.toFixed(1));
          const hpAfter = Number((bot.health ?? 0).toFixed(1));
          return `Action interrupted because you took damage (HP ${hpBefore} -> ${hpAfter}); check nearby threats before retrying.`;
        }
        if (!survivesTransition && observed.world !== world) {
          return "Action interrupted by a world or dimension transition; inspect the new surroundings before retrying.";
        }
        return null;
      },
    );
  } catch (error) {
    if (receipt && !receiptSettled) {
      receiptSettled = true;
      const message = redactor.scrub(error instanceof Error ? error.message : String(error));
      receipt(false, message, "unknown");
      if (receipt.attemptId) {
        return errorToolResult(
          command.call_id,
          `Attempt ${receipt.attemptId} is unresolved. ${message} Verify the effect in the current world and server_status. Record verified evidence with update_project(note=..., reviewed="${receipt.attemptId}") before retrying.`,
          { effect: "unknown", attempt_id: receipt.attemptId },
        );
      }
    }
    throw error;
  }

  let cleanSummary = redactor.scrub(outcome.summary);
  let yieldWatermark: number | undefined;
  if (outcome.data?.yielded_for_dialogue === true) {
    await host.flushPendingDialogue().catch(() => {});
    const { detail, privacyReminder, latestRelevantSeq } = formatNewDialogueNotice(
      host,
      startDialogueSeq,
    );
    yieldWatermark = latestRelevantSeq;
    cleanSummary = `${cleanSummary}\nNew player dialogue arrived:${detail}Reply promptly before deciding whether to continue or hand off ongoing work via set_directive.${privacyReminder}`;
  }
  const effect = actionEffect(actionParams, outcome, !!receipt);
  if (receipt && !receiptSettled) {
    receiptSettled = true;
    receipt(effect === "confirmed", cleanSummary, effect);
  }
  if (receipt?.attemptId && (effect === "partial" || effect === "unknown")) {
    cleanSummary += ` Check attempt ${receipt.attemptId} before repeating (${effect}).`;
  }
  const feedback = visibleFeedback(readChanges);
  cleanSummary += feedback.note;
  const evidence = { effect, ...feedback.data, ...(receipt?.attemptId ? { attempt_id: receipt.attemptId } : {}) };
  if (!outcome.ok) return errorToolResult(command.call_id, cleanSummary, evidence);
  const result = okToolResult(command.call_id, cleanSummary, { ...outcome.data, ...evidence });
  if (yieldWatermark !== undefined) {
    result.dialogue_watermark = yieldWatermark;
  }
  return result;
}
