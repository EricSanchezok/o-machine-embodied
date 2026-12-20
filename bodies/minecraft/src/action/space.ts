/**
 * Action (`action/space.ts`) — Unified orthogonal atomic action space shared by BOTH
 * System-2 `act(...)` tool calls and System-1 discrete options.
 *
 * Responsibility: Validate inputs, wake from bed when needed, and dispatch atomic actions
 * across cohesive domain routers (mobility, combat/survival, life/stations, world/inventory).
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold execution locks, or select targets
 * on behalf of the decision policy.
 */

import { withTerrainAction } from "./terrain.js";
import { rejectAction } from "./evidence.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isDoorLikeBlock, isWalkableStandingFootBlock } from "../knowledge/blocks.js";
import {
  attachServerFeedback,
  collectRecentServerFeedback,
  formatServerFeedbackSuffix,
} from "../observation/read/scans.js";
import {
  isUnstandableSupportBlock,
  resolveStandableTarget,
} from "../observation/read/terrain_graph.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { getBlockProperties, getMountedVehicle } from "../shared/mineflayer_ext.js";
import { dispatchLifeAndStationAction } from "./dispatch_life.js";
import { dispatchWorldAndInventoryAction } from "./dispatch_world.js";
import { relativeOrientation } from "../observation/read/visual_geometry.js";
import { clampPitch, normalizeAngle, smoothLookAngles, smoothLookAt } from "./kinematics.js";
import { meleeHostileBurst } from "./skills/combat/combat.js";
import { shootHostileBurst } from "./skills/combat/ranged.js";
import { consumeSurvivalItem } from "./skills/combat/consume.js";
import { aidTeammate, changeCombatPosition, extinguishSelf } from "./skills/combat/survival.js";
import { recoverCorpse } from "./skills/logistics/recovery.js";
import { escapeSuffocation } from "./skills/mobility/entrapment.js";
import {
  elytraTravelToTarget,
  flyDirectlyToTarget,
  throwEnderPearlToTarget,
  traversePortal,
} from "./skills/mobility/flight.js";
import { travelToTarget } from "./skills/mobility/travel.js";
import { deployBoatOnWater, dismountVehicle, mountVehicle } from "./skills/mobility/vehicles.js";
import { syncCombatEquipment } from "./skills/primitives/loadout.js";
import {
  floorPos,
  type AtomicActionContext,
  type AtomicActionOutcome,
} from "./space_types.js";

export type { AtomicActionContext, AtomicActionOutcome } from "./space_types.js";

/**
 * Interactive actions whose `ok: true` summary/data also capture live ActionBar feedback
 * (e.g., cooking stations, plugin menus, furnaces). Routine locomotion/mining/look successes
 * skip ambient 1 Hz HUD ActionBar ticks while still always propagating chat `server_messages`
 * and full feedback on every `ok: false` / thrown error.
 */
const ACTION_BAR_INTERACTIVE_ACTIONS = new Set([
  "interact",
  "use",
  "window",
  "chest",
  "smelt",
  "station",
  "trade",
]);

