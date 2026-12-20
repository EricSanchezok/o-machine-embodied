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

import {
  attachServerFeedback,
  collectRecentServerFeedback,
  formatServerFeedbackSuffix,
} from "../observation/read/scans.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { dispatchLifeAndStationAction } from "./dispatch_life.js";
import { dispatchWorldAndInventoryAction } from "./dispatch_world.js";
import { relativeOrientation } from "../observation/read/visual_geometry.js";
import { clampPitch, normalizeAngle, smoothLookAngles, smoothLookAt } from "./kinematics.js";
import { meleeHostileBurst } from "./skills/combat/combat.js";
import { shootHostileBurst } from "./skills/combat/ranged.js";
import { consumeSurvivalItem } from "./skills/combat/consume.js";
import { aidTeammate, changeCombatPosition, extinguishSelf } from "./skills/combat/survival.js";
import { recoverCorpse } from "./skills/logistics/recovery.js";
import {
  elytraTravelToTarget,
  throwEnderPearlToTarget,
  traversePortal,
} from "./skills/mobility/flight.js";
import { executeMoveToAction } from "./skills/mobility/move_to.js";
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
        heldItem: params.held_item,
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
        contact.weapon_unavailable,
        `${contact.swings} swings at ${mobName}${contact.weapon ? " with " + contact.weapon : ""}`,
        contact.weapon_changed && `hand changed or no longer usable (holding ${contact.held_item ?? "nothing"})`,
        `closed ${contact.closed_m}m`,
        contact.shield_blocked ? "shield block confirmed" : contact.shield_raised && "raised shield",
        !contact.target_present && "lost target",
        contact.flank_exposed && "new threat in reach",
        contact.interrupted_for_aid && "companion hurt by another threat",
        contact.unsafe_drop && "target below a drop",
        contact.screened_by_player && "a player blocks the swing",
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
          : contact.weapon_unavailable || contact.weapon_changed ||
              !contact.target_present || contact.flank_exposed || contact.interrupted_for_aid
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
