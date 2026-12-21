import type { Bot } from "mineflayer";
import type { AtomicActionParams } from "../../shared/actions.js";
import type { ObservationStore } from "../record/store.js";
import { matchesItemName, parseNumericInventorySlot, sameStackAs } from "./carried_item.js";

export const armorDestinations = ["head", "torso", "legs", "feet"] as const;
const destinations = ["hand", "off-hand", ...armorDestinations] as const;
type Destination = typeof destinations[number];
export type EquipmentRequest = Pick<AtomicActionParams, "target" | "slot" | "source_slot">;
type Item = NonNullable<Bot["heldItem"]>;

export type EquipmentTarget = { current(): boolean } & (
  | { clear: true; destination: Destination | "both" }
  | { clear: false; destination: Destination; sourceSlot: number; inPlace: boolean }
);

export function equipmentSlot(bot: Bot, destination: Destination) {
  if (destination === "hand") return 36 + bot.quickBarSlot;
  if (destination === "off-hand") return 45;
  return 5 + armorDestinations.indexOf(destination);
}

export function equipmentAt(bot: Bot, destination: Destination) {
  return destination === "hand" ? bot.heldItem : bot.inventory.slots[equipmentSlot(bot, destination)];
}

export function sameEquipmentStackAs(item: Item | null | undefined) {
  const count = item?.count;
  const matches = item ? sameStackAs(item) : (value: unknown) => !value;
  return (other: Item | null | undefined) => other?.count === count && matches(other);
}

function chooseSource(
  bot: Bot,
  store: ObservationStore | undefined,
  destination: Destination,
  name?: string,
  source?: number,
): number | string {
  const slots = bot.inventory.slots;
  const worn = equipmentAt(bot, destination);
  const exact = (item: Item | null | undefined) => item?.name === name;
  // An item ID has priority over a different item renamed to look like it.
  const matches = name && (exact(worn) || slots.slice(9, 45).some(exact)
    ? exact : matchesItemName(bot, store, name));
  if (source !== undefined) {
    if (!Number.isInteger(source) || source < 9 || source > 45)
      return "Choose a carried source_slot from 9 through 45.";
    const selected = slots[source];
    if (!selected) return `Inventory slot ${source} is empty. Inspect the inventory before choosing again.`;
    if (matches && !matches(selected)) return `Inventory slot ${source} does not match target. Check the current inventory.`;
    return source;
  }
  if (!matches) return "Choose an item by target or source_slot.";
  if (matches(worn)) return equipmentSlot(bot, destination);
  const choices: number[] = [];
  for (let i = 9; i <= 44; i++) if (matches(slots[i])) choices.push(i);
  const first = choices[0];
  if (first === undefined) return "No matching carried item. Check query(kind='inventory').";
  const same = sameStackAs(slots[first]);
  if (choices.some(i => !same(slots[i])))
    return `Different matching items in slots ${choices.join(", ")}. Choose source_slot after inspecting the inventory.`;
  return first;
}

/** Bind both ends before waiting for the actuators. An item name expresses
 * a desired state. A source slot expresses the choice of one particular stack. */
export function selectEquipment(
  bot: Bot,
  request: EquipmentRequest,
  store?: ObservationStore,
): EquipmentTarget | string {
  const legacy = parseNumericInventorySlot(request.slot);
  if (legacy !== undefined && request.source_slot !== undefined)
    return "With source_slot, use a named destination in slot.";
  const slot = legacy === undefined ? request.slot ?? "hand" : "hand";
  const source = request.source_slot ?? legacy;
  const name = request.target?.trim();
  const clear = name?.toLowerCase() === "empty" || name?.toLowerCase() === "none";
  const { entity, inventory, quickBarSlot } = bot;
  const world = store?.world;
  const ready = () => bot.entity === entity && bot.inventory === inventory && store?.world === world &&
    !bot.currentWindow && !inventory.selectedItem;
  if (!ready()) return "Close the open window and clear the inventory cursor before changing equipment.";
  if ((slot === "hand" || slot === "both") &&
      (!Number.isInteger(quickBarSlot) || quickBarSlot < 0 || quickBarSlot > 8))
    return "Wait until the selected hotbar slot is known.";
  if (clear && source !== undefined) return "To clear equipment, choose only its destination in slot.";
  const unchanged = (dest: Destination) => {
    const sameItem = sameEquipmentStackAs(equipmentAt(bot, dest));
    return () => (dest !== "hand" || bot.quickBarSlot === quickBarSlot) && sameItem(equipmentAt(bot, dest));
  };
  if (clear && slot === "both") {
    const hand = unchanged("hand");
    const offhand = unchanged("off-hand");
    return { clear: true, destination: slot, current: () => ready() && hand() && offhand() };
  }
  const destination = destinations.find(d => d === slot);
  if (!destination)
    return "Choose hand, off-hand, head, torso, legs or feet. Use both only to clear both hands.";
  const sameDestination = unchanged(destination);
  const current = () => ready() && sameDestination();
  if (clear) return { clear: true, destination, current };
  const sourceSlot = chooseSource(bot, store, destination, name, source);
  if (typeof sourceSlot === "string") return sourceSlot;
  const inPlace = sourceSlot === equipmentSlot(bot, destination);
  const sameSource = sameEquipmentStackAs(inventory.slots[sourceSlot]);
  return {
    clear: false, destination, sourceSlot, inPlace,
    current: () => current() && (inPlace || sameSource(inventory.slots[sourceSlot])),
  };
}
