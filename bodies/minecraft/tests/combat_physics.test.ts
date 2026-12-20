import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import {
  getMobCombatProfile,
  getWeaponAttackCooldownMs,
  predictProjectileImpact,
  PROJECTILE_PHYSICS_1_21_4,
  SHIELD_BRACE_LIMIT_MS,
  scoreArmorPiece,
  scoreMeleeWeapon,
  solveBallisticLead,
} from "../src/knowledge/combat.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { findIncomingProjectiles, findNearestHostiles } from "../src/observation/read/threats.js";
import { projectImminentImpactBraceInput } from "../src/projection/reflex.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { SecretRedactor } from "../src/shared/redaction.js";

function simulateArrowFlight(
  origin: { x: number; y: number; z: number },
  yaw: number,
  pitch: number,
  ticks: number,
  weapon: "bow" | "crossbow" = "bow",
) {
  const spec = PROJECTILE_PHYSICS_1_21_4[weapon]!;
  let px = origin.x;
  let py = origin.y - 0.1;
  let pz = origin.z;
  let vx = -Math.sin(yaw) * Math.cos(pitch) * spec.initialSpeed;
  let vy = Math.sin(pitch) * spec.initialSpeed;
  let vz = -Math.cos(yaw) * Math.cos(pitch) * spec.initialSpeed;
  const fullTicks = Math.floor(ticks);
  const rem = ticks - fullTicks;
  for (let t = 0; t < fullTicks; t++) {
    px += vx;
    py += vy;
    pz += vz;
    vx *= spec.drag;
    vy *= spec.drag;
    vz *= spec.drag;
    vy -= spec.gravity;
  }
  px += vx * rem;
  py += vy * rem;
  pz += vz * rem;
  return { x: px, y: py, z: pz };
}

