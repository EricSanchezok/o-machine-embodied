/**
 * Projection Menu (`projection/menu/construction.ts`) — Active blueprint placement/demolition,
 * scaffolding up/clear, sector traversal, linear `row:*` continuations, and `build_sphere:*`
 * rapid reach-sphere batching.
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
    move,
  } = ctx;

  if (!building || params.build_revision === undefined) return;
  if (params.build_revision !== building.revision) {
    topics.plan = makeTopic("Design revision changed. Review the new plan before working.");
    return;
  }
  if (building.conflicts || building.unknown) {
    topics.plan = makeTopic(
      building.name +
        " has " +
        building.conflicts +
        " conflicts and " +
        building.unknown +
        " unknown cells.",
    );
  }
  const canClear = !allowed || allowed.has("mine");
  const allowContainerDemo = params.allow_container_demolition === true;
  let localWorkOffered = 0;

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
          localWorkOffered++;
          continue;
        }
        if (!allowContainerDemo && remembered && Object.keys(remembered.items).length > 0) {
          for (const [mat, qty] of Object.entries(remembered.items)) {
            const takeQty = Math.min(Math.max(1, qty), 64);
            act(
              `take:${key}:${mat}`,
              `Empty ${takeQty} ${mat} from ${actual} @${key} before demolition`,
              { action: "chest", mode: "take", pos, target: mat, count: takeQty },
              target,
            );
          }
          localWorkOffered++;
          continue;
        }
      } else if (isProtectedClearBlock(actual) && building.mode !== "demolish") {
        continue;
      }
      act(
        "clear:" + coordinate(pos),
        "Clear " + actual + " for " + building.name + " @" + coordinate(pos),
        { action: "mine", mode: "clear", target: actual, pos, count: 1 },
        target,
      );
      localWorkOffered++;
    } else if (cell.state === "sign_text" && cell.signText && cell.signText.length > 0) {
      act(
        "sign_text:" + coordinate(pos),
        `Write sign text for ${building.name} @${coordinate(pos)}: ${cell.signText.join(" / ")}`,
        {
          action: "interact",
          target: cell.expectedBlock,
          pos,
          sign_text: cell.signText,
        },
        target,
      );
      localWorkOffered++;
    } else if (
      cell.state === "empty" &&
      cell.supported &&
      available(expected) > 0 &&
      cell.properties?.half !== "upper" &&
      cell.properties?.part !== "head"
    ) {
      act(
        "place:" + expected + ":" + coordinate(pos),
        "Build " + building.name + ": " + expected + " @" + coordinate(pos),
        {
          action: "place",
          target: expected,
          expected_block: cell.expectedBlock,
          pos,
          properties: cell.properties,
          ...(cell.signText ? { sign_text: cell.signText } : {}),
        },
        target,
      );
      localWorkOffered++;
    }
  }

  if (building.needsScaffoldAt && hasScaffoldBlockInInventory(view.inventoryCounts, reserve)) {
    const targetPos = building.needsScaffoldAt;
    add(
      "construction",
      "scaffold_up:" + coordinate(targetPos),
      `Build temporary scaffold to reach upper layer @${coordinate(targetPos)}`,
      { kind: "scaffold_up", target: targetPos },
    );
    localWorkOffered++;
  }

  if (
    building.nextScaffoldClearCell &&
    (building.placed === building.total || (localWorkOffered === 0 && !building.needsScaffoldAt))
  ) {
    const scaffoldPos = building.nextScaffoldClearCell;
    add(
      "construction",
      "scaffold_clear:" + coordinate(scaffoldPos),
      `Remove temporary scaffold @${coordinate(scaffoldPos)} (${building.scaffoldCount} left)`,
      { kind: "scaffold_clear", target: scaffoldPos },
    );
    localWorkOffered++;
  }

  if (localWorkOffered === 0) {
    if (building.nearestActionableCell) {
      const dest = building.nearestActionableCell;
      move(
        "travel",
        "build_move:" + coordinate(dest),
        `Move to next construction sector @${coordinate(dest)}`,
        { pos: dest, ref: null },
      );
    } else if (building.nearestUnloadedCell) {
      const dest = building.nearestUnloadedCell;
      move(
        "travel",
        "build_move:" + coordinate(dest),
        `Move closer to load blueprint sector @${coordinate(dest)}`,
        { pos: dest, ref: null },
      );
    }
  }
}

export function offerRuns(ctx: MenuBuilderContext): void {
  const { view, actions, isActiveBuild, available, act } = ctx;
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

  // Reach-Sphere Rapid Batch Placement: during active construction, let Cerebellum rapid-place
  // up to 24 stocked, supported blueprint cells currently inside the bot's legal 4.5m reach sphere
  // in one high-throughput burst (5x-10x faster than single-row slow-turn stepping).
  if (!isActiveBuild) return;
  const reachableBuildChoices: ActionChoice[] = [];
  for (const choice of actions.values()) {
    if (
      !choice.id.startsWith("place:") ||
      choice.operation.kind !== "act" ||
      choice.operation.params.action !== "place" ||
      (choice.operation.params.sign_text && choice.operation.params.sign_text.length > 0) ||
      choice.operation.params.target === "water_bucket" ||
      choice.operation.params.target === "lava_bucket" ||
      choice.operation.params.target === "powder_snow_bucket" ||
      !choice.target
    ) {
      continue;
    }
    const cellPos = choice.target.pos;
    if (cellPos.equals(view.position.floored())) continue;
    if (cellPos.offset(0.5, 0.5, 0.5).distanceTo(view.position) <= 4.5) {
      reachableBuildChoices.push(choice);
    }
  }
  if (reachableBuildChoices.length < 2) return;
  reachableBuildChoices.sort(
    (a, b) =>
      a.target!.pos.y - b.target!.pos.y ||
      a.target!.pos.distanceTo(view.position) - b.target!.pos.distanceTo(view.position),
  );
  const budget = new Map<string, number>();
  const batch: ActionChoice[] = [];
  for (const c of reachableBuildChoices) {
    if (batch.length >= 24) break;
    if (c.operation.kind !== "act" || !c.operation.params.target) continue;
    const mat = c.operation.params.target;
    const remainingStock = budget.has(mat) ? budget.get(mat)! : Math.max(0, available(mat));
    if (remainingStock <= 0) continue;
    budget.set(mat, remainingStock - 1);
    batch.push(c);
  }
  if (batch.length < 2) return;
  // Only emit `build_sphere` when it strictly improves over a single-axis `row:`
  // (spans >1 axis, mixes materials, or batches more cells than the longest single row).
  const xs = new Set(batch.map((c) => c.target!.pos.x)).size;
  const ys = new Set(batch.map((c) => c.target!.pos.y)).size;
  const zs = new Set(batch.map((c) => c.target!.pos.z)).size;
  const mats = new Set(
    batch.map((c) => (c.operation.kind === "act" ? c.operation.params.target : "")),
  ).size;
  const spansMultiAxis = [xs > 1, ys > 1, zs > 1].filter(Boolean).length >= 2;
  const longestRowLen = [...actions.values()]
    .filter((c) => c.id.startsWith("row:") && c.continuation)
    .reduce((max, c) => Math.max(max, 1 + (c.continuation?.length ?? 0)), 0);
  if (spansMultiAxis || mats > 1 || batch.length > longestRowLen) {
    const first = batch[0]!;
    if (first.operation.kind === "act") {
      const sphereId = `build_sphere:${batch.length}`;
      act(
        sphereId,
        `Rapid-place ${batch.length} reachable blueprint blocks within 4.5m reach (bottom-up)`,
        first.operation.params,
        first.target,
        false,
        "assignment_primary",
      );
      const sphereChoice = actions.get(sphereId);
      if (sphereChoice) sphereChoice.continuation = batch.slice(1);
    }
  }
}
