/**
 * Architectural blueprint registry and interruptible incremental builder.
 *
 * Supports parameterized presets (`starter_house`, `watchtower`, `shelter_box`, `bridge`,
 * `fence_enclosure`, `crafting_station`) plus custom voxel blueprints designed by the
 * System-2 Brain. Site selection naturally prefers clear open ground away from existing
 * built blocks, and `placeNextBatch` executes in short interruptible 4-block bursts so
 * TypeSafe Jev stays in full control during construction.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { countInventoryItem, craftItemOnce, placeBlockNear, REPLACEABLE_BLOCKS } from "./crafting.js";

export type BlueprintKind =
  | "starter_house"
  | "watchtower"
  | "shelter_box"
  | "bridge"
  | "fence_enclosure"
  | "crafting_station"
  | "custom";

export interface VoxelSpec {
  dx: number;
  dy: number;
  dz: number;
  /** Optional explicit Minecraft block name; omitted uses preferred/available building block. */
  block?: string;
}

export interface BlueprintDefinition {
  name: string;
  kind: BlueprintKind;
  origin: Vec3;
  preferredMaterial?: string;
  voxels: VoxelSpec[];
}

export interface BlueprintProgress {
  name: string;
  kind: BlueprintKind;
  origin: { x: number; y: number; z: number };
  placed: number;
  total: number;
  remaining: number;
  pctDone: number;
  readyToBuildNow: boolean;
  material: string | null;
  complete: boolean;
}

const LOG_TO_PLANKS: Record<string, string> = {
  oak_log: "oak_planks",
  birch_log: "birch_planks",
  spruce_log: "spruce_planks",
  jungle_log: "jungle_planks",
  acacia_log: "acacia_planks",
  dark_oak_log: "dark_oak_planks",
  mangrove_log: "mangrove_planks",
  cherry_log: "cherry_planks",
};

const MATERIAL_PRIORITY = [
  "oak_planks",
  "birch_planks",
  "spruce_planks",
  "dark_oak_planks",
  "acacia_planks",
  "jungle_planks",
  "cobblestone",
  "stone_bricks",
  "stone",
  "dirt",
];

function isExistingBuiltBlock(name: string): boolean {
  return (
    name.endsWith("_planks") ||
    name.endsWith("_door") ||
    name.endsWith("_glass") ||
    name.endsWith("_stairs") ||
    name.endsWith("_slab") ||
    name.endsWith("_fence") ||
    name.endsWith("_bed") ||
    name === "cobblestone" ||
    name === "chest" ||
    name === "furnace" ||
    name === "crafting_table" ||
    name === "glass" ||
    name === "bricks" ||
    name === "stone_bricks"
  );
}

export function generatePresetVoxels(kind: BlueprintKind, length = 6): VoxelSpec[] {
  const voxels: VoxelSpec[] = [];
  if (kind === "starter_house") {
    // 5x5x4 enclosed house with doorway on +Z face (dx=0, dz=2, dy=1..2).
    for (let dy = 1; dy <= 3; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const onPerimeter = Math.abs(dx) === 2 || Math.abs(dz) === 2;
          if (!onPerimeter) continue;
          const isDoorway = dx === 0 && dz === 2 && (dy === 1 || dy === 2);
          if (!isDoorway) voxels.push({ dx, dy, dz });
        }
      }
    }
    // Roof layer (dy=4).
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        voxels.push({ dx, dy: 4, dz });
      }
    }
    return voxels;
  }

  if (kind === "watchtower") {
    // Compact 3x3x5 lookout tower with open doorway at dy=1..2 on +Z and crenellated parapet at dy=5.
    for (let dy = 1; dy <= 4; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const onPerimeter = Math.abs(dx) === 1 || Math.abs(dz) === 1;
          if (!onPerimeter) continue;
          const isDoor = dx === 0 && dz === 1 && (dy === 1 || dy === 2);
          if (!isDoor) voxels.push({ dx, dy, dz });
        }
      }
    }
    // Platform floor + corner battlements at dy=5.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        voxels.push({ dx, dy: 5, dz });
      }
    }
    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const) {
      voxels.push({ dx, dy: 6, dz });
    }
    return voxels;
  }

  if (kind === "shelter_box") {
    for (let dy = 1; dy <= 2; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dz === 0) continue;
          if (dx === 0 && dz === 1 && dy <= 2) continue;
          voxels.push({ dx, dy, dz });
        }
      }
    }
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        voxels.push({ dx, dy: 3, dz });
      }
    }
    return voxels;
  }

  if (kind === "bridge") {
    const span = Math.max(3, Math.min(16, Math.round(length)));
    for (let i = 0; i < span; i++) {
      voxels.push({ dx: i, dy: 0, dz: 0 });
      voxels.push({ dx: i, dy: 0, dz: 1 });
    }
    return voxels;
  }

  if (kind === "fence_enclosure") {
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        const onPerimeter = Math.abs(dx) === 3 || Math.abs(dz) === 3;
        if (!onPerimeter) continue;
        if (dx === 0 && dz === 3) continue; // entrance gap
        voxels.push({ dx, dy: 1, dz });
      }
    }
    return voxels;
  }

  // crafting_station: compact 3x3 pad + workbench
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      voxels.push({ dx, dy: 1, dz });
    }
  }
  return voxels;
}

