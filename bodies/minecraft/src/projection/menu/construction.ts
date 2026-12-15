/**
 * Projection Menu (`projection/menu/construction.ts`) — Focused active-blueprint progression
 * (`build:advance`) and non-blueprint linear `row:*` continuation runs.
 *
 * When `params.build_revision` matches an active blueprint, emits ONE cohesive `build:advance`
 * option backed by `executeBlueprintAdvance` instead of 96+ coordinate-level `place:*` / `row:*`
 * fragments (eliminating 100-option entropy collapse and `hold_position` stalls) while keeping
 * fine-grained `place:*` / `row:*` 100% intact outside blueprint mode.
 */

import {
  isContainerBlock,
  isFurnaceBlock,
  isProtectedClearBlock,
} from "../../knowledge/blocks.js";
import { hasScaffoldBlockInInventory } from "../../knowledge/placement.js";
import {
  blockCenter,
  coordinate,
  makeTopic,
  point,
  type ActionChoice,
  type MenuBuilderContext,
} from "./context.js";

export function offerConstruction(ctx: MenuBuilderContext): void {
  const {
    view,
    params,
    reserve,
    allowed,
    building,
    topics,
    available,
    mutable,
    add,
    act,
  } = ctx;

  if (!building || params.build_revision === undefined) return;
  if (params.build_revision !== building.revision) {
    topics.plan = makeTopic("Design revision changed. Review the new plan before working.");
    return;
  }
  if (building.conflicts || building.unknown) {
    topics.plan = makeTopic(
      `${building.name} has ${building.conflicts} conflicts and ${building.unknown} unknown cells.`,
    );
  }

  const canClear = !allowed || allowed.has("mine");
  const allowContainerDemo = params.allow_container_demolition === true;
  const hasScaffoldStock = hasScaffoldBlockInInventory(view.inventoryCounts, reserve);

  let readyLocalCells = 0;
  let overhangStockedCells = 0;
  let clearableLocalCells = 0;
  let containerPrepOffered = 0;

  for (const cell of building.cells) {
    const { pos, expected, actual } = cell;
    const center = blockCenter(pos);
    if (
      !actual ||
      !mutable(pos) ||
      view.players.some((p) => point(p.pos).distanceTo(center) < 1.15)
    ) {
      continue;
    }
    const target = { pos, ref: cell.ref, block: actual };
    if ((cell.state === "clear" || cell.state === "conflict") && canClear) {
      if (isContainerBlock(actual) || isFurnaceBlock(actual)) {
        const remembered = view.containers.find((c) => pos.equals(c.pos));
        const key = coordinate(pos);
        if (!allowContainerDemo && !remembered) {
          act(
            "inspect:" + key,
            `Inspect ${actual} @${key} before clearing`,
            { action: "chest", mode: "inspect", pos },
            target,
          );
          topics.plan = makeTopic(
            `Container ${actual} at ${key} blocks ${building.name}; inspect and empty it before clearing.`,
          );
          containerPrepOffered++;
          continue;
        }
        if (!allowContainerDemo && remembered && Object.keys(remembered.items).length > 0) {
          for (const [mat, qty] of Object.entries(remembered.items)) {
            const takeQty = Math.min(Math.max(1, qty), 2304);
            act(
              `take:${key}:${mat}`,
              `Empty ${takeQty} ${mat} from ${actual} @${key} before demolition`,
              { action: "chest", mode: "take", pos, target: mat, count: takeQty },
              target,
            );
          }
          containerPrepOffered++;
          continue;
        }
      } else if (isProtectedClearBlock(actual) && building.mode !== "demolish") {
        continue;
      }
      clearableLocalCells++;
    } else if (cell.state === "toggle_open" || (cell.state === "sign_text" && cell.signText?.length)) {
      readyLocalCells++;
    } else if (
      cell.state === "empty" &&
      available(expected) > 0 &&
      cell.properties?.half !== "upper" &&
      cell.properties?.part !== "head"
    ) {
      if (cell.supported) {
        readyLocalCells++;
      } else if (hasScaffoldStock) {
        overhangStockedCells++;
      }
    }
  }

  const needsScaffoldCleanupOnly = building.cleanupOnly;
  const canClimbScaffold = Boolean(building.needsScaffoldAt && hasScaffoldStock);
  const hasUnreservedBuildStock =
    building.mode === "demolish" ||
    (canClear && (building.clear > 0 || building.conflicts > 0)) ||
    Object.keys(building.missing).some((mat) => available(mat) > 0);
  const sectorTarget = building.nearestActionableCell ?? building.nearestUnloadedCell;
  const hasDistantSector = Boolean(
    sectorTarget &&
      hasUnreservedBuildStock &&
      (building.cells.length === 0 || point(view.position).distanceTo(sectorTarget) > 15),
  );
  const canAdvance =
    readyLocalCells > 0 ||
    overhangStockedCells > 0 ||
    clearableLocalCells > 0 ||
    canClimbScaffold ||
    building.standingOnScaffold ||
    needsScaffoldCleanupOnly ||
    (hasDistantSector && containerPrepOffered === 0);

  if (!canAdvance) return;

  const progressTag = `${building.placed}/${building.total}, ${building.pctDone}%`;
  const phaseHint = needsScaffoldCleanupOnly
    ? `dismantle ${building.scaffoldCount} remaining temporary scaffold(s)`
    : building.standingOnScaffold && readyLocalCells + overhangStockedCells + clearableLocalCells === 0
      ? "step down from temporary support to reach supplies or another work area"
    : canClimbScaffold && readyLocalCells === 0 && clearableLocalCells === 0
      ? `climb temporary scaffold to y=${building.needsScaffoldAt!.y} and continue ${building.mode}`
      : readyLocalCells > 0 || overhangStockedCells > 0 || clearableLocalCells > 0
        ? `batch-${building.mode} next cluster (${readyLocalCells + clearableLocalCells} ready${overhangStockedCells > 0 ? `, +${overhangStockedCells} overhang auto-backed` : ""})`
        : `move to next sector @${coordinate((building.nearestActionableCell ?? building.nearestUnloadedCell)!)} and continue ${building.mode}`;

  const protectedCells = (params.protected ?? []) as import("vec3").Vec3[];
  add(
    "construction",
    "build:advance",
    `Advance ${building.name} (${progressTag}): ${phaseHint}`,
    { kind: "build_advance", protectedCells, ...(params.once ? { maxOps: 1 } : {}) },
    undefined,
    false,
    "assignment_primary",
  );
}

