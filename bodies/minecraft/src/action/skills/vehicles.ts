/**
 * Tier-1 Substrate B Skill (`action/skills/vehicles.ts`) — Native Java 1.21.4 vehicle & mount
 * protocol engine (`dismountVehicle`, `mountVehicle`, `deployBoatOnWater`, `driveBoatToTarget`,
 * `rideMountToTarget`).
 *
 * Fixes two critical Mineflayer 4.39.0 / Java 1.21.4 protocol defects:
 * 1. `bot.dismount()` sends `player_input { jump: true }` instead of `shift: true` on 1.21.4.
 * 2. `bot.moveVehicle()` omits client-authoritative 20Hz `vehicle_move` and `steer_boat` packets.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../knowledge/blocks.js";
import { isVehicleOrMount } from "../../knowledge/entities.js";
import {
  decodeMountMetadataFlags,
  getVehicleControlProfile,
  ICE_SLIPPERY_BLOCK_NAMES,
  isBoatEntityName,
  isBoatItemName,
  isMinecartEntityName,
} from "../../knowledge/mobility.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { readCarriedItems } from "../../observation/read/inventory.js";
import { findNearbyDrops } from "../../observation/read/sensors.js";
import type { ObservationStore } from "../../observation/record/store.js";
import { delay } from "../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate, normalizeAngle, waitOnePhysicsTick } from "../kinematics.js";
import type { BlockActionOutcome } from "./blocks.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

export interface PlayerInput1214 {
  forward?: boolean;
  backward?: boolean;
  left?: boolean;
  right?: boolean;
  jump?: boolean;
  shift?: boolean;
  sprint?: boolean;
}

function toNotchianYawDeg(radYaw: number): number {
  let deg = ((Math.PI - radYaw) * 180) / Math.PI;
  deg = ((deg % 360) + 360) % 360;
  return deg > 180 ? deg - 360 : deg;
}

function getClient(bot: Bot): { write?: (name: string, payload: unknown) => void } | undefined {
  return (bot as unknown as { _client?: { write?: (name: string, payload: unknown) => void } })._client;
}

/** Sends exact Java 1.21.4 `player_input` bitflags (with legacy `steer_vehicle` fallback for pre-1.21.2). */
export function writePlayerInput1214(bot: Bot, inputs: PlayerInput1214): void {
  const client = getClient(bot);
  if (!client?.write) return;
  const supportsNewInput =
    typeof (bot as { supportFeature?: (f: string) => boolean }).supportFeature === "function"
      ? (bot as { supportFeature: (f: string) => boolean }).supportFeature("newPlayerInputPacket")
      : true;

  if (supportsNewInput) {
    client.write("player_input", {
      inputs: {
        forward: Boolean(inputs.forward),
        backward: Boolean(inputs.backward),
        left: Boolean(inputs.left),
        right: Boolean(inputs.right),
        jump: Boolean(inputs.jump),
        shift: Boolean(inputs.shift),
        sprint: Boolean(inputs.sprint),
      },
    });
  } else {
    const forward = inputs.forward ? 1 : inputs.backward ? -1 : 0;
    const sideways = inputs.left ? 1 : inputs.right ? -1 : 0;
    const jumpFlags = (inputs.jump ? 0x01 : 0) | (inputs.shift ? 0x02 : 0);
    client.write("steer_vehicle", { sideways, forward, jump: jumpFlags });
  }
}

/**
 * Single-owner Java 1.21.4 dismount routine: sends exact `player_input { shift: true }`, confirms
 * detachment from `bot.vehicle`, and optionally breaks & reclaims a dismounted boat into inventory.
 */
