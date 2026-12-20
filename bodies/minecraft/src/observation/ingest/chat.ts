/**
 * Observation Ingest (`observation/ingest/chat.ts`) — Incoming public chat, private whisper,
 * and server system message ingestion into `ObservationStore`, plus token-isolated slash-command
 * response capture.
 *
 * Responsibility: Scrub, parse, deduplicate, and classify incoming player/system messages;
 * compute social/spatial dialogue relevance once for pre-commit `checkAction` gating; keep
 * private whispers strictly isolated from public `eventLog` and command capture while emitting
 * a text-free social glance stimulus when the whispering player is nearby.
 * Non-responsibility: Does NOT send chat messages (`action/skills/chat.ts`), debounce Brain
 * wakeups, or emit `om-body` `body.event` alerts (`interface/reporting.ts`).
 */

import { type Utterance, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SecretRedactor } from "../../shared/redaction.js";
import {
  isAnyWhisperLine,
  isOutgoingWhisperEcho,
  isSelfWhisperToken,
  parsePluginPublicChat,
  parsePluginWhisper,
} from "../decode/chat.js";
import { classifySystemMessage, type SystemMessageKind } from "../decode/commands.js";
import { stripMinecraftFormatting } from "../decode/text.js";
import { readLookCandidates } from "../read/sight.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";

const AUTHME_SYSTEM_NOISE_PATTERN =
  /please,?\s*(register|login)|\/register|\/login|successfully\s+(registered|logged)|welcome\s+back/i;

const NEARBY_RELEVANCE_RADIUS_M = 24;
const RECENT_SPEAKER_RELEVANCE_MS = 15 * 60_000;
const TURN_CONTEXT_PAIR_WINDOW_MS = 1_500;

export interface ChatIngestCallbacks {
  isAuthHandshakeInProgress?: () => boolean;
  getActivePartner?: () => string | null;
  onPlayerMessage?: (line: Utterance) => void;
  onSystemNotice?: (event: { kind: SystemMessageKind; text: string }) => void;
  onObservedChange?: () => void;
  onSalientStimulus?: (stimulus: SalientStimulus) => void;
}

function computeDialogueRelevance(params: {
  channel: "public" | "whisper";
  speaker: string;
  text: string;
  bot: Bot | null;
  activePartner: string | null;
  recentlyRelevantSpeaker: boolean;
}): boolean {
  if (params.channel === "whisper") return true;
  if (params.recentlyRelevantSpeaker) return true;
  if (
    params.activePartner &&
    params.speaker.toLowerCase() === params.activePartner.trim().toLowerCase()
  ) {
    return true;
  }

  const selfName = params.bot?.username?.trim();
  if (selfName && params.text.toLowerCase().includes(selfName.toLowerCase())) {
    return true;
  }

  const bot = params.bot;
  if (!bot?.entity?.position) return true;

  const otherPlayers = Object.keys(bot.players ?? {}).filter(
    (name) => name.toLowerCase() !== (selfName ?? "").toLowerCase(),
  );
  // On an intimate 2-player session (just the user and the bot), every player line is relevant.
  // On multi-player sessions, active partners, recent conversation speakers (15m window), direct
  // mentions, and nearby players (<=24m) stay relevant while distant strangers never interrupt.
  if (otherPlayers.length <= 1) return true;

  const speakerEntity = bot.players[params.speaker]?.entity;
  if (speakerEntity?.position) {
    return speakerEntity.position.distanceTo(bot.entity.position) <= NEARBY_RELEVANCE_RADIUS_M;
  }
  return false;
}

export class ChatIngest {
  private readonly commandCaptures = new Map<number, (line: string) => void>();
  private nextCaptureId = 1;
  // Mineflayer fans one raw ChatMessage out to message, messagestr and pattern handlers.
  // Separate packets with identical text must each advance the dialogue watermark.
  private readonly deliveredMessages = new WeakSet<object>();
  private lastGenericSystemLine: { text: string; atMs: number } | null = null;

  constructor(
    private readonly store: ObservationStore,
    private readonly redactor: SecretRedactor,
    private readonly callbacks: ChatIngestCallbacks = {},
  ) {}

