import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { HAZARD_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { ICE_SLIPPERY_BLOCK_NAMES } from "../../knowledge/mobility.js";
import { eyeHeight } from "./self.js";
import { firstObstruction } from "./sight.js";

export const DELIVERY_APPROACH_M = 2.6;
const ITEM_RADIUS = 0.125;
const GROUND_DRAG = 0.98 * 0.6;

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
  let horizontal = 0.3 * Math.cos(pitch);
  let vertical = 0.3 * Math.sin(pitch) + lift;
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

// Vary the launch impulse around its mean. A single tick of flight can
// otherwise put an entire stack on the wrong side of the pickup boundary.
function pitchForRange(range: number, height: number) {
  let low = -Math.PI / 2;
  let high = Math.PI / 6;
  for (let i = 0; i < 10; i++) {
    const pitch = (low + high) / 2;
    const near = projectToss(pitch, height, 0.06);
    const far = projectToss(pitch, height, 0.14);
    if ((near + far) / 2 < range) low = pitch;
    else high = pitch;
  }
  return (low + high) / 2;
}

function pickupRadius(player: Player) {
  return 1 + (player.width || 0.6) / 2 + ITEM_RADIUS;
}

// Pickup boxes are axis aligned. Aim just beyond the sender along the
// separating axis, keeping the other coordinate centred on the recipient.
function aimForPickup(delta: Vec3, clearance: number, height: number): Aim {
  const target = delta.clone();
  const axis = Math.abs(delta.x) >= Math.abs(delta.z) ? "x" : "z";
  const reach = Math.abs(delta[axis]);
  const margin = Math.min(0.5, reach / 2);
  target[axis] = Math.sign(delta[axis]) * Math.max(reach, clearance + margin);
  return {
    yaw: Math.atan2(-target.x, -target.z),
    pitch: pitchForRange(Math.hypot(target.x, target.z), height),
  };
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
export function readDeliveryToss(bot: Bot, recipient: Player, facing?: Aim): Aim | undefined {
  const sender = bot.entity;
  const delta = recipient.position.minus(sender.position);
  const reach = Math.max(Math.abs(delta.x), Math.abs(delta.z));
  const eye = sender.position.offset(0, eyeHeight(bot), 0);
  const height = eye.y - 0.3 - recipient.position.y;
  const distance = delta.norm();
  if (
    recipient.isValid === false ||
    !Number.isFinite(distance) ||
    reach < ITEM_RADIUS ||
    distance > 3.2 ||
    height <= 0
  )
    return;
  const line = firstObstruction(bot, eye, recipient.position.offset(0, 1.35, 0), false);
  if (line.collision_blocked !== false) return;

  const clearance = pickupRadius(sender);
  const aim = facing ?? aimForPickup(delta, clearance, height);
  if (!Number.isFinite(aim.yaw) || !Number.isFinite(aim.pitch)) return;
  const direction = new Vec3(-Math.sin(aim.yaw), 0, -Math.cos(aim.yaw));
  const base = sender.position.offset(0, delta.y, 0);
  const floor = Math.min(sender.position.y, base.y);
  const range = projectToss(aim.pitch, height, 0.1, (distance, y) =>
    canPass(bot, base.plus(direction.scaled(distance)).offset(0, y, 0), floor),
  );
  if (!Number.isFinite(range)) return;
  const offset = direction.scaled(range);
  const miss = delta.minus(offset);
  if (
    Math.max(Math.abs(offset.x), Math.abs(offset.z)) <= clearance ||
    Math.max(Math.abs(miss.x), Math.abs(miss.z)) >= pickupRadius(recipient)
  )
    return;
  // Check both sides of the flight line. Even a tiny yaw error can put
  // the centre into the adjacent cell at an exact block boundary.
  const across = new Vec3(-direction.z, 0, direction.x);
  for (const along of [-0.3, 0, 0.3]) {
    const point = base.plus(direction.scaled(range + along));
    for (const lateral of [-0.2, 0, 0.2]) {
      const landing = point.plus(across.scaled(lateral));
      if (!canPass(bot, landing, floor) || !canRestAt(bot, landing)) return;
    }
  }
  return { yaw: aim.yaw, pitch: aim.pitch };
}
