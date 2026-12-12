/**
 * Action Skill (`action/skills/building.ts`) — Architectural blueprint builder (`BlueprintBuilder`)
 * supporting preset structures (`starter_house`, `watchtower`, `shelter_box`, `bridge`,
 * `fence_enclosure`, `crafting_station`) and custom Brain-supplied voxels, with individual cell requirements.
 *
 * Responsibility: Generate voxel plans, select clear build origins, evaluate material and state matches.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or emit protocol frames.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { REPLACEABLE_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { countInventoryItem } from "../../observation/read/sensors.js";

import type { ObservationStore } from "../../observation/record/store.js";
import type { BlueprintKind, BlueprintProgress } from "../../shared/actions.js";

export interface VoxelSpec {
  dx: number;
  dy: number;
  dz: number;
  /** Optional explicit Minecraft block name; omitted uses preferred/available building block. */
  block?: string;
  properties?: Record<string, string | number | boolean>;
}

export interface BlueprintDefinition {
  name: string;
  kind: BlueprintKind;
  origin: Vec3;
  material: string;
  revision: number;
  voxels: VoxelSpec[];
}

const BUILDING_MATERIAL_PRIORITY = [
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

function isExistingBuiltBlock(blockName: string): boolean {
  return (
    blockName.endsWith("_planks") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_glass") ||
    blockName.endsWith("_stairs") ||
    blockName.endsWith("_slab") ||
    blockName.endsWith("_fence") ||
    blockName.endsWith("_bed") ||
    blockName === "cobblestone" ||
    blockName === "chest" ||
    blockName === "furnace" ||
    blockName === "crafting_table" ||
    blockName === "glass" ||
    blockName === "bricks" ||
    blockName === "stone_bricks"
  );
}

export function generatePresetVoxels(kind: BlueprintKind, length = 6): VoxelSpec[] {
  const voxels: VoxelSpec[] = [];
  if (kind === "starter_house") {
    for (let dy = 1; dy <= 3; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const onPerimeter = Math.abs(dx) === 2 || Math.abs(dz) === 2;
          if (!onPerimeter) continue;
          const isDoorway = dx === 0 && dz === 2 && (dy === 1 || dy === 2);
          if (isDoorway) continue;
          const isCorner = Math.abs(dx) === 2 && Math.abs(dz) === 2;
          const isWindow =
            dy === 2 && ((Math.abs(dx) === 2 && dz === 0) || (dx === 0 && dz === -2));
          if (isCorner) voxels.push({ dx, dy, dz, block: "oak_log" });
          else if (isWindow) voxels.push({ dx, dy, dz, block: "glass" });
          else voxels.push({ dx, dy, dz });
        }
      }
    }
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        voxels.push({ dx, dy: 4, dz, block: "spruce_slab" });
      }
    }
    return voxels;
  }

  if (kind === "watchtower") {
    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const) {
      voxels.push({ dx, dy: 1, dz, block: "oak_log" });
    }
    for (const [dx, dz] of [
      [-1, 0],
      [1, 0],
      [0, -1],
    ] as const) {
      voxels.push({ dx, dy: 1, dz, block: "cobblestone" });
    }

    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const) {
      voxels.push({ dx, dy: 2, dz, block: "oak_log" });
    }
    for (const [dx, dz] of [
      [-1, 0],
      [1, 0],
      [0, -1],
    ] as const) {
      voxels.push({ dx, dy: 2, dz, block: "glass" });
    }

    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const) {
      voxels.push({ dx, dy: 3, dz, block: "oak_log" });
    }
    for (const [dx, dz] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
      [0, 0],
    ] as const) {
      voxels.push({ dx, dy: 3, dz, block: "birch_planks" });
    }
    const overhangRim: Array<[number, number]> = [
      [-2, -1],
      [-2, 0],
      [-2, 1],
      [2, -1],
      [2, 0],
      [2, 1],
      [-1, -2],
      [0, -2],
      [1, -2],
      [-1, 2],
      [0, 2],
      [1, 2],
    ];
    for (const [dx, dz] of overhangRim) {
      voxels.push({ dx, dy: 3, dz, block: "spruce_planks" });
    }

    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const) {
      voxels.push({ dx, dy: 4, dz, block: "oak_log" });
    }
    for (const [dx, dz] of overhangRim) {
      voxels.push({ dx, dy: 4, dz, block: "oak_fence" });
    }

    for (const [dx, dz] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
      [0, 0],
    ] as const) {
      voxels.push({ dx, dy: 5, dz, block: "spruce_slab" });
    }
    for (const [dx, dz] of [
      [-2, 0],
      [2, 0],
      [0, -2],
      [0, 2],
    ] as const) {
      voxels.push({ dx, dy: 5, dz, block: "lantern" });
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
    for (let step = 0; step < span; step++) {
      voxels.push({ dx: step, dy: 0, dz: 0 });
      voxels.push({ dx: step, dy: 0, dz: 1 });
    }
    return voxels;
  }

  if (kind === "fence_enclosure") {
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        const onPerimeter = Math.abs(dx) === 3 || Math.abs(dz) === 3;
        if (!onPerimeter) continue;
        if (dx === 0 && dz === 3) continue;
        voxels.push({ dx, dy: 1, dz });
      }
    }
    return voxels;
  }

  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      voxels.push({ dx, dy: 1, dz });
    }
  }
  return voxels;
}

