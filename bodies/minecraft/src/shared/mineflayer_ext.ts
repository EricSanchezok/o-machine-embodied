/**
 * Shared Mineflayer 4.39.0 / Java 1.21.4 Typed Extensions (`shared/mineflayer_ext.ts`).
 *
 * Responsibility: Centralize narrow, strongly-typed accessors for live Mineflayer runtime
 * properties missing or outdated in `@types/mineflayer` (`bot.vehicle`, `bot._client.write`,
 * `entity.elytraFlying`/`isInWater`/`isInLava`, `bot.tool`, `pathfinder` extensions) so the rest
 * of the codebase avoids repetitive `as unknown as` casts.
 */

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { connectionEncoding } from "./packet_encoding.js";

const moduleRequire = createRequire(import.meta.url);

export interface RawMinecraftClient {
  uuid?: string;
  write?: (name: string, params: Record<string, unknown>) => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface MountedVehicleEntity {
  id: number;
  name?: string;
  position: Vec3;
  yaw?: number;
  pitch?: number;
  isValid?: boolean;
  metadata?: unknown[];
  passengers?: unknown[];
}

export interface EntityPhysicsFlags {
  isInWater: boolean;
  isInLava: boolean;
  elytraFlying: boolean;
  crouching: boolean;
}

export interface MineflayerToolPlugin {
  equipForBlock: (block: unknown) => Promise<void>;
}

export interface PathfinderResultLike {
  status: string;
  path: Array<{ x: number; y: number; z: number }>;
  cost?: number;
  time?: number;
  visitedNodes?: number;
  generatedNodes?: number;
}

export interface PathfinderGeneratorOptions {
  timeout?: number;
  tickTimeout?: number;
  searchRadius?: number;
  optimizePath?: boolean;
  resetEntityIntersects?: boolean;
}

export interface MineflayerPathfinderEx {
  setGoal?: (goal: unknown, dynamic?: boolean) => void;
  setMovements?: (movements: unknown) => void;
  getPathFromTo?: (
    movements: unknown,
    startPos: Vec3,
    goal: unknown,
    options?: PathfinderGeneratorOptions,
  ) => Generator<{ result: PathfinderResultLike; astarContext?: unknown }, void, unknown>;
  bestHarvestTool?: (block: unknown) => unknown;
  isMoving?: () => boolean;
  movements?: { allowOpenClosedDoors?: boolean; allowOpenClosedFenceGates?: boolean };
}

export function getRawClient(bot: Bot | null | undefined): RawMinecraftClient | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { _client?: RawMinecraftClient })._client;
}

export function writeRawPacket(
  bot: Bot | null | undefined,
  packetName: string,
  params: Record<string, unknown>,
): boolean {
  const client = getRawClient(bot);
  if (!client?.write) return false;
  client.write(packetName, params);
  return true;
}

export function getMountedVehicle(bot: Bot | null | undefined): MountedVehicleEntity | null {
  if (!bot) return null;
  return (bot as unknown as { vehicle?: MountedVehicleEntity | null }).vehicle ?? null;
}

export function clearMountedVehicle(bot: Bot | null | undefined): MountedVehicleEntity | null {
  if (!bot) return null;
  const current = getMountedVehicle(bot);
  if (!current) return null;
  (bot as unknown as { vehicle: MountedVehicleEntity | null }).vehicle = null;
  if (Array.isArray(current.passengers) && bot.entity) {
    const idx = current.passengers.indexOf(bot.entity);
    if (idx >= 0) current.passengers.splice(idx, 1);
  }
  return current;
}

/** Prismarine exposes the base walking input as playerSpeed at runtime. */
export function getWalkingAcceleration(bot: Bot): number | undefined {
  const physics = bot.physics as Bot["physics"] & { playerSpeed?: number };
  return physics?.playerSpeed ?? physics?.walkingAcceleration;
}