  /**
   * Registers a token-isolated temporary listener capturing classified server response lines
   * immediately following a slash command. Concurrent captures never clobber one another.
   */
  captureCommandResponse(onLine: (line: string) => void): () => void {
    const captureId = this.nextCaptureId++;
    this.commandCaptures.set(captureId, onLine);
    return () => {
      this.commandCaptures.delete(captureId);
    };
  }

  attach(bot: Bot): () => void {
    // Paper 1.21.4 custom `AsyncChatEvent.renderer(...)` packets (e.g. `om-chat-style`, LPC,
    // CarbonChat) arrive as `player_chat` with `translate === "%s"`, `unsigned` containing the
    // rendered component, and `senderUuid` carrying the exact speaker UUID. Mineflayer's built-in
    // `messagestr` regex only inspects the bare `plainMessage` (`msg.toString()`), so we resolve
    // the speaker directly from `senderUuid` here and suppress any duplicate/mis-parsed `chat`
    // event for that exact `jsonMsg` instance.

    const onMessage = (
      jsonMsg: { translate?: string; unsigned?: { toString?: () => string }; toString?: () => string } | null,
      position?: string,
      senderUuid?: string | null,
    ) => {
      if (position !== "chat" || !jsonMsg || !jsonMsg.unsigned || jsonMsg.translate !== "%s") {
        return;
      }
      if (typeof senderUuid !== "string" || !senderUuid) return;
      const speakerEntry = Object.values(bot.players ?? {}).find((p) => p?.uuid === senderUuid);
      const speaker = speakerEntry?.username?.trim();
      if (!speaker) return;
      if (speaker === bot.username) {
        this.deliveredMessages.add(jsonMsg);
        return;
      }
      const unsignedLine =
        typeof jsonMsg.unsigned.toString === "function"
          ? stripMinecraftFormatting(jsonMsg.unsigned.toString())
          : "";
      if (unsignedLine && isAnyWhisperLine(unsignedLine, bot.username)) {
        this.handleIncomingSystemMessage(bot, unsignedLine, "system", jsonMsg);
        this.deliveredMessages.add(jsonMsg);
        return;
      }
      const plainText =
        typeof jsonMsg.toString === "function" ? stripMinecraftFormatting(jsonMsg.toString()) : "";
      if (!plainText) return;
      this.handleIncomingPlayerChat(bot, speaker, plainText, "chat", jsonMsg);
    };

    const onChat = (
      username: string,
      message: string,
      _translate?: string | null,
      jsonMsg?: { toString?: () => string } | null,
    ) => {
      if (username === bot.username) return;
      // Mineflayer's built-in `LEGACY_VANILLA_CHAT_REGEX` mis-matches EssentialsX/plugin whispers
      // (`[Eric -> me] secret`, `[me -> Eric] reply`) as public `chat` events! Drop them here.
      const rawLine =
        typeof jsonMsg?.toString === "function"
          ? stripMinecraftFormatting(jsonMsg.toString())
          : "";
      if (rawLine && isAnyWhisperLine(rawLine, bot.username)) return;
      if (isSelfWhisperToken(username, bot.username)) return;
      // Mineflayer's legacy `[Prefix] message` chat regex also matches plugin system broadcasts
      // such as `[MineChess] You can't use that command while playing.` as if `MineChess` were a
      // player. When the live tab-list (`bot.players`) is populated, only accept real online players
      // here so plugin system notices never interrupt Brain turns or spoof player dialogue.
      const onlinePlayers = Object.keys(bot.players ?? {});
      if (
        onlinePlayers.length > 0 &&
        !onlinePlayers.some((name) => name.toLowerCase() === username.toLowerCase())
      ) {
        return;
      }
      this.handleIncomingPlayerChat(bot, username, message, "chat", jsonMsg);
    };
    const onWhisper = (
      username: string,
      message: string,
      _translate?: string | null,
      jsonMsg?: { toString?: () => string } | null,
    ) => {
      const rawLine =
        typeof jsonMsg?.toString === "function"
          ? stripMinecraftFormatting(jsonMsg.toString())
          : "";
      if (rawLine && isOutgoingWhisperEcho(rawLine, bot.username)) return;
      if (isSelfWhisperToken(username, bot.username)) return;
      this.handleIncomingPlayerChat(bot, username, message, "whisper", jsonMsg);
    };
    const onMessageStr = (message: string, messagePosition?: string, jsonMsg?: object) => {
      this.handleIncomingSystemMessage(bot, message, messagePosition, jsonMsg);
    };

    bot.on("message", onMessage as never);
    bot.on("chat", onChat);
    bot.on("whisper", onWhisper);
    bot.on("messagestr", onMessageStr);

    const detach = () => {
      bot.off("message", onMessage as never);
      bot.off("chat", onChat);
      bot.off("whisper", onWhisper);
      bot.off("messagestr", onMessageStr);
    };
    bot.once("end", detach);
    return detach;
  }