export class BlueprintManager {
  private active: BlueprintDefinition | null = null;

  getActive(): BlueprintDefinition | null {
    return this.active;
  }

  clear(): void {
    this.active = null;
  }

  /**
   * Registers a blueprint and selects a clean open origin if coordinates were omitted.
   */
  registerBlueprint(
    bot: Bot,
    params: {
      name: string;
      kind: BlueprintKind;
      material?: string;
      originX?: number;
      originY?: number;
      originZ?: number;
      length?: number;
      voxels?: VoxelSpec[];
    },
  ): BlueprintDefinition {
    const voxels =
      params.kind === "custom" && params.voxels && params.voxels.length > 0
        ? params.voxels.slice(0, 400)
        : generatePresetVoxels(params.kind, params.length);

    // Sort bottom-up so every upper block has solid support underneath.
    const sorted = [...voxels].sort((a, b) => a.dy - b.dy || a.dx - b.dx || a.dz - b.dz);

    const origin =
      params.originX !== undefined && params.originZ !== undefined
        ? this.resolveGroundOrigin(bot, params.originX, params.originY, params.originZ)
        : this.findClearSiteNear(bot, sorted);

    this.active = {
      name: params.name.trim() || params.kind,
      kind: params.kind,
      origin,
      preferredMaterial: params.material?.trim() || undefined,
      voxels: sorted,
    };
    return this.active;
  }

  pickMaterial(bot: Bot, preferred?: string): string | null {
    if (preferred && countInventoryItem(bot, preferred) > 0) {
      return preferred;
    }
    for (const name of MATERIAL_PRIORITY) {
      if (countInventoryItem(bot, name) > 0) return name;
    }
    return null;
  }

  evaluateProgress(bot: Bot): BlueprintProgress | null {
    if (!this.active) return null;
    let placed = 0;
    for (const v of this.active.voxels) {
      const worldPos = this.active.origin.offset(v.dx, v.dy, v.dz);
      const b = bot.blockAt(worldPos);
      if (b && !REPLACEABLE_BLOCKS.has(b.name)) {
        placed += 1;
      }
    }
    const total = this.active.voxels.length;
    const remaining = Math.max(0, total - placed);
    const mat = this.pickMaterial(bot, this.active.preferredMaterial);
    const hasConvertibleLogs = Object.keys(LOG_TO_PLANKS).some(
      (log) => countInventoryItem(bot, log) > 0,
    );

    return {
      name: this.active.name,
      kind: this.active.kind,
      origin: {
        x: this.active.origin.x,
        y: this.active.origin.y,
        z: this.active.origin.z,
      },
      placed,
      total,
      remaining,
      pctDone: total > 0 ? Math.round((placed / total) * 100) : 100,
      readyToBuildNow: remaining > 0 && Boolean(mat || hasConvertibleLogs),
      material: mat,
      complete: remaining === 0,
    };
  }

