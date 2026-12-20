import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isHandOpenableDoorLike } from "../../../knowledge/blocks.js";
import { getBlockProperties, getBlockShapes } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { cellReference } from "../../removal.js";

type Block = NonNullable<ReturnType<Bot["blockAt"]>>;

export interface DoorState {
  cell: Vec3;
  name: string;
  open: boolean;
  stamp: string;
}

/** An open leaf must clear the center of the aperture. The full avatar
 * sweep still runs before entering. A closed fence gate must have collision. */
export function readDoor(bot: Bot, block: Block | null): DoorState | undefined {
  if (!block || !isHandOpenableDoorLike(block.name)) return;
  const properties = getBlockProperties(block);
  const { open } = properties;
  const ref = cellReference(bot, block.position);
  if (typeof open !== "boolean" || ref === null) return;
  const shapes = getBlockShapes(block);
  if (
    shapes &&
    (open
      ? shapes.some(([x1, , z1, x2, , z2]) => x1! < 0.5 && x2! > 0.5 && z1! < 0.5 && z2! > 0.5)
      : !shapes.length)
  )
    return;
  return {
    name: block.name,
    cell: block.position.clone(),
    open,
    stamp: JSON.stringify([ref, block.name, block.stateId, properties]),
  };
}

export function sameDoor(bot: Bot, expected: DoorState) {
  return readDoor(bot, bot.blockAt(expected.cell))?.stamp === expected.stamp;
}

/** The click is an attempt. Only a fresh state with the requested change is a receipt. */
export async function toggleDoor(
  bot: Bot,
  before: DoorState,
  click: (block: Block) => Promise<void>,
  cancelled: () => boolean = () => false,
): Promise<DoorState | undefined> {
  const block = bot.blockAt(before.cell);
  if (!block || cancelled() || readDoor(bot, block)?.stamp !== before.stamp) return;
  await click(block);
  const until = Date.now() + 850;
  while (!cancelled() && bot.entity) {
    const live = bot.blockAt(before.cell);
    if (!live || live.name !== before.name) return;
    const after = readDoor(bot, live);
    if (after && before.open !== after.open) return after;
    if (Date.now() >= until) return;
    await delay(35);
  }
}