/** Executes any orthogonal atomic physical action cleanly, with zero whitelists. */
export async function executeAtomicAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  if (!bot.entity) {
    return { ok: false, summary: "Not connected to a Minecraft server." };
  }
  const rejected = rejectAction(bot, params);
  if (rejected) return { ok: false, summary: rejected, effect: "not_submitted" };
  const { isCancelled } = context;

  // Check cancellation BEFORE waking from bed so cancelled calls never have side effects.
  if (isCancelled()) return { ok: false, summary: "Action interrupted.", disposition: "benign" };

  if (bot.isSleeping && params.action !== "interact" && params.action !== "look") {
    await bot.wake().catch(() => {});
    if (isCancelled()) return { ok: false, summary: "Action interrupted.", disposition: "benign" };
  }

  if (
    params.action === "mine" &&
    (params.count ?? 1) > 1 &&
    params.mode !== "vein" &&
    params.mode !== "tree" &&
    params.mode !== "farm_cell" &&
    params.mode !== "recover_drops" &&
    params.mode !== "tunnel_surface" &&
    params.mode !== "tunnel_to"
  ) {
    return {
      ok: false,
      summary:
        "Mine one block at a time (or use mode='vein'|'tree'|'farm_cell' for multi-block harvest).",
    };
  }
  const bulkChestModes = new Set(["inspect", "restock", "audit"]);
  const hasBatchItems = Boolean(params.items && Object.keys(params.items).length > 0);
  if (
    params.action === "chest" &&
    !bulkChestModes.has((params.mode ?? "inspect").toLowerCase()) &&
    (!params.pos || (!params.target && !hasBatchItems))
  ) {
    return {
      ok: false,
      summary: "Choose an exact container position and item (or items map) to transfer.",
    };
  }

  const startedAtMs = Date.now();
  const prevActionBar = context.store?.getLastActionBar()?.text ?? null;
  const includeActionBar = ACTION_BAR_INTERACTIVE_ACTIONS.has(params.action);

  try {
    const outcome = await withTerrainAction(
      bot,
      {
        operation: params,
        autonomous: context.autonomous,
        attempt: context.attemptId,
        cancelled: isCancelled,
        submit: context.onSubmitted,
      },
      async () =>
        (await dispatchMobilityAction(bot, params, context)) ??
        (await dispatchCombatAndSurvivalAction(bot, params, context)) ??
        (await dispatchLifeAndStationAction(bot, params, context)) ??
        (await dispatchWorldAndInventoryAction(bot, params, context)),
    );
    return attachServerFeedback(outcome, context.store, startedAtMs, prevActionBar, {
      includeActionBar: includeActionBar || !outcome.ok,
    });
  } catch (error) {
    const feedback = collectRecentServerFeedback(context.store, startedAtMs, prevActionBar);
    const suffix = formatServerFeedbackSuffix(feedback);
    if (suffix) {
      const base = error instanceof Error ? error.message : String(error);
      if (!base.includes(suffix.trim())) {
        throw new Error(`${base}${suffix}`);
      }
    }
    throw error;
  }
}

async function dispatchMobilityAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, markProgress } = context;
  switch (params.action) {
    case "dismount":
      return dismountVehicle(bot, {
        onSubmitted: context.onSubmitted,
        reclaimBoat: params.reclaim_boat ?? params.mode === "reclaim_boat",
        store,
        isCancelled,
        markProgress,
      });

    case "mount": {
      if (params.mode === "deploy_boat") {
        return deployBoatOnWater(bot, {
          store,
          onSubmitted: context.onSubmitted,
          waterPos: params.pos ? floorPos(params.pos) : undefined,
          boatItem: params.target,
          isCancelled,
          markProgress,
        });
      }
      return mountVehicle(bot, {
        store,
        entityId: params.entity_id,
        target: params.target,
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
      });
    }

    case "pearl":
      if (!params.pos) {
        return {
          ok: false,
          summary: "pearl requires target landing coordinate 'pos' ({ x, y, z }).",
        };
      }
      return throwEnderPearlToTarget(bot, floorPos(params.pos), {
        store,
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
      });

    case "glide":
      if (!params.pos) {
        return {
          ok: false,
          summary: "glide requires target landing coordinate 'pos' ({ x, y, z }).",
        };
      }
      return elytraTravelToTarget(bot, floorPos(params.pos), {
        store,
        isCancelled,
        markProgress,
      });

    case "portal":
      return traversePortal(bot, { pos: params.pos, store, isCancelled, markProgress });

    case "look":
      return executeLookAction(bot, params, isCancelled);

    case "move_to":
      return executeMoveToAction(bot, params, context);

    default:
      return null;
  }
}