describe("1.21.4 combat physics, ballistics, gear scoring & packet attribution", () => {
  it("solves discrete-tick bow trajectory with <0.15m error for stationary & sprinting targets", () => {
    const eye = { x: 0, y: 65.62, z: 0 };

    // Stationary skeleton 18m north and 4 blocks uphill.
    const staticSol = solveBallisticLead({
      shooterEye: eye,
      targetPos: { x: 0, y: 68, z: -18 },
      targetHeight: 1.99,
      weapon: "bow",
    });
    expect(staticSol).not.toBeNull();
    const hitStatic = simulateArrowFlight(eye, staticSol!.yaw, staticSol!.pitch, staticSol!.flightTicks);
    const errStatic = Math.hypot(
      hitStatic.x - staticSol!.predictedTargetPos.x,
      hitStatic.y - staticSol!.predictedTargetPos.y,
      hitStatic.z - staticSol!.predictedTargetPos.z,
    );
    expect(errStatic).toBeLessThan(0.15);

    // Moving mob sprinting laterally east at 0.28 blocks/tick from 20m away.
    const targetVel = { x: 0.28, y: 0, z: 0.04 };
    const movingSol = solveBallisticLead({
      shooterEye: eye,
      targetPos: { x: -4, y: 64, z: -20 },
      targetVel,
      targetHeight: 1.8,
      weapon: "bow",
    });
    expect(movingSol).not.toBeNull();
    expect(movingSol!.predictedTargetPos.x).toBeGreaterThan(-4 + 1.5);
    const hitMoving = simulateArrowFlight(eye, movingSol!.yaw, movingSol!.pitch, movingSol!.flightTicks);
    const errMoving = Math.hypot(
      hitMoving.x - movingSol!.predictedTargetPos.x,
      hitMoving.y - movingSol!.predictedTargetPos.y,
      hitMoving.z - movingSol!.predictedTargetPos.z,
    );
    expect(errMoving).toBeLessThan(0.2);
  });

  it("predicts airborne projectile impacts accurately and ignores passing misses", () => {
    const directHit = predictProjectileImpact({
      projectileName: "arrow",
      pos: { x: 0, y: 65.5, z: -12 },
      vel: { x: 0, y: 0.12, z: 2.6 },
      targetPos: { x: 0, y: 64, z: 0 },
    });
    expect(directHit.willHit).toBe(true);
    expect(directHit.etaMs).toBeLessThan(350);

    const wideMiss = predictProjectileImpact({
      projectileName: "arrow",
      pos: { x: 6, y: 65.5, z: -12 },
      vel: { x: 0.4, y: 0.05, z: 2.5 },
      targetPos: { x: 0, y: 64, z: 0 },
    });
    expect(wideMiss.willHit).toBe(false);
  });

  it("scores weapons and armor accurately with enchantments and 1.21.4 combat profiles", () => {
    // Fixes legacy bug where wooden_sword outranked netherite_axe!
    expect(scoreMeleeWeapon({ name: "netherite_axe" })).toBeGreaterThan(
      scoreMeleeWeapon({ name: "wooden_sword" }),
    );
    expect(
      scoreMeleeWeapon({ name: "iron_sword", enchants: [{ name: "sharpness", level: 5 }] }),
    ).toBeGreaterThan(scoreMeleeWeapon({ name: "diamond_sword" }));
    expect(
      scoreMeleeWeapon({ name: "iron_sword", enchants: [{ name: "smite", level: 4 }] }, "zombie"),
    ).toBeGreaterThan(
      scoreMeleeWeapon({ name: "iron_sword", enchants: [{ name: "smite", level: 4 }] }, "creeper"),
    );

    // Armor scoring recognizes turtle_helmet & Protection enchantments.
    expect(scoreArmorPiece({ name: "turtle_helmet" })?.slot).toBe("head");
    expect(
      scoreArmorPiece({ name: "iron_chestplate", enchants: [{ name: "protection", level: 4 }] })!
        .score,
    ).toBeGreaterThan(scoreArmorPiece({ name: "diamond_chestplate" })!.score);

    expect(getWeaponAttackCooldownMs("diamond_sword")).toBe(650);
    expect(getWeaponAttackCooldownMs("netherite_axe")).toBe(1_030);
    expect(getMobCombatProfile("vindicator").axeBreaksShield).toBe(true);
    expect(getMobCombatProfile("vindicator").shieldAgainstAttacks).toBe(false);
    expect(getMobCombatProfile("enderman").allowArrows).toBe(false);
    expect(getMobCombatProfile("enderman").aimHeightRatio).toBeLessThan(0.35);
    expect(getMobCombatProfile("creeper").hitAndRunFuse).toBe(true);
  });

  it("ingests 1.21.4 damage_event companion attribution, provoked neutrals, set_cooldown, and creeper fuse metadata", () => {
    const client = new EventEmitter();
    const botEmitter = new EventEmitter();
    const registry = getMinecraftRegistry(null);
    const store = new ObservationStore();
    const stimuli: string[] = [];

    const entities: Record<number, any> = {
      1: { id: 1, uuid: "bot-u", type: "player", username: "Emily", position: new Vec3(0, 64, 0), yaw: 0, pitch: 0, height: 1.8 },
      2: { id: 2, uuid: "eric-u", type: "player", username: "Eric", position: new Vec3(4, 64, 0), height: 1.8 },
      10: { id: 10, uuid: "ig-u", name: "iron_golem", position: new Vec3(5, 64, 0), velocity: new Vec3(0, 0, 0), height: 2.7 },
      11: { id: 11, uuid: "cr-u", name: "creeper", position: new Vec3(0, 64, -6), velocity: new Vec3(0, 0, 0), height: 1.7 },
      12: { id: 12, uuid: "ar-u", name: "arrow", position: new Vec3(0, 65.5, -10), velocity: new Vec3(0, 0.1, 2.5), height: 0.5 },
    };

    let wallPresent = true;
    const bot = Object.assign(botEmitter, {
      _client: client,
      username: "Emily",
      registry,
      entity: entities[1],
      entities,
      players: {
        Emily: { username: "Emily", entity: entities[1] },
        Eric: { username: "Eric", entity: entities[2] },
      },
      // Both the creeper and arrow are behind this wall.
      blockAt: (p: Vec3) =>
        wallPresent && Math.floor(p.z) === -3
          ? { name: "stone", boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], position: p.floored() }
          : { name: "air", boundingBox: "empty", shapes: [], position: p.floored() },
    }) as unknown as Bot;

    const detach = attachPacketIngest(
      bot,
      store,
      new SecretRedactor(),
      undefined,
      (s) => stimuli.push(`${s.kind}:${s.label}`),
    );

    // 1. Iron golem (Passive mobs category in 1.21.4!) attacks Eric -> damage_event elevates it to provoked threat targeting Eric!
    client.emit(
      "packet",
      { entityId: 2, sourceTypeId: 1, sourceCauseId: 11, sourceDirectId: 11 }, // 1-indexed entityId 10 -> 11
      { name: "damage_event", state: "play" },
    );
    expect(store.combat.isNeutralProvoked(10)).toBe(true);
    expect(store.combat.getActiveCompanionAttacks()[0]?.playerUsername).toBe("Eric");
    expect(store.combat.getActiveCompanionAttacks()[0]?.attackerEntityId).toBe(10);

    // 2. Java 1.21.4 set_cooldown disables shield for 100 ticks (5s).
    client.emit(
      "packet",
      { cooldownGroup: "minecraft:shield", cooldownTicks: 100 },
      { name: "set_cooldown", state: "play" },
    );
    expect(store.combat.getItemCooldownRemainingMs("shield")).toBeGreaterThan(4_000);

    // 3. Creeper swell_dir metadata dynamically decoded from 1.21.4 registry metadataKeys.
    const swellKey = (registry.entitiesByName.creeper as any).metadataKeys.indexOf("swell_dir");
    client.emit(
      "packet",
      { entityId: 11, metadata: [{ key: swellKey, value: 1 }] },
      { name: "entity_metadata", state: "play" },
    );
    expect(stimuli.some((s) => s.startsWith("creeper_fuse:"))).toBe(true);

    // 4. 360° threat scan retains BOTH the provoked iron_golem (targeting Eric!) and the behind-wall swelling creeper (`has_los: false`).
    const hostiles = findNearestHostiles(bot, 24, store);
    const golem = hostiles.find((h) => h.id === 10);
    const creeper = hostiles.find((h) => h.id === 11);
    expect(golem).toBeDefined();
    expect(golem!.is_provoked).toBe(true);
    expect(golem!.is_neutral).toBe(false);
    expect(golem!.targeting_player).toBe("Eric");
    expect(creeper).toBeDefined();
    expect(creeper!.has_los).toBe(false);
    expect(creeper!.is_swelling).toBe(true);

    // 5. Neither a blocked nor embedded arrow can reach the avatar.
    expect(findIncomingProjectiles(bot, store)).toHaveLength(0);
    wallPresent = false;
    expect(findIncomingProjectiles(bot, store)).toHaveLength(1);
    const inGroundKey = (registry.entitiesByName.arrow as any).metadataKeys.indexOf("in_ground");
    client.emit(
      "packet",
      { entityId: 12, metadata: [{ key: inGroundKey, value: true }] },
      { name: "entity_metadata", state: "play" },
    );
    expect(findIncomingProjectiles(bot, store).length).toBe(0);

    detach();
  });
});

