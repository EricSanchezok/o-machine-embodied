/**
 * Observation Ingest (`observation/ingest/chat.ts`) — Incoming chat, whisper, and server system
 * message ingestion into `ObservationStore`, plus token-isolated slash-command response capture.
 *
 * Responsibility: Scrub, format, and classify incoming player/system messages; support Paper /
 * plugin prefixed chat formats; keep plugin private messages out of public channels & command
 * capture; route lines to active command-capture listeners safely.
 * Non-responsibility: Does NOT send chat messages (`action/skills/chat.ts`), debounce Brain
 * wakeups, or emit `om-body` `body.event` alerts (`interface/reporting.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SecretRedactor } from "../../shared/redaction.js";
import { classifySystemMessage, type SystemMessageKind } from "../decode/commands.js";
import { stripMinecraftFormatting } from "../decode/text.js";
import { readLookCandidates } from "../read/sight.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";

const AUTHME_SYSTEM_NOISE_PATTERN =
  /please,?\s*(register|login)|\/register|\/login|successfully\s+(registered|logged)|welcome\s+back/i;

/** Matches common Paper/Essentials/CMI private whisper lines so private text never leaks into public chat or command capture. */
const PLUGIN_PRIVATE_MESSAGE_PATTERN =
  /^(?:\[(?:msg|pm|whisper|tell|私聊|密语)\]|\[[^\]]+\s*->\s*(?:me|you|我)\]|[A-Za-z0-9_]{1,32}\s*(?:->|»|悄悄对你说|whispers to you))/i;

/** Matches common Paper/Vault/LuckPerms prefixed public chat lines like `[VIP] Eric: hello` or `[World] <Eric> hi`. */
const PLUGIN_PUBLIC_CHAT_PATTERN =
  /^(?:\[[^\]\n]{1,32}\]\s+){1,3}(?:<([A-Za-z0-9_]{1,32})>|([A-Za-z0-9_]{1,32}))\s*[:»>]\s+(.+)$/;

export interface ChatIngestCallbacks {
  isAuthHandshakeInProgress?: () => boolean;
  onPlayerMessage?: (line: import("@omachine/body-sdk").Utterance) => void;
  onPrivateNotice?: () => void;
  onSystemNotice?: (event: { kind: SystemMessageKind; text: string }) => void;
  onObservedChange?: () => void;
  onSalientStimulus?: (stimulus: SalientStimulus) => void;
}

export class ChatIngest {
  private sequence = 0;
  private readonly commandCaptures = new Map<number, (line: string) => void>();
  private nextCaptureId = 1;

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
    const onChat = (username: string, message: string) => {
      if (username === bot.username) return;
      this.handleIncomingPlayerChat(bot, username, message, "chat");
    };
    const onWhisper = (username: string, message: string) => {
      if (username === bot.username) return;
      this.handleIncomingPlayerChat(bot, username, message, "whisper");
    };
    const onMessageStr = (message: string, messagePosition?: string) => {
      this.handleIncomingSystemMessage(bot, message, messagePosition);
    };

    bot.on("chat", onChat);
    bot.on("whisper", onWhisper);
    bot.on("messagestr", onMessageStr);

    const detach = () => {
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
  ): void {
    const scrubbedMessage = this.redactor.scrub(message).trim();
    if (!scrubbedMessage) return;
    // Never suppress genuine player conversation unless an AuthMe handshake is actively running and echoes auth prompts.
    if (this.callbacks.isAuthHandshakeInProgress?.() && AUTHME_SYSTEM_NOISE_PATTERN.test(scrubbedMessage)) {
      return;
    }

    // Public and private replies share the same Bot history. Withhold private content.
    if (channel === "whisper") {
      this.callbacks.onPrivateNotice?.();
      return;
    }
    const player = bot?.players[username];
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
    const scene = {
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
    this.callbacks.onPlayerMessage?.({
      sequence: ++this.sequence,
      speaker: username,
      text: scrubbedMessage,
      received_at_ms: Date.now(),
      scene,
    });
  }

  handleIncomingSystemMessage(bot: Bot | null, rawMessage: string, messagePosition?: string): void {
    if (messagePosition === "chat") return;
    if (messagePosition === "game_info") {
      const cleanedActionBar = stripMinecraftFormatting(this.redactor.scrub(rawMessage));
      this.store.setActionBar(cleanedActionBar, unixNowMs());
      return;
    }

    const scrubbed = this.redactor.scrub(rawMessage);
    const cleaned = stripMinecraftFormatting(scrubbed);
    if (!cleaned) return;

    // Withhold plugin private whispers from both command capture and public system notices.
    if (PLUGIN_PRIVATE_MESSAGE_PATTERN.test(cleaned)) {
      this.callbacks.onPrivateNotice?.();
      return;
    }

    // Route Paper/plugin-formatted public chat (when Mineflayer's vanilla chat regex didn't match) to player chat.
    const pluginChatMatch = PLUGIN_PUBLIC_CHAT_PATTERN.exec(cleaned);
    if (pluginChatMatch) {
      const speaker = pluginChatMatch[1] ?? pluginChatMatch[2];
      const body = pluginChatMatch[3];
      if (speaker && body && speaker !== bot?.username && bot?.players?.[speaker]) {
        this.handleIncomingPlayerChat(bot, speaker, body, "chat");
        return;
      }
    }

    const classified = classifySystemMessage(scrubbed, bot?.username);
    if (!classified) return;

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

    if (classified.kind === "auth_or_blocked" || classified.kind === "action_request") {
      if (classified.kind === "auth_or_blocked" && this.callbacks.isAuthHandshakeInProgress?.()) {
        return;
      }
      this.store.eventLog.push(`[server] ${classified.text}`);
      this.callbacks.onObservedChange?.();
      this.callbacks.onSystemNotice?.({ kind: classified.kind, text: classified.text });
    }
  }
}