export function getEntityPhysicsFlags(
  entity: Bot["entity"] | null | undefined,
): EntityPhysicsFlags {
  if (!entity) {
    return { isInWater: false, isInLava: false, elytraFlying: false, crouching: false };
  }
  const ext = entity as Bot["entity"] & {
    isInWater?: boolean;
    isInLava?: boolean;
    elytraFlying?: boolean;
    crouching?: boolean;
    metadata?: unknown[];
  };
  return {
    isInWater: Boolean(ext.isInWater),
    isInLava: Boolean(ext.isInLava),
    elytraFlying: Boolean(ext.elytraFlying),
    crouching: Boolean(ext.crouching || ((Number(ext.metadata?.[0] ?? 0) & 0x02) !== 0)),
  };
}

export function getToolPlugin(bot: Bot | null | undefined): MineflayerToolPlugin | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { tool?: MineflayerToolPlugin }).tool;
}

export function getPathfinderEx(bot: Bot | null | undefined): MineflayerPathfinderEx | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { pathfinder?: MineflayerPathfinderEx }).pathfinder;
}

export function getBlockProperties(block: unknown): Record<string, unknown> {
  if (!block || typeof block !== "object") return {};
  const fn = (block as { getProperties?: () => Record<string, unknown> }).getProperties;
  return typeof fn === "function" ? (fn.call(block) ?? {}) : {};
}

export function getBlockShapes(block: unknown): number[][] | undefined {
  if (!block || typeof block !== "object") return undefined;
  const shapes = (block as { shapes?: number[][] }).shapes;
  return Array.isArray(shapes) ? shapes : undefined;
}

export interface WeatherState {
  isRaining: boolean;
  rainState: number;
  thunderState: number;
}

export function getWeatherState(bot: Bot | null | undefined): WeatherState {
  if (!bot) return { isRaining: false, rainState: 0, thunderState: 0 };
  const ext = bot as unknown as Partial<WeatherState>;
  return {
    isRaining: Boolean(ext.isRaining),
    rainState: Number(ext.rainState ?? 0),
    thunderState: Number(ext.thunderState ?? 0),
  };
}

export type AvatarPosture =
  | "standing"
  | "crouching"
  | "swimming"
  | "sleeping"
  | "gliding"
  | "spin_attack";

export interface DecodedSelfPosture {
  posture: AvatarPosture;
  serverShiftDown: boolean;
  serverCrouching: boolean;
}

/**
 * Decodes server-authoritative self `pose` and `shared_flags` metadata into semantic posture.
 * Keeps raw Minecraft protocol integers (`pose: 5`, `shared_flags: 2`) out of model-facing state.
 */
export function decodeSelfPosture(bot: Bot | null | undefined): DecodedSelfPosture {
  const entity = bot?.entity as (Bot["entity"] & { metadata?: unknown[] }) | null | undefined;
  if (!entity) {
    return { posture: "standing", serverShiftDown: false, serverCrouching: false };
  }
  const meta: unknown[] = (entity.metadata as unknown[] | undefined) ?? [];
  const metaKeys = bot?.registry?.entitiesByName?.player?.metadataKeys ?? [];
  const poseIdx = metaKeys.indexOf("pose");
  const flagsIdx = metaKeys.indexOf("shared_flags");
  const poseRaw: unknown = poseIdx >= 0 ? meta[poseIdx] : undefined;
  const sharedFlags = Number(meta[flagsIdx >= 0 ? flagsIdx : 0] ?? 0);
  const serverShiftDown = (sharedFlags & 0x02) !== 0;

  let posture: AvatarPosture = "standing";
  if (poseRaw === 1 || poseRaw === "fall_flying") posture = "gliding";
  else if (poseRaw === 2 || poseRaw === "sleeping") posture = "sleeping";
  else if (poseRaw === 3 || poseRaw === "swimming") posture = "swimming";
  else if (poseRaw === 4 || poseRaw === "spin_attack") posture = "spin_attack";
  else if (poseRaw === 5 || poseRaw === "crouching" || poseRaw === "sneaking" || serverShiftDown) {
    posture = "crouching";
  }

  return {
    posture,
    serverShiftDown,
    serverCrouching: posture === "crouching" || serverShiftDown,
  };
}