export async function dismountVehicle(
  bot: Bot,
  options: {
    reclaimBoat?: boolean;
    store?: ObservationStore;
    isCancelled?: () => boolean;
    markProgress?: () => void;
  } = {},
): Promise<BlockActionOutcome> {
  const mounted = (bot as unknown as {
    vehicle?: { id: number; name?: string; position: Vec3; isValid?: boolean } | null;
  }).vehicle;
  if (!mounted) {
    return { ok: true, summary: "Not currently mounted on any vehicle or animal." };
  }

  const mountedId = mounted.id;
  const mountedName = mounted.name ?? "vehicle";
  const wasBoat = isBoatEntityName(mountedName);

  // Send exact Java 1.21.4 sneak-dismount pulse: emit BOTH `player_input { shift: true }` (1.21.2+)
  // AND `entity_action { actionId: 0 }` (`start_sneaking`, required by 1.21.4 Paper servers alongside
  // `player_input`) + `bot.setControlState("sneak", true)` so physics ticks never overwrite shift=false!
  const client = (bot as unknown as {
    _client?: { write?: (name: string, params: Record<string, unknown>) => void };
  })._client;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.isCancelled?.()) return { ok: false, summary: "Dismount cancelled." };
    try {
      bot.setControlState("sneak", true);
    } catch {
      // Ignore control errors in unit mocks.
    }
    writePlayerInput1214(bot, { shift: true });
    if (bot.entity) {
      try {
        client?.write?.("entity_action", {
          entityId: bot.entity.id,
          actionId: 0, // start_sneaking
          jumpBoost: 0,
        });
      } catch {
        // Ignore mock socket errors.
      }
    }
    await delay(180);
    try {
      bot.setControlState("sneak", false);
    } catch {
      // Ignore control errors in unit mocks.
    }
    writePlayerInput1214(bot, { shift: false });
    if (bot.entity) {
      try {
        client?.write?.("entity_action", {
          entityId: bot.entity.id,
          actionId: 1, // stop_sneaking
          jumpBoost: 0,
        });
      } catch {
        // Ignore mock socket errors.
      }
    }
    const deadline = Date.now() + 700;
    while (
      !options.isCancelled?.() &&
      Boolean((bot as unknown as { vehicle?: unknown }).vehicle) &&
      Date.now() < deadline
    ) {
      await delay(40);
    }
    if (!(bot as unknown as { vehicle?: unknown }).vehicle) break;
  }

  if ((bot as unknown as { vehicle?: unknown }).vehicle) {
    return {
      ok: false,
      summary: `Sent 1.21.4 shift-dismount for ${mountedName}, but still attached to vehicle.`,
      data: { mounted: true, vehicle: mountedName },
    };
  }
  options.markProgress?.();

  let reclaimed = false;
  if (wasBoat && options.reclaimBoat === true && !options.isCancelled?.() && bot.entity) {
    const boatsBefore = readCarriedItems(bot)
      .filter((i) => isBoatItemName(i.name))
      .reduce((s, i) => s + i.count, 0);
    // Attack the boat entity cleanly at full bare-hand/axe cadence (240ms respects 1.21.4 cooldown) until it pops!
    const axe = readCarriedItems(bot).find((i) => i.name.endsWith("_axe"));
    if (axe) await bot.equip(axe, "hand").catch(() => {});
    for (let swing = 0; swing < 12; swing++) {
      if (options.isCancelled?.() || !bot.entity) break;
      const liveBoat = bot.entities[mountedId];
      if (!liveBoat || !liveBoat.isValid) break;
      if (liveBoat.position.distanceTo(bot.entity.position) > 4.2) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(liveBoat.position.x, liveBoat.position.y, liveBoat.position.z, 2.2),
          { pace: "urgent", timeoutMs: 2_500, isCancelled: options.isCancelled },
        );
      }
      const targetBoat = bot.entities[mountedId];
      if (!targetBoat || !targetBoat.isValid) break;
      await aimImmediate(bot, targetBoat.position.offset(0, 0.35, 0));
      bot.attack(targetBoat);
      await delay(240);
    }
    await delay(260);

    // Collect the dropped boat item back into inventory (swim directly toward floating water drops!).
    const dropStore = options.store ?? ({ entityRef: () => null } as unknown as ObservationStore);
    const collectDeadline = Date.now() + 2_200;
    try {
      while (!options.isCancelled?.() && Date.now() < collectDeadline && bot.entity) {
        const currentBoats = readCarriedItems(bot)
          .filter((i) => isBoatItemName(i.name))
          .reduce((s, i) => s + i.count, 0);
        if (currentBoats > boatsBefore) break;
        const drops = findNearbyDrops(bot, dropStore, 8).filter(
          (d) => !d.item_name || isBoatItemName(d.item_name),
        );
        if (drops.length === 0) break;
        await aimImmediate(bot, drops[0]!.pos.offset(0, 0.2, 0));
        bot.setControlState("forward", true);
        bot.setControlState("jump", Boolean((bot.entity as { isInWater?: boolean }).isInWater));
        await delay(120);
      }
    } finally {
      try {
        bot.setControlState("forward", false);
        bot.setControlState("jump", false);
      } catch {
        // Ignore disconnect errors.
      }
    }
    const boatsAfter = readCarriedItems(bot)
      .filter((i) => isBoatItemName(i.name))
      .reduce((s, i) => s + i.count, 0);
    reclaimed = boatsAfter > boatsBefore;
  }

  return {
    ok: true,
    summary: reclaimed
      ? `Dismounted ${mountedName} cleanly and reclaimed boat into inventory.`
      : `Dismounted ${mountedName} cleanly.`,
    data: { dismounted: mountedName, boat_reclaimed: reclaimed },
  };
}

