/**
 * Observation Ingest (`observation/ingest/packets.ts`) — Protocol packet tap that ingests
 * server-pushed command trees, dynamic recipes, and action-bar packets into `ObservationStore`.
 *
 * Responsibility: Listen on Mineflayer's raw client (`declare_commands`, `declare_recipes`,
 * `recipe_book_add`, `action_bar`), decode them via `observation/decode/*`, and write directly
 * to `ObservationStore`.
 * Non-responsibility: Does NOT emit protocol events, trigger actions, or manage bot connections.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "../../knowledge/registry.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import { type DeclareCommandsPacket, extractAvailableCommands } from "../decode/commands.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore } from "../record/store.js";

interface RawPacketClient {
  on?: (event: string, listener: (packet: unknown) => void) => void;
  off?: (event: string, listener: (packet: unknown) => void) => void;
}

export function attachPacketIngest(
  bot: Bot,
  store: ObservationStore,
  redactor: SecretRedactor,
): () => void {
  const rawClient = (bot as unknown as { _client?: RawPacketClient })._client;
  if (!rawClient?.on) {
    return () => {};
  }

  const onDeclareCommands = (packet: unknown) => {
    const extracted = extractAvailableCommands(packet as DeclareCommandsPacket, 250);
    store.setAvailableCommands(extracted.commands, extracted.totalCount);
  };

  const onDeclareRecipes = (packet: unknown) => {
    store.serverRecipes.ingestPacket("declare_recipes", packet, getMinecraftRegistry(bot));
  };

  const onRecipeBookAdd = (packet: unknown) => {
    store.serverRecipes.ingestPacket("recipe_book_add", packet, getMinecraftRegistry(bot));
  };

  const onActionBar = (packet: unknown) => {
    if (packet && typeof packet === "object") {
      const plainText = extractComponentPlainText((packet as { text?: unknown }).text ?? packet);
      if (plainText) {
        store.setActionBar(redactor.scrub(plainText).slice(0, 140), unixNowMs());
      }
    }
  };

  rawClient.on("declare_commands", onDeclareCommands);
  rawClient.on("declare_recipes", onDeclareRecipes);
  rawClient.on("recipe_book_add", onRecipeBookAdd);
  rawClient.on("action_bar", onActionBar);

  const detach = () => {
    rawClient.off?.("declare_commands", onDeclareCommands);
    rawClient.off?.("declare_recipes", onDeclareRecipes);
    rawClient.off?.("recipe_book_add", onRecipeBookAdd);
    rawClient.off?.("action_bar", onActionBar);
  };
  bot.once("end", detach);
  return detach;
}
