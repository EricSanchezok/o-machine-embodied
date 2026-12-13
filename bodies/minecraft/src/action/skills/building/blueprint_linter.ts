/**
 * Action Skill (`action/skills/blueprint_linter.ts`) — Fast deterministic pre-construction
 * architectural linter and 4-way material readiness evaluator.
 *
 * Runs automatically on every `design_blueprint` save/edit (< 15ms) so the Brain detects floating
 * sections, blocked doors, cramped headroom, dark interiors, protected container collisions, and
 * chest/crafting readiness BEFORE placing a single block.
 */

import type { Bot } from "mineflayer";
import {
  isAirBlock,
  isProtectedClearBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import { estimateMaterials } from "../../../knowledge/materials.js";
import { blockToInventoryItemName } from "../../../knowledge/placement.js";
import { searchAllRecipes } from "../../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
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
 * Runs structural, circulation, lighting, collision, and 4-way material readiness checks on `plan`.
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
  let doors = 0;
  const lightPositions: Array<[number, number, number]> = [];
  const neededItems: Record<string, number> = {};

  for (const v of plan.voxels) {
    cellMap.set(cellKey(v.dx, v.dy, v.dz), v);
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
      if (isLightSource(v.block)) lightPositions.push([v.dx, v.dy, v.dz]);
      if (v.block.endsWith("_door") && v.properties?.half !== "upper") doors++;
      if (v.properties?.half !== "upper" && v.properties?.part !== "head") {
        const itemName = blockToInventoryItemName(v.block);
        neededItems[itemName] = (neededItems[itemName] ?? 0) + 1;
      }
    }
  }

  // 1. Live world collision check (natural terrain vs player structures vs protected containers).
  let terrainCollisions = 0;
  let structureCollisions = 0;
  let protectedCollisions = 0;
  const protectedExamples: string[] = [];
  const hasBlockAt = typeof bot.blockAt === "function";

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
      `${protectedCollisions} cell(s) overlap protected/container blocks (${protectedExamples.join(", ")}). Empty or move containers before demolishing/overwriting.`,
    );
  }
  if (structureCollisions > 0 && plan.mode !== "demolish") {
    warnings.push(
      `${structureCollisions} cell(s) collide with existing non-natural blocks; verify this renovation/overlap is intentional.`,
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
      let isAnchored = v.dy === minSolidY;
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
        `${floatingCells} solid cell(s) are detached/floating from the base structure; verify supports or add pillars/scaffolding.`,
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
        (foot && !isAirBlock(foot.block) && !foot.block.endsWith("_stairs") && !foot.block.endsWith("_slab") && !foot.block.endsWith("_carpet") && !foot.block.endsWith("_pressure_plate")) ||
        (head && !isAirBlock(head.block))
      ) {
        warnings.push(
          `Door at rel (${v.dx},${v.dy},${v.dz}) may be blocked on approach (${sx},${v.dy},${sz}).`,
        );
      }
    }
  }

  // 4. Enclosed interior darkness check (hostile spawn prevention).
  if (solidCells >= 24 && plan.mode === "build") {
    let darkFloorSamples = 0;
    for (const v of plan.voxels) {
      if (isAirBlock(v.block) || v.dy >= maxY - 1) continue;
      const air1 = cellMap.get(cellKey(v.dx, v.dy + 1, v.dz));
      const air2 = cellMap.get(cellKey(v.dx, v.dy + 2, v.dz));
      if ((air1 && !isAirBlock(air1.block)) || (air2 && !isAirBlock(air2.block))) continue;
      // Check whether there is a roof block somewhere above this floor cell inside the blueprint.
      let hasRoof = false;
      for (let ry = v.dy + 3; ry <= maxY; ry++) {
        const cap = cellMap.get(cellKey(v.dx, ry, v.dz));
        if (cap && !isAirBlock(cap.block)) {
          hasRoof = true;
          break;
        }
      }
      if (!hasRoof) continue;
      const lit = lightPositions.some(
        ([lx, ly, lz]) => Math.abs(lx - v.dx) + Math.abs(ly - (v.dy + 1)) + Math.abs(lz - v.dz) <= 9,
      );
      if (!lit) darkFloorSamples++;
    }
    if (darkFloorSamples > 0 && lightPositions.length === 0) {
      warnings.push(
        `Enclosed interior has ${darkFloorSamples} unlit floor cell(s) and 0 light sources; add torches or lanterns to prevent mob spawns.`,
      );
    } else if (darkFloorSamples >= 12) {
      warnings.push(
        `Enclosed interior still has ${darkFloorSamples} dark floor cell(s) > 9 blocks from any light source.`,
      );
    }
  }

  // 5. 4-way material readiness (inventory + known chests + craftable + raw shortage).
  const invTotals = store
    ? readInventory(bot, store.inventory, store.getServerItemRegistries()).totals
    : Object.fromEntries(
        bot.inventory.items().reduce<Map<string, number>>((acc, item) => {
          acc.set(item.name, (acc.get(item.name) ?? 0) + item.count);
          return acc;
        }, new Map()),
      );

  const chestTotals: Record<string, number> = {};
  if (store) {
    for (const container of store.worldRecord.listKnownContainers()) {
      for (const [name, qty] of Object.entries(container.items)) {
        chestTotals[name] = (chestTotals[name] ?? 0) + qty;
      }
    }
  }

  const inInventory: Record<string, number> = {};
  const inKnownChests: Record<string, number> = {};
  const stillNeededAfterInvAndChests: Record<string, number> = {};
  for (const [item, qty] of Object.entries(neededItems)) {
    const haveInv = invTotals[item] ?? 0;
    const haveChest = chestTotals[item] ?? 0;
    if (haveInv > 0) inInventory[item] = Math.min(qty, haveInv);
    const remAfterInv = Math.max(0, qty - haveInv);
    if (remAfterInv > 0 && haveChest > 0) {
      inKnownChests[item] = Math.min(remAfterInv, haveChest);
    }
    const remTotal = Math.max(0, remAfterInv - haveChest);
    if (remTotal > 0) stillNeededAfterInvAndChests[item] = remTotal;
  }

  const craftableFromCarried: Record<string, number> = {};
  let rawShortage: Record<string, number> = { ...stillNeededAfterInvAndChests };

  if (Object.keys(stillNeededAfterInvAndChests).length > 0) {
    try {
      const combinedStock: Record<string, number> = { ...invTotals };
      for (const [item, qty] of Object.entries(chestTotals)) {
        combinedStock[item] = (combinedStock[item] ?? 0) + qty;
      }
      // Subtract items already allocated directly to blueprint cells.
      for (const [item, used] of Object.entries(inInventory)) {
        combinedStock[item] = Math.max(0, (combinedStock[item] ?? 0) - used);
      }
      for (const [item, used] of Object.entries(inKnownChests)) {
        combinedStock[item] = Math.max(0, (combinedStock[item] ?? 0) - used);
      }
      const { results } = searchAllRecipes(bot, store?.serverRecipes.list() ?? [], {
        inventoryCounts: combinedStock,
        detail: true,
        limit: Number.MAX_SAFE_INTEGER,
        hasNearbyCraftingTable: true,
        itemTags: store?.getItemTags(getMinecraftRegistry(bot)),
      });
      const est = estimateMaterials(
        stillNeededAfterInvAndChests,
        combinedStock,
        {},
        results,
        new Map(),
        [],
      );
      rawShortage = est.missing;
      const hasAnyExtraStock = Object.values(combinedStock).some((n) => n > 0);
      if (hasAnyExtraStock) {
        for (const [targetItem, targetQty] of Object.entries(stillNeededAfterInvAndChests)) {
          const fullCheck = estimateMaterials(
            { [targetItem]: targetQty },
            combinedStock,
            {},
            results,
            new Map(),
            [],
          );
          if (Object.keys(fullCheck.missing).length === 0) {
            craftableFromCarried[targetItem] = targetQty;
          } else {
            // Check how many units (1..targetQty) can be crafted strictly from current stock.
            let lo = 1;
            let hi = targetQty - 1;
            let best = 0;
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              const check = estimateMaterials(
                { [targetItem]: mid },
                combinedStock,
                {},
                results,
                new Map(),
                [],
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
      }
    } catch {
      // Keep direct shortage on very large recipe graphs.
    }
  }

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
    },
  };
}
