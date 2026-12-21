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
  type ToolCancelToken,
} from "@omachine/body-sdk";

import { publicEvidence } from "../../observation/decode/evidence.js";
import { watchDialogue } from "./dialogue.js";
import { handleVisualQuery } from "./tool_vision.js";
import { parseNumericInventorySlot } from "../../observation/read/carried_item.js";
import { sendChatMessage, sendWhisperMessage } from "../../action/skills/social/chat.js";
import { ActionAttempt, rejectAction } from "../../action/evidence.js";
import { writesResources } from "../../action/resources.js";
import { selectActionTarget } from "../../action/target.js";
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

const DIALOGUE_YIELDABLE_SYNC_ACTIONS = new Set<AtomicActionName>(["farm", "move_to"]);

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
        return await handleCommunicationTool(command, args, host, cancelToken);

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
  cancelToken: ToolCancelToken,
): Promise<ToolResponse> {
  const redactor = host.getRedactor();
  const bot = requireConnectedBot(host);
  const checkSender = () => {
    if (cancelToken.isCancelled || host.getBot() !== bot || !bot.entity) {
      throw new Error("Cancelled before sending.");
    }
  };

  if (command.tool_name === "command") {
    const line = String(args.command ?? "").trim();
    if (
      !/^\/[^/\s][^\r\n]{0,198}$/.test(line) ||
      redactor.scrub(line) !== line ||
      SENSITIVE_COMMAND_PATTERN.test(line)
    ) {
      throw new Error("Provide one non-sensitive server command.");
    }
    const gate = watchDialogue(host, command);
    if (gate.changed()) return { result: await gate.blocked("Command") };
    const rawWait =
      typeof args.wait_ms === "number" && Number.isFinite(args.wait_ms) ? Math.round(args.wait_ms) : 650;
    const waitMs = Math.max(150, Math.min(5_000, rawWait));
    const readChanges = watchVisibleChanges(host.getObservationStore());
    let replies: string[];
    let interrupted = false;
    try {
      replies = await host.sendCommandAndCapture(line, waitMs, () => {
        checkSender();
        interrupted = gate.changed();
        if (interrupted) throw new Error("New dialogue before dispatch.");
      });
    } catch (error) {
      if (interrupted) return { result: await gate.blocked("Command") };
      throw error;
    }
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
    const result = executeWorldQuery(args, {
      bot,
      store: host.getObservationStore(),
      recentHandoffs: host.project.recentHandoffs(),
    });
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
    const sequence = dialogue.latestWhisperSeq;
    const whisperCmd = await sendWhisperMessage(bot, targetPlayer, safeMessage, advertised, checkSender);
    dialogue.acknowledgeWhisper(sequence, targetPlayer);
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
  await sendChatMessage(bot, safeMessage, () => {
    checkSender();
    const current = dialogue.checkWhisperLeakGuard();
    if (current.blocked && (!confirmPublic || current.whisperSeq !== leakGuard.whisperSeq)) {
      throw new Error(
        "[whisper_privacy_guard] Public chat held. Check the new whisper before replying.",
      );
    }
  });
  if (confirmPublic) dialogue.acknowledgeWhisper(leakGuard.whisperSeq);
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

  if (action === "equip" && args.target !== undefined && (typeof args.target !== "string" || !args.target.trim()))
    return errorToolResult(command.call_id, "Use an item ID or display name for target, or omit it when selecting a slot.");
  if (args.source_slot !== undefined && typeof args.source_slot !== "number")
    return errorToolResult(command.call_id, "Use an integer source_slot from 9 through 45.");
  if (action === "equip" && args.slot !== undefined && typeof args.slot !== "string" && typeof args.slot !== "number")
    return errorToolResult(command.call_id, "Choose a named equipment slot or a carried slot number.");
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
    source_slot: args.source_slot,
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

  const rejected =
    rejectAction(bot, actionParams, host.allowAttacks) ?? host.project.duplicateReason?.(actionParams);
  if (rejected) return errorToolResult(command.call_id, rejected, { effect: "not_submitted" });
  const gated = DIALOGUE_GATED_ACTION_SET.has(action);
  const gate = watchDialogue(host, command, gated);
  const label = `Action '${action}'`;
  if (gated && gate.changed()) return gate.blocked(label);

  const observed = host.getObservationStore();
  const readChanges = watchVisibleChanges(observed);
  const world = observed.world;
  const health = bot.health;
  const selection = selectActionTarget(bot, actionParams, observed);
  if (selection?.kind === "equipment" && selection.reason)
    return errorToolResult(command.call_id, selection.reason, { effect: "not_submitted" });
  const shouldYieldForDialogue = DIALOGUE_YIELDABLE_SYNC_ACTIONS.has(action) ? gate.changed : undefined;
  const attempt = new ActionAttempt(
    actionParams,
    (operation, id) => host.project.submit(bot, operation, undefined, id),
    (text) => redactor.scrub(text),
  );
  const needsReview = () => attempt.attemptId &&
    host.project.pendingEffects().some((entry) => entry.attemptId === attempt.attemptId);
  let resultOfAction: Awaited<ReturnType<ActionAttempt["run"]>>;
  const cancelOnDamage = CANCEL_ON_DAMAGE_ACTION_SET.has(action);
  const partner = cancelOnDamage ? host.getProtectedPartner?.() : undefined;
  const injuryAtStart = partner
    ? observed.combat.recentInjury(partner)
    : undefined;
  const survivesTransition = SURVIVES_WORLD_TRANSITION_SET.has(action);

  try {
    resultOfAction = await host.getArbiter().runBrainAction(
      bot,
      `${action}${actionParams.target ? `:${actionParams.target}` : ""}`,
      (isCancelled, markProgress, signal) =>
        attempt.run(() =>
          withReviewedImpact(
            bot,
            action === "mine" ? actionParams.properties?.reviewed_impact : undefined,
            actionParams.pos,
            () =>
              executeAtomicAction(bot, actionParams, {
                selection,
                allowAttacks: host.allowAttacks,
                worldRecord: observed.worldRecord,
                unreachable: host.getUnreachableBlocks(),
                store: observed,
                blueprintMissing:
                  action === "chest" && actionParams.mode === "restock" && !actionParams.items
                    ? host.getBlueprints().evaluateProgress(bot, observed)?.missing
                    : undefined,
                markProgress,
                attemptId: attempt.id,
                onSubmitted: (resolved, readProgress) =>
                  attempt.submit(() => isCancelled() || (gated && gate.changed()), resolved, readProgress),
                isCancelled,
                shouldYieldForDialogue,
                onCue: (text) => host.pushCue(text),
                onGiftTossed: () => host.notifyGiftTossed(),
              }),
          ),
          // A transfer can finish its own verification during cooperative cleanup.
          writesResources(actionParams) ? undefined : signal,
        ),
      () => {
        if (cancelToken.isCancelled) {
          const reason = cancelToken.reason?.trim() || "stopped by caller or timeout";
          return `Action interrupted before completion (${reason}).`;
        }
        if (gated && !shouldYieldForDialogue && gate.changed()) return "New player dialogue.";
        if (
          cancelOnDamage &&
          !(action === "move_to" && bot.inventory?.slots?.[6]?.name === "elytra") &&
          bot.health < health
        ) {
          const hpBefore = Number(health.toFixed(1));
          const hpAfter = Number((bot.health ?? 0).toFixed(1));
          return `Action interrupted because you took damage (HP ${hpBefore} -> ${hpAfter}); check nearby threats before retrying.`;
        }
        if (partner && host.getProtectedPartner?.() === partner) {
          const injury = observed.combat.recentInjury(partner);
          if (injury && injury !== injuryAtStart && Date.now() - injury.atMs < 5000)
            return `Interrupted. ${partner} took damage. Recheck their position and what changed before continuing.`;
        }
        if (!survivesTransition && observed.world !== world) {
          return "Action interrupted by a world or dimension transition; inspect the new surroundings before retrying.";
        }
        return null;
      },
    );
  } catch (error) {
    attempt.interrupt();
    const id = attempt.attemptId;
    const changed = (gated || shouldYieldForDialogue) && gate.changed();
    if (changed && !attempt.submitted) return gate.blocked(label);
    const message = redactor.scrub(error instanceof Error ? error.message : String(error));
    const observed = attempt.observation;
    if (observed && observed.effect !== "unknown" && observed.effect !== "not_submitted") {
      resultOfAction = {
        effect: observed.effect,
        outcome: { ...observed.outcome, ok: false, summary: message + " " + observed.outcome.summary },
      };
    } else {
      const result = errorToolResult(
        command.call_id,
        needsReview()
          ? `Attempt ${id} is unresolved. ${message} Check server_status and the world. Record evidence with update_project(note=..., reviewed="${id}") before retrying.`
          : message,
        { effect: attempt.submitted ? "unknown" : "not_submitted", ...(id ? { attempt_id: id } : {}) },
      );
      return changed ? gate.withUpdate(result) : result;
    }
  }
  const { outcome, effect } = resultOfAction;
  let cleanSummary = redactor.scrub(outcome.summary);
  // Direct actions often arrive a decision later than autonomous defense.
  // Report what this call did separately from hits observed across actions.
  const exchange =
    selection?.kind === "attack" && selection.reviewRef && observed.world === world
      ? observed.combat
          .recentCombat(Date.now())
          .find(
            (hit) =>
              hit.target_ref === selection.reviewRef &&
              (!actionParams.target || actionParams.target === hit.target),
          )
      : undefined;
  if (exchange) {
    const target = redactor.scrub(exchange.target);
    const death = exchange.death_observed_at_ms ? " (death observed)" : "";
    cleanSummary +=
      ` Across recent actions (${exchange.count_scope}), the server recorded ` +
      `${exchange.hits_by_you} hit(s) by you on ${target} #${exchange.entity_id}${death}.`;
  }

  if (needsReview()) {
    cleanSummary += ` Check attempt ${attempt.attemptId} before repeating (${effect}).`;
  }
  const feedback = visibleFeedback(readChanges);
  cleanSummary += feedback.note;
  const evidence = {
    ...(publicEvidence(outcome.data, redactor) as Record<string, unknown> | undefined),
    effect,
    ...(exchange && { recent_combat: publicEvidence([exchange], redactor) }),
    ...feedback.data,
    ...(attempt.attemptId ? { attempt_id: attempt.attemptId } : {}),
  };
  const result = (outcome.ok ? okToolResult : errorToolResult)(command.call_id, cleanSummary, evidence);
  return (gated || shouldYieldForDialogue) && gate.changed() ? gate.withUpdate(result) : result;
}