function queryFeatureFlag(bot: Bot, feature: string): boolean | undefined {
  const fn = (bot as Bot & { supportFeature?: (name: string) => boolean }).supportFeature;
  return typeof fn === "function" ? Boolean(fn.call(bot, feature)) : undefined;
}

/**
 * Emits version-accurate Java sneak packets:
 * - Minecraft `1.8..1.21.5` (`sneakUsesEntityAction=true`): sends `entity_action` (`0` start / `1` stop).
 * - Minecraft `1.21.3+` (`newPlayerInputPacket=true`): sends `player_input { inputs: { shift } }`.
 * On Java `1.21.3..1.21.5` (including Paper `1.21.4`), BOTH flags are true, fixing upstream
 * Mineflayer 4.39's omission of `entity_action(0/1)`.
 */
export function emitSneakProtocolPackets(
  bot: Bot | null | undefined,
  sneaking: boolean,
  options: { skipPlayerInput?: boolean } = {},
): void {
  if (!bot) return;
  const usesEntityAction = queryFeatureFlag(bot, "sneakUsesEntityAction");
  const usesNewPlayerInput = queryFeatureFlag(bot, "newPlayerInputPacket");

  const shouldSendEntityAction =
    usesEntityAction === true || (usesEntityAction === undefined && usesNewPlayerInput !== true);
  const shouldSendPlayerInput =
    !options.skipPlayerInput &&
    (usesNewPlayerInput === true || usesNewPlayerInput === undefined);

  if (shouldSendPlayerInput) {
    try {
      writeRawPacket(bot, "player_input", {
        inputs: {
          forward: Boolean(bot.controlState?.forward),
          backward: Boolean(bot.controlState?.back),
          left: Boolean(bot.controlState?.left),
          right: Boolean(bot.controlState?.right),
          jump: Boolean(bot.controlState?.jump),
          shift: sneaking,
          sprint: Boolean(bot.controlState?.sprint),
        },
      });
    } catch {
      // Ignore transient socket errors during disconnect/mock tests.
    }
  }

  if (shouldSendEntityAction && bot.entity && typeof bot.entity.id === "number") {
    try {
      const useStringMapper = queryFeatureFlag(bot, "entityActionUsesStringMapper") === true;
      writeRawPacket(bot, "entity_action", {
        entityId: bot.entity.id,
        actionId: useStringMapper ? (sneaking ? "start_sneaking" : "stop_sneaking") : sneaking ? 0 : 1,
        jumpBoost: 0,
      });
    } catch {
      // Ignore transient socket errors during disconnect/mock tests.
    }
  }
}

const sneakCompatInstalled = new WeakSet<Bot>();
const sneakCompatDeferred = new WeakSet<Bot>();
const lastSneakDesyncHealAtMs = new WeakMap<Bot, number>();
const SNEAK_DESYNC_HEAL_COOLDOWN_MS = 500;

/**
 * Installs a single-source Java 1.21.3–1.21.5 sneak-protocol compatibility wrapper on
 * `bot.setControlState` so every sneak transition (including `clearControlStates()`, `nod`,
 * interactable placement, and locomotion) emits `entity_action(0/1)` whenever the server
 * expects `sneakUsesEntityAction` alongside `newPlayerInputPacket`.
 *
 * Mineflayer defers internal plugin injection (including `physics.js`, which defines
 * `bot.setControlState`) until `inject_allowed` via `setTimeout(..., 0)`. This function is safe
 * both as a Mineflayer plugin (`bot.loadPlugin(installSneakProtocolCompat)`) and when called
 * directly before `inject_allowed` (it automatically defers via `bot.loadPlugin` / `inject_allowed`).
 */