async function executeLookAction(
  bot: Bot,
  params: AtomicActionParams,
  isCancelled: () => boolean,
): Promise<AtomicActionOutcome> {
  if (typeof params.yaw === "number" && Number.isFinite(params.yaw)) {
    const pitch =
      typeof params.pitch === "number" && Number.isFinite(params.pitch) ? params.pitch : 0;
    const entity = bot.entity;
    if (!entity) return { ok: false, summary: "No current viewpoint." };
    const start = { yaw: entity.yaw, pitch: entity.pitch };
    await smoothLookAngles(bot, params.yaw, pitch, { speed: "purposeful", isCancelled });
    if (isCancelled() || bot.entity !== entity)
      return { ok: false, summary: "View interrupted. Check the current direction." };
    const { yaw, pitch: elevation } = entity;
    if (![yaw, elevation, start.yaw, start.pitch].every(Number.isFinite))
      return { ok: false, summary: "Could not measure the current direction." };
    const data = { yaw, pitch: elevation };
    const { right_degrees: right, up_degrees: up } = relativeOrientation(start, data);
    const turn = [
      right && `${Math.abs(right)}° ${right > 0 ? "right" : "left"}`,
      up && `${Math.abs(up)}° ${up > 0 ? "up" : "down"}`,
    ].filter(Boolean).join(", ");
    const reached = Math.abs(normalizeAngle(params.yaw - yaw)) <= Math.PI / 180 &&
      Math.abs(clampPitch(pitch) - elevation) <= Math.PI / 180;
    return {
      ok: reached,
      summary: [
        reached ? "" : "Target direction not reached.",
        turn ? `Turned ${turn}.` : "",
        `Facing yaw=${yaw.toFixed(3)}, pitch=${elevation.toFixed(3)} rad.`,
      ].filter(Boolean).join(" "),
      data,
    };
  }
  if (params.player) {
    const playerEntity = bot.players[params.player]?.entity;
    if (!playerEntity) {
      return { ok: false, summary: `Player '${params.player}' is not visible nearby.` };
    }
    await smoothLookAt(
      bot,
      playerEntity.position.offset(0, (playerEntity.height ?? 1.8) * 0.88, 0),
      { speed: "purposeful", isCancelled },
    );
    return { ok: true, summary: `Looked at player ${params.player}.` };
  }
  if (params.entity_id !== undefined) {
    const entity = bot.entities[params.entity_id];
    if (!entity) {
      return { ok: false, summary: `Entity id=${params.entity_id} is not visible nearby.` };
    }
    await smoothLookAt(bot, entity.position.offset(0, (entity.height ?? 1.4) * 0.7, 0), {
      speed: "purposeful",
      isCancelled,
    });
    return { ok: true, summary: `Looked at ${entity.name ?? "entity"} (id=${entity.id}).` };
  }
  if (params.pos) {
    const target = new Vec3(params.pos.x, params.pos.y, params.pos.z);
    await smoothLookAt(bot, target, { speed: "purposeful", isCancelled });
    return {
      ok: true,
      summary: `Looked toward (${params.pos.x}, ${params.pos.y}, ${params.pos.z}).`,
    };
  }
  return {
    ok: false,
    summary: "look requires 'yaw' (and optional 'pitch'), 'pos', 'player', or 'entity_id'.",
  };
}

