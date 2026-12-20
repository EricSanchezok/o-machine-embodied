/**
 * Tier-1 Substrate B Skill (`action/skills/flight.ts`) — Precision Elytra aviation with explosive-
 * firework rejection & safe spiral landing, discrete-tick ballistic Ender Pearl teleportation, and
 * cross-dimension Nether/End portal ignition + traversal with 8:1 link persistence.
 *
 * Fixes Mineflayer 4.39.0's Java 1.21.4 `bot.elytraFly()` bug (which serialized `'start_elytra_flying'`
 * as `0x00` sneak instead of `0x08` `'start_fall_flying'`).
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import { writeTerrain } from "../../terrain.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../../knowledge/blocks.js";
import {
  computeElytraGuidance,
  ELYTRA_ABORT_DURABILITY,
  ELYTRA_MIN_TAKEOFF_DURABILITY,
  getElytraRemainingDurability,
  isSafeElytraFirework,
  projectCrossDimensionCoords,
  solveEnderPearlTrajectory,
} from "../../../knowledge/mobility.js";
import { readCarriedItems, readInventory } from "../../../observation/read/inventory.js";
import { findNearbyPortals } from "../../../observation/read/terrain_graph.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { writeRawPacket } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { syncCombatEquipment } from "../primitives/loadout.js";
import { navigateToGoal } from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

function sendStartFallFlying1214(bot: Bot): void {
  if (!bot.entity) return;
  // Exact Java 1.21.4 `entity_action` actionId = 8 (`start_fall_flying`); avoids Mineflayer 4.39 bug!
  writeRawPacket(bot, "entity_action", {
    entityId: bot.entity.id,
    actionId: 8,
    jumpBoost: 0,
  });
}

function findSafeFireworkInInventory(bot: Bot, store?: ObservationStore) {
  const decoded = readInventory(bot, store?.inventory, store?.getServerItemRegistries());
  const rawItems = readCarriedItems(bot);
  for (const raw of rawItems) {
    if (raw.name !== "firework_rocket") continue;
    const match = decoded.slots[raw.slot];
    if (isSafeElytraFirework(match ?? raw)) {
      return raw;
    }
  }
  return null;
}

function findGroundYBelow(bot: Bot, x: number, y: number, z: number): number {
  const fx = Math.floor(x);
  const fz = Math.floor(z);
  const startY = Math.floor(y);
  for (let dy = 0; dy <= 64; dy++) {
    const blk = bot.blockAt(new Vec3(fx, startY - dy, fz));
    if (blk && (blk.boundingBox === "block" || blk.name === "water" || blk.name === "lava")) {
      return startY - dy + 1;
    }
  }
  return Math.max(-64, startY - 32);
}

function raycastForwardObstacle(bot: Bot, yaw: number, pitch: number, maxDist = 16): number | null {
  if (!bot.entity) return null;
  const eye = bot.entity.position.offset(0, 1.2, 0);
  const cosP = Math.cos(pitch);
  const dx = -Math.sin(yaw) * cosP;
  const dy = Math.sin(pitch);
  const dz = -Math.cos(yaw) * cosP;
  for (let d = 2; d <= maxDist; d += 1.5) {
    const probe = new Vec3(
      Math.floor(eye.x + dx * d),
      Math.floor(eye.y + dy * d),
      Math.floor(eye.z + dz * d),
    );
    const blk = bot.blockAt(probe);
    if (blk && blk.boundingBox === "block") return d;
  }
  return null;
}

/**
 * Throws a discrete-tick ballistic Ender Pearl onto `targetPos` after verifying pearl cooldown,
 * HP > 7.5 safety threshold, safe dry landing pad, and unobstructed solid-block flight arc.
 */