/**
 * Mounts an existing nearby vehicle or rideable animal (validating tame/saddle metadata so untamed
 * or unsaddled mounts return an actionable diagnostic instead of failing silently).
 */
export async function mountVehicle(
  bot: Bot,
  options: {
    entityId?: number;
    target?: string;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Mount cancelled." };
  }
  const currentVehicle = (bot as unknown as { vehicle?: { id: number; name?: string } | null }).vehicle;
  if (currentVehicle) {
    return {
      ok: true,
      summary: `Already mounted on ${currentVehicle.name ?? "vehicle"} (id=${currentVehicle.id}).`,
      data: { entity_id: currentVehicle.id, target: currentVehicle.name ?? "vehicle", mounted: true },
    };
  }

  const origin = bot.entity.position;
  let entity = options.entityId !== undefined ? bot.entities[options.entityId] : undefined;
  if (!entity) {
    const targetName = options.target?.trim();
    entity = Object.values(bot.entities ?? {})
      .filter((e) => {
        if (!e || !e.isValid || e === bot.entity || !e.name) return false;
        if (e.position.distanceTo(origin) > 20) return false;
        if (!isVehicleOrMount(bot, e.name)) return false;
        if (!targetName) return true;
        if (targetName === "boat") return isBoatEntityName(e.name);
        if (targetName === "minecart") return isMinecartEntityName(e.name);
        return e.name === targetName;
      })
      .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
  }
  if (!entity || !entity.isValid) {
    return {
      ok: false,
      summary: `No rideable vehicle or mount '${options.target ?? "nearby"}' found within 20m.`,
    };
  }

  const name = entity.name ?? "mount";
  const profile = getVehicleControlProfile(name);
  const metaKeys = (
    bot.registry?.entitiesByName as Record<string, { metadataKeys?: string[] } | undefined>
  )?.[name]?.metadataKeys;
  const flags = decodeMountMetadataFlags(name, entity.metadata as unknown[] | undefined, metaKeys);
  if (profile.requiresTame && !flags.tamed) {
    return {
      ok: false,
      summary: `${name} (id=${entity.id}) is untamed. Tame it before riding.`,
      data: { entity_id: entity.id, target: name, tamed: false, saddled: flags.saddled },
    };
  }
  if (profile.requiresSaddle && !flags.saddled) {
    return {
      ok: false,
      summary: `${name} (id=${entity.id}) has no saddle equipped and cannot be steered.`,
      data: { entity_id: entity.id, target: name, tamed: flags.tamed, saddled: false },
    };
  }

  if (entity.position.distanceTo(bot.entity.position) > 3.0) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2.3),
      { pace: "urgent", timeoutMs: 8_000, isCancelled: options.isCancelled },
    );
  }
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Mount cancelled." };

  const liveEntity = bot.entities[entity.id];
  if (!liveEntity || !liveEntity.isValid) {
    return { ok: false, summary: `The ${name} moved away or despawned before mounting.` };
  }

  await aimImmediate(bot, liveEntity.position.offset(0, 0.7, 0));
  options.onSubmitted?.();
  bot.mount(liveEntity);
  const mountDeadline = Date.now() + 700;
  while (
    !options.isCancelled() &&
    !(bot as unknown as { vehicle?: unknown }).vehicle &&
    Date.now() < mountDeadline
  ) {
    await delay(40);
  }
  const attached = Boolean((bot as unknown as { vehicle?: unknown }).vehicle);
  options.markProgress?.();
  return attached
    ? {
        ok: true,
        summary: `Mounted ${name} (id=${liveEntity.id}).`,
        data: { entity_id: liveEntity.id, target: name, kind: profile.kind, mounted: true },
      }
    : {
        ok: false,
        summary: `Attempted to mount ${name} (id=${liveEntity.id}), but server did not confirm attachment.`,
        data: { entity_id: liveEntity.id, target: name, mounted: false },
      };
}

/**
 * Places a carried boat/raft item onto nearby open water (or ice) and immediately boards it.
 */