async function executeMoveToAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, store, markProgress, shouldYieldForDialogue } = context;
  if (params.mode === "escape_entrapment") {
    return escapeSuffocation(bot, { isCancelled, markProgress });
  }
  let destination: Vec3 | null = null;
  let targetLabel = "";
  if (params.player) {
    const playerEntity = bot.players[params.player]?.entity;
    if (!playerEntity) {
      return {
        ok: false,
        summary: `Player '${params.player}' is not currently visible nearby.`,
      };
    }
    destination = playerEntity.position.clone();
    targetLabel = `player ${params.player}`;
  } else if (params.pos) {
    destination = new Vec3(params.pos.x, params.pos.y, params.pos.z);
    targetLabel = `(${params.pos.x}, ${params.pos.y}, ${params.pos.z})`;
  } else {
    return { ok: false, summary: "move_to requires either 'pos' or 'player'." };
  }

  const arrivalRange = context.arrivalRange ?? (params.player ? 2.4 : 1.5);

  if (getMountedVehicle(bot)) {
    return travelToTarget(bot, destination, {
      store,
      arrivalRange,
      isCancelled,
      shouldYieldForDialogue,
      markProgress,
    });
  }

  // Server-authorized flight (e.g. elevated minigame board seats, creative flight): use direct 3D
  // free-flight instead of ground-floor checks and ground 3D A* which push hovering bots sideways.
  if (store?.serverFlying) {
    const flyDist = bot.entity.position.distanceTo(destination);
    const flyTimeoutMs = Math.min(45_000, Math.max(12_000, Math.round(flyDist * 450)));
    return flyDirectlyToTarget(bot, destination, {
      arrivalRange,
      store,
      timeoutMs: flyTimeoutMs,
      isCancelled,
      shouldYieldForDialogue,
      markProgress,
    });
  }

  const requestedCell = destination.floored();
  const originalCellBlock = bot.blockAt(requestedCell);
  let snappedFrom: Vec3 | null = null;
  const exactMode = params.mode?.trim().toLowerCase() === "exact";
  let cell = requestedCell;
  let cellBlock = bot.blockAt(cell);
  let headBlock = bot.blockAt(cell.offset(0, 1, 0));
  let supportBlock = bot.blockAt(cell.offset(0, -1, 0));
  let isFluidCell =
    cellBlock?.name === "water" ||
    cellBlock?.name === "lava" ||
    supportBlock?.name === "water" ||
    supportBlock?.name === "lava";
  let isClimbableTarget =
    cellBlock?.name === "ladder" ||
    cellBlock?.name === "vine" ||
    cellBlock?.name === "scaffolding" ||
    cellBlock?.name === "twisting_vines" ||
    cellBlock?.name === "weeping_vines" ||
    supportBlock?.name === "ladder" ||
    supportBlock?.name === "vine" ||
    supportBlock?.name === "scaffolding";
  let isWalkableFoot = Boolean(
    (cellBlock && isWalkableStandingFootBlock(cellBlock.name)) ||
      (supportBlock && isWalkableStandingFootBlock(supportBlock.name)),
  );
  const isOpenDoorBlock = (blk: ReturnType<Bot["blockAt"]>) =>
    Boolean(blk && isDoorLikeBlock(blk.name) && Boolean(getBlockProperties(blk)["open"]));
  let headClear = headBlock?.boundingBox === "empty" || isOpenDoorBlock(headBlock);
  let standHere =
    !params.player &&
    !isFluidCell &&
    !isClimbableTarget &&
    headClear &&
    (((cellBlock?.boundingBox === "empty" || isOpenDoorBlock(cellBlock)) &&
      supportBlock?.boundingBox === "block" &&
      !(supportBlock && isUnstandableSupportBlock(supportBlock.name))) ||
      isWalkableFoot);

  // For non-exact loaded targets that float 1-2 blocks above ground or land inside a solid block
  // (e.g., clicking a chest/grass block coordinate), snap cleanly to the nearest standable cell
  // within 2 vertical blocks / immediate 8-neighbor ring rather than hard-rejecting.
  if (
    !params.player &&
    !exactMode &&
    !standHere &&
    !isFluidCell &&
    !isClimbableTarget &&
    cellBlock !== null
  ) {
    const resolved = resolveStandableTarget(bot, bot.entity.position, destination, {
      maxVerticalSnap: 2,
      allowAdjacentSnap: true,
    });
    if (resolved.snapped && !resolved.isFrontier) {
      snappedFrom = requestedCell.clone();
      destination = resolved.pos.clone();
      cell = destination.floored();
      cellBlock = bot.blockAt(cell);
      headBlock = bot.blockAt(cell.offset(0, 1, 0));
      supportBlock = bot.blockAt(cell.offset(0, -1, 0));
      isFluidCell =
        cellBlock?.name === "water" ||
        cellBlock?.name === "lava" ||
        supportBlock?.name === "water" ||
        supportBlock?.name === "lava";
      isClimbableTarget =
        cellBlock?.name === "ladder" ||
        cellBlock?.name === "vine" ||
        cellBlock?.name === "scaffolding" ||
        cellBlock?.name === "twisting_vines" ||
        cellBlock?.name === "weeping_vines" ||
        supportBlock?.name === "ladder" ||
        supportBlock?.name === "vine" ||
        supportBlock?.name === "scaffolding";
      isWalkableFoot = Boolean(
        (cellBlock && isWalkableStandingFootBlock(cellBlock.name)) ||
          (supportBlock && isWalkableStandingFootBlock(supportBlock.name)),
      );
      headClear = headBlock?.boundingBox === "empty" || isOpenDoorBlock(headBlock);
      standHere =
        !isFluidCell &&
        !isClimbableTarget &&
        headClear &&
        (((cellBlock?.boundingBox === "empty" || isOpenDoorBlock(cellBlock)) &&
          supportBlock?.boundingBox === "block" &&
          !(supportBlock && isUnstandableSupportBlock(supportBlock.name))) ||
          isWalkableFoot);
    }
  }

  // Fast-fail (<5ms) when a loaded non-fluid, non-climbable target still floats >2 blocks in
  // mid-air (or in exact mode) so `move_to` never burns 4-59s chasing unstandable air.
  if (
    !params.player &&
    !isFluidCell &&
    !isClimbableTarget &&
    !isWalkableFoot &&
    cellBlock?.boundingBox === "empty" &&
    supportBlock?.boundingBox === "empty"
  ) {
    let nearestGroundY: number | null = null;
    for (let dy = 2; dy <= 14; dy++) {
      const probe = bot.blockAt(cell.offset(0, -dy, 0));
      if (!probe) break;
      if (probe.boundingBox === "block" && !isUnstandableSupportBlock(probe.name)) {
        nearestGroundY = cell.y - dy + 1;
        break;
      }
    }
    const herePos = bot.entity.position;
    const hereFeet = herePos.floored();
    const distMeters = Number(herePos.distanceTo(destination).toFixed(1));
    const groundHint =
      nearestGroundY !== null
        ? ` (nearest solid standing surface at (${cell.x},${nearestGroundY},${cell.z}))`
        : "";
    const blockedReason = `no solid floor under (${cell.x},${cell.y},${cell.z})${groundHint}`;
    return {
      ok: false,
      summary: `Could not reach ${targetLabel} (${blockedReason}; now at (${hereFeet.x}, ${hereFeet.y}, ${hereFeet.z}), dist=${distMeters}m${distMeters <= 1.5 ? "" : ", outside 1.5m pickup reach"}).`,
      data: {
        pos: { x: herePos.x, y: herePos.y, z: herePos.z },
        feet_cell: hereFeet,
        distance_m: distMeters,
        arrival_range_m: arrivalRange,
        within_pickup_reach: distMeters <= 1.5,
        target_cell_reached: false,
        arrived: false,
        blocked_reason: blockedReason,
        ...(nearestGroundY !== null
          ? { suggested_pos: { x: cell.x, y: nearestGroundY, z: cell.z } }
          : {}),
      },
    };
  }

  const initialDist = bot.entity.position.distanceTo(destination);
  const travelTimeoutMs = Math.min(90_000, Math.max(35_000, Math.round(initialDist * 650)));
  const res = await travelToTarget(bot, destination, {
    arrivalRange,
    standExactCell: standHere && context.arrivalRange === undefined,
    allowAutoElytra: !params.player,
    store,
    timeoutMs: travelTimeoutMs,
    isCancelled,
    shouldYieldForDialogue,
    markProgress,
  });

  if (res.data?.yielded_for_dialogue === true) {
    return {
      ok: true,
      summary: res.summary,
      data: {
        ...(res.data ?? {}),
        ...(snappedFrom
          ? {
              snapped_from: { x: snappedFrom.x, y: snappedFrom.y, z: snappedFrom.z },
              snapped_to: { x: cell.x, y: cell.y, z: cell.z },
            }
          : {}),
      },
    };
  }

  const currentPosition = bot.entity.position;
  if (params.player) {
    const player = bot.players[params.player]?.entity;
    if (!player) {
      return {
        ok: false,
        summary: "The player left sight. The last position cannot confirm arrival.",
      };
    }
    destination = player.position;
  }
  const blockCenter = cell.offset(0.5, 0.5, 0.5);
  const rawDistance = currentPosition.distanceTo(destination);
  const distance =
    !params.player && !standHere && context.arrivalRange === undefined
      ? Math.min(rawDistance, currentPosition.distanceTo(blockCenter))
      : rawDistance;
  const distanceMeters = Number(distance.toFixed(1));
  const feetCell = currentPosition.floored();
  const targetCellReached =
    feetCell.equals(destination.floored()) ||
    (isWalkableFoot &&
      feetCell.x === cell.x &&
      feetCell.z === cell.z &&
      Math.abs(currentPosition.y - destination.y) <= 0.75);
  const landingReached = standHere && context.arrivalRange === undefined
    ? targetCellReached
    : distance <= arrivalRange;
  const requestedReached =
    snappedFrom && params.pos
      ? currentPosition.distanceTo(new Vec3(params.pos.x, params.pos.y, params.pos.z)) <=
        arrivalRange
      : landingReached;
  const arrived = !isCancelled() && landingReached && requestedReached;
  const reportedDistance =
    !arrived && snappedFrom && params.pos
      ? currentPosition.distanceTo(new Vec3(params.pos.x, params.pos.y, params.pos.z))
      : distance;
  const reportedDistanceMeters = Number(reportedDistance.toFixed(1));
  const withinPickupReach = reportedDistance <= 1.5;
  let blockedReason: string | undefined;
  if (!arrived) {
    const requestedSolidObstacle = Boolean(
      originalCellBlock &&
        originalCellBlock.boundingBox !== "empty" &&
        !isWalkableStandingFootBlock(originalCellBlock.name) &&
        !isOpenDoorBlock(originalCellBlock),
    );
    const cellOccupiedBySolidObstacle = Boolean(
      cellBlock &&
        cellBlock.boundingBox !== "empty" &&
        !isWalkableStandingFootBlock(cellBlock.name) &&
        !isOpenDoorBlock(cellBlock),
    );
    if (!params.player && requestedSolidObstacle && originalCellBlock) {
      blockedReason = `target cell (${requestedCell.x},${requestedCell.y},${requestedCell.z}) is occupied by ${originalCellBlock.name}`;
    } else if (!params.player && cellOccupiedBySolidObstacle && cellBlock) {
      blockedReason = `target cell (${cell.x},${cell.y},${cell.z}) is occupied by ${cellBlock.name}`;
    } else if (!params.player && headBlock && !headClear) {
      blockedReason = `low ceiling at (${cell.x},${cell.y + 1},${cell.z}) blocked by ${headBlock.name}`;
    } else if (!params.player && supportBlock && supportBlock.boundingBox === "empty" && !isFluidCell && !isWalkableFoot) {
      blockedReason = `no solid floor under (${cell.x},${cell.y},${cell.z})`;
    } else if (!params.player && supportBlock && isUnstandableSupportBlock(supportBlock.name)) {
      blockedReason = `support block ${supportBlock.name} at (${cell.x},${cell.y - 1},${cell.z}) is too tall or narrow to step onto directly`;
    } else if (standHere && distanceMeters <= arrivalRange && !targetCellReached) {
      blockedReason = `stopped at (${feetCell.x},${feetCell.y},${feetCell.z}) instead of exact target cell (${cell.x},${cell.y},${cell.z}) (dist=${reportedDistanceMeters}m)`;
    } else {
      blockedReason = `stopped ${reportedDistanceMeters}m away (outside ${arrivalRange}m arrival tolerance)`;
    }
  }
  const snapSuffix = snappedFrom
    ? ` (snapped from (${snappedFrom.x},${snappedFrom.y},${snappedFrom.z}) to standable (${cell.x},${cell.y},${cell.z}))`
    : "";
  return {
    ok: arrived,
    summary: arrived
      ? `Moved to ${targetLabel}${snapSuffix} (now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${reportedDistanceMeters}m).`
      : `Could not reach ${targetLabel}${snapSuffix} (${blockedReason}; now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${reportedDistanceMeters}m${withinPickupReach ? "" : ", outside 1.5m pickup reach"}).`,
    data: {
      ...(res.data ?? {}),
      pos: { x: currentPosition.x, y: currentPosition.y, z: currentPosition.z },
      feet_cell: feetCell,
      distance_m: reportedDistanceMeters,
      arrival_range_m: arrivalRange,
      within_pickup_reach: withinPickupReach,
      target_cell_reached: targetCellReached,
      requested_pos: params.pos ?? destination,
      landing_reached: landingReached,
      requested_reached: requestedReached,
      arrived,
      ...(snappedFrom
        ? {
            snapped_from: { x: snappedFrom.x, y: snappedFrom.y, z: snappedFrom.z },
            snapped_to: { x: cell.x, y: cell.y, z: cell.z },
          }
        : {}),
      ...(blockedReason ? { blocked_reason: blockedReason } : {}),
    },
  };
}