export function installSneakProtocolCompat(bot: Bot): void {
  if (sneakCompatInstalled.has(bot)) return;
  if (typeof bot.setControlState !== "function") {
    if (sneakCompatDeferred.has(bot)) return;
    sneakCompatDeferred.add(bot);
    if (typeof bot.loadPlugin === "function") {
      bot.loadPlugin(installSneakProtocolCompat);
    } else if (typeof bot.once === "function") {
      bot.once("inject_allowed", () => installSneakProtocolCompat(bot));
    }
    return;
  }
  sneakCompatInstalled.add(bot);

  const originalSetControlState = bot.setControlState.bind(bot);
  bot.setControlState = ((control, state) => {
    const prevSneak = control === "sneak" ? Boolean(bot.controlState?.sneak) : false;
    originalSetControlState(control, state);
    if (
      control === "sneak" &&
      prevSneak !== state &&
      queryFeatureFlag(bot, "newPlayerInputPacket") === true &&
      queryFeatureFlag(bot, "sneakUsesEntityAction") === true
    ) {
      // Mineflayer 4.39 already sent `player_input`; emit only the omitted `entity_action(0/1)`.
      emitSneakProtocolPackets(bot, state, { skipPlayerInput: true });
    }
  }) as Bot["setControlState"];
}

/**
 * Unconditionally clears local `sneak` state AND transmits server stop-sneaking packets even if
 * `bot.controlState.sneak` was already `false` (essential after `use_entity { sneaking: true }`).
 */
export function forceReleaseSneak(bot: Bot | null | undefined): void {
  if (!bot) return;
  const wasSneaking = Boolean(bot.controlState?.sneak);
  try {
    bot.setControlState("sneak", false);
  } catch {
    // Ignore control errors during disconnect/mocks.
  }
  if (!wasSneaking || !sneakCompatInstalled.has(bot)) {
    emitSneakProtocolPackets(bot, false);
  }
}

/**
 * Deterministically heals server-vs-client sneak desync: if the server's `shared_flags` reports
 * shift-key-down (`0x02`) while the client is dismounted and `bot.controlState.sneak === false`,
 * transmits `stop_sneaking` (rate-limited to 500ms). Deliberately ignores low-ceiling physical
 * crouch (`pose === 5` with `shared_flags & 0x02 === 0`).
 */
export function reconcileServerSneakDesync(
  bot: Bot | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!bot?.entity || getMountedVehicle(bot) || bot.controlState?.sneak) return false;
  if (!decodeSelfPosture(bot).serverShiftDown) return false;
  const lastHeal = lastSneakDesyncHealAtMs.get(bot) ?? 0;
  if (nowMs - lastHeal < SNEAK_DESYNC_HEAL_COOLDOWN_MS) return false;
  lastSneakDesyncHealAtMs.set(bot, nowMs);
  emitSneakProtocolPackets(bot, false);
  return true;
}

export const DEFAULT_BLOCK_INTERACTION_RANGE = 4.5;
export const DEFAULT_ENTITY_INTERACTION_RANGE = 3.0;
export const DEFAULT_MAX_HEALTH = 20;

interface RawEntityAttribute {
  value?: number;
  modifiers?: Array<{ amount?: number; operation?: number | string }>;
}

/**
 * Evaluates a server-authoritative Minecraft entity attribute using Java's standard 3-pass
 * modifier calculation (`add_value` -> `add_multiplied_base` -> `add_multiplied_total`).
 */