export async function deployBoatOnWater(
  bot: Bot,
  options: {
    waterPos?: Vec3;
    boatItem?: string;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Boat deployment cancelled." };
  }
  const carried = readCarriedItems(bot);
  const boatStack = options.boatItem
    ? carried.find((i) => i.name === options.boatItem)
    : carried.find((i) => isBoatItemName(i.name));
  if (!boatStack) {
    return { ok: false, summary: "No boat or raft item in inventory." };
  }

  let surfacePos = options.waterPos?.floored() ?? null;
  if (!surfacePos) {
    const registry = getMinecraftRegistry(bot);
    const waterIds: number[] = [];
    for (const name of ["water", ...ICE_SLIPPERY_BLOCK_NAMES]) {
      const def = registry.blocksByName[name];
      if (def) waterIds.push(def.id);
    }
    const candidates =
      waterIds.length > 0
        ? bot.findBlocks({ matching: waterIds, maxDistance: 12, count: 64 })
        : [];
    let bestScore = Infinity;
    for (const p of candidates) {
      const above = bot.blockAt(p.offset(0, 1, 0));
      if (!above || !isAirBlock(above.name)) continue;
      // Prefer open water cells that aren't pinched against a shore lip (1.375-wide boat hull clearance!)
      let openNeighbors = 0;
      for (const [ox, oz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nb = bot.blockAt(p.offset(ox, 0, oz));
        if (nb && (nb.name === "water" || ICE_SLIPPERY_BLOCK_NAMES.has(nb.name))) {
          openNeighbors++;
        }
      }
      const d = p.distanceTo(bot.entity.position);
      const score = d - openNeighbors * 0.55;
      if (score < bestScore) {
        bestScore = score;
        surfacePos = p;
      }
    }
  }
  if (!surfacePos) {
    return { ok: false, summary: "No open water or ice surface found within 12m to deploy boat." };
  }

  // Walk right up to the water's edge (<= 2.2m) so the raycast never clips the stone shore lip!
  if (surfacePos.distanceTo(bot.entity.position) > 2.2) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(surfacePos.x, surfacePos.y, surfacePos.z, 1.8),
      { pace: "urgent", timeoutMs: 6_000, isCancelled: options.isCancelled },
    );
  }
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Boat deployment cancelled." };

  const existingBoatIds = new Set(
    Object.values(bot.entities ?? {})
      .filter((e) => e && isBoatEntityName(e.name))
      .map((e) => e.id),
  );

  let spawnedBoat: NonNullable<Bot["entities"][number]> | undefined;
  for (let attempt = 0; attempt < 2 && !spawnedBoat && !options.isCancelled() && bot.entity; attempt++) {
    // On retry, step slightly closer into the shoreline water so the boat has unobstructed raycast!
    if (attempt === 1) {
      await aimImmediate(bot, surfacePos.offset(0.5, 0.9, 0.5));
      bot.setControlState("forward", true);
      await delay(280);
      bot.setControlState("forward", false);
    }
    const freshBoat = readCarriedItems(bot).find((i) => i.name === boatStack.name);
    if (freshBoat) {
      await bot.equip(freshBoat, "hand").catch(() => {});
    }
    // Aim 1 block deeper into open water if available so the ray never hits the shoreline ledge!
    const dirX = Math.sign(surfacePos.x + 0.5 - bot.entity.position.x);
    const dirZ = Math.sign(surfacePos.z + 0.5 - bot.entity.position.z);
    const deeper = surfacePos.offset(dirX, 0, dirZ);
    const deeperBlk = bot.blockAt(deeper);
    const aimCell =
      deeperBlk &&
      (deeperBlk.name === "water" || ICE_SLIPPERY_BLOCK_NAMES.has(deeperBlk.name)) &&
      deeper.distanceTo(bot.entity.position) <= 4.0
        ? deeper
        : surfacePos;

    await aimImmediate(bot, aimCell.offset(0.5, 0.9, 0.5));
    await waitOnePhysicsTick(bot);
    bot.activateItem();
    await waitOnePhysicsTick(bot);
    bot.deactivateItem();

    const spawnDeadline = Date.now() + 850;
    while (!options.isCancelled() && Date.now() < spawnDeadline) {
      spawnedBoat = Object.values(bot.entities ?? {}).find(
        (e) =>
          Boolean(e) &&
          e.isValid &&
          isBoatEntityName(e.name) &&
          !existingBoatIds.has(e.id) &&
          e.position.distanceTo(surfacePos!) <= 6.5,
      );
      if (spawnedBoat) break;
      await delay(50);
    }
  }
  if (!spawnedBoat) {
    return {
      ok: false,
      summary: `Tried placing ${boatStack.name} at (${surfacePos.x},${surfacePos.y},${surfacePos.z}), but no boat entity appeared.`,
    };
  }

  return mountVehicle(bot, {
    entityId: spawnedBoat.id,
    isCancelled: options.isCancelled,
    markProgress: options.markProgress,
  });
}