function resolveHostileTarget(
  bot: Bot,
  params: AtomicActionParams,
  maxRadius: number,
  store: AtomicActionContext["store"],
): NonNullable<Bot["entities"][number]> | undefined {
  let targetEntity = params.entity_id !== undefined ? bot.entities[params.entity_id] : undefined;
  if (params.entity_id === undefined && params.target) {
    const origin = bot.entity.position;
    targetEntity = Object.values(bot.entities ?? {})
      .filter(
        (e) =>
          Boolean(e) &&
          e.isValid &&
          e !== bot.entity &&
          e.name === params.target &&
          e.position.distanceTo(origin) <= maxRadius,
      )
      .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
  }
  if (
    !targetEntity?.isValid ||
    (store &&
      (!store.mobility.transit.fresh(targetEntity) || store.combat.observedDeath(targetEntity))) ||
    targetEntity === bot.entity ||
    targetEntity.username ||
    targetEntity.type === "player" ||
    (params.target && targetEntity.name !== params.target) ||
    targetEntity.position.distanceTo(bot.entity.position) > maxRadius
  )
    return;
  return targetEntity;
}

async function dispatchCombatAndSurvivalAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, markProgress } = context;
  switch (params.action) {
    case "shoot": {
      const targetEntity = resolveHostileTarget(bot, params, 30, store);
      if (!targetEntity) {
        return {
          ok: false,
          summary: `No hostile target '${params.target ?? String(params.entity_id ?? "")}' visible within ranged reach.`,
          disposition: "benign",
        };
      }
      const mobName = targetEntity.name ?? params.target ?? "hostile";
      const shot = await shootHostileBurst(bot, {
        entityId: targetEntity.id,
        mobName,
        store,
        isCancelled,
        callbacks: {
          markProgress,
          onCombatSwing: context.onCombatSwing,
          onArrowShot: context.onArrowShot,
        },
      });
      return {
        ok: shot.ok,
        summary: shot.summary,
        data: {
          entity_id: targetEntity.id,
          target: mobName,
          released: shot.ok,
          damage_observed: false,
          ...(shot.weapon ? { weapon: shot.weapon } : {}),
          ...(shot.distance_m !== undefined ? { distance_m: shot.distance_m } : {}),
        },
        ...(shot.ok ? {} : { disposition: "transient" as const }),
      };
    }

    case "melee": {
      const targetEntity = resolveHostileTarget(bot, params, 20, store);
      if (!targetEntity) {
        return {
          ok: false,
          summary: `No hostile target '${params.target ?? String(params.entity_id ?? "")}' visible nearby.`,
          disposition: "benign",
        };
      }
      const mobName = targetEntity.name ?? params.target ?? "hostile";
      const contact = await meleeHostileBurst(bot, {
        entityId: targetEntity.id,
        protectedPartner: context.protectedPartner,
        mobName,
        store,
        isCancelled,
        callbacks: {
          markProgress,
          onCombatSwing: context.onCombatSwing,
          onArrowShot: context.onArrowShot,
        },
      });
      const summary = [
        contact.damage_observed ? "Damage confirmed" : "No damage confirmed",
        `${contact.swings} swings at ${mobName}`,
        `closed ${contact.closed_m}m`,
        contact.shield_blocked ? "shield block confirmed" : contact.shield_raised && "raised shield",
        !contact.target_present && "lost target",
        contact.flank_exposed && "new threat in reach",
        contact.interrupted_for_aid && "companion hurt by another threat",
        contact.unsafe_drop && "target below a drop",
      ]
        .filter(Boolean)
        .join(", ");
      return {
        ok: contact.damage_observed,
        summary,
        data: { entity_id: targetEntity.id, target: mobName, ...contact },
        effect: contact.damage_observed ? "confirmed" : contact.swings ? "unknown" : "not_submitted",
        disposition: contact.damage_observed
          ? "ok"
          : !contact.target_present || contact.flank_exposed || contact.interrupted_for_aid
            ? "benign"
            : "transient",
      };
    }

    case "reposition":
    case "retreat":
      return changeCombatPosition(bot, params.action, {
        store,
        partner: params.player,
        isCancelled,
        markProgress,
      });

    case "extinguish":
      return extinguishSelf(bot, { isCancelled, markProgress });

    case "consume":
      if (!params.target) {
        return {
          ok: false,
          summary:
            "consume requires 'target' item name (e.g. golden_apple, potion, milk_bucket).",
        };
      }
      return consumeSurvivalItem(bot, params.target, {
        store,
        isCancelled,
        markProgress,
        onSubmitted: context.onSubmitted,
      });

    case "equip_gear": {
      const equipped = await syncCombatEquipment(bot, isCancelled);
      markProgress?.();
      return {
        ok: true,
        summary:
          equipped.length > 0
            ? `Equipped combat gear: ${equipped.join(", ")}.`
            : "Already wearing optimal available armor and offhand gear.",
        data: { equipped },
      };
    }

    case "recover_corpse":
      return recoverCorpse(bot, {
        store,
        onSubmitted: context.onSubmitted,
        entityId: params.entity_id,
        targetPos: params.pos,
        isCancelled,
        markProgress,
      });

    case "aid_heal":
      if (!params.player) {
        return { ok: false, summary: "aid_heal requires 'player' username." };
      }
      return aidTeammate(bot, params.player, {
        store,
        autonomous: context.autonomous,
        isCancelled,
        markProgress,
        onGiftTossed: context.onGiftTossed,
        onSubmitted: context.onSubmitted,
        reserve: context.reserve,
      });

    default:
      return null;
  }
}
