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
import {
  isAirBlock,
  isDoorLikeBlock,
  isFluidBlock,
  isFluidSourceBlock,
  isSignBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import {
  blockToInventoryItemName,
  matchesExpectedBlockState,
  selectPlacementFace,
} from "../../../knowledge/placement.js";
import { readBlockSignText, signLinesMatch } from "../../../observation/decode/signs.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { BlueprintProgress } from "../../../shared/actions.js";
import { getBlockInteractionRange } from "../../../shared/mineflayer_ext.js";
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
  private lastCompleted: BlueprintDefinition | null = null;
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

  getLastCompleted(): BlueprintDefinition | null {
    return this.lastCompleted;
  }

  /**
   * Transitions the active blueprint into the completed archive so finished structures are never
   * re-diffed against subsequent player/teammate renovations or resurrected on restart.
   */
  markCompleted(nowMs = Date.now()): BlueprintDefinition | null {
    if (!this.active) return this.lastCompleted;
    this.lastCompleted = {
      ...this.active,
      status: "completed",
      completedAtMs: nowMs,
      scaffoldCells: [],
    };
    this.active = null;
    this.scaffoldCells.clear();
    this.lastSurvey = undefined;
    return this.lastCompleted;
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
    this.lastCompleted = null;
    this.scaffoldCells.clear();
    this.lastSurvey = undefined;
  }

  restore(bot: Bot, saved: BlueprintDefinition): void {
    const { origin, voxels, name, revision, material, mode, scaffoldCells, status, completedAtMs } =
      saved;
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      throw new Error("Invalid saved revision.");
    }
    const parsed = designInputSchema.parse({
      originX: origin.x,
      originY: origin.y,
      originZ: origin.z,
      voxels: voxels.map((v) => ({
        dx: v.dx,
        dy: v.dy,
        dz: v.dz,
        block: v.block,
        ...(v.properties ? { properties: v.properties } : {}),
        ...(v.phase !== undefined ? { phase: v.phase } : {}),
        ...(v.signText ? { sign_text: v.signText } : {}),
      })),
      name,
      material,
      mode,
    });
    this.revision = Math.max(this.revision, revision);
    const compiled = compileBlueprintDesign(bot, parsed);
    if (status === "completed") {
      this.active = null;
      this.scaffoldCells.clear();
      this.lastCompleted = {
        ...compiled,
        revision,
        status: "completed",
        completedAtMs: typeof completedAtMs === "number" ? completedAtMs : undefined,
        scaffoldCells: [],
      };
      this.lastSurvey = undefined;
      return;
    }
    this.scaffoldCells = new Set(Array.isArray(scaffoldCells) ? scaffoldCells : []);
    this.active = {
      ...compiled,
      revision,
      status: "active",
      scaffoldCells: [...this.scaffoldCells],
    };
    this.lastSurvey = undefined;
  }

  /**
   * Pure offline blueprint compilation for `design_blueprint(dry_run=true)` — validates input,
   * compiles primitives/layers/voxels, and checks `editRevision` without mutating active state,
   * revision counter, scaffold ledger, or survey cache.
   */
  compileDraft(bot: Bot, params: DesignInput): BlueprintDefinition {
    const input = designInputSchema.parse(params);
    if (input.editRevision !== undefined && input.editRevision !== this.active?.revision) {
      throw new Error("The design changed. Inspect the current revision before editing.");
    }
    const base = input.editRevision ? this.active! : undefined;
    const compiled = compileBlueprintDesign(bot, input, base);
    return {
      ...compiled,
      revision: this.revision + 1,
      status: "active",
      scaffoldCells: base ? [...this.scaffoldCells] : [],
    };
  }

  registerBlueprint(bot: Bot, params: DesignInput): BlueprintDefinition {
    return this.commitDraft(this.compileDraft(bot, params), params.editRevision);
  }

  commitDraft(draft: BlueprintDefinition, editRevision?: number): BlueprintDefinition {
    if (draft.revision !== this.revision + 1 || (editRevision !== undefined && editRevision !== this.active?.revision)) {
      throw new Error("Design changed during review. Inspect the latest revision and preview again.");
    }
    const isEdit = editRevision !== undefined;
    if (!isEdit) {
      this.scaffoldCells.clear();
    }
    this.revision = draft.revision;
    this.active = {
      ...draft,
      scaffoldCells: [...this.scaffoldCells],
    };
    this.lastSurvey = undefined;
    return this.active;
  }

  lintPlan(
    bot: Bot,
    plan: BlueprintDefinition,
    store: ObservationStore,
    progress: BlueprintProgress,
  ): BlueprintLintReport {
    return lintBlueprint(bot, plan, store, progress);
  }

  lintActive(bot: Bot, store: ObservationStore): BlueprintLintReport | null {
    if (!this.active) return null;
    return this.lintPlan(bot, this.active, store, this.evaluateProgress(bot, store)!);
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

    const progress = this.evaluatePlanProgress(bot, store, plan, this.scaffoldCells, page);
    this.lastSurvey = cacheKey ? { plan, store, key: cacheKey, progress } : undefined;
    return progress;
  }

  /**
   * Pure progress evaluator against an arbitrary `BlueprintDefinition` (used by both live
   * `evaluateProgress` and zero-mutation `design_blueprint(dry_run=true)`).
   */
  evaluatePlanProgress(
    bot: Bot,
    store: ObservationStore,
    plan: BlueprintDefinition,
    scaffoldCells: ReadonlySet<string> = new Set(),
    page?: { offset: number; limit: number },
  ): BlueprintProgress {
    const here = bot.entity.position;
    const feet = here.floored();

    const footprint = new Set<string>();
    const solidFootprint = new Set<string>();
    const cells: BlueprintProgress["cells"] = [];
    const missing: Record<string, number> = {};
    let placed = 0;
    let deferredScaffolds = 0;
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
    const distinctPhases = new Set<number>();
    let activePhase = Infinity;
    type Adjustment = "toggle_open" | "sign_text" | undefined;
    const unmatched: Array<{
      index: number;
      distance: number;
      worldY: number;
      phase: number;
      adjustment: Adjustment;
      loaded: boolean;
    }> = [];
    const total = plan.voxels.length;

    const isSolidSupportAt = (worldPos: Vec3) => (dx: number, dy: number, dz: number): boolean => {
      const neighbor = bot.blockAt(worldPos.offset(dx, dy, dz));
      return Boolean(neighbor && !REPLACEABLE_BLOCK_NAMES.has(neighbor.name));
    };

    // Detect phased fluid contraptions (e.g. cobblestone/stone/basalt generators) so flowing fluid
    // inside carved channel `air` cells — and post-pour reaction products (`cobblestone`/`stone`/
    // `basalt`) once both water & lava sources are placed — never regress `activePhase` back to 0!
    const hasFluidVoxels = plan.voxels.some((v) => isFluidBlock(v.block));
    let placedWaterSources = 0;
    let placedLavaSources = 0;
    if (hasFluidVoxels) {
      for (const v of plan.voxels) {
        if (!isFluidBlock(v.block)) continue;
        const blk = bot.blockAt(plan.origin.offset(v.dx, v.dy, v.dz));
        if (blk && blk.name === v.block && isFluidSourceBlock(blk)) {
          if (v.block === "water") placedWaterSources++;
          if (v.block === "lava") placedLavaSources++;
        }
      }
    }
    const FLUID_REACTION_PRODUCTS = new Set(["cobblestone", "stone", "basalt"]);
    const fluidReactionActive = placedWaterSources > 0 && placedLavaSources > 0;

    for (let index = 0; index < total; index++) {
      const v = plan.voxels[index]!;
      const vPhase = v.phase ?? 0;
      distinctPhases.add(vPhase);
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      const coordStr = `${pos.x},${pos.y},${pos.z}`;
      const dist = here.distanceTo(pos);
      if (dist <= 64) footprint.add(coordStr);
      if (!isAirBlock(v.block)) solidFootprint.add(coordStr);

      const block = bot.blockAt(pos);
      const isAir = Boolean(block && isAirBlock(block.name));
      const isFluidTarget = isFluidBlock(v.block);
      const isPlaceableSpace = Boolean(
        block &&
          (isAir ||
            (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name)) ||
            (isFluidTarget && block.name === v.block && !isFluidSourceBlock(block))),
      );
      const isFlowingFluidInChannel = Boolean(
        hasFluidVoxels &&
          v.block === "air" &&
          block &&
          isFluidBlock(block.name) &&
          !isFluidSourceBlock(block),
      );
      const isFluidReactionCell = Boolean(
        fluidReactionActive &&
          v.block === "air" &&
          block &&
          FLUID_REACTION_PRODUCTS.has(block.name),
      );
      const blockMatches = Boolean(
        block &&
          (isFluidTarget
            ? block.name === v.block && isFluidSourceBlock(block)
            : isFlowingFluidInChannel ||
              isFluidReactionCell ||
              matchesExpectedBlockState(
                block.name,
                block.getProperties() as Record<string, unknown>,
                v.block,
                v.properties,
              )),
      );
      const signTextMatches =
        !v.signText ||
        !blockMatches ||
        (isSignBlock(v.block) && signLinesMatch(readBlockSignText(block).front, v.signText));
      // A player passing through a door must never turn it into demolition work.
      let adjustment: Adjustment = blockMatches && !signTextMatches ? "sign_text" : undefined;
      if (!blockMatches && block && isDoorLikeBlock(v.block) && v.properties?.open !== undefined) {
        const { open, ...fixed } = v.properties;
        if (
          ["true", "false"].includes(String(open)) &&
          matchesExpectedBlockState(block.name, block.getProperties(), v.block, fixed)
        ) {
          adjustment = "toggle_open";
        }
      }
      if (blockMatches && signTextMatches) {
        placed++;
        continue;
      }

      // Tracked backing in planned clearance stays usable until the rest of the work is done.
      // It is still a real discrepancy, visible in inspection and never counted as placed.
      const deferred = block && v.block === "air" && scaffoldCells.has(coordStr);
      if (deferred) {
        deferredScaffolds++;
        if (!page) continue;
      } else if (vPhase < activePhase) activePhase = vPhase;

      if (!block) {
        unknown++;
      } else if (adjustment) {
        // Adjust the existing block in place. No item is required.
      } else if (v.block === "air") {
        clear++;
      } else if (!isPlaceableSpace) {
        conflicts++;
      }

      if (
        block &&
        !adjustment &&
        v.block !== "air" &&
        v.properties?.half !== "upper" &&
        v.properties?.part !== "head"
      ) {
        const itemName = blockToInventoryItemName(v.block);
        missing[itemName] = (missing[itemName] ?? 0) + 1;
      }

      unmatched.push({
        index,
        distance: dist,
        worldY: pos.y,
        phase: vPhase,
        adjustment,
        loaded: Boolean(block),
      });
    }

    const blockReach = getBlockInteractionRange(bot);
    const localScanRadius = Math.max(24, Math.ceil(blockReach) + 4);
    const resolvedActivePhase = Number.isFinite(activePhase) ? activePhase : 0;
    const local: Array<{ index: number; distance: number; worldY: number; adjustment: Adjustment }> = [];
    for (const item of unmatched) {
      const v = plan.voxels[item.index]!;
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      if (!page && item.phase !== resolvedActivePhase) continue;
      if (!item.loaded) {
        if (item.distance < nearestUnloadedDist) {
          nearestUnloadedDist = item.distance;
          nearestUnloadedCell = pos;
        }
      } else {
        if (plan.mode === "demolish") {
          activeLayerY = activeLayerY === null ? pos.y : Math.max(activeLayerY, pos.y);
        } else {
          activeLayerY = activeLayerY === null ? pos.y : Math.min(activeLayerY, pos.y);
        }
        if (item.distance < nearestActionableDist) {
          nearestActionableDist = item.distance;
          nearestActionableCell = pos;
        }
      }
      if (page) {
        if (item.index >= page.offset && item.index < page.offset + page.limit) {
          local.push({ index: item.index, distance: 0, worldY: pos.y, adjustment: item.adjustment });
        }
      } else if (item.loaded && item.distance <= localScanRadius) {
        local.push({
          index: item.index,
          distance: item.distance,
          worldY: pos.y,
          adjustment: item.adjustment,
        });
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
    const bandMaxY = activeLayerY !== null ? activeLayerY + 3 : feet.y + 4;
    for (const { index, adjustment } of local) {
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
      const isFluidTarget = isFluidBlock(v.block);
      const isPlaceableSpace = Boolean(
        block &&
          (isAir ||
            (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name)) ||
            (isFluidTarget && block.name === v.block && !isFluidSourceBlock(block))),
      );
      const state: BlueprintProgress["cells"][number]["state"] = !block
        ? "unknown"
        : adjustment ?? (v.block === "air" ? "clear" : isPlaceableSpace ? "empty" : "conflict");
      // Single-source support validation matching `placeBlockAtPosition` / `pourFluidAtPosition` 1:1.
      const faceRecord =
        state === "empty"
          ? selectPlacementFace(v.block, v.properties ?? {}, isSolidSupportAt(pos))
          : null;
      const supported = adjustment !== undefined || faceRecord !== null;
      const itemName = blockToInventoryItemName(v.block);
      const buildable =
        adjustment !== undefined ||
        (supported &&
          v.properties?.half !== "upper" &&
          v.properties?.part !== "head" &&
          countInventoryItem(bot, itemName) > 0);
      const actionable = buildable || state === "clear" || state === "conflict";
      ready ||= buildable;

      // Treat the server interaction radius as a sphere around the player.
      // A preferred click face is not a reason to strand reachable work behind a pillar.
      const eye = here.offset(0, 1.62, 0);
      const withinReach = eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= blockReach;
      const verticallyReachable = isFluidTarget
        ? pos.y <= feet.y
        : withinReach || pos.y <= feet.y + 1;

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
      // that require scaffolding so the blueprint runner can place lower work or climb cleanly.
      if (!page && actionable && !verticallyReachable) {
        continue;
      }

      if (
        page ||
        cells.length < 32 ||
        buildable ||
        (state === "empty" && countInventoryItem(bot, itemName) > 0) ||
        state === "clear" ||
        state === "conflict"
      ) {
        cells.push({
          index,
          pos,
          ref: store.blockRef(pos),
          expected: itemName,
          expectedBlock: v.block,
          properties: v.properties,
          ...(v.phase !== undefined ? { phase: v.phase } : {}),
          ...(v.signText ? { signText: v.signText } : {}),
          actual: block?.name ?? null,
          actualProperties: v.properties && block ? block.getProperties() : undefined,
          state,
          supported,
        });
      }
      if (!page && cells.length >= 96) break;
    }

    // Only request scaffold climbing when elevated cells exist AND no lower reachable work remains.
    if (hasReachableActionNow) {
      needsScaffoldAt = null;
    }

    // Highest temporary scaffold cell for top-down cleanup.
    let nextScaffoldClearCell: Vec3 | null = null;
    if (scaffoldCells.size > 0) {
      let bestY = -Infinity;
      for (const key of scaffoldCells) {
        const pos = parseScaffoldCoordKey(key);
        if (!pos) continue;
        if (pos.y > bestY) {
          bestY = pos.y;
          nextScaffoldClearCell = pos;
        }
      }
    }

    const complete = placed === total && scaffoldCells.size === 0;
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
      activePhase: resolvedActivePhase,
      totalPhases: Math.max(1, distinctPhases.size),
      nearestActionableCell,
      nearestUnloadedCell,
      needsScaffoldAt,
      scaffoldCount: scaffoldCells.size,
      cleanupOnly: placed + deferredScaffolds === total && scaffoldCells.size > 0,
      standingOnScaffold: scaffoldCells.has(scaffoldCoordKey(feet.offset(0, -1, 0))),
      nextScaffoldClearCell,
      cells,
      pctDone: Math.floor((100 * placed) / total),
      readyToBuildNow: ready,
      complete,
    };
    Object.defineProperty(progress, "footprint", { value: footprint, enumerable: false });
    Object.defineProperty(progress, "solidFootprint", { value: solidFootprint, enumerable: false });
    return progress;
  }
}
