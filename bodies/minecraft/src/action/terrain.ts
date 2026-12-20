import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isAirBlock, isLogBlock, isProtectedClearBlock } from "../knowledge/blocks.js";
import { getBestTemporaryTraversalMaterial, isRawNaturalTerrainBlock } from "../knowledge/mobility.js";
import { hasFloorAt } from "../observation/read/clearance.js";
import { matchesResourceSource } from "../knowledge/resources.js";
import { countInventoryItem } from "../observation/read/inventory.js";
import type { ActivityParams } from "../shared/activity.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { formatBlockKey } from "../shared/coords.js";
import type { TerrainJournal } from "./terrain_journal.js";
import type { Purpose } from "./terrain_grants.js";

type Role =
  | "emergency"
  | "cushion"
  | "scaffold"
  | "blueprint"
  | "passage"
  | "cleanup"
  | "lighting"
  | "seal"
  | "access"
  | "work";
interface World {
  journal: TerrainJournal;
  current: () => ActivityParams | undefined;
  planned: (pos: Vec3) => boolean;
}
interface Authority {
  world: World;
  task?: ActivityParams;
  operation?: AtomicActionParams;
  role: Role;
  autonomous: boolean;
  attempt: string;
  submit?: () => void;
  cancelled: () => boolean;
}

const worlds = new WeakMap<Bot, World>();
const actions = new AsyncLocalStorage<Authority>();

export function bindTerrain(bot: Bot, world: World) {
  worlds.set(bot, world);
}

/** An asynchronous skill inherits the original authority, never a newer agreement. */
export function withTerrainAction<T>(
  bot: Bot,
  options: {
    operation?: AtomicActionParams;
    autonomous?: boolean;
    role?: Role;
    attempt?: string;
    submit?: () => void;
    cancelled: () => boolean;
  },
  run: () => T,
): T {
  const world = worlds.get(bot);
  if (!world) return run();
  return actions.run(
    {
      world,
      task: world.current(),
      role: options.role ?? "work",
      attempt: options.attempt ?? randomUUID().slice(0, 12),
      autonomous: !!options.autonomous,
      operation: options.operation,
      submit: options.submit,
      cancelled: options.cancelled,
    },
    run,
  );
}

export function withTerrainRole<T>(role: Role, run: () => T): T {
  const action = actions.getStore();
  if (role === "scaffold" && action && action.role !== "blueprint")
    throw new Error("Scaffolding requires the active design.");
  return action ? actions.run({ ...action, role }, run) : run();
}

function current(bot: Bot) {
  const action = actions.getStore();
  if (
    !action ||
    action.world !== worlds.get(bot) ||
    action.cancelled() ||
    action.task !== action.world.current()
  )
    return;
  return action;
}

function permitted(action: Authority, purpose: Purpose, material: string, pos?: Vec3, cleanup = false) {
  if (action.operation?.mode === "no_blocks") return;
  return action.world.journal.grants.available(action.task, purpose, material, pos, cleanup);
}

export function mayExcavate(bot: Bot, pos: Vec3, name: string) {
  const action = current(bot);
  if (!action) return !worlds.has(bot);
  if (isProtectedClearBlock(name)) return false;
  if (permitted(action, "excavation", name, pos)) return true;
  const op = action.operation;
  return (
    !action.autonomous &&
    op?.action === "mine" &&
    ["tunnel_to", "tunnel_surface", "recover_drops"].includes(op.mode ?? "") &&
    isRawNaturalTerrainBlock(name)
  );
}

export function passageMaterial(bot: Bot, counts: Record<string, number>) {
  const action = current(bot);
  if (!action) return null;
  const available = Object.fromEntries(
    Object.entries(counts).filter(([material]) => permitted(action, "temporary_passage", material)),
  );
  return getBestTemporaryTraversalMaterial(available, action.task?.reserve);
}

export function mayConstructPassage(bot: Bot, material: string, count: number, cells: readonly Vec3[]) {
  const action = current(bot);
  if (!action || !permitted(action, "temporary_passage", material)) return false;
  const { task, world } = action;
  return (
    Math.min(
      count - (task?.reserve?.[material] ?? 0),
      world.journal.grants.remaining(task, "temporary_passage"),
    ) >= cells.length &&
    cells.every(
      (cell) =>
        !world.planned(cell) &&
        !task?.protected?.some((p) => formatBlockKey(p) === formatBlockKey(cell)),
    )
  );
}

export function hasMiningSupply(bot: Bot, name: string) {
  const action = current(bot);
  return (
    !!action &&
    !!permitted(action, "mining_supplies", name) &&
    countInventoryItem(bot, name) > (action.task?.reserve?.[name] ?? 0)
  );
}

export function mayReclaim(bot: Bot, pos: Vec3, material: string) {
  const action = current(bot);
  if (!action) return false;
  const grant = permitted(action, "temporary_passage", material, pos, true);
  return !!grant && action.world.journal.owns(pos, grant.reference);
}

/** The avatar can descend its own tower one block at a time. A neighbour
 * standing even partly over the same support still prevents removal. */
export function canStepDownScaffold(bot: Bot, pos: Vec3) {
  if (!bot.entity?.onGround || !bot.entity.position.floored().offset(0, -1, 0).equals(pos)) return false;
  const feet = bot.entity.position.clone();
  feet.y = pos.y;
  return hasFloorAt(bot, feet);
}

export function mayRemoveScaffold(bot: Bot, pos: Vec3) {
  const action = current(bot);
  if (!action || (action.role !== "blueprint" && action.role !== "scaffold") || !bot.entity?.onGround)
    return false;
  const feet = bot.entity.position.floored();
  const below = feet.x === pos.x && feet.z === pos.z && pos.y < feet.y;
  if (below && !canStepDownScaffold(bot, pos)) return false;
  return action.world.journal.owns(pos, "scaffold", below);
}

