/** Short, observed changes to the cell at the avatar's feet. A placement
 * and a recovery are distinct physical effects, even when the same bucket is used. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { readCushionSupport } from "../../../observation/read/self.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { getBlockInteractionRange, getEntityPhysicsFlags } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, getLiveEyeHeight, waitOnePhysicsTick } from "../../kinematics.js";
import { placeOnFace } from "../primitives/blocks.js";
import { mayRecoverCushion, writeTerrain } from "../../terrain.js";

type Stopped = () => boolean;

async function equip(bot: Bot, name: string, stopped: Stopped) {
  if (stopped() || !bot.entity) return false;
  if (bot.heldItem?.name !== name) {
    const item = [...readCarriedItems(bot), bot.inventory.slots[45]].find((i) => i?.name === name);
    if (!item) return false;
    await bot.equip(item, "hand");
  }
  return !stopped() && !!bot.entity && bot.heldItem?.name === name;
}

function settled(bot: Bot) {
  return bot.entity.onGround || getEntityPhysicsFlags(bot.entity).isInWater;
}

async function useBucket(bot: Bot, cell: Vec3, block: string, held: string, stopped: Stopped) {
  bot.activateItem();
  await waitOnePhysicsTick(bot);
  if (!stopped()) bot.deactivateItem();
  const deadline = Date.now() + Math.min(750, 300 + (bot.player?.ping ?? 0) * 2);
  while (!stopped() && bot.entity && Date.now() < deadline) {
    if (bot.blockAt(cell)?.name === block && bot.heldItem?.name === held) break;
    await delay(15);
  }
}

/** A missed click cannot authorize another pour or pickup of a nearby source. */
export async function applyBucket(bot: Bot, cell: Vec3, item: string, stopped: Stopped) {
  const expected = item === "water_bucket" ? "water" : "powder_snow";
  const support = bot.blockAt(cell.offset(0, -1, 0));
  if (
    !support ||
    support.boundingBox !== "block" ||
    stopped() ||
    !bot.entity ||
    bot.heldItem?.name !== item ||
    bot.entity.position.floored().x !== cell.x ||
    bot.entity.position.floored().z !== cell.z
  )
    return { placed: false, recovered: false };
  await writeTerrain(
    bot,
    { pos: cell, support: support.position, item, expected, cancelled: stopped },
    () =>
      expected === "water"
        ? useBucket(bot, cell, expected, "bucket", stopped)
        : placeOnFace(bot, support, new Vec3(0, 1, 0), { aimed: true }),
  );
  const observed = () => !stopped() && !!bot.entity && mayRecoverCushion(bot, cell);
  if (!observed()) return { placed: false, recovered: false };
  const deadline = Date.now() + 550;
  while (observed() && (!settled(bot) || bot.heldItem?.name !== "bucket") && Date.now() < deadline)
    await delay(20);

  const inPlace = () =>
    observed() &&
    settled(bot) &&
    bot.heldItem?.name === "bucket" &&
    bot.entity.position.floored().equals(cell);
  if (inPlace()) {
    await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
    if (inPlace()) {
      await writeTerrain(bot, { pos: cell, expected: "air", cancelled: stopped }, () =>
        useBucket(bot, cell, "air", item, stopped),
      );
    }
  }
  return {
    placed: true,
    recovered: !stopped() && bot.blockAt(cell)?.name === "air" && bot.heldItem?.name === item,
  };
}

/** Prepare in flight but submit once, only after the face is inside eye reach. */
export async function executeFallCushion(bot: Bot, item: string, stopped: Stopped) {
  if (!(await equip(bot, item, stopped))) return false;
  await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
  const deadline = Date.now() + 750;
  while (!stopped() && bot.entity && !settled(bot) && Date.now() < deadline) {
    const support = readCushionSupport(bot);
    if (!support || bot.heldItem?.name !== item || bot.entity.velocity.y >= 0) return false;
    const cell = support.position.offset(0, 1, 0);
    const distance = bot.entity.position.y + getLiveEyeHeight(bot) - cell.y;
    if (distance > getBlockInteractionRange(bot) - 0.05) {
      await waitOnePhysicsTick(bot);
      continue;
    }
    if (item.endsWith("_bucket")) return (await applyBucket(bot, cell, item, stopped)).placed;
    await writeTerrain(
      bot,
      { pos: cell, support: support.position, item, expected: item, cancelled: stopped },
      () => placeOnFace(bot, support, new Vec3(0, 1, 0), { aimed: true }),
    );
    return mayRecoverCushion(bot, cell);
  }
  return false;
}