function readEntityAttribute(
  bot: Bot | null | undefined,
  candidateKeys: readonly string[],
  suffix: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const attrs = (
    bot?.entity as (Bot["entity"] & { attributes?: Record<string, RawEntityAttribute> }) | undefined
  )?.attributes;
  if (!attrs || typeof attrs !== "object") return fallback;
  let entry: RawEntityAttribute | undefined;
  for (const key of candidateKeys) {
    if (attrs[key]) {
      entry = attrs[key];
      break;
    }
  }
  if (!entry) {
    entry = Object.entries(attrs).find(([key]) => key.endsWith(suffix))?.[1];
  }
  if (!entry || typeof entry.value !== "number" || !Number.isFinite(entry.value)) {
    return fallback;
  }
  let base = entry.value;
  let addMultBase = 0;
  let multTotal = 1;
  for (const mod of entry.modifiers ?? []) {
    if (typeof mod?.amount !== "number" || !Number.isFinite(mod.amount)) continue;
    const op = mod.operation;
    if (op === 0 || op === "add_value") base += mod.amount;
    else if (op === 1 || op === "add_multiplied_base") addMultBase += mod.amount;
    else if (op === 2 || op === "add_multiplied_total") multTotal *= 1 + mod.amount;
  }
  const effective = base * (1 + addMultBase) * multTotal;
  if (!Number.isFinite(effective)) return fallback;
  return Math.min(max, Math.max(min, effective));
}

/**
 * Reads the server-authoritative `minecraft:block_interaction_range` player attribute
 * (Java 1.20.5+ / 1.21.4 `player.block_interaction_range`), applying active attribute modifiers
 * and falling back to vanilla Survival `4.5` blocks on unmodified servers.
 */
export function getBlockInteractionRange(bot: Bot | null | undefined): number {
  return readEntityAttribute(
    bot,
    [
      "player.block_interaction_range",
      "minecraft:player.block_interaction_range",
      "block_interaction_range",
      "minecraft:block_interaction_range",
      "generic.block_interaction_range",
    ],
    "block_interaction_range",
    DEFAULT_BLOCK_INTERACTION_RANGE,
    2.0,
    64.0,
  );
}

/**
 * Reads the server-authoritative `minecraft:entity_interaction_range` player attribute
 * (Java 1.20.5+ / 1.21.4 `player.entity_interaction_range`), falling back to vanilla `3.0` blocks.
 */
export function getEntityInteractionRange(bot: Bot | null | undefined): number {
  return readEntityAttribute(
    bot,
    [
      "player.entity_interaction_range",
      "minecraft:player.entity_interaction_range",
      "entity_interaction_range",
      "minecraft:entity_interaction_range",
      "generic.entity_interaction_range",
    ],
    "entity_interaction_range",
    DEFAULT_ENTITY_INTERACTION_RANGE,
    1.5,
    64.0,
  );
}

/** Maps a unit block-face normal `(fx, fy, fz)` to Minecraft protocol direction index (`0..5`). */
export function faceVectorToDirection(face: { x: number; y: number; z: number }): number {
  if (face.y < 0) return 0;
  if (face.y > 0) return 1;
  if (face.z < 0) return 2;
  if (face.z > 0) return 3;
  if (face.x < 0) return 4;
  return 5;
}

/** Maps a Minecraft protocol face direction index (`0..5`) to a readable facing name. */
export function directionToFaceName(
  direction: number,
): "down" | "up" | "north" | "south" | "west" | "east" {
  switch (direction) {
    case 0:
      return "down";
    case 1:
      return "up";
    case 2:
      return "north";
    case 3:
      return "south";
    case 4:
      return "west";
    default:
      return "east";
  }
}

/**
 * Emits a version-accurate Java `block_place` packet directly without triggering Mineflayer's
 * legacy `activateBlock` top-face default or async non-forced `lookAt(..., false)`.
 */
