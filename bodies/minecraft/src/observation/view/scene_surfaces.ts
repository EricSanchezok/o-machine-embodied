import { scanLoadedChunkBlocks } from "../read/blocks.js";
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { getMetadataByKey, decodeEntityDisplayedItem } from "../decode/entities.js";
import { readBlockSignText } from "../decode/signs.js";

export type MapCache = ReadonlyMap<string, readonly (number | null)[]>;

export interface SceneSurface {
  key: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  width: number;
  height: number;
  color?: string;
  lines?: string[];
  pixels?: string;
  rotation?: number;
}

// Java map packets encode a six-bit base colour and a two-bit shade.
// Palette and shading are independent of block state IDs and resource packs.
const palette = [
  0, 8368696, 16247203, 13092807, 16711680, 10526975, 10987431, 31744, 16777215, 10791096, 9923917, 7368816,
  4210943, 9402184, 16776437, 14188339, 11685080, 6724056, 15066419, 8375321, 15892389, 5000268, 10066329,
  5013401, 8339378, 3361970, 6704179, 6717235, 10040115, 1644825, 16445005, 6085589, 4882687, 55610, 8476209,
  7340544, 13742497, 10441252, 9787244, 7367818, 12223780, 6780213, 10505550, 3746083, 8874850, 5725276,
  8014168, 4996700, 4993571, 5001770, 9321518, 2430480, 12398641, 9715553, 6035741, 1474182, 3837580, 5647422,
  1356933, 6579300, 14200723, 8365974,
];
const dye = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "light_gray",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black",
];
const facing: Record<string, number> = { south: 0, east: Math.PI / 2, north: Math.PI, west: -Math.PI / 2 };

export function mapTexture(pixels: readonly (number | null)[]) {
  const rgba = Buffer.alloc(128 * 128 * 4);
  for (let i = 0; i < 128 * 128; i++) {
    const v = pixels[i];
    if (v == null || v < 4 || v > 255) continue;
    const rgb = palette[v >> 2];
    if (!rgb) continue;
    const factor = [180, 220, 255, 135][v & 3]! / 255;
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = ((rgb >>> (16 - 8 * c)) & 255) * factor;
    rgba[4 * i + 3] = 255;
  }
  return rgba.toString("base64");
}

/** Send only displayable surfaces to the browser, never a tile entity's arbitrary NBT. */
export function surfaceSampler(bot: Bot, maps?: MapCache) {
  const registry = getMinecraftRegistry(bot);
  const names = new Set(
    Object.keys(registry.blocksByName).filter((name) => /_(sign|banner)$/.test(name)),
  );
  let sample: SceneSurface[] = [];
  let sampledAt = -Infinity;
  return (fresh = false) => {
    if (!fresh && Date.now() - sampledAt < 350) return sample;
    sampledAt = Date.now();
    sample = [];
    if (!bot.entity) return sample;
    const hits = scanLoadedChunkBlocks(bot, names, { maxDistance: 18, maxResults: 24 });
    for (const { pos, name } of hits) {
      const block = bot.blockAt(pos);
      if (!block || block.name !== name) continue;
      const props = block.getProperties() as Record<string, unknown>;
      const wall = block.name.includes("_wall_");
      const hanging = block.name.endsWith("_hanging_sign");
      const banner = block.name.endsWith("_banner");
      const yaw = facing[String(props.facing)] ?? (-Number(props.rotation ?? 0) * Math.PI) / 8;
      const center = pos.offset(0.5, banner ? (wall ? 0.24 : 0.9) : hanging ? 0.44 : wall ? 0.51 : 0.82, 0.5);
      const base = {
        pitch: 0,
        width: banner ? 0.86 : hanging ? 0.82 : 1,
        height: banner ? 1.65 : 0.5,
        y: center.y,
      };
      const text = banner ? null : readBlockSignText(block);
      for (const side of wall && !hanging ? [1] : [1, -1]) {
        const offset = (wall && !hanging ? -0.43 : 0) + side * 0.065;
        const index = dye.indexOf(block.name.replace(/_(wall_)?banner$/, ""));
        const rgb = index === 0 ? palette[8] : index > 0 ? palette[14 + index] : undefined;
        sample.push({
          ...base,
          key: pos.toString() + "/" + side,
          yaw: yaw + (side < 0 ? Math.PI : 0),
          x: center.x + Math.sin(yaw) * offset,
          z: center.z + Math.cos(yaw) * offset,
          lines: text ? (side === 1 ? text.front : text.back) : undefined,
          color: rgb ? "#" + rgb.toString(16).padStart(6, "0") : "#c5a16d",
        });
      }
    }
    if (!maps?.size) return sample;
    let remaining = 8;
    for (const entity of Object.values(bot.entities ?? {})) {
      if (
        !remaining ||
        !entity?.position ||
        entity.position.distanceTo(bot.entity.position) > 18 ||
        !["item_frame", "glow_item_frame"].includes(entity.name ?? "")
      )
        continue;
      const item = decodeEntityDisplayedItem(entity, registry);
      const id = item?.components?.map_id;
      if (item?.name !== "filled_map" || typeof id !== "number") continue;
      const pixels = maps.get(String(id));
      if (!pixels) continue;
      const direction = Number(getMetadataByKey(entity, registry, "direction"));
      const rotation = Number(getMetadataByKey(entity, registry, "rotation", 9)) || 0;
      const yaw = [0, 0, Math.PI, 0, -Math.PI / 2, Math.PI / 2][direction] ?? Math.PI + entity.yaw;
      const pitch = direction === 0 ? Math.PI / 2 : direction === 1 ? -Math.PI / 2 : -entity.pitch;
      const pos = entity.position;
      const offset = 0.03;
      sample.push({
        key: "map/" + entity.id,
        yaw,
        pitch,
        rotation: (-(rotation % 4) * Math.PI) / 2,
        x: pos.x + offset * Math.sin(yaw) * Math.cos(pitch),
        y: pos.y - offset * Math.sin(pitch),
        z: pos.z + offset * Math.cos(yaw) * Math.cos(pitch),
        width: 1,
        height: 1,
        pixels: mapTexture(pixels),
      });
      remaining--;
    }
    return sample;
  };
}
