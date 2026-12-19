import type { Bot } from "mineflayer";
import { getMountedVehicle, writeRawPacket } from "./mineflayer_ext.js";

const installed = new WeakSet<Bot>();

/**
 * Mineflayer 4.39 physics suspends the walking update on mount. Its default
 * look waits for a move event that this update would have produced. Riders
 * still send rotation, but their position belongs to the vehicle.
 */
export function installPassengerLook(bot: Bot): void {
  if (installed.has(bot)) return;
  const look = bot.look.bind(bot);
  installed.add(bot);
  bot.look = async (yaw, pitch, force) => {
    const vehicle = getMountedVehicle(bot);
    if (!vehicle) return look(yaw, pitch, force);
    await look(yaw, pitch, true);
    if (!bot.entity || vehicle !== getMountedVehicle(bot)) return;
    const onGround = Boolean(bot.entity.onGround);
    writeRawPacket(bot, "look", {
      yaw: Math.fround(180 - (yaw * 180) / Math.PI),
      pitch: Math.fround((-pitch * 180) / Math.PI),
      onGround,
      flags: { onGround, hasHorizontalCollision: false },
    });
  };
}
