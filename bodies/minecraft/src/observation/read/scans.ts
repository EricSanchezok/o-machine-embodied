/** HUD and window state shared by observation, projection and explicit actions. */
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { publicEvidence } from "../decode/evidence.js";
import { extractItemRichInfo, type ItemRichInfo } from "../decode/items.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore } from "../record/store.js";

export interface HudSnapshot {
  action_bar: string | null;
  action_bar_age_ms: number | null;
  boss_bars: Array<{ title: string; health: number | null }>;
  scoreboard: { title: string; lines: string[] } | null;
}

export interface OpenWindowSummary {
  window_id: number;
  type: string;
  title: string;
  total_slots: number;
  slots: Array<{ slot: number; item: ItemRichInfo }>;
}

/**
 * Builds a clean, non-spammy live HUD snapshot (ActionBar + BossBars + Scoreboard sidebar)
 * so plugins like AuraSkills, LevelledMobs, Jobs, or custom event timers are visible to
 * both Brain and Cerebellum.
 */
export function captureHudSnapshot(
  bot: Bot | null,
  store: ObservationStore,
  nowMs: number,
): HudSnapshot {
  const lastActionBar = store.getLastActionBar();
  const activeActionBar =
    lastActionBar && nowMs - lastActionBar.timestampMs <= 15_000
      ? { text: lastActionBar.text, ageMs: Math.max(0, nowMs - lastActionBar.timestampMs) }
      : null;

  const bossBars: Array<{ title: string; health: number | null }> = [];
  if (bot) {
    const rawBossBars = (
      bot as Bot & { bossBars?: Record<string, { title?: unknown; health?: number }> }
    ).bossBars;
    if (rawBossBars && typeof rawBossBars === "object") {
      for (const bar of Object.values(rawBossBars)) {
        if (!bar) continue;
        const title = extractComponentPlainText(bar.title);
        if (title) {
          bossBars.push({
            title: store.redactor ? store.redactor.scrub(title) : title,
            health: bar.health ?? null,
          });
        }
      }
    }
  }

  const sidebar = store.sidebar && store.objectives.get(store.sidebar);
  const scoreboard = sidebar
    ? {
        title: sidebar.title,
        lines: [...sidebar.scores.values()]
          .sort((a, b) => b.value - a.value)
          .map(({ label, value }) => label + " " + value),
      }
    : null;

  return {
    action_bar: activeActionBar?.text ?? null,
    action_bar_age_ms: activeActionBar?.ageMs ?? null,
    boss_bars: bossBars,
    scoreboard,
  };
}

export interface ServerActionFeedback {
  server_messages?: string[];
  action_bar?: string;
}

/**
 * Captures fresh server system messages and ActionBar updates that arrived since an action began,
 * giving Brain tool receipts immediate visibility into server/plugin responses without waking S1.
 */
export function collectRecentServerFeedback(
  store: ObservationStore | undefined,
  sinceMs: number,
  previousActionBar: string | null = null,
): ServerActionFeedback {
  if (!store) return {};
  const messages = store
    .getRecentSystemMessages({ sinceMs, limit: 6 })
    .map((entry) => (store.redactor ? store.redactor.scrub(entry.text) : entry.text))
    .filter(Boolean);
  const rawBar = store.getActionBarSince(sinceMs, previousActionBar);
  const actionBar = rawBar ? (store.redactor ? store.redactor.scrub(rawBar) : rawBar) : null;
  return {
    ...(messages.length > 0 ? { server_messages: messages } : {}),
    ...(actionBar ? { action_bar: actionBar } : {}),
  };
}

/**
 * Single-source reader for the currently open Minecraft server/plugin/container GUI window.
 */
export function summarizeOpenWindow(
  bot: Bot,
  options: {
    query?: string;
    maxLoreLines?: number;
    limit?: number;
    inventory?: ObservationStore["inventory"];
    store?: ObservationStore;
  } = {},
): OpenWindowSummary | null {
  const openWindow = bot.currentWindow;
  if (!openWindow) return null;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = options.store?.getServerItemRegistries();
  const redactor = options.store?.redactor;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const maxLoreLines = options.maxLoreLines ?? 6;
  const limit = options.limit ?? 54;
  const rawTitle =
    extractComponentPlainText((openWindow as { title?: unknown }).title) ||
    String(openWindow.type ?? "window");
  const title = redactor ? redactor.scrub(rawTitle) : rawTitle;
  const accepted = (options.store?.inventory ?? options.inventory)?.window;
  const containerSlotCount = openWindow.inventoryStart ?? openWindow.slots.length;
  const slots: Array<{ slot: number; item: ItemRichInfo }> = [];

  for (let slotIndex = 0; slotIndex < containerSlotCount; slotIndex++) {
    const item = accepted?.id === openWindow.id ? accepted.slots[slotIndex] : undefined;
    const rawInfo =
      item === undefined
        ? extractItemRichInfo(openWindow.slots[slotIndex], registry, maxLoreLines, serverRegistries)
        : structuredClone(item);
    const richInfo = rawInfo
      ? (publicEvidence(rawInfo, redactor) as ItemRichInfo)
      : null;
    if (!richInfo) continue;
    if (normalizedQuery) {
      const searchable =
        `${richInfo.name} ${richInfo.custom_name ?? ""} ${(richInfo.lore ?? []).join(" ")}`.toLowerCase();
      if (!searchable.includes(normalizedQuery)) continue;
    }
    slots.push({ slot: slotIndex, item: richInfo });
  }

  return {
    window_id: openWindow.id,
    type: String(openWindow.type),
    title,
    total_slots: containerSlotCount,
    slots: slots.slice(0, limit),
  };
}