export class BlueprintBuilder {
  private revision = 0;
  private activeBlueprint: BlueprintDefinition | null = null;

  getActive(): BlueprintDefinition | null {
    return this.activeBlueprint;
  }

  clear(): void {
    this.activeBlueprint = null;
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
    const rawVoxels =
      params.kind === "custom" && params.voxels && params.voxels.length > 0
        ? params.voxels.slice(0, 400)
        : generatePresetVoxels(params.kind, params.length);

    // Preserve layer-internal support order while building strictly bottom-up by `dy`.
    const sortedVoxels = [...rawVoxels].sort((a, b) => a.dy - b.dy);

    const origin =
      params.originX !== undefined && params.originZ !== undefined
        ? this.resolveGroundOrigin(bot, params.originX, params.originY, params.originZ)
        : this.findClearSiteNear(bot, sortedVoxels);

    this.activeBlueprint = {
      name: params.name.trim() || params.kind,
      kind: params.kind,
      origin,
      revision: ++this.revision,
      material:
        params.material?.trim() ||
        BUILDING_MATERIAL_PRIORITY.find((name) => countInventoryItem(bot, name) > 0) ||
        "oak_planks",
      voxels: sortedVoxels,
    };
    return this.activeBlueprint;
  }

  /** Re-evaluate the entire team result, including cells someone else changed. */
  evaluateProgress(bot: Bot, store: ObservationStore): BlueprintProgress | null {
    const plan = this.activeBlueprint;
    if (!plan) return null;
    const cells: BlueprintProgress["cells"] = [];
    const missing: Record<string, number> = {};
    let placed = 0,
      unknown = 0,
      conflicts = 0;
    for (const voxel of plan.voxels) {
      const pos = plan.origin.offset(voxel.dx, voxel.dy, voxel.dz);
      const block = bot.blockAt(pos);
      const expected = voxel.block || plan.material;
      const properties = block?.getProperties?.() as Record<string, unknown> | undefined;
      const matches =
        block?.name === expected &&
        Object.entries(voxel.properties ?? {}).every(([key, value]) => properties?.[key] === value);
      if (matches) {
        placed++;
        continue;
      }
      const state = !block
        ? "unknown"
        : block.name === "air" || block.name === "cave_air"
          ? "empty"
          : "conflict";
      if (state === "unknown") unknown++;
      if (state === "conflict") conflicts++;
      if (state === "empty") missing[expected] = (missing[expected] ?? 0) + 1;
      const supported =
        state === "empty" &&
        [
          [0, -1, 0],
          [1, 0, 0],
          [-1, 0, 0],
          [0, 0, 1],
          [0, 0, -1],
          [0, 1, 0],
        ].some(([x, y, z]) => bot.blockAt(pos.offset(x!, y!, z!))?.boundingBox === "block");
      cells.push({
        pos,
        ref: store.blockRef(pos),
        expected,
        properties: voxel.properties,
        actual: block?.name ?? null,
        state,
        supported,
      });
    }
    const total = plan.voxels.length;
    return {
      name: plan.name,
      kind: plan.kind,
      revision: plan.revision,
      origin: plan.origin.clone(),
      material: plan.material,
      placed,
      total,
      remaining: total - placed,
      unknown,
      conflicts,
      missing,
      cells,
      pctDone: total ? Math.round((100 * placed) / total) : 0,
      readyToBuildNow: cells.some(
        (cell) => cell.supported && !cell.properties && countInventoryItem(bot, cell.expected) > 0,
      ),
      complete: placed === total && total > 0,
    };
  }

