/**
 * `knowledge/registry.ts` — Static `minecraft-data` versioned registry cache.
 *
 * Boundary: pure game rules derived from `minecraft-data`. Does NOT store live world records,
 * project options, or mutate game state.
 */

import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";

export type MinecraftRegistry = ReturnType<typeof minecraftData>;

const minecraftRegistryCache = new Map<string, MinecraftRegistry>();

/**
 * Returns the cached `minecraft-data` registry for the connected bot's protocol version
 * (defaulting cleanly to `1.21.4` when disconnected or mocked).
 */
export function getMinecraftRegistry(bot: Bot | null | undefined): MinecraftRegistry {
  const version = bot?.version || "1.21.4";
  let cached = minecraftRegistryCache.get(version);
  if (!cached) {
    try {
      cached = minecraftData(version);
    } catch {
      cached = minecraftData("1.21.4");
    }
    minecraftRegistryCache.set(version, cached);
  }
  return cached;
}