  handleIncomingPlayerChat(
    bot: Bot | null,
    username: string,
    message: string,
    channel: "chat" | "whisper",
    source?: object | null,
  ): void {
    const scrubbedMessage = this.redactor.scrub(message).trim();
    if (!scrubbedMessage) return;
    // Never suppress genuine player conversation unless an AuthMe handshake is actively running and echoes auth prompts.
    if (this.callbacks.isAuthHandshakeInProgress?.() && AUTHME_SYSTEM_NOISE_PATTERN.test(scrubbedMessage)) {
      return;
    }

    const nowMs = Date.now();
    const wireChannel = channel === "whisper" ? "whisper" : "public";

    if (wireChannel === "whisper" && isSelfWhisperToken(username, bot?.username)) return;
    if (source && typeof source === "object") {
      if (this.deliveredMessages.has(source)) return;
      this.deliveredMessages.add(source);
    }

    const player = bot?.players?.[username];
    const entity = player?.entity;
    const lookingAtCandidates =
      bot && entity?.position && typeof entity.yaw === "number" && typeof entity.pitch === "number"
        ? readLookCandidates(
            bot,
            this.store,
            entity.position.offset(0, 1.62, 0),
            entity.yaw,
            entity.pitch,
            { excludeEntityId: entity.id, maxDistance: 14, limit: 3 },
          )
        : [];
    const scene: Record<string, unknown> = {
      dimension: bot?.game?.dimension,
      world: this.store.world,
      revision: this.store.revision,
      self: bot?.entity?.position?.clone(),
      speaker: entity?.position?.clone(),
      yaw: entity?.yaw,
      pitch: entity?.pitch,
      player_id: player?.uuid,
      held: (entity as { heldItem?: { name?: string } } | undefined)?.heldItem?.name,
      ...(lookingAtCandidates.length > 0 ? { looking_at_candidates: lookingAtCandidates } : {}),
    };

    const relevant = computeDialogueRelevance({
      channel: wireChannel,
      speaker: username,
      text: scrubbedMessage,
      bot,
      activePartner: this.callbacks.getActivePartner?.() ?? null,
      recentlyRelevantSpeaker: this.store.dialogue.wasRecentlyRelevantSpeaker(
        username,
        nowMs,
        RECENT_SPEAKER_RELEVANCE_MS,
      ),
    });

    if (wireChannel === "whisper") {
      // Never write private whisper content to `eventLog` (which feeds S1 cues & public summaries).
      // Emit only a text-free social glance stimulus when the speaker is physically visible nearby.
      if (entity?.position) {
        const stimulus = this.store.recordStimulus({
          kind: "player_speech",
          urgency: "social",
          label: `${username} whispered`,
          pos: entity.position.clone(),
          entityId: entity.id,
          entityRef: this.store.entityRef(entity.id, player?.uuid),
          speaker: username,
        });
        if (stimulus) this.callbacks.onSalientStimulus?.(stimulus);
      }
    } else {
      const stimulus = this.store.recordStimulus({
        kind: "player_speech",
        urgency: "social",
        label: `${username} spoke`,
        pos: entity?.position ? entity.position.clone() : null,
        entityId: entity?.id,
        entityRef: entity ? this.store.entityRef(entity.id, player?.uuid) : null,
        speaker: username,
      });
      if (stimulus) this.callbacks.onSalientStimulus?.(stimulus);
      this.store.eventLog.push(`<${username}> ${scrubbedMessage}`, true);
    }

    const utterance = this.store.dialogue.recordIncoming({
      received_at_ms: nowMs,
      channel: wireChannel,
      ...(wireChannel === "whisper" ? { peer: username } : {}),
      speaker: username,
      text: scrubbedMessage,
      relevant,
      scene,
    });
    this.callbacks.onPlayerMessage?.(utterance);
  }

