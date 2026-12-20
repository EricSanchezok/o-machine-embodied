import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { unavailablePacket } from "../../shared/packet_encoding.js";
import type { AtomicActionParams } from "../../shared/actions.js";
import { findBestSafeFood } from "../../knowledge/items.js";
import { beneficialSplash, type ItemRichInfo } from "../decode/items.js";
import type { readInventory } from "./inventory.js";
import { hasLineOfSightBetween } from "./tactical_terrain.js";

export const SPLASH_REACH_M = 4.5;

export function aidPackets(item?: string) {
  return item === "splash_potion" ? ["look", "window_click", "use_item"] : ["look", "window_click"];
}

export function clearSplash(
  bot: Bot,
  recipient: Bot["entity"],
  impact: Vec3,
  hostiles: readonly { pos: Vec3 }[],
) {
  return recipient.isValid !== false &&
    recipient.position.distanceTo(impact) <= 1 &&
    bot.entity.position.distanceTo(impact) <= SPLASH_REACH_M &&
    hasLineOfSightBetween(bot, bot.entity.position.offset(0, 1.5, 0), impact) &&
    !hostiles.some(h => h.pos.distanceTo(impact) <= 4);
}

/** Leave one ordinary serving for the sender on top of any explicit reservation. */
export function readAidSupplies(
  bot: Bot,
  inventory: Pick<ReturnType<typeof readInventory>, "totals" | "carried">,
  reserve?: Readonly<Record<string, number>>,
  choice?: Pick<AtomicActionParams, "target" | "slot" | "properties">,
) {
  const candidates = choice
    ? inventory.carried.filter(item =>
        (!choice.target || item.name === choice.target) &&
        (choice.slot === undefined || item.slot === Number(choice.slot)) &&
        (choice.properties?.potion === undefined || item.potion === choice.properties.potion))
    : inventory.carried;
  const available = (name: string) => (inventory.totals[name] ?? 0) - (reserve?.[name] ?? 0);
  const shareable = candidates.filter(item =>
    !item.is_custom && available(item.name) >= (item.name === "golden_apple" ? 1 : 2),
  );
  const best = shareable.find(item => item.name === "golden_apple")?.name ??
    findBestSafeFood(bot, shareable);
  const food = shareable.find(item => item.name === best);
  const splash = available("splash_potion") > 0
    ? candidates.find(beneficialSplash)
    : undefined;
  const supply = (item?: ItemRichInfo) => {
    if (item?.slot === undefined || unavailablePacket(bot, aidPackets(item.name))) return;
    return { name: item.name, slot: item.slot, potion: item.potion };
  };
  return { food: supply(food), splash: supply(splash) };
}