function isBoatWaterOrIceNavigable(bot: Bot, x: number, y: number, z: number): {
  ok: boolean;
  surface: "water" | "ice" | "land";
  surfaceY: number;
} {
  const fx = Math.floor(x);
  const fy = Math.floor(y);
  const fz = Math.floor(z);
  const feet = bot.blockAt(new Vec3(fx, fy, fz));
  const below = bot.blockAt(new Vec3(fx, fy - 1, fz));
  const head = bot.blockAt(new Vec3(fx, fy + 1, fz));
  if (!feet || !below || !head) return { ok: false, surface: "land", surfaceY: y };
  if (HAZARD_BLOCK_NAMES.has(feet.name) || HAZARD_BLOCK_NAMES.has(below.name)) {
    return { ok: false, surface: "land", surfaceY: y };
  }
  if (feet.name === "water") {
    if (head.boundingBox === "block") return { ok: false, surface: "water", surfaceY: fy + 0.52 };
    // Avoid magma downward bubble columns that sink boats!
    if (bot.blockAt(new Vec3(fx, fy - 1, fz))?.name === "bubble_column") {
      return { ok: false, surface: "water", surfaceY: fy + 0.52 };
    }
    return { ok: true, surface: "water", surfaceY: fy + 0.52 };
  }
  if (below.name === "water" && feet.boundingBox === "empty" && head.boundingBox === "empty") {
    return { ok: true, surface: "water", surfaceY: fy - 0.48 };
  }
  if (ICE_SLIPPERY_BLOCK_NAMES.has(below.name) && feet.boundingBox === "empty" && head.boundingBox === "empty") {
    return { ok: true, surface: "ice", surfaceY: fy };
  }
  if (below.boundingBox === "block" && feet.boundingBox === "empty" && head.boundingBox === "empty") {
    return { ok: true, surface: "land", surfaceY: fy };
  }
  return { ok: false, surface: "land", surfaceY: y };
}

/**
 * 20Hz client-authoritative Java 1.21.4 boat/ice-boat driver emitting `vehicle_move`,
 * `steer_boat`, and `player_input` strictly within vanilla Paper anti-cheat speed envelopes.
 * Automatically avoids islands/magma bubble columns and dismounts + reclaims boat on landing shore.
 */
