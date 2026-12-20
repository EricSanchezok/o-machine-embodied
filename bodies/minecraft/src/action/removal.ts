import { writeTerrain } from "./terrain.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { inspectRemovals, type RemovalImpact } from "../observation/read/excavation.js";
import { formatBlockKey } from "../shared/coords.js";

const maxReviewEffects = 48;

interface Review {
  id: string;
  signature: string;
  summary: string;
  impact: RemovalImpact;
}
type Scope = { task: string; protectedCells: ReadonlySet<string> };
interface Rules {
  scope: () => Scope;
  ref: (p: Vec3) => string | null;
  notify: (summary: string) => void;
  pending: Map<string, Review>;
}
const bindings = new WeakMap<Bot, Rules>();
const decision = new AsyncLocalStorage<{ bot: Bot; id: string; cell: string }>();

export function bindRemovalRules(bot: Bot, rules: Omit<Rules, "pending">) {
  bindings.set(bot, { ...rules, pending: new Map() });
}
export function cellReference(bot: Bot, pos: Vec3) {
  return bindings.get(bot)?.ref(pos);
}

export function protectedCellsFor(bot: Bot) {
  return bindings.get(bot)?.scope().protectedCells;
}
export function withReviewedImpact<T>(
  bot: Bot,
  id: unknown,
  pos: AtomicPosition | undefined,
  run: () => T,
): T {
  if (typeof id !== "string" || !pos) return run();
  return decision.run({ bot, id, cell: formatBlockKey(pos) }, run);
}
type AtomicPosition = Pick<Vec3, "x" | "y" | "z">;

function signature(bot: Bot, rules: Rules, impact: RemovalImpact) {
  const refs = [
    impact.source,
    ...impact.affected.map((item) => {
      const [x, y, z] = item.cell.split(",").map(Number);
      return new Vec3(x!, y!, z!);
    }),
  ].map((pos) => [rules.ref(pos), bot.blockAt(pos)?.stateId]);
  return JSON.stringify([rules.scope().task, refs, impact]);
}

export function pendingImpacts(bot: Bot | null) {
  const rules = bot && bindings.get(bot);
  if (!rules || !bot) return [];
  for (const [key, entry] of rules.pending) {
    if (entry.signature !== signature(bot, rules, entry.impact)) rules.pending.delete(key);
  }
  return [...rules.pending.values()].map(({ id, summary, impact }) => ({
    id,
    summary,
    position: impact.source,
    affected: impact.affected.slice(0, maxReviewEffects),
    total: impact.affected.length,
    uncertain: impact.uncertain || impact.affected.length > maxReviewEffects,
    protected: impact.protected,
  }));
}

export function reportImpact(bot: Bot, impact: RemovalImpact): string {
  const key = formatBlockKey(impact.source);
  const rules = bindings.get(bot);
  const risk = impact.protected
    ? "protected cell"
    : impact.affected
        .slice(0, 3)
        .map((a) => a.name + " (" + a.reason + ")")
        .join(", ") || "unobserved surroundings";
  const message = `Removing ${impact.direct} at ${key} affects ${risk}. Reroute or change the target.`;
  if (!rules) return message;
  const stamp = signature(bot, rules, impact);
  const previous = rules.pending.get(key);
  if (previous?.signature === stamp) return previous.summary;
  const id = randomUUID().slice(0, 12);
  const summary = message + ` See server_status.pending_impacts (${id}).`;
  rules.pending.set(key, { id, signature: stamp, impact, summary });
  if (rules.pending.size > 16) rules.pending.delete(rules.pending.keys().next().value!);
  rules.notify(summary);
  return summary;
}

export function checkRemoval(
  bot: Bot,
  expected: NonNullable<ReturnType<Bot["blockAt"]>>,
  manageFalls = false,
): string | undefined {
  const pos = expected.position;
  const live = bot.blockAt(pos);
  if (!live || live.stateId !== expected.stateId || live.name !== expected.name) {
    return "The block changed before removal. Inspect it again.";
  }
  const impact = inspectRemovals(bot, [pos], protectedCellsFor(bot), manageFalls);
  const key = formatBlockKey(pos);
  const rules = bindings.get(bot);
  const review = rules?.pending.get(key);
  const permit = decision.getStore();
  const reviewed = permit?.bot === bot && permit.cell === key;
  if (!impact) {
    rules?.pending.delete(key);
    return reviewed
      ? "The reviewed impact changed. Inspect the cell and issue a fresh action."
      : undefined;
  }
  if (
    reviewed &&
    rules &&
    review?.id === permit.id &&
    !impact.protected &&
    !impact.uncertain &&
    impact.affected.length <= maxReviewEffects &&
    rules.ref(pos) &&
    impact.affected.every((item) =>
      rules.ref(new Vec3(...(item.cell.split(",").map(Number) as [number, number, number]))),
    ) &&
    review.signature === signature(bot, rules, impact)
  ) {
    rules.pending.delete(key);
    return;
  }
  return reportImpact(bot, impact);
}

/** Last check after aiming or equipping, including recovery and cleanup paths. */
export async function guardedDig(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  cancelled: () => boolean,
  forceLook?: boolean,
  manageFalls = false,
  beforeWrite?: () => void,
) {
  if (cancelled()) throw new Error("Removal cancelled.");
  const reason = checkRemoval(bot, block, manageFalls);
  if (reason) throw new Error(reason);
  const impact = inspectRemovals(bot, [block.position], protectedCellsFor(bot), manageFalls);
  const dependents = impact?.affected.map(
    ({ cell }) => new Vec3(...(cell.split(",").map(Number) as [number, number, number])),
  );
  return writeTerrain(
    bot,
    { pos: block.position, expected: "air", dependents, cancelled, beforeWrite },
    () => bot.dig(block, forceLook),
  );
}

export function removalScope(
  assignment: { expires_at_ms?: number | null; params?: unknown } | undefined,
  revision: number,
  store: { connection: number; world: number },
) {
  const active = (assignment?.expires_at_ms ?? Infinity) > Date.now();
  const cells = active
    ? (assignment?.params as { protected?: AtomicPosition[] } | undefined)?.protected
    : undefined;
  return {
    task: [store.connection, store.world, revision, active].join("/"),
    protectedCells: new Set((Array.isArray(cells) ? cells : []).map(formatBlockKey)),
  };
}
