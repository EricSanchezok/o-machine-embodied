import type { Bot } from "mineflayer";
import { isBedBlock } from "../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { scanLoadedChunkBlocks } from "../read/blocks.js";

export interface SceneBedFx {
  key: string;
  pos: { x: number; y: number; z: number };
  yaw: number;
  colorHex: number;
}

const BED_COLOR_HEX: Record<string, number> = {
  white_bed: 0xf4f6f8,
  red_bed: 0xd93838,
  blue_bed: 0x3b6cd4,
  light_blue_bed: 0x67b7e8,
  green_bed: 0x4b8a3b,
  yellow_bed: 0xf0c83c,
  orange_bed: 0xe87b2c,
  pink_bed: 0xee8db2,
  purple_bed: 0x8b46bd,
  black_bed: 0x262930,
};
const facingYaw: Record<string, number> = {
  south: Math.PI,
  west: Math.PI / 2,
  east: -Math.PI / 2,
  north: 0,
};

/** Decode only matching bed blocks. The sleeper and the furniture must use the same pose. */
export function bedSampler(bot: Bot) {
  const names = new Set(Object.keys(getMinecraftRegistry(bot).blocksByName).filter(isBedBlock));
  let sampledAt = -Infinity;
  let beds: SceneBedFx[] = [];
  let nearby: SceneBedFx | undefined;

  return (fresh = false) => {
    const position = bot.entity.position;
    if (fresh || Date.now() - sampledAt >= 400) {
      const hits = scanLoadedChunkBlocks(bot, names, { maxDistance: 28, maxResults: 32 });
      beds = [];
      nearby = undefined;
      for (const { pos, name, distance_m } of hits) {
        const block = bot.blockAt(pos, false);
        if (!block || block.name !== name) continue;
        const props = block.getProperties() as Record<string, unknown>;
        const bed = {
          key: pos.toArray().join(","),
          pos: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
          yaw: facingYaw[String(props.facing)] ?? 0,
          colorHex: BED_COLOR_HEX[name] ?? 0xf4f6f8,
        };
        if (distance_m <= 4) nearby ??= bed;
        if (props.part === "head") {
          beds.push(bed);
          if (beds.length === 1 && distance_m <= 5) nearby = bed;
        }
      }
      sampledAt = Date.now();
    }
    const sleeper = bot.isSleeping ? nearby : undefined;
    const here = { x: position.x, y: Math.floor(position.y), z: position.z };
    return { beds, bedPos: bot.isSleeping ? (sleeper?.pos ?? here) : null, bedYaw: sleeper?.yaw ?? 0 };
  };
}