  handleIncomingSystemMessage(
    bot: Bot | null,
    rawMessage: string,
    messagePosition?: string,
    source?: object,
  ): void {
    if (source && this.deliveredMessages.has(source)) return;
    if (messagePosition === "chat") return;
    if (messagePosition === "game_info") {
      const cleanedActionBar = stripMinecraftFormatting(this.redactor.scrub(rawMessage));
      this.store.setActionBar(cleanedActionBar, unixNowMs());
      return;
    }

    const scrubbed = this.redactor.scrub(rawMessage);
    const cleaned = stripMinecraftFormatting(scrubbed);
    if (!cleaned) return;

    // Ignore outgoing whisper echoes cleanly so we never capture them as commands or self-messages.
    if (isOutgoingWhisperEcho(cleaned, bot?.username)) {
      return;
    }

    // Route Paper/EssentialsX/CMI/localized private whispers directly to the isolated whisper channel.
    const pluginWhisper = parsePluginWhisper(cleaned, bot?.username);
    if (pluginWhisper) {
      this.handleIncomingPlayerChat(bot, pluginWhisper.speaker, pluginWhisper.text, "whisper", source);
      return;
    }

    // Route Paper/plugin-formatted public chat (when Mineflayer's vanilla chat regex didn't match) to player chat.
    const pluginChat = parsePluginPublicChat(cleaned);
    if (pluginChat && pluginChat.speaker !== bot?.username && bot?.players?.[pluginChat.speaker]) {
      this.handleIncomingPlayerChat(bot, pluginChat.speaker, pluginChat.text, "chat", source);
      return;
    }

    const classified = classifySystemMessage(scrubbed, bot?.username);
    if (!classified) return;

    const suppressHandshakeAuthNoise =
      classified.kind === "auth_or_blocked" && Boolean(this.callbacks.isAuthHandshakeInProgress?.());
    if (!suppressHandshakeAuthNoise) {
      this.store.recordSystemMessage(classified.kind, classified.text);
    }

    if (classified.kind === "respawn_set" && bot?.entity) {
      this.store.worldRecord.setLandmark(
        "respawn",
        bot.entity.position,
        "shelter",
        "Confirmed respawn point",
      );
    }

    if (this.commandCaptures.size > 0) {
      for (const listener of [...this.commandCaptures.values()]) {
        listener(classified.text);
      }
      return;
    }

    if (classified.kind === "respawn_set") {
      this.store.eventLog.push(`[server] ${classified.text}`);
      this.callbacks.onObservedChange?.();
      return;
    }

    if (classified.kind === "generic_system") {
      this.lastGenericSystemLine = { text: classified.text, atMs: unixNowMs() };
      return;
    }

    if (classified.kind === "turn_or_match_event") {
      if (this.callbacks.isAuthHandshakeInProgress?.()) {
        return;
      }
      const nowMs = unixNowMs();
      const pairedContext =
        this.lastGenericSystemLine &&
        nowMs - this.lastGenericSystemLine.atMs <= TURN_CONTEXT_PAIR_WINDOW_MS &&
        this.lastGenericSystemLine.text !== classified.text
          ? this.lastGenericSystemLine.text
          : null;
      this.lastGenericSystemLine = null;
      const combinedText = pairedContext ? `${pairedContext} | ${classified.text}` : classified.text;
      this.store.eventLog.push(`[server] ${combinedText}`);
      this.callbacks.onObservedChange?.();
      this.callbacks.onSystemNotice?.({ kind: classified.kind, text: combinedText });
      return;
    }

    if (classified.kind === "auth_or_blocked" || classified.kind === "action_request") {
      if (suppressHandshakeAuthNoise) {
        return;
      }
      this.lastGenericSystemLine = null;
      this.store.eventLog.push(`[server] ${classified.text}`);
      this.callbacks.onObservedChange?.();
      this.callbacks.onSystemNotice?.({ kind: classified.kind, text: classified.text });
    }
  }
}