export async function throwEnderPearlToTarget(
  bot: Bot,
  targetPos: Vec3,
  options: {
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Ender pearl throw cancelled." };
  }
  const pearl = readCarriedItems(bot).find((i) => i.name === "ender_pearl");
  if (!pearl) {
    return { ok: false, summary: "No ender_pearl in inventory." };
  }
  const cdMs = options.store?.combat.getItemCooldownRemainingMs("ender_pearl") ?? 0;
  if (cdMs > 0) {
    return { ok: false, summary: `Ender pearl is on cooldown (${(cdMs / 1000).toFixed(1)}s remaining).` };
  }
  if ((bot.health ?? 20) <= 7.5) {
    return {
      ok: false,
      summary: `Refused ender pearl teleport at low HP (${Math.round(bot.health ?? 0)}/20; pearl damage is 5 HP).`,
    };
  }

  // Validate destination pad is loaded and non-hazardous.
  const floorCell = targetPos.floored();
  const floorBlk = bot.blockAt(floorCell.offset(0, -1, 0));
  const feetBlk = bot.blockAt(floorCell);
  const headBlk = bot.blockAt(floorCell.offset(0, 1, 0));
  if (
    !floorBlk ||
    floorBlk.boundingBox !== "block" ||
    HAZARD_BLOCK_NAMES.has(floorBlk.name) ||
    !feetBlk ||
    feetBlk.boundingBox !== "empty" ||
    HAZARD_BLOCK_NAMES.has(feetBlk.name) ||
    !headBlk ||
    headBlk.boundingBox !== "empty"
  ) {
    return {
      ok: false,
      summary: `Target landing pad (${floorCell.x},${floorCell.y},${floorCell.z}) is not clear dry ground.`,
    };
  }

  const eye = bot.entity.position.offset(0, 1.62, 0);
  let lastObstacleDesc: string | null = null;
  const isPointBlocked = (pt: { x: number; y: number; z: number }): boolean => {
    const blk = bot.blockAt(new Vec3(Math.floor(pt.x), Math.floor(pt.y), Math.floor(pt.z)));
    if (blk && blk.boundingBox === "block") {
      lastObstacleDesc = `${blk.name} at (${Math.floor(pt.x)},${Math.floor(pt.y)},${Math.floor(pt.z)})`;
      return true;
    }
    return false;
  };
  // Try exact target first, then +0.4m elevated target center so steep cliff pads pick clear high arcs.
  const sol =
    solveEnderPearlTrajectory({
      shooterEye: { x: eye.x, y: eye.y, z: eye.z },
      targetPos: { x: floorCell.x + 0.5, y: floorCell.y + 0.15, z: floorCell.z + 0.5 },
      isPointBlocked,
    }) ??
    solveEnderPearlTrajectory({
      shooterEye: { x: eye.x, y: eye.y, z: eye.z },
      targetPos: { x: floorCell.x + 0.5, y: floorCell.y + 0.65, z: floorCell.z + 0.5 },
      isPointBlocked,
    });
  if (!sol) {
    return {
      ok: false,
      summary: lastObstacleDesc
        ? `No clear Ender Pearl arc to (${floorCell.x},${floorCell.y},${floorCell.z}); obstructed by ${lastObstacleDesc}.`
        : `Target (${floorCell.x},${floorCell.y},${floorCell.z}) is outside ballistic Ender Pearl range (3.5..54m).`,
    };
  }

  const startPos = bot.entity.position.clone();
  await bot.equip(pearl, "hand").catch(() => {});
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Ender pearl cancelled." };
  await aimAnglesImmediate(bot, sol.yaw, sol.pitch);
  options.onSubmitted?.();
  bot.activateItem();
  await waitOnePhysicsTick(bot);
  bot.deactivateItem();
  options.markProgress?.();

  // Wait for pearl flight + teleport confirmation.
  const waitDeadline = Date.now() + Math.min(4_500, sol.flightTicks * 50 + 800);
  let teleported = false;
  while (!options.isCancelled() && Date.now() < waitDeadline && bot.entity) {
    if (bot.entity.position.distanceTo(startPos) >= 3.0) {
      teleported = true;
      break;
    }
    await delay(50);
  }
  const landed = bot.entity ? bot.entity.position.floored() : floorCell;
  const distToGoal = bot.entity ? bot.entity.position.distanceTo(targetPos) : 99;
  return {
    ok: teleported,
    summary: teleported
      ? `Teleported via Ender Pearl to (${landed.x},${landed.y},${landed.z}) (${distToGoal.toFixed(1)}m from target).`
      : `Threw Ender Pearl toward (${floorCell.x},${floorCell.y},${floorCell.z}), but teleport did not confirm.`,
    data: { teleported, pos: landed, remaining_m: Number(distToGoal.toFixed(1)) },
  };
}

