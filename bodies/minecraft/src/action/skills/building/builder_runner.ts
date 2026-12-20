/**
 * Action Skill (`action/skills/building/builder_runner.ts`) — Deterministic, interruptible
 * topological blueprint execution engine backing Cerebellum's focused `build:advance` option.
 *
 * Responsibility:
 * - Execute high-throughput bursts (up to 24 block mutations or 12s per Cerebellum step) while
 *   checking cancellation and live HP safety before every single block (<50ms preemption).
 * - Rapid-place reachable bottom-up clusters inside server reach with zero A* overhead.
 * - Automatically anchor overhanging eaves and diagonal pitched-roof stair courses with 1 tracked
 *   temporary scaffold backing block (persisted in `scaffoldCells` for automatic teardown).
 * - Automatically walk to the next sector, climb temporary scaffolds (supporting all `*_planks`
 *   and cheap materials), clear conflicts, write sign texts, and dismantle scaffolds on completion.
 * - Track per-run failed coordinates so unreachable cells are never hammered repeatedly.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, modify `WorldRecord`, or rank S1 menus.
 */

import { withTerrainRole } from "../../terrain.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  isAirBlock,
  isContainerBlock,
  isFluidBlock,
  isFurnaceBlock,
  isProtectedClearBlock,
  isSignBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import { requiresPermanentSupport, selectPlacementFace } from "../../../knowledge/placement.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getBlockInteractionRange, getPathfinderEx } from "../../../shared/mineflayer_ext.js";
import type { UnreachableBlocks } from "../../reachability.js";
import {
  mineTargetBlock,
  placeBlockAtPositionDetailed,
  type BlockActionOutcome,
} from "../primitives/blocks.js";
import {
  createSignOpenWaiter,
  pourFluidAtPosition,
  writeSignText,
} from "../primitives/fluids_and_signs.js";
import { interactWithWorldTarget } from "../logistics/interaction.js";
import { buildDoorAwareMovements, navigateToGoal } from "../primitives/navigation.js";
import type { BlueprintProgress } from "../../../shared/actions.js";
import type { BlueprintBuilder } from "./building.js";
import {
  executeScaffoldClear,
  executeScaffoldClimb,
  pickScaffoldMaterial,
  scaffoldCoordKey,
} from "./scaffolding.js";

const { goals } = pathfinderPkg;

const BACKING_NEIGHBOR_OFFSETS: readonly [number, number, number][] = [
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
];

type BlueprintCell = BlueprintProgress["cells"][number];

function coordKeyOf(p: Vec3): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

function isPlayerBlockingCell(bot: Bot, pos: Vec3): boolean {
  const center = pos.offset(0.5, 0.5, 0.5);
  for (const player of Object.values(bot.players ?? {})) {
    if (!player?.entity || player.entity === bot.entity) continue;
    if (player.entity.position.distanceTo(center) < 1.15) return true;
  }
  return false;
}

function overlapsBotHitbox(bot: Bot, pos: Vec3): boolean {
  if (!bot.entity) return false;
  const p = bot.entity.position;
  return (
    Math.abs(p.x - (pos.x + 0.5)) < 0.85 &&
    Math.abs(p.z - (pos.z + 0.5)) < 0.85 &&
    p.y >= pos.y - 1.8 &&
    p.y <= pos.y + 1.0
  );
}

/**
 * Attempts to place ONE tracked temporary scaffold backing block adjacent to an unsupported
 * overhanging or diagonal-stair cell (`!cell.supported`), unlocking immediate placement.
 */
