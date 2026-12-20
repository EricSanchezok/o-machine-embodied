import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getMinecraftRegistry } from "../../src/knowledge/registry.js";

export function createFakeBot(overrides: Partial<Record<string, unknown>> = {}) {
  const blocks = new Map<
    string,
    {
      name: string;
      position: Vec3;
      light?: number;
      skyLight?: number;
      metadata?: number;
      boundingBox?: string;
      shapes?: number[][];
      properties?: Record<string, unknown>;
      getProperties?: () => Record<string, unknown>;
    }
  >();
  const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const setBlock = (
    x: number,
    y: number,
    z: number,
    name: string,
    light = 15,
    metadata = 0,
    properties?: Record<string, unknown>,
    shapes?: number[][],
  ) => {
    const pos = new Vec3(x, y, z);
    const boundingBox =
      name === "air" || name === "cave_air" || name === "water" || name === "lava"
        ? "empty"
        : "block";
    const props = properties ?? {};
    blocks.set(keyOf(pos), {
      name,
      position: pos,
      light,
      skyLight: 0,
      metadata,
      boundingBox,
      shapes: shapes ?? (boundingBox === "block" ? [[0, 0, 0, 1, 1, 1]] : []),
      properties: props,
      getProperties: () => props,
    });
  };

  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      setBlock(x, 63, z, "grass_block", 15);
      setBlock(x, 64, z, "air", 15);
      setBlock(x, 65, z, "air", 15);
      setBlock(x, 66, z, "air", 15);
      setBlock(x, 67, z, "air", 15);
    }
  }

  const mcData = getMinecraftRegistry(null);
  const invItems = (overrides["invItems"] as Array<Record<string, unknown>>) ?? [
    { name: "stone_pickaxe", count: 1, type: mcData.itemsByName["stone_pickaxe"]?.id ?? 856 },
    { name: "cooked_beef", count: 6, type: mcData.itemsByName["cooked_beef"]?.id ?? 950 },
    { name: "torch", count: 8, type: mcData.itemsByName["torch"]?.id ?? 255 },
    { name: "birch_planks", count: 32, type: mcData.itemsByName["birch_planks"]?.id ?? 25 },
  ];

  const botPos = (overrides["pos"] as Vec3) ?? new Vec3(0, 64, 0);
  const bot = {
    username: "OMachineBot",
    version: "1.21.4",
    registry: mcData,
    health: overrides["health"] ?? 20,
    food: overrides["food"] ?? 14,
    foodSaturation: 4,
    oxygenLevel: 20,
    isSleeping: false,
    isRaining: overrides["isRaining"] ?? false,
    thunderState: overrides["thunderState"] ?? 0,
    time: { timeOfDay: overrides["timeOfDay"] ?? 14_000 },
    game: { dimension: "overworld", minY: -64 },
    heldItem: invItems[0] ?? null,
    setQuickBarSlot(slot: number) {
      this.heldItem = this.inventory.slots[36 + slot] ?? null;
    },
    world: {
      getBiome: () => (overrides["biomeId"] as number) ?? 27,
    },
    entity: {
      id: 1,
      position: botPos,
      yaw: 0,
      pitch: 0,
      height: 1.8,
      isInLava: false,
      isInWater: false,
    },
    inventory: {
      items: () => invItems,
      slots: Array.from({ length: 46 }, (_, slot) =>
        slot >= 9 && slot < 45 ? (invItems[slot - 9] ?? null) : null,
      ),
    },
    players: overrides["players"] ?? {},
    entities: overrides["entities"] ?? {},
    blockAt: (p: Vec3) => {
      const k = keyOf(p);
      return (
        blocks.get(k) ?? {
          name: "air",
          position: p.floored(),
          light: (overrides["light"] as number) ?? 15,
          skyLight: 0,
          metadata: 0,
          boundingBox: "empty",
          shapes: [],
          getProperties: () => ({}),
        }
      );
    },
    findBlock: (opts: {
      matching: number | number[] | ((b: { name: string; position: Vec3 | null }) => boolean);
      useExtraInfo?: (b: { name: string; position: Vec3 }) => boolean;
      maxDistance?: number;
    }) => {
      const matches = (blk: { name: string }) => {
        if (typeof opts.matching === "function") {
          return opts.matching({ name: blk.name, position: null });
        }
        const id = mcData.blocksByName[blk.name]?.id;
        if (id === undefined) return false;
        return Array.isArray(opts.matching) ? opts.matching.includes(id) : opts.matching === id;
      };
      const maxD = opts.maxDistance ?? 24;
      let best: { name: string; position: Vec3 } | null = null;
      let bestD = Number.POSITIVE_INFINITY;
      for (const blk of blocks.values()) {
        const d = blk.position.distanceTo(botPos);
        if (
          d <= maxD &&
          d < bestD &&
          matches(blk) &&
          (!opts.useExtraInfo || opts.useExtraInfo(blk))
        ) {
          best = blk;
          bestD = d;
        }
      }
      return best;
    },
    findBlocks: (opts: {
      matching: number | number[] | ((b: { name: string; position: Vec3 | null }) => boolean);
      maxDistance?: number;
      count?: number;
    }) => {
      const matches = (blk: { name: string }) => {
        if (typeof opts.matching === "function") {
          return opts.matching({ name: blk.name, position: null });
        }
        const id = mcData.blocksByName[blk.name]?.id;
        if (id === undefined) return false;
        return Array.isArray(opts.matching) ? opts.matching.includes(id) : opts.matching === id;
      };
      const maxD = opts.maxDistance ?? 24;
      const limit = opts.count ?? 64;
      const out: Vec3[] = [];
      for (const blk of blocks.values()) {
        if (out.length >= limit) break;
        // Mirror real Mineflayer's section pre-filter where `position` is null inside `matching`!
        if (blk.position.distanceTo(botPos) <= maxD && matches(blk)) {
          out.push(blk.position.clone());
        }
      }
      return out;
    },
    recipesFor: () => [],
    clearControlStates: () => {},
    stopDigging: () => {},
    deactivateItem: () => {},
    __setBlock: setBlock,
  };

  return bot as unknown as Bot & { __setBlock: typeof setBlock };
}