export async function driveBoatToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    reclaimBoatOnArrival?: boolean;
    timeoutMs?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const client = getClient(bot);
  const startVehicle = (bot as unknown as {
    vehicle?: { id: number; name?: string; position: Vec3; yaw?: number } | null;
  }).vehicle;
  if (!startVehicle || !isBoatEntityName(startVehicle.name)) {
    return { ok: false, summary: "Not mounted in a boat or raft." };
  }

  const profile = getVehicleControlProfile(startVehicle.name);
  const timeoutMs = options.timeoutMs ?? 40_000;
  const deadline = Date.now() + timeoutMs;

  let curX = startVehicle.position.x;
  let curY = startVehicle.position.y;
  let curZ = startVehicle.position.z;
  let curYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  let lastProgressPos = new Vec3(curX, curY, curZ);
  let lastProgressMs = Date.now();
  let lastServerCheck = startVehicle.position.clone();

  try {
    while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
      const vehicle = (bot as unknown as {
        vehicle?: { id: number; name?: string; position: Vec3; yaw?: number } | null;
      }).vehicle;
      if (!vehicle) {
        return { ok: false, summary: "Exited boat unexpectedly while crossing." };
      }

      // Accept server rubberband/corrections immediately if server moved the boat >2.5m.
      if (vehicle.position.distanceTo(lastServerCheck) > 2.5) {
        curX = vehicle.position.x;
        curY = vehicle.position.y;
        curZ = vehicle.position.z;
      }
      lastServerCheck = vehicle.position.clone();

      const dx = destination.x + 0.5 - curX;
      const dz = destination.z + 0.5 - curZ;
      const horizDist = Math.hypot(dx, dz);
      if (horizDist <= 1.8) break;

      const directYaw = Math.atan2(-dx, -dz);
      // 5-ray obstacle avoidance steering for islands, lily pads, shore snags, and magma columns.
      let chosenYaw = directYaw;
      let canAdvance = false;
      for (const offset of [0, 0.35, -0.35, 0.75, -0.75, 1.25, -1.25]) {
        const testYaw = directYaw + offset;
        const probeX = curX - Math.sin(testYaw) * 1.1;
        const probeZ = curZ - Math.cos(testYaw) * 1.1;
        const probe = isBoatWaterOrIceNavigable(bot, probeX, curY, probeZ);
        if (probe.ok && (probe.surface === "water" || probe.surface === "ice" || horizDist <= 4.0)) {
          chosenYaw = testYaw;
          canAdvance = true;
          break;
        }
      }

      if (!canAdvance) {
        // Reached shoreline barrier while heading toward destination -> stop and dismount cleanly!
        break;
      }

      const yawDiff = normalizeAngle(chosenYaw - curYaw);
      const maxTurnPerTick = 0.14; // Smooth realistic boat rudder turn (~160 deg/s)
      curYaw = normalizeAngle(curYaw + Math.max(-maxTurnPerTick, Math.min(maxTurnPerTick, yawDiff)));

      const hereProbe = isBoatWaterOrIceNavigable(bot, curX, curY, curZ);
      const stepSpeed =
        hereProbe.surface === "ice"
          ? profile.maxIceSpeed
          : hereProbe.surface === "water"
            ? Math.min(profile.maxWaterSpeed, horizDist * 0.45)
            : profile.maxLandSpeed;

      const nextX = curX - Math.sin(curYaw) * stepSpeed;
      const nextZ = curZ - Math.cos(curYaw) * stepSpeed;
      const nextProbe = isBoatWaterOrIceNavigable(bot, nextX, curY, nextZ);
      if (nextProbe.ok) {
        curX = nextX;
        // Preserve server's exact boat buoyancy Y across flat water to prevent Paper `moved wrongly` rubberbands!
        curY =
          nextProbe.surface === "water" && Math.abs(nextProbe.surfaceY - curY) <= 0.65
            ? curY
            : nextProbe.surfaceY;
        curZ = nextZ;
      } else {
        break;
      }

      // Update local state + transmit 1.21.4 boat packets (`steer_boat` + `vehicle_move` + `player_input`).
      vehicle.position.set(curX, curY, curZ);
      bot.entity.position.set(curX, curY, curZ);
      bot.entity.yaw = curYaw;

      const turningLeft = yawDiff > 0.08;
      const turningRight = yawDiff < -0.08;
      client?.write?.("steer_boat", {
        leftPaddle: !turningLeft,
        rightPaddle: !turningRight,
      });
      client?.write?.("vehicle_move", {
        x: curX,
        y: curY,
        z: curZ,
        yaw: toNotchianYawDeg(curYaw),
        pitch: 0,
        onGround: nextProbe.surface !== "water",
      });
      writePlayerInput1214(bot, {
        forward: true,
        left: turningLeft,
        right: turningRight,
      });

      const curVec = new Vec3(curX, curY, curZ);
      if (curVec.distanceTo(lastProgressPos) > 0.8) {
        lastProgressPos = curVec;
        lastProgressMs = Date.now();
        options.markProgress?.();
      }
      if (Date.now() - lastProgressMs > 4_000) break;

      await delay(50);
    }
  } finally {
    try {
      client?.write?.("steer_boat", { leftPaddle: false, rightPaddle: false });
      writePlayerInput1214(bot, {});
    } catch {
      // Ignore disconnect errors.
    }
  }

  const remaining = Math.hypot(destination.x + 0.5 - curX, destination.z + 0.5 - curZ);
  if (options.reclaimBoatOnArrival !== false && !options.isCancelled()) {
    const exit = await dismountVehicle(bot, {
      reclaimBoat: true,
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    return {
      ok: true,
      summary: `Crossed water by boat (remaining=${remaining.toFixed(1)}m). ${exit.summary}`,
      data: { remaining_m: Number(remaining.toFixed(1)), ...(exit.data ?? {}) },
    };
  }
  return {
    ok: remaining <= 6,
    summary: `Piloted boat to (${Math.floor(curX)}, ${Math.floor(curY)}, ${Math.floor(curZ)}) (${remaining.toFixed(1)}m from target).`,
    data: { remaining_m: Number(remaining.toFixed(1)) },
  };
}

function probeMountStep(
  bot: Bot,
  x: number,
  curY: number,
  z: number,
  allowLava: boolean,
): { passable: boolean; nextY: number; needsJump: boolean } {
  const fx = Math.floor(x);
  const fz = Math.floor(z);
  const baseY = Math.floor(curY);
  // Check levels from +2 (jump needed) down to -2 (step down).
  for (const dy of [0, 1, -1, -2, 2]) {
    const y = baseY + dy;
    const floor = bot.blockAt(new Vec3(fx, y - 1, fz));
    const feet = bot.blockAt(new Vec3(fx, y, fz));
    const head = bot.blockAt(new Vec3(fx, y + 1, fz));
    const riderHead = bot.blockAt(new Vec3(fx, y + 2, fz));
    if (!floor || !feet || !head || !riderHead) continue;
    const floorSafe = allowLava
      ? floor.name === "lava" || floor.boundingBox === "block"
      : floor.boundingBox === "block" && !HAZARD_BLOCK_NAMES.has(floor.name);
    if (
      floorSafe &&
      feet.boundingBox === "empty" &&
      head.boundingBox === "empty" &&
      riderHead.boundingBox === "empty" &&
      !HAZARD_BLOCK_NAMES.has(feet.name) &&
      !HAZARD_BLOCK_NAMES.has(head.name)
    ) {
      return { passable: true, nextY: y, needsJump: dy >= 2 };
    }
  }
  return { passable: false, nextY: curY, needsJump: false };
}

/**
 * 20Hz Java 1.21.4 land/lava/rail mount controller covering horses/donkeys/mules/camels (with
 * `entity_action` charged jumps over 2-block ledges/fences), striders (`warped_fungus_on_a_stick`
 * over lava), pigs (`carrot_on_a_stick`), and minecarts on rails.
 */
export async function rideMountToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    dismountOnArrival?: boolean;
    timeoutMs?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const client = getClient(bot);
  const startVehicle = (bot as unknown as {
    vehicle?: { id: number; name?: string; position: Vec3 } | null;
  }).vehicle;
  if (!startVehicle) {
    return { ok: false, summary: "Not currently mounted on a rideable animal or minecart." };
  }

  const name = startVehicle.name ?? "mount";
  const profile = getVehicleControlProfile(name);

  if (profile.kind === "boat") {
    return driveBoatToTarget(bot, destination, {
      reclaimBoatOnArrival: options.dismountOnArrival,
      timeoutMs: options.timeoutMs,
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
  }

  // Minecart on rails: server drives along track; hold forward input until arrival or end-of-rail stop.
  if (profile.kind === "minecart") {
    const deadline = Date.now() + (options.timeoutMs ?? 25_000);
    let lastPos = startVehicle.position.clone();
    let stalledSinceMs = Date.now();
    try {
      while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
        const vehicle = (bot as unknown as { vehicle?: { position: Vec3 } | null }).vehicle;
        if (!vehicle) return { ok: true, summary: "Exited minecart." };
        const dist = vehicle.position.distanceTo(destination);
        if (dist <= 3.0) break;
        const yawToDest = Math.atan2(
          -(destination.x + 0.5 - vehicle.position.x),
          -(destination.z + 0.5 - vehicle.position.z),
        );
        await aimAnglesImmediate(bot, yawToDest, 0);
        bot.setControlState("forward", true);
        writePlayerInput1214(bot, { forward: true });
        if (vehicle.position.distanceTo(lastPos) > 0.25) {
          lastPos = vehicle.position.clone();
          stalledSinceMs = Date.now();
          options.markProgress?.();
        } else if (Date.now() - stalledSinceMs > 2_500) {
          break; // Reached end of rail!
        }
        await delay(100);
      }
    } finally {
      try {
        bot.setControlState("forward", false);
        writePlayerInput1214(bot, {});
      } catch {
        // Ignore disconnect errors.
      }
    }
    if (options.dismountOnArrival !== false && !options.isCancelled()) {
      const exit = await dismountVehicle(bot, { isCancelled: options.isCancelled });
      return { ok: true, summary: `Rode minecart to destination. ${exit.summary}`, data: exit.data };
    }
    return { ok: true, summary: "Minecart ride complete." };
  }

  // Strider / Pig: equip boost stick if carried.
  if (profile.boostItem) {
    const stick = readCarriedItems(bot).find((i) => i.name === profile.boostItem);
    if (!stick) {
      return {
        ok: false,
        summary: `Steering ${name} requires holding ${profile.boostItem} in hand.`,
      };
    }
    await bot.equip(stick, "hand").catch(() => {});
  }

  const allowLava = profile.kind === "strider";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  let curX = startVehicle.position.x;
  let curY = startVehicle.position.y;
  let curZ = startVehicle.position.z;
  let curYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  let vy = 0;
  let airborne = false;
  let lastJumpMs = 0;
  let lastProgressPos = new Vec3(curX, curY, curZ);
  let lastProgressMs = Date.now();

  try {
    while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
      const vehicle = (bot as unknown as { vehicle?: { position: Vec3 } | null }).vehicle;
      if (!vehicle) return { ok: false, summary: `Dismounted ${name} unexpectedly.` };

      const dx = destination.x + 0.5 - curX;
      const dz = destination.z + 0.5 - curZ;
      const horizDist = Math.hypot(dx, dz);
      if (horizDist <= 2.8 && !airborne) break;

      const directYaw = Math.atan2(-dx, -dz);
      let chosenYaw = directYaw;
      let stepInfo = probeMountStep(
        bot,
        curX - Math.sin(directYaw) * 1.1,
        curY,
        curZ - Math.cos(directYaw) * 1.1,
        allowLava,
      );
      if (!stepInfo.passable) {
        for (const offset of [0.45, -0.45, 0.9, -0.9, 1.4, -1.4]) {
          const altYaw = directYaw + offset;
          const alt = probeMountStep(
            bot,
            curX - Math.sin(altYaw) * 1.1,
            curY,
            curZ - Math.cos(altYaw) * 1.1,
            allowLava,
          );
          if (alt.passable) {
            chosenYaw = altYaw;
            stepInfo = alt;
            break;
          }
        }
      }
      if (!stepInfo.passable && !airborne) break;

      const yawDiff = normalizeAngle(chosenYaw - curYaw);
      curYaw = normalizeAngle(curYaw + Math.max(-0.22, Math.min(0.22, yawDiff)));

      // Execute native Java 1.21.4 charged horse jump when confronting a 2-block obstacle/fence!
      if (stepInfo.needsJump && profile.canJump && !airborne && Date.now() - lastJumpMs > 1_000) {
        lastJumpMs = Date.now();
        client?.write?.("entity_action", {
          entityId: bot.entity.id,
          actionId: 5, // start_riding_jump
          jumpBoost: 90,
        });
        await delay(220);
        client?.write?.("entity_action", {
          entityId: bot.entity.id,
          actionId: 6, // stop_riding_jump
          jumpBoost: 0,
        });
        vy = 0.88;
        airborne = true;
      }

      const speed = Math.min(profile.maxLandSpeed, Math.max(0.18, horizDist * 0.4));
      curX -= Math.sin(curYaw) * speed;
      curZ -= Math.cos(curYaw) * speed;

      if (airborne) {
        curY += vy;
        vy -= 0.08;
        const groundCheck = probeMountStep(bot, curX, curY, curZ, allowLava);
        if (vy <= 0 && curY <= groundCheck.nextY + 0.15) {
          curY = groundCheck.nextY;
          vy = 0;
          airborne = false;
        }
      } else {
        curY = stepInfo.nextY;
      }

      vehicle.position.set(curX, curY, curZ);
      bot.entity.position.set(curX, curY, curZ);
      bot.entity.yaw = curYaw;
      client?.write?.("vehicle_move", {
        x: curX,
        y: curY,
        z: curZ,
        yaw: toNotchianYawDeg(curYaw),
        pitch: 0,
        onGround: !airborne,
      });
      writePlayerInput1214(bot, { forward: true, jump: airborne });

      const curVec = new Vec3(curX, curY, curZ);
      if (curVec.distanceTo(lastProgressPos) > 0.7) {
        lastProgressPos = curVec;
        lastProgressMs = Date.now();
        options.markProgress?.();
      }
      if (Date.now() - lastProgressMs > 3_500) break;

      await delay(50);
    }
  } finally {
    try {
      writePlayerInput1214(bot, {});
    } catch {
      // Ignore disconnect errors.
    }
  }

  const remaining = Math.hypot(destination.x + 0.5 - curX, destination.z + 0.5 - curZ);
  if (options.dismountOnArrival === true && !options.isCancelled()) {
    const exit = await dismountVehicle(bot, { isCancelled: options.isCancelled });
    return {
      ok: remaining <= 5.5,
      summary: `Rode ${name} to (${Math.floor(curX)}, ${Math.floor(curY)}, ${Math.floor(curZ)}) (remaining=${remaining.toFixed(1)}m). ${exit.summary}`,
      data: { remaining_m: Number(remaining.toFixed(1)), ...(exit.data ?? {}) },
    };
  }
  return {
    ok: remaining <= 5.5,
    summary: `Rode ${name} to (${Math.floor(curX)}, ${Math.floor(curY)}, ${Math.floor(curZ)}) (${remaining.toFixed(1)}m from target).`,
    data: { remaining_m: Number(remaining.toFixed(1)) },
  };
}