async function placeTemporaryBackingForOverhang(
  bot: Bot,
  cell: BlueprintCell,
  options: {
    blueprints: BlueprintBuilder;
    progress: BlueprintProgress;
    forbidden: ReadonlySet<string>;
    reserve?: Record<string, number>;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onScaffoldChanged?: () => void;
  },
): Promise<boolean> {
  const { blueprints, progress, reserve, isCancelled, markProgress, onScaffoldChanged } = options;
  if (requiresPermanentSupport(cell.expectedBlock, cell.properties)) return false;
  const scaffoldMat = pickScaffoldMaterial(bot, progress.missing, reserve);
  if (!scaffoldMat || !bot.entity || isCancelled()) return false;

  const solidFootprint = options.forbidden;
  const isSolidSupportAt =
    (origin: Vec3) =>
    (dx: number, dy: number, dz: number): boolean => {
      const nb = bot.blockAt(origin.offset(dx, dy, dz));
      return Boolean(nb && !REPLACEABLE_BLOCK_NAMES.has(nb.name));
    };

  const feetY = Math.floor(bot.entity.position.y);
  // Above eye level (pos.y >= feetY + 2), prefer horizontal SIDE backing first so the bot can
  // click a visible vertical face from the ground without climbing to look down at a top face.
  const orderedOffsets: readonly [number, number, number][] =
    cell.pos.y >= feetY + 2
      ? [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 0, 1],
          [0, 0, -1],
          [0, -1, 0],
          [0, 1, 0],
        ]
      : BACKING_NEIGHBOR_OFFSETS;

  const reach = getBlockInteractionRange(bot);
  const here = bot.entity.position;
  const eyePos = here.offset(0, 1.62, 0);
  const withinReach = (p: Vec3, extra = 0) => {
    const c = p.offset(0.5, 0.5, 0.5);
    return Math.min(c.distanceTo(here), c.distanceTo(eyePos)) <= reach + extra;
  };
  const candidates: Vec3[] = [];
  for (const [dx, dy, dz] of orderedOffsets) {
    const supPos = cell.pos.offset(dx, dy, dz);
    if (solidFootprint.has(scaffoldCoordKey(supPos))) continue;
    if (isPlayerBlockingCell(bot, supPos) || overlapsBotHitbox(bot, supPos)) continue;
    const live = bot.blockAt(supPos);
    if (!live || !isAirBlock(live.name)) continue;
    if (!withinReach(supPos, 0.1)) continue;
    if (!selectPlacementFace(scaffoldMat, {}, isSolidSupportAt(supPos))) continue;
    // Verify the target blueprint cell can actually attach to `supPos` once placed!
    const wouldSupportTarget = selectPlacementFace(
      cell.expectedBlock,
      cell.properties ?? {},
      (tx, ty, tz) => (tx === dx && ty === dy && tz === dz) || isSolidSupportAt(cell.pos)(tx, ty, tz),
    );
    if (!wouldSupportTarget) continue;
    candidates.push(supPos);
  }

  for (const supPos of candidates) {
    if (isCancelled()) return false;
    const placed = await withTerrainRole("scaffold", () =>
      placeBlockAtPositionDetailed(bot, supPos, scaffoldMat, isCancelled, undefined, {}, markProgress),
    );
    if (placed.ok) {
      blueprints.recordScaffoldCell(supPos);
      blueprints.invalidateSurveyCache();
      onScaffoldChanged?.();
      markProgress?.();
      return true;
    }
  }
  return false;
}