it("ages each incoming trajectory from the position packet, independent of other contacts", () => {
  vi.useFakeTimers();
  const client = new EventEmitter();
  const registry = getMinecraftRegistry(null);
  const store = new ObservationStore();
  const self = { id: 1, username: "Walker", position: new Vec3(0, 64, 0), height: 1.8 };
  const bot = Object.assign(new EventEmitter(), {
    _client: client, username: self.username, registry, entity: self, blockAt: () => null,
    entities: { 1: self }, players: {}, inventory: { slots: { 45: { name: "shield" } } },
  }) as unknown as Bot;
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const packet = (name: string, entityId: number, data: Record<string, number> = {}) =>
    client.emit("packet", { entityId, type: registry.entitiesByName.arrow!.id, ...data }, { state: "play", name });
  const launch = (id: number) => {
    packet("spawn_entity", id);
    bot.entities[id] = {
      id, name: "arrow", position: new Vec3(0, 65, -8), velocity: new Vec3(0, 0.04, 2),
    } as Bot["entity"];
  };
  const shots = () => findIncomingProjectiles(bot, store);
  const brace = () => projectImminentImpactBraceInput(bot, store);
  try {
    launch(7);
    expect(brace().triggered).toBe(true);
    const initial = shots()[0]!.eta_ms;
    vi.advanceTimersByTime(80);
    packet("entity_velocity", 7);
    packet("entity_look", 7);
    packet("sync_entity_position", 7, { x: 0, y: 65, z: -8 });
    packet("rel_entity_move", 7, { dX: 0, dY: 0, dZ: 0 });
    expect(shots()[0]?.eta_ms).toBe(initial - 80);
    launch(8);
    vi.advanceTimersByTime(initial - 70);
    expect(shots().map(shot => shot.id)).toEqual([8]);
    expect(brace().triggered).toBe(true);
    vi.advanceTimersByTime(90);
    expect(shots()).toEqual([]);
    expect(brace().triggered).toBe(false);
    packet("sync_entity_position", 7, { x: 0, y: 65, z: -5 });
    bot.entities[7]!.position.z = -5;
    expect(shots().map(shot => shot.id)).toEqual([7]);
    store.mobility.transit.invalidate(bot.entities, self.id);
    expect(brace().triggered).toBe(false);
    launch(8);
    expect(shots().map(shot => shot.id)).toEqual([8]);
  } finally {
    detach();
    vi.useRealTimers();
  }
});

it("braces while a single hold covers contact and checks the curved path against terrain", () => {
  const store = new ObservationStore();
  const self = { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8 };
  const arrow = {
    id: 8, name: "arrow", position: new Vec3(0.5, 65.25, -7.5),
    velocity: new Vec3(0, 0.29, 0.6),
  };
  let obstructionY = 65;
  const bot = {
    entity: self, entities: { 1: self, 8: arrow }, players: {},
    inventory: { slots: { 45: { name: "shield" } } },
    blockAt: (p: Vec3) => p.z === -4 && p.y === obstructionY
      ? { name: "glass", shapes: [[0, 0, 0, 1, 1, 1]] }
      : { name: "air", shapes: [] },
  } as unknown as Bot;
  const stamp = Date.now();
  store.combat.updateEntityCombatMeta(arrow.id, { projectilePositionAtMs: stamp });
  const eta = findIncomingProjectiles(bot, store, 32, stamp)[0]!.eta_ms;
  expect(eta).toBeGreaterThan(550);
  const first = stamp + eta - 550;
  expect(projectImminentImpactBraceInput(bot, store, first - 1).triggered).toBe(false);
  expect(projectImminentImpactBraceInput(bot, store, first)).toMatchObject({
    reason: "incoming_projectile", holdMs: SHIELD_BRACE_LIMIT_MS,
  });
  obstructionY = 66;
  expect(projectImminentImpactBraceInput(bot, store, first)).toEqual({ triggered: false });
  expect(findIncomingProjectiles(bot, store, 32, first)).toEqual([]);
});
