/**
 * Action Skill (`action/skills/building/blueprint_linter.ts`) — Fast deterministic pre-construction
 * architectural, fluid-physics, chest-lid, sign, and warehouse-aware supply-chain linter.
 *
 * Runs automatically on every `design_blueprint` save/edit (< 15ms) so the Brain catches:
 * - Floating sections, blocked doors, dark interiors, and protected-block collisions;
 * - Uncontained `water`/`lava` spills and dangerous water-before-lava phase ordering (e.g. cobble gens);
 * - Opaque blocks occluding chest lids;
 * - Unified warehouse-aware 4-way material readiness via `knowledge/materials.ts`.
 */

import type { Bot } from "mineflayer";
import {
  isAirBlock,
  isChestLidOccludingBlock,
  isFluidBlock,
  isProtectedClearBlock,
  isSignBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import { estimateMaterials } from "../../../knowledge/materials.js";
import { blockToInventoryItemName } from "../../../knowledge/placement.js";
import { searchAllRecipes } from "../../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { SIGN_MAX_LINE_LENGTH, SIGN_MAX_LINES } from "../../../observation/decode/signs.js";
import { readInventory } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { BlueprintDefinition, VoxelSpec } from "./building_compiler.js";

const LIGHT_SOURCE_BLOCKS = new Set([
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "lantern",
  "soul_lantern",
  "campfire",
  "soul_campfire",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "jack_o_lantern",
  "redstone_lamp",
  "end_rod",
  "ochre_froglight",
  "verdant_froglight",
  "pearlescent_froglight",
  "beacon",
  "candle",
]);

const NATURAL_TERRAIN_BLOCKS = new Set([
  "grass_block",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "podzol",
  "mycelium",
  "mud",
  "stone",
  "andesite",
  "diorite",
  "granite",
  "deepslate",
  "sand",
  "red_sand",
  "sandstone",
  "gravel",
  "clay",
  "terracotta",
  "snow_block",
  "ice",
  "packed_ice",
  "water",
]);

export interface BlueprintLintReport {
  ok: boolean;
  mode: "build" | "demolish";
  errors: string[];
  warnings: string[];
  metrics: {
    total_cells: number;
    solid_cells: number;
    air_cells: number;
    fluid_cells: number;
    phases: number;
    bounds: {
      min: [number, number, number];
      max: [number, number, number];
      size: [number, number, number];
    };
    doors: number;
    light_sources: number;
    floating_cells: number;
    terrain_collisions: number;
    structure_collisions: number;
    protected_collisions: number;
  };
  materials: {
    total_needed: Record<string, number>;
    in_inventory: Record<string, number>;
    in_known_chests: Record<string, number>;
    craftable_from_carried: Record<string, number>;
    raw_shortage: Record<string, number>;
    reusable_buckets_note?: string;
  };
}

const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
const NEIGHBORS_6: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const CARDINALS_4: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function isLightSource(blockName: string): boolean {
  return LIGHT_SOURCE_BLOCKS.has(blockName) || blockName.endsWith("_candle");
}

function isNaturalTerrain(blockName: string): boolean {
  return (
    NATURAL_TERRAIN_BLOCKS.has(blockName) ||
    REPLACEABLE_BLOCK_NAMES.has(blockName) ||
    blockName.endsWith("_leaves") ||
    blockName.endsWith("_log") ||
    blockName.endsWith("_ore")
  );
}

/**
 * Runs structural, circulation, lighting, fluid-physics, chest-lid, sign, collision, and unified
 * warehouse-aware 4-way material readiness checks on `plan`.
 */
export function lintBlueprint(
  bot: Bot,
  plan: BlueprintDefinition,
  store?: ObservationStore,
): BlueprintLintReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cellMap = new Map<string, VoxelSpec>();

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let solidCells = 0;
  let airCells = 0;
  let fluidCells = 0;
  let doors = 0;
  const distinctPhases = new Set<number>();
  const lightPositions: Array<[number, number, number]> = [];
  const neededItems: Record<string, number> = {};
  const fluidVoxels: VoxelSpec[] = [];

  for (const v of plan.voxels) {
    cellMap.set(cellKey(v.dx, v.dy, v.dz), v);
    distinctPhases.add(v.phase ?? 0);
    if (v.dx < minX) minX = v.dx;
    if (v.dy < minY) minY = v.dy;
    if (v.dz < minZ) minZ = v.dz;
    if (v.dx > maxX) maxX = v.dx;
    if (v.dy > maxY) maxY = v.dy;
    if (v.dz > maxZ) maxZ = v.dz;

    if (isAirBlock(v.block)) {
      airCells++;
    } else {
      solidCells++;
      if (isFluidBlock(v.block)) {
        fluidCells++;
        fluidVoxels.push(v);
      }
      if (isLightSource(v.block)) lightPositions.push([v.dx, v.dy, v.dz]);
      if (v.block.endsWith("_door") && v.properties?.half !== "upper") doors++;
      if (v.properties?.half !== "upper" && v.properties?.part !== "head") {
        const itemName = blockToInventoryItemName(v.block);
        neededItems[itemName] = (neededItems[itemName] ?? 0) + 1;
      }
    }
  }

  const hasBlockAt = typeof bot.blockAt === "function";

  /** Returns the effective block name at relative `(dx, dy, dz)` after blueprint placement. */
  const effectiveBlockAt = (dx: number, dy: number, dz: number): string | null => {
    const planned = cellMap.get(cellKey(dx, dy, dz));
    if (planned) return planned.block;
    if (!hasBlockAt) return null;
    const live = bot.blockAt(plan.origin.offset(dx, dy, dz));
    return live?.name ?? null;
  };

  /** True when relative `(dx, dy, dz)` will be a solid non-fluid containment block. */
  const isSolidContainmentAt = (dx: number, dy: number, dz: number): boolean => {
    const planned = cellMap.get(cellKey(dx, dy, dz));
    if (planned) {
      return !isAirBlock(planned.block) && !isFluidBlock(planned.block) && !REPLACEABLE_BLOCK_NAMES.has(planned.block);
    }
    if (!hasBlockAt) return false;
    const live = bot.blockAt(plan.origin.offset(dx, dy, dz));
    return Boolean(live && !isAirBlock(live.name) && !isFluidBlock(live.name) && !REPLACEABLE_BLOCK_NAMES.has(live.name));
  };

  // 1. Live world collision check (natural terrain vs player structures vs protected containers).
  let terrainCollisions = 0;
  let structureCollisions = 0;
  let protectedCollisions = 0;
  const protectedExamples: string[] = [];

  if (hasBlockAt) {
    for (const v of plan.voxels) {
      const worldPos = plan.origin.offset(v.dx, v.dy, v.dz);
      const live = bot.blockAt(worldPos);
      if (!live || REPLACEABLE_BLOCK_NAMES.has(live.name)) continue;
      if (live.name === v.block) continue;
      if (isProtectedClearBlock(live.name)) {
        protectedCollisions++;
        if (protectedExamples.length < 4) {
          protectedExamples.push(`${live.name}@(${worldPos.x},${worldPos.y},${worldPos.z})`);
        }
      } else if (isNaturalTerrain(live.name)) {
        terrainCollisions++;
      } else {
        structureCollisions++;
      }
    }
  }

  if (protectedCollisions > 0) {
    warnings.push(
      `${protectedCollisions} cell(s) overlap existing container/utility block(s) (${protectedExamples.join(", ")}) — omit those cells to keep them intact.`,
    );
  }
  if (structureCollisions > 0 && plan.mode !== "demolish") {
    warnings.push(
      `${structureCollisions} cell(s) overlap existing non-natural block(s) (renovation/replacement).`,
    );
  }

  // 2. Structural connectivity (3D BFS from grounded cells).
  let floatingCells = 0;
  if (solidCells > 0 && plan.mode === "build") {
    let minSolidY = Infinity;
    for (const v of plan.voxels) {
      if (!isAirBlock(v.block) && v.dy < minSolidY) minSolidY = v.dy;
    }
    const anchored = new Set<string>();
    const queue: VoxelSpec[] = [];
    for (const v of plan.voxels) {
      if (isAirBlock(v.block)) continue;
      // Only treat `dy === minSolidY` as anchored automatically when offline (`!hasBlockAt`).
      // In a live world, check actual 6-neighbor solid contact so overhanging eaves are detected accurately.
      let isAnchored = !hasBlockAt && v.dy === minSolidY;
      if (!isAnchored && hasBlockAt) {
        for (const [nx, ny, nz] of NEIGHBORS_6) {
          if (cellMap.has(cellKey(v.dx + nx, v.dy + ny, v.dz + nz))) continue;
          const liveNeighbor = bot.blockAt(plan.origin.offset(v.dx + nx, v.dy + ny, v.dz + nz));
          if (liveNeighbor && !REPLACEABLE_BLOCK_NAMES.has(liveNeighbor.name)) {
            isAnchored = true;
            break;
          }
        }
      }
      if (isAnchored) {
        const k = cellKey(v.dx, v.dy, v.dz);
        anchored.add(k);
        queue.push(v);
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      for (const [nx, ny, nz] of NEIGHBORS_6) {
        const nk = cellKey(cur.dx + nx, cur.dy + ny, cur.dz + nz);
        if (anchored.has(nk)) continue;
        const neighbor = cellMap.get(nk);
        if (neighbor && !isAirBlock(neighbor.block)) {
          anchored.add(nk);
          queue.push(neighbor);
        }
      }
    }
    floatingCells = solidCells - anchored.size;
    if (floatingCells > 0) {
      warnings.push(
        `${floatingCells} floating overhang cell(s); auto-scaffolding will back them if scaffold blocks are carried.`,
      );
    }
  }

  // 3. Door upper-half & approach circulation check.
  for (const v of plan.voxels) {
    if (!v.block.endsWith("_door") || v.properties?.half === "upper") continue;
    const above = cellMap.get(cellKey(v.dx, v.dy + 1, v.dz));
    if (above && !isAirBlock(above.block) && above.block !== v.block) {
      errors.push(
        `Door at rel (${v.dx},${v.dy},${v.dz}) has solid '${above.block}' blocking its upper half at dy=${v.dy + 1}.`,
      );
    }
    const facing = typeof v.properties?.facing === "string" ? v.properties.facing : "north";
    const [fx, fz] =
      facing === "north"
        ? [0, -1]
        : facing === "south"
          ? [0, 1]
          : facing === "east"
            ? [1, 0]
            : [-1, 0];
    for (const side of [1, -1]) {
      const sx = v.dx + fx * side;
      const sz = v.dz + fz * side;
      const foot = cellMap.get(cellKey(sx, v.dy, sz));
      const head = cellMap.get(cellKey(sx, v.dy + 1, sz));
      if (
        (foot &&
          !isAirBlock(foot.block) &&
          !foot.block.endsWith("_door") &&
          !foot.block.endsWith("_fence_gate") &&
          !foot.block.endsWith("_stairs") &&
          !foot.block.endsWith("_slab") &&
          !foot.block.endsWith("_carpet") &&
          !foot.block.endsWith("_pressure_plate") &&
          foot.block !== "ladder" &&
          foot.block !== "scaffolding") ||
        (head &&
          !isAirBlock(head.block) &&
          !head.block.endsWith("_door") &&
          head.block !== "ladder" &&
          head.block !== "scaffolding")
      ) {
        warnings.push(
          `Door at rel (${v.dx},${v.dy},${v.dz}) has '${(foot && !isAirBlock(foot.block) ? foot.block : head?.block) ?? "block"}' on approach (${sx},${v.dy},${sz}).`,
        );
      }
    }
  }

  // 4. Physical Fluid Containment & Water-Before-Lava Phasing Checks (prevents spills & obsidian bugs).
  if (fluidVoxels.length > 0 && plan.mode === "build") {
    const isWalledPitAt = (px: number, py: number, pz: number): boolean =>
      isSolidContainmentAt(px, py - 2, pz) &&
      CARDINALS_4.every(([dx, dz]) => isSolidContainmentAt(px + dx, py - 1, pz + dz));

    /**
     * Bounded Minecraft fluid-flow BFS from `(fv.dx, fv.dy, fv.dz)`: verifies that fluid spreads
     * only inside solid walls + floors (or walled 1-block step-down pits) and never escapes the basin.
     */
    const checkFluidBasinContainment = (fv: VoxelSpec): string | null => {
      const maxSpread = fv.block === "water" ? 7 : 3;
      const visited = new Set<string>([cellKey(fv.dx, fv.dy, fv.dz)]);
      const queue: Array<{ x: number; z: number; dist: number; fromDir?: string }> = [
        { x: fv.dx, z: fv.dy === fv.dy ? fv.dz : fv.dz, dist: 0 },
      ];
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head]!;
        const hasFloor = isSolidContainmentAt(cur.x, fv.dy - 1, cur.z);
        const hasPit = !hasFloor && isWalledPitAt(cur.x, fv.dy, cur.z);
        if (!hasFloor && !hasPit) {
          return `Fluid '${fv.block}' at rel (${fv.dx},${fv.dy},${fv.dz}) has no solid floor/walled pit at rel (${cur.x},${fv.dy - 1},${cur.z}); add containment first.`;
        }
        // Water entering a walled 1-block step-down pit stops flowing horizontally further at dy!
        if (hasPit && cur.dist > 0) continue;

        for (const [nx, nz] of CARDINALS_4) {
          const sx = cur.x + nx;
          const sz = cur.z + nz;
          const sk = cellKey(sx, fv.dy, sz);
          if (visited.has(sk)) continue;
          if (isSolidContainmentAt(sx, fv.dy, sz)) {
            const wallPlan = cellMap.get(sk);
            if (cur.dist === 0 && wallPlan && (wallPlan.phase ?? 0) > (fv.phase ?? 0)) {
              return `Fluid '${fv.block}' at rel (${fv.dx},${fv.dy},${fv.dz}) (phase ${fv.phase ?? 0}) precedes its containment wall at rel (${sx},${fv.dy},${sz}) (phase ${wallPlan.phase ?? 0}).`;
            }
            continue;
          }
          // Check whether this open neighbor belongs to the planned basin/channel.
          const plannedHere = cellMap.has(sk);
          const nextDist = cur.dist + 1;
          if (!plannedHere || nextDist > maxSpread) {
            return `Fluid '${fv.block}' at rel (${fv.dx},${fv.dy},${fv.dz}) is uncontained on side (${sx},${fv.dy},${sz}) and would spill; add a solid wall or contained basin.`;
          }
          visited.add(sk);
          queue.push({ x: sx, z: sz, dist: nextDist });
        }
      }
      return null;
    };

    for (const fv of fluidVoxels) {
      const fPhase = fv.phase ?? 0;
      const floorPlan = cellMap.get(cellKey(fv.dx, fv.dy - 1, fv.dz));
      if (floorPlan && !isAirBlock(floorPlan.block) && (floorPlan.phase ?? 0) > fPhase) {
        errors.push(
          `Fluid '${fv.block}' at rel (${fv.dx},${fv.dy},${fv.dz}) (phase ${fPhase}) precedes its floor block (phase ${floorPlan.phase ?? 0}).`,
        );
      }
      const containmentError = checkFluidBasinContainment(fv);
      if (containmentError) errors.push(containmentError);
    }

    // Water-before-lava phase ordering check for nearby interacting fluids (cobble/stone/basalt gens).
    const waterVoxels = fluidVoxels.filter((v) => v.block === "water");
    const lavaVoxels = fluidVoxels.filter((v) => v.block === "lava");
    for (const wv of waterVoxels) {
      for (const lv of lavaVoxels) {
        const horizDist = Math.abs(wv.dx - lv.dx) + Math.abs(wv.dz - lv.dz);
        const vertDist = Math.abs(wv.dy - lv.dy);
        if (horizDist <= 4 && vertDist <= 1) {
          const wp = wv.phase ?? 0;
          const lp = lv.phase ?? 0;
          if (wp >= lp) {
            errors.push(
              `Fluid phase conflict: water at rel (${wv.dx},${wv.dy},${wv.dz}) (phase ${wp}) and lava at rel (${lv.dx},${lv.dy},${lv.dz}) (phase ${lp}) must use strict phasing: containment (phase 0) -> water (phase 1) -> lava (phase 2) so lava never turns into obsidian.`,
            );
          }
          // Ensure surrounding walls finish in a strictly earlier phase than water.
          for (const fv of [wv, lv]) {
            const fp = fv.phase ?? 0;
            for (const [nx, ny, nz] of NEIGHBORS_6) {
              if (ny > 0) continue;
              const nb = cellMap.get(cellKey(fv.dx + nx, fv.dy + ny, fv.dz + nz));
              if (nb && !isAirBlock(nb.block) && !isFluidBlock(nb.block) && (nb.phase ?? 0) >= fp) {
                errors.push(
                  `Fluid '${fv.block}' at rel (${fv.dx},${fv.dy},${fv.dz}) (phase ${fp}) shares or precedes containment block '${nb.block}' (phase ${nb.phase ?? 0}); put containment in phase 0, water in phase 1, and lava in phase 2.`,
                );
                break;
              }
            }
          }
        }
      }
    }
  }

  // 5. Chest lid occlusion & sign text checks.
  for (const v of plan.voxels) {
    if (v.block === "chest" || v.block === "trapped_chest" || v.block === "ender_chest") {
      const aboveName = effectiveBlockAt(v.dx, v.dy + 1, v.dz);
      if (aboveName && isChestLidOccludingBlock(aboveName)) {
        errors.push(
          `Chest '${v.block}' at rel (${v.dx},${v.dy},${v.dz}) is blocked from opening by opaque '${aboveName}' directly above at dy=${v.dy + 1}; use air, glass, slabs, stairs, or another chest above it.`,
        );
      }
    }
    if (v.signText) {
      if (!isSignBlock(v.block)) {
        errors.push(`Cell at rel (${v.dx},${v.dy},${v.dz}) attaches sign_text to non-sign '${v.block}'.`);
      } else if (
        v.signText.length > SIGN_MAX_LINES ||
        v.signText.some((line) => line.length > SIGN_MAX_LINE_LENGTH)
      ) {
        errors.push(
          `Sign at rel (${v.dx},${v.dy},${v.dz}) exceeds ${SIGN_MAX_LINES} lines or ${SIGN_MAX_LINE_LENGTH} chars per line.`,
        );
      }
    }
  }

  // 6. Enclosed interior darkness check (hostile spawn prevention).
  if (solidCells >= 24 && plan.mode === "build") {
    let darkFloorSamples = 0;
    for (const v of plan.voxels) {
      if (isAirBlock(v.block) || v.dy >= maxY - 1) continue;
      const air1 = cellMap.get(cellKey(v.dx, v.dy + 1, v.dz));
      const air2 = cellMap.get(cellKey(v.dx, v.dy + 2, v.dz));
      if ((air1 && !isAirBlock(air1.block)) || (air2 && !isAirBlock(air2.block))) continue;
      let hasRoof = false;
      for (let ry = v.dy + 3; ry <= maxY; ry++) {
        const cap = cellMap.get(cellKey(v.dx, ry, v.dz));
        if (cap && !isAirBlock(cap.block)) {
          hasRoof = true;
          break;
        }
      }
      if (!hasRoof) continue;
      const litByPlan = lightPositions.some(
        ([lx, ly, lz]) => Math.abs(lx - v.dx) + Math.abs(ly - (v.dy + 1)) + Math.abs(lz - v.dz) <= 9,
      );
      if (litByPlan) continue;
      if (hasBlockAt) {
        const liveAir = bot.blockAt(plan.origin.offset(v.dx, v.dy + 1, v.dz));
        if (
          liveAir &&
          ((typeof liveAir.light === "number" && liveAir.light >= 8) ||
            (typeof liveAir.skyLight === "number" && liveAir.skyLight >= 10))
        ) {
          continue;
        }
      }
      darkFloorSamples++;
    }
    if (darkFloorSamples > 0 && lightPositions.length === 0) {
      warnings.push(
        `Enclosed interior has ${darkFloorSamples} unlit floor cell(s) (blockLight < 8) and 0 planned light sources.`,
      );
    } else if (darkFloorSamples >= 12) {
      warnings.push(
        `Enclosed interior has ${darkFloorSamples} dark floor cell(s) > 9 blocks from any light source.`,
      );
    }
  }

  // 7. Unified warehouse-aware 4-way material readiness (delegates stock & craft math to `estimateMaterials`).
  const invTotals = store
    ? readInventory(bot, store.inventory, store.getServerItemRegistries()).totals
    : Object.fromEntries(
        bot.inventory.items().reduce<Map<string, number>>((acc, item) => {
          acc.set(item.name, (acc.get(item.name) ?? 0) + item.count);
          return acc;
        }, new Map()),
      );
  const chestTotals = store ? store.worldRecord.getAggregateContainerStock() : {};

  const inInventory: Record<string, number> = {};
  const inKnownChests: Record<string, number> = {};
  const stillNeededAfterDirectStock: Record<string, number> = {};
  for (const [item, qty] of Object.entries(neededItems)) {
    const haveInv = invTotals[item] ?? 0;
    const haveChest = chestTotals[item] ?? 0;
    if (haveInv > 0) inInventory[item] = Math.min(qty, haveInv);
    const remAfterInv = Math.max(0, qty - haveInv);
    if (remAfterInv > 0 && haveChest > 0) {
      inKnownChests[item] = Math.min(remAfterInv, haveChest);
    }
    const remTotal = Math.max(0, remAfterInv - haveChest);
    if (remTotal > 0) stillNeededAfterDirectStock[item] = remTotal;
  }

  const craftableFromCarried: Record<string, number> = {};
  let rawShortage: Record<string, number> = { ...stillNeededAfterDirectStock };

  if (Object.keys(stillNeededAfterDirectStock).length > 0) {
    try {
      const remInv: Record<string, number> = { ...invTotals };
      const remWh: Record<string, number> = { ...chestTotals };
      for (const [item, used] of Object.entries(inInventory)) {
        remInv[item] = Math.max(0, (remInv[item] ?? 0) - used);
      }
      for (const [item, used] of Object.entries(inKnownChests)) {
        remWh[item] = Math.max(0, (remWh[item] ?? 0) - used);
      }
      const combinedStock: Record<string, number> = { ...remInv };
      for (const [item, qty] of Object.entries(remWh)) {
        combinedStock[item] = (combinedStock[item] ?? 0) + qty;
      }
      const { results } = searchAllRecipes(bot, store?.serverRecipes.list() ?? [], {
        inventoryCounts: combinedStock,
        detail: true,
        limit: Number.MAX_SAFE_INTEGER,
        hasNearbyCraftingTable: true,
        itemTags: store?.getItemTags(getMinecraftRegistry(bot)),
      });
      const est = estimateMaterials(
        stillNeededAfterDirectStock,
        remInv,
        {},
        results,
        new Map(),
        [],
        { warehouseStock: remWh },
      );
      rawShortage = est.missing;
      if (Object.values(combinedStock).some((n) => n > 0)) {
        for (const [targetItem, targetQty] of Object.entries(stillNeededAfterDirectStock)) {
          let lo = 1;
          let hi = targetQty;
          let best = 0;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const check = estimateMaterials(
              { [targetItem]: mid },
              remInv,
              {},
              results,
              new Map(),
              [],
              { warehouseStock: remWh },
            );
            if (Object.keys(check.missing).length === 0) {
              best = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          if (best > 0) craftableFromCarried[targetItem] = best;
        }
      }
    } catch {
      // Keep direct shortage on very large recipe graphs.
    }
  }

  const reusableBucketsNote =
    (neededItems.water_bucket ?? 0) > 1 || (neededItems.lava_bucket ?? 0) > 1
      ? "Buckets are reusable: pouring one fluid source returns an empty bucket that can be refilled."
      : undefined;

  const boundsMin: [number, number, number] =
    Number.isFinite(minX) ? [minX, minY, minZ] : [0, 0, 0];
  const boundsMax: [number, number, number] =
    Number.isFinite(maxX) ? [maxX, maxY, maxZ] : [0, 0, 0];
  const boundsSize: [number, number, number] = [
    boundsMax[0] - boundsMin[0] + 1,
    boundsMax[1] - boundsMin[1] + 1,
    boundsMax[2] - boundsMin[2] + 1,
  ];

  return {
    ok: errors.length === 0,
    mode: plan.mode,
    errors,
    warnings,
    metrics: {
      total_cells: plan.voxels.length,
      solid_cells: solidCells,
      air_cells: airCells,
      fluid_cells: fluidCells,
      phases: Math.max(1, distinctPhases.size),
      bounds: { min: boundsMin, max: boundsMax, size: boundsSize },
      doors,
      light_sources: lightPositions.length,
      floating_cells: floatingCells,
      terrain_collisions: terrainCollisions,
      structure_collisions: structureCollisions,
      protected_collisions: protectedCollisions,
    },
    materials: {
      total_needed: neededItems,
      in_inventory: inInventory,
      in_known_chests: inKnownChests,
      craftable_from_carried: craftableFromCarried,
      raw_shortage: rawShortage,
      ...(reusableBucketsNote ? { reusable_buckets_note: reusableBucketsNote } : {}),
    },
  };
}