  private resolveGroundOrigin(bot: Bot, x: number, y: number | undefined, z: number): Vec3 {
    const roundedX = Math.round(x);
    const roundedZ = Math.round(z);
    if (y !== undefined) {
      let roundedY = Math.round(y);
      const currentBlock = bot.blockAt(new Vec3(roundedX, roundedY, roundedZ));
      if (currentBlock && REPLACEABLE_BLOCK_NAMES.has(currentBlock.name)) {
        for (let drop = 1; drop <= 3; drop++) {
          const below = bot.blockAt(new Vec3(roundedX, roundedY - drop, roundedZ));
          if (below && !REPLACEABLE_BLOCK_NAMES.has(below.name)) {
            roundedY -= drop;
            break;
          }
        }
      }
      return new Vec3(roundedX, roundedY, roundedZ);
    }

    const referenceY = Math.floor(bot.entity.position.y);
    for (let dy = 3; dy >= -4; dy--) {
      const supportBlock = bot.blockAt(new Vec3(roundedX, referenceY + dy, roundedZ));
      const aboveBlock = bot.blockAt(new Vec3(roundedX, referenceY + dy + 1, roundedZ));
      if (
        supportBlock &&
        !REPLACEABLE_BLOCK_NAMES.has(supportBlock.name) &&
        aboveBlock &&
        REPLACEABLE_BLOCK_NAMES.has(aboveBlock.name)
      ) {
        return new Vec3(roundedX, referenceY + dy, roundedZ);
      }
    }
    return new Vec3(roundedX, referenceY - 1, roundedZ);
  }

  /**
   * Scores nearby candidate origins and selects open, flat ground with clear air above and
   * zero overlap with existing constructed blocks.
   */
  private findClearSiteNear(bot: Bot, voxels: VoxelSpec[]): Vec3 {
    const baseCell = bot.entity.position.floored();
    let bestOrigin = this.resolveGroundOrigin(bot, baseCell.x + 5, undefined, baseCell.z);
    let bestScore = Number.NEGATIVE_INFINITY;

    const candidateOffsets: Array<[number, number]> = [
      [8, 0],
      [-8, 0],
      [0, -8],
      [0, 8],
      [8, -8],
      [-8, -8],
      [8, 8],
      [-8, 8],
      [11, 0],
      [-11, 0],
      [0, -11],
      [0, 11],
      [10, -5],
      [-10, -5],
    ];

    for (const [offsetX, offsetZ] of candidateOffsets) {
      const origin = this.resolveGroundOrigin(
        bot,
        baseCell.x + offsetX,
        undefined,
        baseCell.z + offsetZ,
      );
      let score = 0;
      let overlapsBuiltStructure = false;

      for (let dx = -6; dx <= 6 && !overlapsBuiltStructure; dx++) {
        for (let dz = -6; dz <= 6 && !overlapsBuiltStructure; dz++) {
          for (let dy = 0; dy <= 5; dy++) {
            const block = bot.blockAt(origin.offset(dx, dy, dz));
            if (block && isExistingBuiltBlock(block.name)) {
              overlapsBuiltStructure = true;
              break;
            }
          }
        }
      }
      if (overlapsBuiltStructure) {
        score -= 500;
      }

      for (const voxel of voxels) {
        const cellBlock = bot.blockAt(origin.offset(voxel.dx, voxel.dy, voxel.dz));
        if (cellBlock && REPLACEABLE_BLOCK_NAMES.has(cellBlock.name)) {
          score += 2;
        } else {
          score -= 8;
        }
        if (voxel.dy === 1) {
          const floorBlock = bot.blockAt(origin.offset(voxel.dx, 0, voxel.dz));
          if (
            floorBlock &&
            !REPLACEABLE_BLOCK_NAMES.has(floorBlock.name) &&
            floorBlock.name !== "water" &&
            floorBlock.name !== "lava"
          ) {
            score += 3;
          } else {
            score -= 6;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestOrigin = origin;
      }
    }

    return bestOrigin;
  }
}