export function writeBlockPlacePacket(
  bot: Bot | null | undefined,
  location: { x: number; y: number; z: number },
  direction: number,
  cursor: { x: number; y: number; z: number },
  options: { hand?: 0 | 1; insideBlock?: boolean; swingArm?: boolean } = {},
): boolean {
  if (!bot) return false;
  const hand = options.hand ?? 0;
  const cx = Math.max(0, Math.min(1, cursor.x));
  const cy = Math.max(0, Math.min(1, cursor.y));
  const cz = Math.max(0, Math.min(1, cursor.z));
  const loc = { x: Math.floor(location.x), y: Math.floor(location.y), z: Math.floor(location.z) };
  let wrote = false;
  if (queryFeatureFlag(bot, "blockPlaceHasHandAndIntCursor") === true) {
    wrote = writeRawPacket(bot, "block_place", {
      location: loc,
      direction,
      hand,
      cursorX: Math.floor(cx * 16),
      cursorY: Math.floor(cy * 16),
      cursorZ: Math.floor(cz * 16),
    });
  } else if (queryFeatureFlag(bot, "blockPlaceHasHandAndFloatCursor") === true) {
    wrote = writeRawPacket(bot, "block_place", {
      location: loc,
      direction,
      hand,
      cursorX: cx,
      cursorY: cy,
      cursorZ: cz,
    });
  } else {
    // Java 1.19+ / 1.21.4 (`blockPlaceHasInsideBlock`, also default for mocks without feature flags).
    wrote = writeRawPacket(bot, "block_place", {
      location: loc,
      direction,
      hand,
      cursorX: cx,
      cursorY: cy,
      cursorZ: cz,
      insideBlock: Boolean(options.insideBlock),
      sequence: 0,
      worldBorderHit: false,
    });
  }
  if (wrote && options.swingArm !== false && typeof bot.swingArm === "function") {
    bot.swingArm(hand === 1 ? "left" : "right");
  }
  return wrote;
}

/**
 * Emits a Java 1.21.4 `use_entity` packet directly (`mouse: 0` interact, `1` attack, `2` interact_at)
 * without Mineflayer's `activateEntity` hardcoded `entity.position.offset(0, 1, 0)` mis-aim.
 */
export function writeUseEntityPacket(
  bot: Bot | null | undefined,
  entityId: number,
  options: {
    mouse: 0 | 1 | 2;
    sneaking?: boolean;
    hand?: 0 | 1;
    targetOffset?: { x: number; y: number; z: number };
    swingArm?: boolean;
  },
): boolean {
  if (!bot) return false;
  const sneaking = Boolean(options.sneaking);
  const hand = options.hand ?? 0;
  let params: Record<string, unknown>;
  if (options.mouse === 1) {
    params = { target: entityId, mouse: 1, sneaking };
  } else if (options.mouse === 2) {
    const off = options.targetOffset ?? { x: 0, y: 1.0, z: 0 };
    params = { target: entityId, mouse: 2, x: off.x, y: off.y, z: off.z, hand, sneaking };
  } else {
    params = { target: entityId, mouse: 0, hand, sneaking };
  }
  const wrote = writeRawPacket(bot, "use_entity", params);
  if (wrote && options.swingArm !== false && typeof bot.swingArm === "function") {
    bot.swingArm(hand === 1 ? "left" : "right");
  }
  return wrote;
}

/**
 * Reads the server-authoritative `generic.max_health` / `minecraft:max_health` attribute
 * (supporting RPG plugins that increase or decrease max hearts), falling back to `20`.
 */
export function getEntityMaxHealth(bot: Bot | null | undefined): number {
  const effective = readEntityAttribute(
    bot,
    ["generic.max_health", "minecraft:generic.max_health", "minecraft:max_health", "max_health"],
    "max_health",
    DEFAULT_MAX_HEALTH,
    1.0,
    1024.0,
  );
  const liveHealth = bot?.health;
  if (typeof liveHealth === "number" && Number.isFinite(liveHealth) && liveHealth > effective) {
    return Math.min(1024.0, liveHealth);
  }
  return effective;
}

