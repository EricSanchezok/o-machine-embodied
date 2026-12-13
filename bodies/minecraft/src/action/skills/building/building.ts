/**
 * Action Skill (`action/skills/building.ts`) — Stateful active blueprint manager, unbounded
 * multi-sector progress evaluator, persistent temporary scaffold ledger, and pre-build linter hook.
 *
 * Uses `knowledge/placement.ts` as the single source of truth for `supported` and blockstate
 * verification (identical to `action/skills/blocks.ts`), eliminating 16-block truncation stalls,
 * standing-in-cell deadlocks, and wall-attached/directional block conflict loops.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import {
  blockToInventoryItemName,
  matchesExpectedBlockState,
  selectPlacementFace,
} from "../../../knowledge/placement.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { BlueprintProgress } from "../../../shared/actions.js";
import { lintBlueprint, type BlueprintLintReport } from "./blueprint_linter.js";
import {
  compileBlueprintDesign,
  designInputSchema,
  type BlueprintDefinition,
  type DesignInput,
} from "./building_compiler.js";
import { parseScaffoldCoordKey, scaffoldCoordKey } from "./scaffolding.js";

export { blockToInventoryItemName } from "../../../knowledge/placement.js";
export type { BlueprintLintReport } from "./blueprint_linter.js";
export type { BlueprintDefinition, DesignInput, VoxelSpec } from "./building_compiler.js";

export class BlueprintBuilder {
  private revision = 0;
  private active: BlueprintDefinition | null = null;
  private scaffoldCells = new Set<string>();
  private lastSurvey?: {
    plan: BlueprintDefinition;
    store: ObservationStore;
    key: string;
    progress: BlueprintProgress;
  };

  getActive(): BlueprintDefinition | null {
    this.syncActiveScaffoldCells();
    return this.active;
  }

  getScaffoldCells(): Set<string> {
    return this.scaffoldCells;
  }

  private syncActiveScaffoldCells(): void {
    if (this.active) {
      this.active.scaffoldCells = [...this.scaffoldCells];
    }
  }

  recordScaffoldCell(pos: { x: number; y: number; z: number }): void {
    this.scaffoldCells.add(scaffoldCoordKey(pos));
    this.syncActiveScaffoldCells();
    this.lastSurvey = undefined;
  }

  removeScaffoldCell(pos: { x: number; y: number; z: number }): void {
    this.scaffoldCells.delete(scaffoldCoordKey(pos));
    this.syncActiveScaffoldCells();
    this.lastSurvey = undefined;
  }

  getSolidFootprint(): Set<string> {
    const out = new Set<string>();
    const plan = this.active;
    if (!plan) return out;
    for (const v of plan.voxels) {
      if (v.block !== "air") {
        out.add(
          scaffoldCoordKey({
            x: plan.origin.x + v.dx,
            y: plan.origin.y + v.dy,
            z: plan.origin.z + v.dz,
          }),
        );
      }
    }
    return out;
  }

  invalidateSurveyCache(): void {
    this.syncActiveScaffoldCells();
    this.lastSurvey = undefined;
  }

  clear(): void {
    this.active = null;
    this.scaffoldCells.clear();
    this.lastSurvey = undefined;
  }

  restore(bot: Bot, saved: BlueprintDefinition): void {
    const { origin, voxels, name, revision, material, mode, scaffoldCells } = saved;
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      throw new Error("Invalid saved revision.");
    }
    const parsed = designInputSchema.parse({
      originX: origin.x,
      originY: origin.y,
      originZ: origin.z,
      voxels,
      name,
      material,
      mode,
    });
    this.revision = Math.max(this.revision, revision);
    this.scaffoldCells = new Set(Array.isArray(scaffoldCells) ? scaffoldCells : []);
    this.active = {
      ...compileBlueprintDesign(bot, parsed),
      revision,
      scaffoldCells: [...this.scaffoldCells],
    };
    this.lastSurvey = undefined;
  }

  registerBlueprint(bot: Bot, params: DesignInput): BlueprintDefinition {
    const input = designInputSchema.parse(params);
    if (input.editRevision !== undefined && input.editRevision !== this.active?.revision) {
      throw new Error("The design changed. Inspect the current revision before editing.");
    }
    const base = input.editRevision ? this.active! : undefined;
    const compiled = compileBlueprintDesign(bot, input, base);
    if (!base) {
      this.scaffoldCells.clear();
    }
    this.active = {
      ...compiled,
      revision: ++this.revision,
      scaffoldCells: [...this.scaffoldCells],
    };
    this.lastSurvey = undefined;
    return this.active;
  }

  lintActive(bot: Bot, store?: ObservationStore): BlueprintLintReport | null {
    if (!this.active) return null;
    return lintBlueprint(bot, this.active, store);
  }

  evaluateProgress(
    bot: Bot,
    store: ObservationStore,
    page?: { offset: number; limit: number },
  ): BlueprintProgress | null {
    const plan = this.active;
    if (!plan) return null;

    const here = bot.entity.position;
    const feet = here.floored();
    const invTotals = new Map<string, number>();
    for (const item of bot.inventory.items()) {
      invTotals.set(item.name, (invTotals.get(item.name) ?? 0) + item.count);
    }
    const invSig = [...invTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([n, c]) => `${n}:${c}`)
      .join(",");

    // Prune scaffold entries that are already cleared in the live world.
    for (const key of [...this.scaffoldCells]) {
      const pos = parseScaffoldCoordKey(key);
      if (!pos) {
        this.scaffoldCells.delete(key);
        continue;
      }
      const blk = bot.blockAt(pos);
      if (blk && isAirBlock(blk.name)) {
        this.scaffoldCells.delete(key);
        this.syncActiveScaffoldCells();
      }
    }

    const cacheKey =
      !page && store.channels.has("map_chunk")
        ? `${store.connection}|${store.world}|${store.blockVersion}|${feet.x},${feet.y},${feet.z}|s:${this.scaffoldCells.size}|${invSig}`
        : undefined;
    if (
      cacheKey &&
      this.lastSurvey?.plan === plan &&
      this.lastSurvey.store === store &&
      this.lastSurvey.key === cacheKey
    ) {
      return this.lastSurvey.progress;
    }

    const footprint = new Set<string>();
    const solidFootprint = new Set<string>();
    const cells: BlueprintProgress["cells"] = [];
    const missing: Record<string, number> = {};
    let placed = 0;
    let unknown = 0;
    let conflicts = 0;
    let clear = 0;
    let activeLayerY: number | null = null;
    let nearestActionableCell: Vec3 | null = null;
    let nearestActionableDist = Infinity;
    let nearestUnloadedCell: Vec3 | null = null;
    let nearestUnloadedDist = Infinity;
    let needsScaffoldAt: Vec3 | null = null;
    let nearestScaffoldDist = Infinity;
    const local: Array<{ index: number; distance: number; worldY: number }> = [];
    const total = plan.voxels.length;

    const isSolidSupportAt = (worldPos: Vec3) => (dx: number, dy: number, dz: number): boolean => {
      const neighbor = bot.blockAt(worldPos.offset(dx, dy, dz));
      return Boolean(neighbor && !REPLACEABLE_BLOCK_NAMES.has(neighbor.name));
    };

    for (let index = 0; index < total; index++) {
      const v = plan.voxels[index]!;
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      const coordStr = `${pos.x},${pos.y},${pos.z}`;
      const dist = here.distanceTo(pos);
      if (dist <= 64) footprint.add(coordStr);
      if (!isAirBlock(v.block)) solidFootprint.add(coordStr);

      const block = bot.blockAt(pos);
      const isAir = Boolean(block && isAirBlock(block.name));
      const isPlaceableSpace = Boolean(
        block && (isAir || (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name))),
      );
      const matches = Boolean(
        block &&
          matchesExpectedBlockState(
            block.name,
            block.getProperties() as Record<string, unknown>,
            v.block,
            v.properties,
          ),
      );
      if (matches) {
        placed++;
        continue;
      }

      if (!block) {
        unknown++;
        if (dist < nearestUnloadedDist) {
          nearestUnloadedDist = dist;
          nearestUnloadedCell = pos;
        }
      } else if (v.block === "air") {
        clear++;
      } else if (!isPlaceableSpace) {
        conflicts++;
      }

      if (
        block &&
        v.block !== "air" &&
        v.properties?.half !== "upper" &&
        v.properties?.part !== "head"
      ) {
        const itemName = blockToInventoryItemName(v.block);
        missing[itemName] = (missing[itemName] ?? 0) + 1;
      }

      if (block) {
        if (plan.mode === "demolish") {
          activeLayerY = activeLayerY === null ? pos.y : Math.max(activeLayerY, pos.y);
        } else {
          activeLayerY = activeLayerY === null ? pos.y : Math.min(activeLayerY, pos.y);
        }
        if (dist < nearestActionableDist) {
          nearestActionableDist = dist;
          nearestActionableCell = pos;
        }
      }

      if (page) {
        if (index >= page.offset && index < page.offset + page.limit) {
          local.push({ index, distance: 0, worldY: pos.y });
        }
      } else if (block && dist <= 24) {
        local.push({ index, distance: dist, worldY: pos.y });
      }
    }

    if (!page) {
      // Order by topological layer band (bottom-up for build, top-down for demolish), then distance.
      local.sort((a, b) => {
        const bandA = Math.floor(a.worldY / 3);
        const bandB = Math.floor(b.worldY / 3);
        if (bandA !== bandB) {
          return plan.mode === "demolish" ? bandB - bandA : bandA - bandB;
        }
        return a.distance - b.distance || a.index - b.index;
      });
    }

    let ready = false;
    let hasReachableActionNow = false;
    const bandMinY = activeLayerY ?? feet.y;
    const bandMaxY = activeLayerY !== null ? activeLayerY + 3 : feet.y + 4;
    for (const { index } of local) {
      const v = plan.voxels[index]!;
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      // Enforce strict bottom-up (build) / top-down (demolish) vertical band gating so Cerebellum
      // finishes lower floors before getting distracted by unreachable upper-story rows.
      if (!page && activeLayerY !== null) {
        if (plan.mode === "demolish" ? pos.y < activeLayerY - 3 : pos.y > bandMaxY) {
          continue;
        }
      }
      const block = bot.blockAt(pos);
      const isAir = Boolean(block && isAirBlock(block.name));
      const isPlaceableSpace = Boolean(
        block && (isAir || (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name))),
      );
      const state = !block
        ? "unknown"
        : v.block === "air"
          ? "clear"
          : isPlaceableSpace
            ? "empty"
            : "conflict";
      // Single-source support validation matching `placeBlockAtPosition` 1:1.
      const faceRecord =
        state === "empty"
          ? selectPlacementFace(v.block, v.properties ?? {}, isSolidSupportAt(pos))
          : null;
      const supported = faceRecord !== null;
      const itemName = blockToInventoryItemName(v.block);
      const buildable =
        supported &&
        v.properties?.half !== "upper" &&
        v.properties?.part !== "head" &&
        countInventoryItem(bot, itemName) > 0;
      const actionable = buildable || state === "clear" || state === "conflict";
      ready ||= buildable;

      // Determine whether a side/bottom support face exists (visible from below up to +4y) vs
      // top-face-only support (requires eyes above `pos.y`, i.e., `pos.y <= feet.y + 1`).
      const hasNonTopSupport =
        state === "empty" &&
        selectPlacementFace(
          v.block,
          v.properties ?? {},
          (dx, dy, dz) => dy !== -1 && isSolidSupportAt(pos)(dx, dy, dz),
        ) !== null;
      const maxReachableY =
        state === "empty" && !hasNonTopSupport ? feet.y + 1 : feet.y + 4;
      const verticallyReachable = pos.y <= maxReachableY;

      if (actionable) {
        if (verticallyReachable) {
          hasReachableActionNow = true;
        } else {
          const dist = here.distanceTo(pos);
          if (dist < nearestScaffoldDist) {
            nearestScaffoldDist = dist;
            needsScaffoldAt = pos;
          }
        }
      }

      // When inspecting live construction options (!page), withhold vertically unreachable cells
      // that require scaffolding so Cerebellum picks reachable lower work or `scaffold_up` cleanly.
      if (!page && actionable && !verticallyReachable) {
        continue;
      }

      if (page || cells.length < 32 || buildable || state === "clear" || state === "conflict") {
        cells.push({
          index,
          pos,
          ref: store.blockRef(pos),
          expected: itemName,
          expectedBlock: v.block,
          properties: v.properties,
          actual: block?.name ?? null,
          actualProperties: v.properties && block ? block.getProperties() : undefined,
          state,
          supported,
        });
      }
      if (!page && cells.length >= 96) break;
    }
    void bandMinY;

    // Only request scaffold climbing when elevated cells exist AND no lower reachable work remains.
    if (hasReachableActionNow) {
      needsScaffoldAt = null;
    }

    // Highest temporary scaffold cell for top-down cleanup.
    let nextScaffoldClearCell: Vec3 | null = null;
    if (this.scaffoldCells.size > 0) {
      let bestY = -Infinity;
      for (const key of this.scaffoldCells) {
        const pos = parseScaffoldCoordKey(key);
        if (!pos) continue;
        if (pos.y > bestY) {
          bestY = pos.y;
          nextScaffoldClearCell = pos;
        }
      }
    }

    const complete = placed === total && this.scaffoldCells.size === 0;
    const progress: BlueprintProgress = {
      name: plan.name,
      mode: plan.mode,
      revision: plan.revision,
      origin: plan.origin.clone(),
      material: plan.material,
      placed,
      total,
      remaining: total - placed,
      unknown,
      conflicts,
      clear,
      missing,
      activeLayerY,
      nearestActionableCell,
      nearestUnloadedCell,
      needsScaffoldAt,
      scaffoldCount: this.scaffoldCells.size,
      nextScaffoldClearCell,
      cells,
      pctDone: Math.floor((100 * placed) / total),
      readyToBuildNow: ready,
      complete,
    };
    Object.defineProperty(progress, "footprint", { value: footprint, enumerable: false });
    Object.defineProperty(progress, "solidFootprint", { value: solidFootprint, enumerable: false });
    this.lastSurvey = cacheKey ? { plan, store, key: cacheKey, progress } : undefined;
    return progress;
  }
}