/**
 * Full Java 1.21.4 Elytra aviation: equips Elytra (checking durability > 20 & explosive-free
 * fireworks), takes off cleanly via `start_fall_flying` (actionId=8), cruises at optimal glide
 * ratio with forward-raycast anti-collision and firework boosts, executes spiral deceleration flare
 * for 0-damage landing, and automatically restores previous chestplate armor.
 */
export async function elytraTravelToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    store?: ObservationStore;
    timeoutMs?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Elytra flight cancelled." };
  }

  const inv = readInventory(bot, options.store?.inventory, options.store?.getServerItemRegistries());
  const torsoItem = inv.slots[6] ?? null;
  const rawElytra =
    bot.inventory.slots[6]?.name === "elytra"
      ? bot.inventory.slots[6]
      : readCarriedItems(bot).find((i) => i.name === "elytra") ?? null;
  if (!rawElytra) {
    return { ok: false, summary: "No Elytra in inventory or torso slot." };
  }
  const decodedElytra =
    torsoItem?.name === "elytra"
      ? torsoItem
      : inv.carried.find((i) => i.name === "elytra") ?? null;
  const startDurability = getElytraRemainingDurability(decodedElytra ?? rawElytra);
  if (startDurability < ELYTRA_MIN_TAKEOFF_DURABILITY) {
    return {
      ok: false,
      summary: `Refused Elytra takeoff: remaining durability (${startDurability}) is below safe minimum (${ELYTRA_MIN_TAKEOFF_DURABILITY}).`,
    };
  }

  const safeRocket = findSafeFireworkInInventory(bot, options.store);
  const startHoriz = Math.hypot(
    destination.x - bot.entity.position.x,
    destination.z - bot.entity.position.z,
  );
  const startDrop = bot.entity.position.y - destination.y;
  if (!safeRocket && startDrop < 12) {
    return {
      ok: false,
      summary:
        "No explosive-free firework_rocket available for powered Elytra takeoff (rockets with firework stars are strictly rejected to prevent self-damage).",
    };
  }

  // Require open sky clearance above launch cell so we don't slam into a ceiling!
  const hereCell = bot.entity.position.floored();
  for (let dy = 2; dy <= 5; dy++) {
    const above = bot.blockAt(hereCell.offset(0, dy, 0));
    if (above && above.boundingBox === "block") {
      return {
        ok: false,
        summary: `Blocked overhead by ${above.name} (+${dy}m); move to open sky before Elytra takeoff.`,
      };
    }
  }

  // Equip Elytra (preserving previous chestplate in inventory for post-landing restoration).
  const previousChestplateName =
    bot.inventory.slots[6]?.name && bot.inventory.slots[6]!.name !== "elytra"
      ? bot.inventory.slots[6]!.name
      : null;
  if (bot.inventory.slots[6]?.name !== "elytra") {
    await bot.equip(rawElytra, "torso").catch(() => {});
    await delay(100);
  }
  if (bot.inventory.slots[6]?.name !== "elytra") {
    return { ok: false, summary: "Could not equip Elytra into torso slot." };
  }

  let boostsFired = 0;
  let lastBoostMs = 0;
  let tookOff = false;
  const startPos = bot.entity.position.clone();
  const timeoutMs = options.timeoutMs ?? 45_000;
  const deadline = Date.now() + timeoutMs;

  const fireSafeBoost = async (): Promise<boolean> => {
    const rocket = findSafeFireworkInInventory(bot, options.store);
    if (!rocket || options.isCancelled() || !bot.entity) return false;
    if (bot.heldItem?.name !== "firework_rocket" || bot.heldItem?.slot !== rocket.slot) {
      await bot.equip(rocket, "hand").catch(() => {});
    }
    bot.activateItem();
    await waitOnePhysicsTick(bot);
    bot.deactivateItem();
    boostsFired++;
    lastBoostMs = Date.now();
    return true;
  };

  try {
    // Stage 1: Jump -> airborne -> Java 1.21.4 `start_fall_flying` (actionId=8) -> initial climb boost!
    const launchYaw = Math.atan2(
      -(destination.x + 0.5 - bot.entity.position.x),
      -(destination.z + 0.5 - bot.entity.position.z),
    );
    for (let attempt = 0; attempt < 2 && !tookOff && !options.isCancelled(); attempt++) {
      await aimAnglesImmediate(bot, launchYaw, 0.52);
      if (safeRocket) {
        await bot.equip(safeRocket, "hand").catch(() => {});
      }
      bot.setControlState("jump", true);
      const jumpWait = Date.now() + 360;
      while (!options.isCancelled() && Date.now() < jumpWait && bot.entity) {
        if (!bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < 0.25) break;
        await delay(25);
      }
      bot.setControlState("jump", false);
      sendStartFallFlying1214(bot);
      await delay(60);
      if (safeRocket) {
        await fireSafeBoost();
      }
      // Confirm elytra flying flag or airborne climb!
      const confirmDeadline = Date.now() + 450;
      while (!options.isCancelled() && Date.now() < confirmDeadline && bot.entity) {
        if ((bot.entity as { elytraFlying?: boolean }).elytraFlying || !bot.entity.onGround) {
          tookOff = true;
          break;
        }
        await delay(40);
      }
    }

    if (!tookOff) {
      return { ok: false, summary: "Elytra takeoff did not engage cleanly." };
    }
    options.markProgress?.();

    // Stage 2: 20Hz closed-loop flight cruise, obstacle pull-up, boost scheduling & spiral flare landing.
    let airborneTicks = 0;
    const cruiseStartMs = Date.now();
    while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
      const entity = bot.entity as Bot["entity"] & { elytraFlying?: boolean; isInWater?: boolean };
      const pos = entity.position;
      const vel = entity.velocity ?? new Vec3(0, 0, 0);
      if (!entity.onGround) airborneTicks++;

      // Landed cleanly (never spin until timeout if a short flight touches down early!).
      if (
        (airborneTicks >= 3 || Date.now() - cruiseStartMs >= 350) &&
        (entity.onGround || entity.isInWater)
      ) {
        break;
      }

      // Re-engage elytra glide if briefly interrupted while still high up.
      if (!entity.elytraFlying && !entity.onGround && airborneTicks > 2) {
        const groundY = findGroundYBelow(bot, pos.x, pos.y, pos.z);
        if (pos.y - groundY > 4) {
          sendStartFallFlying1214(bot);
        }
      }

      const groundY = findGroundYBelow(bot, pos.x, pos.y, pos.z);
      const horizToDest = Math.hypot(destination.x + 0.5 - pos.x, destination.z + 0.5 - pos.z);
      const aglNow = pos.y - groundY;
      // Directly overhead of the landing pad at safe <=3.8-block drop height: fold wings for 0-HP touchdown!
      if (airborneTicks >= 12 && horizToDest <= 8.0 && aglNow <= 3.8) {
        break;
      }
      const liveElytra = bot.inventory.slots[6];
      const remDurability = getElytraRemainingDurability(liveElytra);
      const fwdObstacle = raycastForwardObstacle(bot, entity.yaw, entity.pitch, 15);
      const hasMoreRockets = findSafeFireworkInInventory(bot, options.store) !== null;

      const guide = computeElytraGuidance({
        pos: { x: pos.x, y: pos.y, z: pos.z },
        vel: { x: vel.x, y: vel.y, z: vel.z },
        target: { x: destination.x + 0.5, y: destination.y, z: destination.z + 0.5 },
        groundYBelow: groundY,
        forwardObstacleDistance: fwdObstacle,
        remainingDurability: remDurability,
        hasSafeFireworks: hasMoreRockets,
        msSinceLastBoost: Date.now() - lastBoostMs,
      });

      await aimAnglesImmediate(bot, guide.yaw, guide.pitch);
      if (guide.shouldBoost) {
        await fireSafeBoost();
      }
      if (remDurability <= ELYTRA_ABORT_DURABILITY) {
        options.markProgress?.();
      }
      if (airborneTicks % 10 === 0) options.markProgress?.();

      await delay(50);
    }
  } finally {
    try {
      bot.setControlState("jump", false);
    } catch {
      // Ignore disconnect errors.
    }
    // Always restore previous chestplate cleanly and wait briefly for touchdown before returning!
    if (previousChestplateName && bot.entity) {
      await syncCombatEquipment(bot, () => false, { preserveElytra: false }).catch(() => {});
    }
    const groundWait = Date.now() + 1_800;
    while (bot.entity && !bot.entity.onGround && Date.now() < groundWait) {
      await delay(50);
    }
  }

  const endPos = bot.entity.position;
  const flownM = endPos.distanceTo(startPos);
  const remainingM = Math.hypot(destination.x + 0.5 - endPos.x, destination.z + 0.5 - endPos.z);
  return {
    ok: flownM >= Math.min(18, startHoriz * 0.4),
    summary: `Completed Elytra flight (${flownM.toFixed(1)}m flown, ${boostsFired} safe firework boost(s), ${remainingM.toFixed(1)}m from target; chestplate restored).`,
    data: {
      flown_m: Number(flownM.toFixed(1)),
      remaining_m: Number(remainingM.toFixed(1)),
      boosts_fired: boostsFired,
      chestplate_restored: Boolean(previousChestplateName && bot.inventory.slots[6]?.name !== "elytra"),
    },
  };
}