  /**
   * Places a short interruptible burst of blocks (default 4) so TypeSafe Jev can preempt
   * construction immediately if a threat or player request arises.
   */
  async placeNextBatch(
    bot: Bot,
    batchSize: number,
    isCancelled: () => boolean,
  ): Promise<{ placedInBurst: number; progress: BlueprintProgress }> {
    if (!this.active) {
      throw new Error("No active blueprint to build");
    }

    // Auto-convert logs to planks if inventory currently holds logs but few planks.
    let mat = this.pickMaterial(bot, this.active.preferredMaterial);
    if (!mat) {
      for (const [logName, plankName] of Object.entries(LOG_TO_PLANKS)) {
        const logCount = countInventoryItem(bot, logName);
        if (logCount > 0) {
          await craftItemOnce(bot, plankName, Math.min(logCount, 4), isCancelled).catch(() => {});
          mat = this.pickMaterial(bot, this.active.preferredMaterial);
          if (mat) break;
        }
      }
    }

    let placedInBurst = 0;
    const deadline = Date.now() + 7_500;
    for (const v of this.active.voxels) {
      if (placedInBurst >= batchSize || isCancelled() || Date.now() > deadline) break;
      const worldPos = this.active.origin.offset(v.dx, v.dy, v.dz);
      const existing = bot.blockAt(worldPos);
      if (!existing || !REPLACEABLE_BLOCKS.has(existing.name)) {
        continue;
      }
      const chosenBlock = v.block
        ? countInventoryItem(bot, v.block) > 0
          ? v.block
          : this.pickMaterial(bot, this.active.preferredMaterial)
        : this.pickMaterial(bot, this.active.preferredMaterial);
      if (!chosenBlock) break;

      const ok = await placeBlockNear(bot, worldPos, chosenBlock, isCancelled);
      if (ok) {
        placedInBurst += 1;
      }
    }

    const progress = this.evaluateProgress(bot)!;
    // Cozy livable finishing: place an interior welcome torch when a house or watchtower finishes.
    if (
      progress.complete &&
      (this.active.kind === "starter_house" || this.active.kind === "watchtower") &&
      countInventoryItem(bot, "torch") > 0 &&
      !isCancelled()
    ) {
      const centerFloor = this.active.origin.offset(0, 1, 0);
      const centerBlock = bot.blockAt(centerFloor);
      if (centerBlock && REPLACEABLE_BLOCKS.has(centerBlock.name)) {
        await placeBlockNear(bot, centerFloor, "torch", isCancelled).catch(() => {});
      }
    }
    return { placedInBurst, progress };
  }

  private resolveGroundOrigin(bot: Bot, x: number, y: number | undefined, z: number): Vec3 {
    const rx = Math.round(x);
    const rz = Math.round(z);
    if (y !== undefined) return new Vec3(rx, Math.round(y), rz);

    const refY = Math.floor(bot.entity.position.y);
    for (let dy = 3; dy >= -4; dy--) {
      const b = bot.blockAt(new Vec3(rx, refY + dy, rz));
      const above = bot.blockAt(new Vec3(rx, refY + dy + 1, rz));
      if (b && !REPLACEABLE_BLOCKS.has(b.name) && above && REPLACEABLE_BLOCKS.has(above.name)) {
        return new Vec3(rx, refY + dy, rz);
      }
    }
    return new Vec3(rx, refY - 1, rz);
  }

  /**
   * Scores nearby candidate origins and selects open, flat ground with clear air above and
   * zero overlap with existing constructed blocks (houses, doors, chests, fences).
   */
  private findClearSiteNear(bot: Bot, voxels: VoxelSpec[]): Vec3 {
    const base = bot.entity.position.floored();
    let bestPos = this.resolveGroundOrigin(bot, base.x + 5, undefined, base.z);
    let bestScore = Number.NEGATIVE_INFINITY;

    const offsets: Array<[number, number]> = [
      [6, 0],
      [-6, 0],
      [0, 6],
      [0, -6],
      [6, 6],
      [-6, 6],
      [6, -6],
      [-6, -6],
      [10, 0],
      [-10, 0],
      [0, 10],
      [0, -10],
      [9, 9],
      [-9, 9],
    ];

    for (const [ox, oz] of offsets) {
      const origin = this.resolveGroundOrigin(bot, base.x + ox, undefined, base.z + oz);
      let score = 0;
      let hitsBuiltBlock = false;

      // Check footprint + 2-block margin for any existing built blocks so we never crowd or overlap a house.
      for (let dx = -4; dx <= 4 && !hitsBuiltBlock; dx++) {
        for (let dz = -4; dz <= 4 && !hitsBuiltBlock; dz++) {
          for (let dy = 0; dy <= 4; dy++) {
            const b = bot.blockAt(origin.offset(dx, dy, dz));
            if (b && isExistingBuiltBlock(b.name)) {
              hitsBuiltBlock = true;
              break;
            }
          }
        }
      }
      if (hitsBuiltBlock) {
        score -= 500;
      }

      // Check ground flatness and open air across the blueprint footprint.
      for (const v of voxels) {
        const cell = bot.blockAt(origin.offset(v.dx, v.dy, v.dz));
        if (cell && REPLACEABLE_BLOCKS.has(cell.name)) {
          score += 2;
        } else {
          score -= 8;
        }
        if (v.dy === 1) {
          const floor = bot.blockAt(origin.offset(v.dx, 0, v.dz));
          if (floor && !REPLACEABLE_BLOCKS.has(floor.name) && floor.name !== "water" && floor.name !== "lava") {
            score += 3;
          } else {
            score -= 6;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPos = origin;
      }
    }

    return bestPos;
  }
}