export function mayRecoverCushion(bot: Bot, pos: Vec3) {
  const action = current(bot);
  return action?.role === "cushion" && action.world.journal.owns(pos, "cushion", true);
}

function authorize(action: Authority, bot: Bot, pos: Vec3, before: string, item?: string) {
  const { role, operation, task, autonomous } = action;
  if (task?.protected?.some((p) => formatBlockKey(p) === formatBlockKey(pos)))
    throw new Error("That cell is protected.");
  if (item && countInventoryItem(bot, item) <= (task?.reserve?.[item] ?? 0))
    throw new Error("No unreserved " + item + " remains.");
  if (role === "blueprint") return;
  if (role === "scaffold" || role === "cushion") {
    if (item && isAirBlock(before) && (role === "scaffold" || !action.world.planned(pos))) return;
    if (!item && (role === "scaffold" ? mayRemoveScaffold(bot, pos) : mayRecoverCushion(bot, pos)))
      return;
    throw new Error(
      "Temporary cell unavailable, occupied or no longer verified. Inspect it before making another change.",
    );
  }
  if (action.world.planned(pos)) throw new Error("This cell belongs to the active design.");
  if (
    autonomous &&
    task?.target &&
    formatBlockKey(task.target) !== formatBlockKey(pos) &&
    role === "work"
  )
    throw new Error("Outside the authorized target.");
  if (role === "emergency" && !item && !isProtectedClearBlock(before)) return;
  if (role === "cleanup") {
    if (!item && mayReclaim(bot, pos, before)) return;
    throw new Error("The support is occupied or ownership is uncertain. Leave it in place.");
  }
  if (role === "passage" || role === "lighting" || role === "seal") {
    const purpose = role === "passage" ? "temporary_passage" : "mining_supplies";
    const grant = item && permitted(action, purpose, item, pos);
    if (grant && (isAirBlock(before) || (role === "seal" && ["water", "lava"].includes(before))))
      return grant;
    throw new Error("No remaining " + purpose + " allowance for this material and cell.");
  }
  if (role === "access") {
    if (item || isProtectedClearBlock(before)) throw new Error("This access cut is protected.");
    const grant = permitted(action, "excavation", before, pos);
    if (grant) return grant;
    if (mayExcavate(bot, pos, before)) return;
    throw new Error("Cutting " + before + " at " + formatBlockKey(pos) + " needs excavation scope.");
  }
  if (operation?.action === "mine") {
    if (item && !task?.replant && !operation.replant)
      throw new Error("Mining does not authorize incidental placement.");
    if (!item && operation.mode === "tree" && !isLogBlock(before))
      throw new Error("The cell is outside the selected trunk.");
    if (!item && operation.target && !matchesResourceSource(operation.target, before))
      throw new Error("The block is outside the selected resource.");
    if (
      !item &&
      (!operation.mode ||
        operation.mode === "harvest" ||
        operation.mode === "clear" ||
        operation.mode === "farm_cell") &&
      operation.pos &&
      formatBlockKey(operation.pos) !== formatBlockKey(pos)
    )
      throw new Error("The block is outside the selected target.");
    return;
  }
  if (operation?.action === "place" && item) return;
  if (operation && ["farm", "interact", "use", "portal", "extinguish"].includes(operation.action))
    return;
  throw new Error("This movement or action has no authority to change terrain.");
}

export interface TerrainWrite {
  pos: Vec3;
  support?: Vec3;
  expected: string;
  item?: string;
  dependents?: Vec3[];
  beforeWrite?: () => void;
  cancelled: () => boolean;
}

/** Final synchronous check and durable reservation immediately before each physical write. */
export async function writeTerrain<T>(
  bot: Bot,
  change: TerrainWrite,
  write: () => Promise<T>,
): Promise<T> {
  if (change.cancelled()) throw new Error("Terrain change cancelled.");
  const { pos, item, expected, dependents, beforeWrite } = change;
  const action = current(bot);
  if (!action) {
    if (worlds.has(bot)) throw new Error("The terrain authority expired. Recheck the task.");
    beforeWrite?.();
    return write();
  }
  const before = bot.blockAt(pos);
  if (!before) throw new Error("The cell is unloaded.");
  const allowance = authorize(action, bot, pos, before.name, item);
  // Keep all support/dependency groups and existing records. A harvested
  // resource is the intended output, not an instruction to rebuild the deposit.
  const op = action.operation;
  const harvesting =
    op?.action === "mine" &&
    (["tree", "vein", "farm_cell", "harvest"].includes(op.mode ?? "") ||
      (!op.mode && op.target === before.name));
  const retain =
    action.role !== "blueprint" &&
    (action.role !== "work" ||
      Boolean(dependents?.length) ||
      (item ? !isAirBlock(before.name) : !harvesting));
  const { finish, verify } = action.world.journal.begin(
    {
      attempt: action.attempt,
      purpose: action.role === "work" ? (action.operation?.action ?? "work") : action.role,
      pos,
      item,
      support: change.support,
      expected,
      allowance,
      dependents,
      retain,
    },
    () => {
      beforeWrite?.();
      if (beforeWrite !== action.submit) action.submit?.();
    },
  );
  let sent = false;
  try {
    if (change.cancelled() || !current(bot)) throw new Error("Cancelled before changing terrain.");
    sent = true;
    const result = await write();
    await verify(change.cancelled);
    return result;
  } finally {
    finish(sent, !change.cancelled() && !!current(bot));
  }
}