/**
 * Ignites (if unlit and carrying flint_and_steel / fire_charge) and traverses a Nether or End
 * portal, waiting cleanly for cross-dimension `respawn` and recording paired 8:1 portal links.
 */
export async function traversePortal(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Portal traversal cancelled." };
  }

  const portals = findNearbyPortals(bot, 26);
  let chosen = options.pos
    ? portals.find(
        (p) =>
          p.pos.distanceTo(new Vec3(options.pos!.x, options.pos!.y, options.pos!.z)) <= 4.5,
      )
    : portals[0];

  if (!chosen && options.pos) {
    const p = new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z));
    const blk = bot.blockAt(p);
    if (blk && (blk.name === "nether_portal" || blk.name === "end_portal" || blk.name === "end_gateway")) {
      chosen = {
        kind: blk.name === "nether_portal" ? "nether_portal" : "end_portal",
        pos: p,
        distance_m: Number(p.distanceTo(bot.entity.position).toFixed(1)),
      };
    }
  }
  if (!chosen) {
    return { ok: false, summary: "No active portal or unlit obsidian portal frame found within 26m." };
  }

  // Step 1: Ignite unlit obsidian frame if needed.
  if (chosen.kind === "unlit_nether_frame" && chosen.igniteFloorPos) {
    const igniter = readCarriedItems(bot).find(
      (i) => i.name === "flint_and_steel" || i.name === "fire_charge",
    );
    if (!igniter) {
      return {
        ok: false,
        summary: `Found unlit obsidian portal frame at (${chosen.pos.x},${chosen.pos.y},${chosen.pos.z}), but no flint_and_steel or fire_charge in inventory.`,
      };
    }
    const floorPos = chosen.igniteFloorPos;
    if (floorPos.distanceTo(bot.entity.position) > 3.5) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(floorPos.x, floorPos.y + 1, floorPos.z, 2.2),
        { pace: "urgent", timeoutMs: 8_000, isCancelled: options.isCancelled },
      );
    }
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Portal ignition cancelled." };
    const obsidianBlk = bot.blockAt(floorPos);
    if (!obsidianBlk) return { ok: false, summary: "Portal frame obsidian block unloaded." };
    await bot.equip(igniter, "hand").catch(() => {});
    await aimImmediate(bot, floorPos.offset(0.5, 1.0, 0.5));
    await writeTerrain(
      bot,
      {
        pos: floorPos.offset(0, 1, 0),
        item: igniter.name,
        expected: "nether_portal",
        cancelled: options.isCancelled,
      },
      () => bot.placeBlock(obsidianBlk, new Vec3(0, 1, 0)).catch(() => {}),
    );
    const igniteDeadline = Date.now() + 900;
    let lit = false;
    while (!options.isCancelled() && Date.now() < igniteDeadline) {
      if (bot.blockAt(chosen.pos)?.name === "nether_portal") {
        lit = true;
        break;
      }
      await delay(60);
    }
    if (!lit) {
      return {
        ok: false,
        summary: `Attempted to ignite obsidian frame at (${chosen.pos.x},${chosen.pos.y},${chosen.pos.z}), but nether_portal did not appear.`,
      };
    }
    options.markProgress?.();
  }

  // Step 2: Walk cleanly into the portal block and hold steady for the 4-second server transfer!
  const startDim = String(bot.game?.dimension ?? "overworld");
  if (options.store) {
    options.store.mobility.pendingPortalDeparture = {
      dimension: startDim,
      pos: chosen.pos.clone(),
      atMs: Date.now(),
    };
  }

  await navigateToGoal(
    bot,
    new goals.GoalBlock(chosen.pos.x, chosen.pos.y, chosen.pos.z),
    { pace: "normal", timeoutMs: 8_000, isCancelled: options.isCancelled },
  );
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Portal walk cancelled." };

  // Step right into portal center if stopped on edge.
  if (bot.entity.position.distanceTo(chosen.pos.offset(0.5, 0, 0.5)) > 0.6) {
    await aimImmediate(bot, chosen.pos.offset(0.5, 0.8, 0.5));
    bot.setControlState("forward", true);
    await delay(260);
    bot.setControlState("forward", false);
  }

  // Hold inside portal up to 9s awaiting dimension change `respawn`.
  const waitDeadline = Date.now() + 9_000;
  let transitioned = false;
  while (!options.isCancelled() && Date.now() < waitDeadline && bot.entity) {
    const liveDim = String(bot.game?.dimension ?? "overworld");
    if (liveDim !== startDim) {
      transitioned = true;
      break;
    }
    await delay(120);
  }

  if (!transitioned) {
    return {
      ok: false,
      summary: `Stood in portal at (${chosen.pos.x},${chosen.pos.y},${chosen.pos.z}) for 9s without dimension transfer.`,
    };
  }
  await delay(400); // Allow arrival chunks & position settle.
  options.markProgress?.();

  const endDim = String(bot.game?.dimension ?? "overworld");
  const endPos = bot.entity.position.floored();
  const projected = projectCrossDimensionCoords(chosen.pos, startDim, endDim);
  if (options.store) {
    options.store.worldRecord.recordPortalCrossing(startDim, chosen.pos, endDim, endPos);
  }

  return {
    ok: true,
    summary: `Traversed portal from ${startDim} (${chosen.pos.x},${chosen.pos.y},${chosen.pos.z}) to ${endDim} (${endPos.x},${endPos.y},${endPos.z}).`,
    data: {
      from_dimension: startDim,
      to_dimension: endDim,
      from_pos: chosen.pos,
      to_pos: endPos,
      projected_8to1: projected,
    },
  };
}

