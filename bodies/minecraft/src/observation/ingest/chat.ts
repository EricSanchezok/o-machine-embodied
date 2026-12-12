/**
 * Observation Ingest (`observation/ingest/chat.ts`) — Incoming chat, whisper, and server system
 * message ingestion into `ObservationStore`, plus slash-command response capture hook.
 *
 * Responsibility: Scrub, format, and classify incoming player/system messages; write observed
 * chat events, action bars, and confirmed respawn landmarks into `ObservationStore`; route lines
 * to an active command-response capture listener; invoke observation callbacks.
 * Non-responsibility: Does NOT send chat messages (`action/skills/chat.ts`), debounce Brain
 * wakeups, or emit `om-body` `body.event` alerts (`interface/reporting.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SecretRedactor } from "../../shared/redaction.js";
import { classifySystemMessage, type SystemMessageKind } from "../decode/commands.js";
import { stripMinecraftFormatting } from "../decode/text.js";
import type { ObservationStore } from "../record/store.js";

const AUTHME_CHAT_NOISE_PATTERN =
  /please\s+(register|login)|\/register|\/login|successfully\s+(registered|logged)|welcome\s+back/i;

export interface ChatIngestCallbacks {
  isAuthHandshakeInProgress?: () => boolean;
  onPlayerMessage?: (line: import("@omachine/body-sdk").Utterance) => void;
  onPrivateNotice?: () => void;
  onSystemNotice?: (event: { kind: SystemMessageKind; text: string }) => void;
  onObservedChange?: () => void;
}

export class ChatIngest {
  private sequence = 0;
  private activeCommandCapture: ((line: string) => void) | null = null;

  constructor(
    private readonly store: ObservationStore,
    private readonly redactor: SecretRedactor,
    private readonly callbacks: ChatIngestCallbacks = {},
  ) {}

  /**
   * Registers a temporary listener capturing classified server response lines immediately
   * following a slash command. Returns a restore function that cleanly unregisters it.
   */
  captureCommandResponse(onLine: (line: string) => void): () => void {
    const previousCapture = this.activeCommandCapture;
    this.activeCommandCapture = onLine;
    return () => {
      if (this.activeCommandCapture === onLine) {
        this.activeCommandCapture = previousCapture;
      }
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
    if (!scrubbedMessage || AUTHME_CHAT_NOISE_PATTERN.test(scrubbedMessage)) return;

    // Public and private replies share the same Bot history. Withhold private content.
    if (channel === "whisper") {
      this.callbacks.onPrivateNotice?.();
      return;
    }
    const player = bot?.players[username];
    const entity = player?.entity;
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
    };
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

    if (this.activeCommandCapture) {
      this.activeCommandCapture(classified.text);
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