/** Formats health cleanly to at most 1 decimal place (stripping `.0`), never leaking raw float noise. */
export function formatHealthValue(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

const inventoryCompatInstalled = new WeakSet<Bot>();
const inventoryCompatDeferred = new WeakSet<Bot>();

export function decodeNotchSlot(bot: Bot, rawSlot: unknown): Bot["inventory"]["selectedItem"] {
  if (!rawSlot || typeof rawSlot !== "object") return null;
  const slotObj = rawSlot as {
    itemCount?: number;
    present?: boolean;
    blockId?: number;
    itemId?: number;
    name?: string;
    type?: number;
    count?: number;
  };
  if (
    slotObj.itemCount === 0 ||
    slotObj.present === false ||
    slotObj.blockId === -1 ||
    slotObj.count === 0
  ) {
    return null;
  }
  if (bot.registry) {
    try {
      const ItemFactory = moduleRequire("prismarine-item") as (
        registry: Bot["registry"],
      ) => { fromNotch: (raw: unknown) => Bot["inventory"]["selectedItem"] };
      return ItemFactory(bot.registry).fromNotch(rawSlot);
    } catch {
      // Fallback for unit-test mock registries lacking full prismarine-item schema.
    }
  }
  const typeId = slotObj.itemId ?? slotObj.type;
  const count = slotObj.itemCount ?? slotObj.count ?? 0;
  if (typeof typeId === "number" && count > 0) {
    const def = (
      bot.registry as { items?: Record<number, { name?: string; stackSize?: number }> } | undefined
    )?.items?.[typeId];
    return {
      type: typeId,
      count,
      name: slotObj.name ?? def?.name ?? `item_${typeId}`,
      stackSize: def?.stackSize ?? 64,
    } as Bot["inventory"]["selectedItem"];
  }
  return null;
}

/**
 * Installs a single-source Java 1.21.2–1.21.4 inventory/window protocol compatibility layer fixing
 * three upstream Mineflayer 4.39 defects on Paper 1.21.4:
 * 1. Per-`windowId` `stateId` isolation (Mineflayer stores one global `stateId`, so opening/closing
 *    a chest or receiving background `set_slot(windowId=0)` clobbers the active window's `stateId`).
 * 2. Handling `set_cursor_item` (Java 1.21.2+ replaced `set_slot(windowId=-1)` with
 *    `set_cursor_item`; Mineflayer 4.39 drops it, leaving stale ghost cursors until reconnect).
 * 3. Mirroring `set_player_inventory` into an open container's player-inventory slot region.
 */
export function installJava1214InventoryProtocolCompat(bot: Bot): void {
  if (inventoryCompatInstalled.has(bot)) return;
  const client = getRawClient(bot);
  if (!client?.on || !client.write) {
    if (inventoryCompatDeferred.has(bot)) return;
    inventoryCompatDeferred.add(bot);
    if (typeof bot.loadPlugin === "function") {
      bot.loadPlugin(installJava1214InventoryProtocolCompat);
    } else if (typeof bot.once === "function") {
      bot.once("inject_allowed", () => installJava1214InventoryProtocolCompat(bot));
    }
    return;
  }
  inventoryCompatInstalled.add(bot);

  const stateIds = new Map<number, number>();
  const recordStateId = (packet: unknown) => {
    if (!packet || typeof packet !== "object") return;
    const { windowId, stateId } = packet as { windowId?: unknown; stateId?: unknown };
    if (typeof windowId === "number" && windowId >= 0 && typeof stateId === "number") {
      stateIds.set(windowId, stateId);
    }
  };

  client.on("window_items", recordStateId);
  client.on("set_slot", (packet: unknown) => {
    recordStateId(packet);
    if (!packet || typeof packet !== "object") return;
    const { windowId, slot, item } = packet as {
      windowId?: unknown;
      slot?: unknown;
      item?: unknown;
    };
    if (windowId === -1 && slot === -1) {
      const decoded = decodeNotchSlot(bot, item);
      const active = bot.currentWindow ?? bot.inventory;
      if (active) active.selectedItem = decoded;
      if (decoded === null && bot.inventory) bot.inventory.selectedItem = null;
    }
  });
  client.on("set_cursor_item", (packet: unknown) => {
    if (!packet || typeof packet !== "object") return;
    const decoded = decodeNotchSlot(bot, (packet as { contents?: unknown }).contents);
    const active = bot.currentWindow ?? bot.inventory;
    if (active) active.selectedItem = decoded;
    if (decoded === null && bot.inventory) bot.inventory.selectedItem = null;
  });
  // Both close directions can copy container slots over the player grid.
  // Forward later window-zero updates to the active instance as they arrive.
  const filled = new WeakSet<object>();
  const mirrorPlayerSlot = (slot: number, raw: unknown) => {
    const win = bot.currentWindow;
    if (!win || !bot.inventory || slot < 9 || slot > 44 || !Number.isInteger(slot)) return;
    const local = win.inventoryStart + slot - (bot.inventory.inventoryStart ?? 9);
    if (local < win.inventoryStart || local >= win.inventoryEnd) return;
    const decoded = decodeNotchSlot(bot, raw);
    if (typeof win.updateSlot === "function") {
      win.updateSlot(local, decoded as Parameters<typeof win.updateSlot>[1]);
    } else win.slots[local] = decoded;
  };
  const mirrorIndex = (index: number, raw: unknown) => {
    if (index >= 0 && index <= 35) mirrorPlayerSlot(index < 9 ? index + 36 : index, raw);
  };
  client.on("set_player_inventory", (packet: unknown) => {
    const data = packet as { slotId: number; contents: unknown };
    if (data) mirrorIndex(data.slotId, data.contents);
  });
  client.on("set_slot", (packet: unknown) => {
    const data = packet as { windowId: number; slot: number; item: unknown };
    if (data?.windowId === 0) mirrorPlayerSlot(data.slot, data.item);
    if (data?.windowId === -2) mirrorIndex(data.slot, data.item);
  });
  client.on("window_items", (packet: unknown) => {
    const win = bot.currentWindow;
    const data = packet as { windowId: number; items?: unknown[]; carriedItem?: unknown };
    if (!win || !data?.items) return;
    if (data.windowId === 0) {
      data.items.forEach((item, index) => mirrorPlayerSlot(index, item));
    } else if (win.id === data.windowId && data.items.length === win.slots.length) {
      filled.add(win);
    } else return;
    if ("carriedItem" in data) win.selectedItem = decodeNotchSlot(bot, data.carriedItem);
  });
  // Mineflayer drops currentWindow before notifying observers on server close.
  bot._client.prependListener?.("close_window", (packet: { windowId: number }) => {
    const win = bot.currentWindow;
    if (!win || win.id !== packet.windowId || !filled.has(win) || !bot.inventory?.updateSlot)
      return;
    const start = win.inventoryStart;
    for (let i = 0; i < 36 && start + i < win.inventoryEnd; i++) {
      const item = win.slots[start + i];
      const slot = bot.inventory.inventoryStart + i;
      if (item === undefined || bot.inventory.slots[slot] === item) continue;
      if (item) item.slot = slot;
      bot.inventory.updateSlot(slot, item as Parameters<typeof bot.inventory.updateSlot>[1]);
    }
    bot.inventory.selectedItem = win.selectedItem;
  });
  client.on("close_window", (packet: unknown) => {
    const windowId = (packet as { windowId?: unknown } | null)?.windowId;
    if (typeof windowId === "number" && windowId > 0) {
      stateIds.delete(windowId);
    }
  });
  const resetStateIds = () => {
    stateIds.clear();
  };
  client.on("login", resetStateIds);
  client.on("respawn", resetStateIds);

  const encode = connectionEncoding(bot);
  const originalWrite = client.write.bind(client);
  client.write = (name: string, params: Record<string, unknown>) => {
    if (name === "close_window") {
      const windowId = params?.windowId;
      const win = bot.currentWindow;
      if (win && win.id === windowId && filled.has(win) && bot.inventory) {
        bot.inventory.selectedItem = win.selectedItem;
      }
      if (typeof windowId === "number" && windowId > 0) {
        stateIds.delete(windowId);
      }
    } else if (name === "window_click" && params && typeof params.windowId === "number") {
      // Preserve explicit `stateId: -1` sync probes (`bot._syncWindow`).
      if (params.stateId !== -1) {
        const tracked = stateIds.get(params.windowId);
        if (tracked !== undefined && tracked !== params.stateId) {
          params = { ...params, stateId: tracked };
        }
      }
    }
    encode(name, params, originalWrite);
  };
}