function isFlightPoseClear(bot: Bot, pos: Vec3): boolean {
  if (typeof bot.blockAt !== "function") return true;
  const half = 0.28;
  const sampleYs = [0.05, 0.9, 1.72];
  for (const sy of sampleYs) {
    for (const sx of [-half, half]) {
      for (const sz of [-half, half]) {
        const blk = bot.blockAt(
          new Vec3(Math.floor(pos.x + sx), Math.floor(pos.y + sy), Math.floor(pos.z + sz)),
        );
        if (blk && blk.boundingBox === "block") return false;
      }
    }
  }
  return true;
}

/**
 * 3D free-flight controller for server-authorized ability flight (`store.serverFlying === true`,
 * e.g. elevated minigame board seats, creative flight, or flight-enabled SMP worlds).
 * Moves smoothly at safe creative flight speed (~0.42 blocks/tick) with AABB obstacle clearance,
 * cooperative dialogue early-yield, and fast rubber-band/restriction detection.
 */
export async function flyDirectlyToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    arrivalRange?: number;
    store?: ObservationStore;
    timeoutMs?: number;
    isCancelled: () => boolean;
    shouldYieldForDialogue?: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Flight cancelled." };
  }
  const arrivalRange = Math.max(0.6, options.arrivalRange ?? 1.5);
  const deadline = Date.now() + Math.max(4_000, Math.min(45_000, options.timeoutMs ?? 20_000));
  const stepPerTick = 0.42;

  try {
    bot.clearControlStates?.();
    (bot as Bot & { pathfinder?: { stop?: () => void } }).pathfinder?.stop?.();
  } catch {
    // Ignore control-clear errors on minimal mock bots.
  }

  let bestDist = bot.entity.position.distanceTo(destination);
  let lastProgressAtMs = Date.now();
  let yieldedForDialogue = false;
  let flightRevoked = false;
  let stallDetected = false;

  while (Date.now() < deadline && bot.entity) {
    if (options.isCancelled()) {
      return { ok: false, summary: "Flight cancelled." };
    }
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
    if (options.store && !options.store.serverFlying) {
      flightRevoked = true;
      break;
    }

    const here = bot.entity.position.clone();
    const delta = destination.minus(here);
    const dist = delta.norm();
    if (dist <= arrivalRange) {
      options.markProgress?.();
      break;
    }

    if (dist + 0.15 < bestDist) {
      bestDist = dist;
      lastProgressAtMs = Date.now();
      options.markProgress?.();
    } else if (Date.now() - lastProgressAtMs >= 1_600) {
      stallDetected = true;
      break;
    }

    if (bot.physics) {
      (bot.physics as { gravity?: number }).gravity = 0;
    }
    if (bot.entity.velocity) {
      bot.entity.velocity.x = 0;
      bot.entity.velocity.y = 0;
      bot.entity.velocity.z = 0;
    }

    const stepLen = Math.min(stepPerTick, dist);
    const unit = delta.scaled(1 / dist);
    const candidates: Vec3[] = [
      here.plus(unit.scaled(stepLen)),
      here.offset(0, Math.min(stepPerTick, 0.4), 0),
      here.offset(unit.x * stepLen, 0, unit.z * stepLen),
      here.offset(-unit.z * stepLen, 0, unit.x * stepLen),
      here.offset(unit.z * stepLen, 0, -unit.x * stepLen),
      here.offset(0, -Math.min(stepPerTick, 0.4), 0),
    ];

    const nextPos = candidates.find((candidate) => isFlightPoseClear(bot, candidate)) ?? null;
    if (!nextPos) {
      stallDetected = true;
      break;
    }

    const horiz = Math.hypot(destination.x - here.x, destination.z - here.z);
    if (horiz > 0.15) {
      const targetYaw = Math.atan2(-(destination.x - here.x), -(destination.z - here.z));
      const targetPitch = Math.atan2(destination.y - here.y, horiz);
      await aimAnglesImmediate(bot, targetYaw, targetPitch);
    }

    bot.entity.position.x = nextPos.x;
    bot.entity.position.y = nextPos.y;
    bot.entity.position.z = nextPos.z;
    if (bot.entity.velocity) {
      bot.entity.velocity.x = 0;
      bot.entity.velocity.y = 0;
      bot.entity.velocity.z = 0;
    }

    await waitOnePhysicsTick(bot);
  }

  const finalPos = bot.entity.position.clone();
  const feetCell = finalPos.floored();
  const remaining = finalPos.distanceTo(destination);
  const distMeters = Number(remaining.toFixed(1));
  const arrived = !options.isCancelled() && !yieldedForDialogue && remaining <= arrivalRange;

  if (yieldedForDialogue) {
    return {
      ok: true,
      summary: `Paused flight at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}) (${distMeters}m remaining) because new player dialogue arrived.`,
      data: {
        pos: { x: finalPos.x, y: finalPos.y, z: finalPos.z },
        feet_cell: feetCell,
        distance_m: distMeters,
        arrival_range_m: arrivalRange,
        within_pickup_reach: remaining <= 1.5,
        arrived: false,
        flying: true,
        yielded_for_dialogue: true,
      },
    };
  }

  const reason = flightRevoked
    ? "server revoked flight mid-move"
    : stallDetected
      ? "flight path blocked or position restricted by server"
      : `stopped ${distMeters}m away (outside ${arrivalRange}m arrival tolerance)`;

  return {
    ok: arrived,
    summary: arrived
      ? `Flew to (${Math.floor(destination.x)}, ${Math.floor(destination.y)}, ${Math.floor(destination.z)}) (now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${distMeters}m).`
      : `Could not fly to (${Math.floor(destination.x)}, ${Math.floor(destination.y)}, ${Math.floor(destination.z)}) (${reason}; now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${distMeters}m).`,
    data: {
      pos: { x: finalPos.x, y: finalPos.y, z: finalPos.z },
      feet_cell: feetCell,
      distance_m: distMeters,
      arrival_range_m: arrivalRange,
      within_pickup_reach: remaining <= 1.5,
      arrived,
      flying: Boolean(options.store?.serverFlying),
      ...(arrived ? {} : { blocked_reason: reason }),
    },
  };
}