async function executeSingleBlueprintCell(
  bot: Bot,
  cell: BlueprintCell,
  options: {
    store: ObservationStore;
    unreachable: UnreachableBlocks;
    allowContainerDemolition?: boolean;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<{ ok: boolean; detail: string }> {
  const { store, unreachable, allowContainerDemolition, isCancelled, markProgress } = options;
  if (cell.state === "clear" || cell.state === "conflict") {
    const live = bot.blockAt(cell.pos);
    if (!live) return { ok: false, detail: `Unloaded cell (${cell.pos.x},${cell.pos.y},${cell.pos.z}).` };
    if (
      (isContainerBlock(live.name) || isFurnaceBlock(live.name)) &&
      !allowContainerDemolition
    ) {
      const remembered = store.worldRecord.getContainerAt(cell.pos);
      if (!remembered || Object.keys(remembered.items).length > 0) {
        return {
          ok: false,
          detail: `Protected container ${live.name} at (${cell.pos.x},${cell.pos.y},${cell.pos.z}) must be inspected/emptied first.`,
        };
      }
    }
    const mined = await mineTargetBlock(bot, {
      target: live.name,
      pos: { x: cell.pos.x, y: cell.pos.y, z: cell.pos.z },
      mode: "clear",
      serverRegistries: store.getServerItemRegistries(),
      markProgress,
      unreachable,
      isCancelled,
    });
    return { ok: mined.ok, detail: mined.summary };
  }

  if (cell.state === "toggle_open") {
    const result = await interactWithWorldTarget(bot, {
      pos: cell.pos,
      target: cell.expectedBlock,
      mode: String(cell.properties?.open) === "true" ? "open" : "closed",
      store,
      worldRecord: store.worldRecord,
      isCancelled,
      unreachable,
      markProgress,
    });
    return { ok: result.ok, detail: result.summary };
  }

  if (cell.state === "sign_text" && cell.signText?.length) {
    const res = await writeSignText(bot, cell.pos, cell.signText, { isCancelled, markProgress });
    return { ok: res.ok, detail: res.summary };
  }

  if (cell.state === "empty") {
    if (isFluidBlock(cell.expectedBlock)) {
      const res = await pourFluidAtPosition(bot, cell.pos, cell.expected, {
        isCancelled,
        markProgress,
      });
      return { ok: res.ok, detail: res.summary };
    }
    const wantsSign = Boolean(cell.signText?.length && isSignBlock(cell.expectedBlock));
    const signWaiter = wantsSign ? createSignOpenWaiter(bot, cell.pos) : undefined;
    try {
      const placed = await placeBlockAtPositionDetailed(
        bot,
        cell.pos,
        cell.expected,
        isCancelled,
        undefined,
        cell.properties ?? {},
        markProgress,
        cell.expectedBlock,
      );
      if (!placed.ok) {
        signWaiter?.dispose();
        return { ok: false, detail: placed.detail };
      }
      if (wantsSign && cell.signText) {
        const signRes = await writeSignText(bot, cell.pos, cell.signText, {
          signOpenWaiter: signWaiter,
          isCancelled,
          markProgress,
        });
        return { ok: signRes.ok, detail: signRes.summary };
      }
      signWaiter?.dispose();
      return { ok: true, detail: `Placed ${cell.expected} at (${cell.pos.x},${cell.pos.y},${cell.pos.z}).` };
    } catch (err) {
      signWaiter?.dispose();
      throw err;
    }
  }

  return { ok: false, detail: `Cell (${cell.pos.x},${cell.pos.y},${cell.pos.z}) is not actionable.` };
}

export interface BlueprintAdvanceOptions {
  blueprints: BlueprintBuilder;
  store: ObservationStore;
  unreachable: UnreachableBlocks;
  reserve?: Record<string, number>;
  allowContainerDemolition?: boolean;
  protectedCells?: readonly Vec3[];
  maxOps?: number;
  timeBudgetMs?: number;
  isCancelled: () => boolean;
  markProgress?: () => void;
  onScaffoldChanged?: () => void;
}

/**
 * Advances the active blueprint by up to `maxOps` (default 24) block mutations within a soft
 * `timeBudgetMs` (default 12s) window, seamlessly combining rapid reach-sphere bursts, sector
 * navigation, automatic `*_planks` scaffold climbing, overhanging/diagonal temporary backing,
 * and final top-down scaffold cleanup.
 */
export async function executeBlueprintAdvance(
  bot: Bot,
  options: BlueprintAdvanceOptions,
): Promise<BlockActionOutcome> {
  const {
    blueprints,
    store,
    unreachable,
    reserve = {},
    allowContainerDemolition = false,
    protectedCells = [],
    maxOps = 24,
    timeBudgetMs = 12_000,
    isCancelled,
    markProgress,
    onScaffoldChanged,
  } = options;

  if (!bot.entity || isCancelled()) {
    return { ok: false, summary: "Blueprint advance cancelled." };
  }
  const active = blueprints.getActive();
  if (!active) {
    return { ok: false, summary: "No active blueprint to advance." };
  }

  getPathfinderEx(bot)?.setMovements?.(
    buildDoorAwareMovements(bot, "cautious", { allowOpenClosedDoors: true }),
  );

  const startMs = Date.now();
  const startHealth = bot.health ?? 20;
  const failedKeys = new Map<string, string>();
  let opsDone = 0;
  let scaffoldsPlaced = 0;
  let scaffoldsCleared = 0;
  let navigatedThisRun = 0;
  let lastBlocker = "";

  const forbidden = blueprints.getSolidFootprint();
  for (const p of protectedCells) forbidden.add(scaffoldCoordKey(p));
  const available = (name: string) => countInventoryItem(bot, name) - (reserve[name] ?? 0);
  const isProtected = (pos: Vec3) => protectedCells.some((c) => pos.equals(c));
  const shouldStop = () =>
    isCancelled() ||
    !bot.entity ||
    (bot.health ?? 20) < startHealth - 0.5 ||
    Date.now() - startMs >= timeBudgetMs;

  while (opsDone < maxOps && !shouldStop()) {
    const progress = blueprints.evaluateProgress(bot, store);
    if (!progress) break;
    if (progress.complete) break;

    // Final stage: blueprint 100% placed -> dismantle tracked temporary scaffolds top-down.
    if (progress.cleanupOnly) {
      const cleared = await executeScaffoldClear(bot, {
        scaffoldCells: blueprints.getScaffoldCells(),
        unreachable,
        maxSteps: Math.min(6, maxOps - opsDone),
        forbidden,
        isCancelled: shouldStop,
        markProgress,
        onScaffoldChanged,
      });
      if (cleared.ok) {
        const n = Number((cleared.data as { cleared?: number } | undefined)?.cleared ?? 1);
        scaffoldsCleared += n;
        opsDone += n;
        blueprints.invalidateSurveyCache();
        continue;
      }
      lastBlocker = cleared.summary;
      break;
    }

    const here = bot.entity.position;
    const eyePos = here.offset(0, 1.62, 0);
    const reach = getBlockInteractionRange(bot);
    const inReachNow = (pos: Vec3) => {
      const c = pos.offset(0.5, 0.5, 0.5);
      return Math.min(c.distanceTo(here), c.distanceTo(eyePos)) <= reach;
    };
    const isDemolish = progress.mode === "demolish";
    const candidates = progress.cells.filter((cell) => {
      if (isProtected(cell.pos) || isPlayerBlockingCell(bot, cell.pos)) return false;
      if (failedKeys.has(coordKeyOf(cell.pos))) return false;
      if (cell.state === "clear" || cell.state === "conflict") {
        if (!cell.actual) return false;
        if (!isDemolish && isProtectedClearBlock(cell.actual)) return false;
        if ((isContainerBlock(cell.actual) || isFurnaceBlock(cell.actual)) && !allowContainerDemolition) {
          const rem = store.worldRecord.getContainerAt(cell.pos);
          if (!rem || Object.keys(rem.items).length > 0) return false;
        }
        return true;
      }
      if (cell.state === "toggle_open") return true;
      if (cell.state === "sign_text") return Boolean(cell.signText?.length);
      if (cell.state === "empty") {
        if (cell.properties?.half === "upper" || cell.properties?.part === "head") return false;
        return available(cell.expected) > 0;
      }
      return false;
    });

    const sortByBuildOrder = (a: BlueprintCell, b: BlueprintCell) =>
      (isDemolish ? b.pos.y - a.pos.y : a.pos.y - b.pos.y) ||
      a.pos.offset(0.5, 0.5, 0.5).distanceTo(here) - b.pos.offset(0.5, 0.5, 0.5).distanceTo(here);

    // 1. Rapid reach-sphere burst: supported/clearable cells already inside live block reach.
    const reachableNow = candidates
      .filter((c) => (c.state !== "empty" || c.supported) && inReachNow(c.pos))
      .sort(sortByBuildOrder);

    if (reachableNow.length > 0) {
      const target = reachableNow[0]!;
      const res = await executeSingleBlueprintCell(bot, target, {
        store,
        unreachable,
        allowContainerDemolition,
        isCancelled: shouldStop,
        markProgress,
      });
      if (res.ok) {
        opsDone++;
        blueprints.invalidateSurveyCache();
        markProgress?.();
        continue;
      }
      failedKeys.set(coordKeyOf(target.pos), res.detail);
      lastBlocker = res.detail;
      continue;
    }

    // 2. Overhanging eaves / diagonal stair courses inside reach: anchor with 1 temporary scaffold.
    const reachableOverhangs = candidates
      .filter((c) => c.state === "empty" && !c.supported && inReachNow(c.pos))
      .sort(sortByBuildOrder);

    if (reachableOverhangs.length > 0) {
      let anchoredAny = false;
      for (const cell of reachableOverhangs.slice(0, 4)) {
        if (shouldStop()) break;
        const ok = await placeTemporaryBackingForOverhang(bot, cell, {
          blueprints,
          progress,
          forbidden,
          reserve,
          isCancelled: shouldStop,
          markProgress,
          onScaffoldChanged,
        });
        if (ok) {
          scaffoldsPlaced++;
          opsDone++;
          anchoredAny = true;
          break;
        }
        lastBlocker = requiresPermanentSupport(cell.expectedBlock, cell.properties)
          ? `${cell.expectedBlock} at (${coordKeyOf(cell.pos)}) requires permanent support. Check neighbours and attachment state.`
          : "Could not place temporary backing block for overhang.";
        failedKeys.set(coordKeyOf(cell.pos), lastBlocker);
      }
      if (anchoredAny) continue;
    }

    // Leave a temporary pillar before changing sectors or restocking. Remove only
    // the tracked block directly below the player and re-evaluate after landing.
    if (progress.standingOnScaffold && !shouldStop()) {
      const down = await executeScaffoldClear(bot, {
        scaffoldCells: blueprints.getScaffoldCells(),
        targetPos: here.floored().offset(0, -1, 0),
        unreachable,
        forbidden,
        maxSteps: 1,
        isCancelled: shouldStop,
        markProgress,
        onScaffoldChanged,
      });
      if (down.ok) {
        opsDone++;
        scaffoldsCleared++;
        blueprints.invalidateSurveyCache();
        break;
      }
      lastBlocker = down.summary;
    }

    // 3. Walk closer to nearest actionable cell in the active band (up to 3 relocations per step).
    const walkableTarget =
      candidates
        .filter((c) => c.state !== "empty" || c.supported)
        .sort(sortByBuildOrder)[0]?.pos ??
      candidates.sort(sortByBuildOrder)[0]?.pos ??
      (progress.nearestActionableCell && !progress.needsScaffoldAt
        ? progress.nearestActionableCell
        : null) ??
      progress.nearestUnloadedCell;

    if (walkableTarget && navigatedThisRun < 3) {
      const walkThreshold = Math.max(4.2, reach - 0.3);
      const standRange = Math.max(3, Math.floor(reach - 1.5));
      const targetCenter = walkableTarget.offset(0.5, 0.5, 0.5);
      const distBefore = Math.min(here.distanceTo(targetCenter), eyePos.distanceTo(targetCenter));
      if (distBefore > walkThreshold) {
        navigatedThisRun++;
        const moved = await navigateToGoal(
          bot,
          new goals.GoalNear(walkableTarget.x, walkableTarget.y, walkableTarget.z, standRange),
          { timeoutMs: 4_500, isCancelled: shouldStop },
        );
        const nowPos = bot.entity.position;
        const distAfter = Math.min(
          nowPos.distanceTo(targetCenter),
          nowPos.offset(0, 1.62, 0).distanceTo(targetCenter),
        );
        if (moved || distAfter < distBefore - 1.0) {
          markProgress?.();
          blueprints.invalidateSurveyCache();
          continue;
        }
        // If flat walking couldn't reach an elevated cell, fall through to scaffold climbing below.
        if (walkableTarget.y > Math.floor(bot.entity.position.y) + 1) {
          const climb = await executeScaffoldClimb(bot, {
            targetPos: walkableTarget,
            solidBlueprintCells: forbidden,
            scaffoldCells: blueprints.getScaffoldCells(),
            blueprintMissing: progress.missing,
            reserve,
            isCancelled: shouldStop,
            markProgress,
            onScaffoldChanged,
          });
          if (climb.ok) {
            scaffoldsPlaced += Number((climb.data as { placed?: number } | undefined)?.placed ?? 1);
            opsDone++;
            blueprints.invalidateSurveyCache();
            continue;
          }
          lastBlocker = climb.summary;
        } else {
          failedKeys.set(
            coordKeyOf(walkableTarget),
            `Route blocked walking to (${walkableTarget.x},${walkableTarget.y},${walkableTarget.z}).`,
          );
          lastBlocker = failedKeys.get(coordKeyOf(walkableTarget))!;
          continue;
        }
      }
    }

    // 4. Elevated layer (including overhanging upper roof courses) requiring temporary scaffold climbing.
    const elevatedTarget =
      progress.needsScaffoldAt ??
      candidates
        .filter((c) => !failedKeys.has(coordKeyOf(c.pos)) && c.pos.y >= Math.floor(bot.entity.position.y) + 2)
        .sort(sortByBuildOrder)[0]?.pos ??
      null;
    if (elevatedTarget) {
      const climb = await executeScaffoldClimb(bot, {
        targetPos: elevatedTarget,
        solidBlueprintCells: forbidden,
        scaffoldCells: blueprints.getScaffoldCells(),
        blueprintMissing: progress.missing,
        reserve,
        isCancelled: shouldStop,
        markProgress,
        onScaffoldChanged,
      });
      if (climb.ok) {
        scaffoldsPlaced += Number((climb.data as { placed?: number } | undefined)?.placed ?? 1);
        opsDone++;
        blueprints.invalidateSurveyCache();
        continue;
      }
      lastBlocker = climb.summary;
    }

    break;
  }

  blueprints.invalidateSurveyCache();
  const finalProgress = blueprints.evaluateProgress(bot, store);
  const progressStr = finalProgress
    ? `${finalProgress.placed}/${finalProgress.total} (${finalProgress.pctDone}%)`
    : "updated";

  // A final retry can arrive between the last world update and archival.
  // Report observed completion even if this particular batch had no work.
  if (opsDone > 0 || finalProgress?.complete) {
    const extras: string[] = [];
    if (scaffoldsPlaced > 0) extras.push(`+${scaffoldsPlaced} temp scaffold`);
    if (scaffoldsCleared > 0) extras.push(`-${scaffoldsCleared} scaffold cleared`);
    return {
      ok: true,
      summary: opsDone === 0
        ? `${active.name} already complete (${progressStr}).`
        : `Advanced ${active.name}: ${opsDone} step(s) done (${progressStr})${extras.length ? ` [${extras.join(", ")}]` : ""}.`,
      data: {
        ops_done: opsDone,
        scaffolds_placed: scaffoldsPlaced,
        scaffolds_cleared: scaffoldsCleared,
        placed: finalProgress?.placed,
        total: finalProgress?.total,
        complete: finalProgress?.complete ?? false,
      },
    };
  }

  const missingList = finalProgress
    ? Object.entries(finalProgress.missing)
        .filter(([mat, qty]) => available(mat) < qty)
        .slice(0, 4)
        .map(([mat, qty]) => `${mat} (have ${Math.max(0, available(mat))}/${qty})`)
        .join(", ")
    : "";
  const scaffoldRemainder =
    finalProgress && finalProgress.placed === finalProgress.total && finalProgress.scaffoldCount > 0
      ? `All ${finalProgress.placed}/${finalProgress.total} blueprint blocks on ${active.name} are placed, but ${finalProgress.scaffoldCount} temporary scaffold block(s) still need review.`
      : "";
  return {
    ok: false,
    summary:
      lastBlocker ||
      (missingList
        ? `Cannot advance ${active.name} (${progressStr}): missing ${missingList}.`
        : scaffoldRemainder ||
          `No reachable blueprint action available on ${active.name} (${progressStr}).`),
  };
}
