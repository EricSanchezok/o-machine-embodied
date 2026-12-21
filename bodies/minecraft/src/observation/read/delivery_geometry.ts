import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { HAZARD_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { ICE_SLIPPERY_BLOCK_NAMES } from "../../knowledge/mobility.js";
import { canWalkBetween, stepObstacle } from "./clearance.js";
import { eyeHeight } from "./self.js";
import { firstObstruction } from "./sight.js";

export const DELIVERY_APPROACH_M = 2.6;
const ITEM_RADIUS = 0.125;
const GROUND_DRAG = 0.98 * 0.6;
const THROW_SPEED = 0.3;
const MIN_LIFT = 0;
const MAX_LIFT = 0.2;
const HORIZONTAL_JITTER = 0.02;
// Mineflayer rounds each look to 0.15 degrees (plugins/physics.js, bot.look).
const LOOK_TOLERANCE = (0.15 * Math.PI) / 360;

type Aim = { yaw: number; pitch: number };
type Player = Bot["entity"];

// Project a Java inventory throw on dry ground. A drop travels on after contact.
// Random launch spread and subsequent movement still require a pickup receipt.
function projectToss(
  pitch: number,
  height: number,
  lift = 0.1,
  pass?: (distance: number, y: number) => boolean,
) {
  let horizontal = THROW_SPEED * Math.cos(pitch);
  let vertical = THROW_SPEED * Math.sin(pitch) + lift;
  let distance = 0;
  for (let tick = 0; tick < 40; tick++) {
    distance += horizontal;
    height += vertical - 0.04;
    if (pass && !pass(distance, Math.max(0, height))) return NaN;
    if (height <= 0) return distance + (horizontal * GROUND_DRAG) / (1 - GROUND_DRAG);
    horizontal *= 0.98;
    vertical = (vertical - 0.04) * 0.98;
  }
  return NaN;
}

function halfWidth(player: Player) {
  return (player.width || 0.6) / 2;
}

function pickupRadius(player: Player) {
  return 1 + halfWidth(player) + ITEM_RADIUS;
}

// Keep the minor coordinate centred on the recipient. Aim along the
// separating axis for the middle of the exclusive pickup interval.
function pickupYaw(delta: Vec3, clearance: number): number {
  const target = delta.clone();
  const axis = Math.abs(delta.x) >= Math.abs(delta.z) ? "x" : "z";
  const reach = Math.abs(delta[axis]);
  target[axis] = Math.sign(delta[axis]) * Math.max(reach, clearance + reach / 2);
  return Math.atan2(-target.x, -target.z);
}

// Horizontal drift accumulates over exactly the same drag as the throw.
// At a fixed pitch the extremes of lift bound all intermediate flight times.
function pickupMargins(
  pitch: number,
  height: number,
  direction: Vec3,
  delta: Vec3,
  clearance: number,
  capture: number,
  tolerance: number,
) {
  const near = projectToss(pitch - tolerance, height, MIN_LIFT);
  const far = projectToss(pitch + tolerance, height, MAX_LIFT);
  const drift = HORIZONTAL_JITTER / (THROW_SPEED * Math.cos(pitch - tolerance)) + tolerance;
  const forward = Math.max(Math.abs(direction.x), Math.abs(direction.z));
  const miss = (range: number) =>
    range * drift + Math.max(
      Math.abs(delta.x - range * direction.x),
      Math.abs(delta.z - range * direction.z),
    );
  return {
    shortMargin: Math.min(near * (forward - drift) - clearance, capture - miss(near)),
    longMargin: capture - miss(far),
    near, far, drift,
  };
}

// A single tick can change the landing distance discontinuously. Keep the
// best observed pitch along the search, including either side of a jump.
function pickupPitch(margins: (pitch: number) => ReturnType<typeof pickupMargins>) {
  let low = -Math.PI / 2;
  let high = 0;
  let best = 0;
  let selected: number | undefined;
  for (let i = 0; i < 10; i++) {
    const pitch = (low + high) / 2;
    const { shortMargin, longMargin } = margins(pitch);
    const margin = Math.min(shortMargin, longMargin);
    if (margin > best) {
      best = margin;
      selected = pitch;
    }
    if (shortMargin < longMargin) low = pitch;
    else high = pitch;
  }
  return selected;
}

function canPass(bot: Bot, point: Vec3, floor: number) {
  const cell = point.floored();
  for (let y = Math.floor(floor - 0.01); y <= cell.y; y++) {
    const block = bot.blockAt(new Vec3(cell.x, y, cell.z));
    if (!block || HAZARD_BLOCK_NAMES.has(block.name) || block.name === "water") return false;
    if (y !== cell.y) continue;
    const { x, z } = point.minus(cell);
    if (
      !block.shapes ||
      block.shapes.some(
        ([left, low, near, right, high, far]) =>
          x + ITEM_RADIUS > left &&
          x - ITEM_RADIUS < right &&
          z + ITEM_RADIUS > near &&
          z - ITEM_RADIUS < far &&
          point.y + 2 * ITEM_RADIUS > y + low &&
          point.y < y + high,
      )
    )
      return false;
  }
  return true;
}

function canRestAt(bot: Bot, point: Vec3) {
  const cell = point.offset(0, -0.01, 0).floored();
  const floor = bot.blockAt(cell);
  if (!floor || floor.name === "hopper" || ICE_SLIPPERY_BLOCK_NAMES.has(floor.name)) return false;
  const { x, y, z } = point.minus(cell);
  return floor.shapes?.some(
    ([x0, , z0, x1, top, z1]) =>
      Math.abs(y - top) < 0.01 && x >= x0 && x <= x1 && z >= z0 && z <= z1,
  );
}

/** Find a landing inside the recipient's pickup box and beyond the sender's.
 * At submission, validate the actual facing instead of planning a different throw. */
export function readDeliveryToss(
  bot: Bot,
  recipient: Player,
  { origin = bot.entity.position, facing }: { origin?: Vec3; facing?: Aim } = {},
): Aim | undefined {
  const sender = bot.entity;
  const delta = recipient.position.minus(origin);
  const reach = Math.max(Math.abs(delta.x), Math.abs(delta.z));
  const eye = origin.offset(0, eyeHeight(bot), 0);
  const height = eye.y - 0.3 - recipient.position.y;
  const distance = delta.norm();
  if (
    recipient.isValid === false ||
    !Number.isFinite(distance) ||
    reach < halfWidth(sender) + halfWidth(recipient) ||
    distance > 3.2 ||
    height <= 0
  )
    return;
  const line = firstObstruction(bot, eye, recipient.position.offset(0, 1.35, 0), false);
  if (line.collision_blocked !== false) return;

  const clearance = pickupRadius(sender);
  const capture = pickupRadius(recipient);
  const yaw = facing ? facing.yaw : pickupYaw(delta, clearance);
  const direction = new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
  const margins = (pitch: number) =>
    pickupMargins(pitch, height, direction, delta, clearance, capture, facing ? 0 : LOOK_TOLERANCE);
  const pitch = facing ? facing.pitch : pickupPitch(margins);
  if (pitch === undefined || !Number.isFinite(yaw) || !Number.isFinite(pitch) || Math.cos(pitch) <= 0)
    return;
  const { shortMargin, longMargin, near, far, drift } = margins(pitch);
  if (!(shortMargin > 0 && longMargin > 0)) return;

  const base = origin.offset(0, delta.y, 0);
  const floor = Math.min(origin.y, base.y);
  const range = projectToss(pitch, height, 0.1, (distance, y) =>
    canPass(bot, base.plus(direction.scaled(distance)).offset(0, y, 0), floor),
  );
  if (!Number.isFinite(range)) return;
  // Sample the footprint on both sides of the flight line at each extreme.
  const across = new Vec3(-direction.z, 0, direction.x);
  for (const distance of [near, range, far]) {
    const spread = distance * drift;
    for (const along of [-spread, 0, spread]) {
      const point = base.plus(direction.scaled(distance + along));
      for (const lateral of [-spread, 0, spread]) {
        const landing = point.plus(across.scaled(lateral));
        if (!canPass(bot, landing, floor) || !canRestAt(bot, landing)) return;
      }
    }
  }
  return { yaw, pitch };
}

// Pathfinder can stop anywhere the player's width still fits in the cell
// (mineflayer-pathfinder, fullStop). Sample its centre, edges and corners.
// The actual position and facing still decide whether an item may leave.
function canDeliverFromCell(bot: Bot, recipient: Player, center: Vec3) {
  const inset = Math.max(0, 0.5 - halfWidth(bot.entity));
  const offsets = [-inset, 0, inset];
  return offsets.every(x => offsets.every(z => {
    const origin = center.offset(x, 0, z);
    return origin.distanceTo(recipient.position) <= DELIVERY_APPROACH_M &&
      readDeliveryToss(bot, recipient, { origin }) !== undefined;
  }));
}

/** Stop at a supported position with a projected handoff. When already
 * nearby, only offer a clear local adjustment, never a route around a wall. */
export function readDeliveryStands(bot: Bot, recipient: Player): Vec3[] {
  const here = bot.entity.position;
  const occupied = here.floored();
  const local = here.distanceTo(recipient.position) <= DELIVERY_APPROACH_M;
  const center = recipient.position.floored();
  const radius = Math.ceil(DELIVERY_APPROACH_M);
  const stands: Vec3[] = [];
  for (let x = -radius; x <= radius; x++) {
    for (let z = -radius; z <= radius; z++) {
      for (let y = -1; y <= 1; y++) {
        const cell = center.offset(x, y, z);
        if (cell.equals(occupied)) continue;
        const origin = cell.offset(0.5, 0, 0.5);
        if (origin.distanceTo(recipient.position) > DELIVERY_APPROACH_M) continue;
        if (stepObstacle(bot, origin, origin) || (local && !canWalkBetween(bot, here, origin))) continue;
        if (canDeliverFromCell(bot, recipient, origin)) stands.push(cell);
      }
    }
  }
  return stands;
}