/**
 * Combines contiguous non-blueprint `mine` / free-form `place` actions into linear `row:*` runs.
 * Skipped during active blueprint builds because `build:advance` handles multi-block bursts directly.
 */
export function offerRuns(ctx: MenuBuilderContext): void {
  const { view, actions, isActiveBuild, available, act } = ctx;
  if (isActiveBuild) return;
  const hasUnreachedDestination = Boolean(
    ctx.destination &&
      (Math.hypot(ctx.destination.x + 0.5 - view.position.x, ctx.destination.z + 0.5 - view.position.z) >= 2.2 ||
        Math.abs(ctx.destination.y - view.position.y) > 1.5),
  );
  if (hasUnreachedDestination && !ctx.isActiveGather && !ctx.site && !ctx.allowed?.has("mine")) return;

  const MAX_RUN_LEN = 16;
  const rows = new Map<string, ActionChoice[]>();

  for (const choice of actions.values()) {
    if (choice.operation.kind !== "act" || !choice.target) continue;
    const a = choice.operation.params;
    if (
      !["mine", "place"].includes(a.action) ||
      a.replant ||
      (a.sign_text && a.sign_text.length > 0) ||
      a.target === "water_bucket" ||
      a.target === "lava_bucket" ||
      a.target === "powder_snow_bucket" ||
      (a.action === "place" && choice.target.pos.equals(view.position.floored()))
    ) {
      continue;
    }
    const p = choice.target.pos;
    for (const axis of ["x", "z", "y"] as const) {
      const ortho =
        axis === "x"
          ? `${p.y},${p.z}`
          : axis === "z"
            ? `${p.y},${p.x}`
            : `${p.x},${p.z}`;
      const key = [
        axis,
        choice.id.split(":")[0],
        a.target,
        a.expected_block ?? "",
        JSON.stringify(a.properties),
        ortho,
      ].join("/");
      const row = rows.get(key) ?? [];
      row.push(choice);
      rows.set(key, row);
    }
  }

  for (const [key, row] of rows) {
    const axis = key[0] as "x" | "z" | "y";
    const index = (choice: ActionChoice) => choice.target!.pos[axis];
    row.sort((a, b) => index(a) - index(b));
    for (let start = 0; start < row.length; ) {
      let end = start + 1;
      while (
        end < row.length &&
        end - start < MAX_RUN_LEN &&
        index(row[end]!) === index(row[end - 1]!) + 1
      ) {
        end++;
      }
      const run = row.slice(start, end);
      start = end;
      if (run.length < 2) continue;
      const firstAct = run[0]!.operation;
      if (firstAct.kind !== "act") continue;
      if (axis === "y") {
        // Place columns strictly bottom-up; mine/clear columns strictly top-down.
        if (firstAct.params.action === "mine") run.reverse();
      } else if (
        run.at(-1)!.target!.pos.distanceTo(view.position) <
        run[0]!.target!.pos.distanceTo(view.position)
      ) {
        run.reverse();
      }
      const first = run[0]!;
      if (first.operation.kind !== "act") continue;
      const a = first.operation.params;
      if (a.action === "place") run.splice(Math.max(0, available(a.target!)));
      if (run.length < 2) continue;
      const id = "row:" + axis + ":" + first.id;
      act(
        id,
        a.action +
          " " +
          a.target +
          " ×" +
          run.length +
          " from " +
          coordinate(first.target!.pos) +
          " to " +
          coordinate(run.at(-1)!.target!.pos) +
          " while clear",
        a,
        first.target,
      );
      const choice = actions.get(id);
      if (choice) choice.continuation = run.slice(1);
    }
  }
}
