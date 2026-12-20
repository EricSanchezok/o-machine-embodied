import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { isAirBlock } from "../knowledge/blocks.js";
import { blockToInventoryItemName } from "../knowledge/placement.js";
import type { ObservationStore } from "../observation/record/store.js";
import { countInventoryItem } from "../observation/read/inventory.js";
import type { ActivityParams } from "../shared/activity.js";
import { formatBlockKey } from "../shared/coords.js";
import { delay } from "../shared/timing.js";
import { getBlockProperties } from "../shared/mineflayer_ext.js";
import { TerrainGrants, allowanceSchema, type Allowance } from "./terrain_grants.js";

const cellKey = z.string().regex(/^-?\d+,-?\d+,-?\d+$/);
const blockState = z.object({
  name: z.string().min(1),
  state: z.number().int().optional(),
  properties: z.record(z.unknown()),
});
const cellChange = z.object({
  original: blockState,
  attempt: z.string().min(1),
  purpose: z.string().min(1),
  dependsOn: cellKey.optional(),
  pending: z
    .object({
      before: blockState,
      expected: z.string(),
      allowance: z.string().optional(),
      at: z.number().finite(),
    })
    .optional(),
  observed: blockState.optional(),
});
export const terrainSchema = z
  .object({
    grants: z.array(allowanceSchema),
    cells: z.record(cellKey, cellChange),
    unavailable: z.boolean().optional(),
  })
  .refine(({ grants, cells }) => {
    const reserved = new Map(grants.map((grant) => [grant.reference, grant.reserved]));
    if (reserved.size !== grants.length) return false;
    for (const cell of Object.values(cells)) {
      const reference = cell.pending?.allowance;
      if (reference === undefined) continue;
      const remaining = reserved.get(reference);
      if (!remaining) return false;
      reserved.set(reference, remaining - 1);
    }
    return true;
  });

export type TerrainData = z.infer<typeof terrainSchema>;
const temporaryPurposes = new Set(["passage", "scaffold", "cushion"]);
type CellState = z.infer<typeof blockState>;
type CellChange = z.infer<typeof cellChange>;
type Permit = { ref: string; owner: string; state: CellState };
type SupportClick = { target: string; echo?: Permit };
type CellUpdate = {
  before: string;
  after?: string;
  state?: CellState;
  sequence: "changed" | "echoed" | "ambiguous";
};

function position(cell: string) {
  const [x, y, z] = cell.split(",").map(Number);
  return new Vec3(x!, y!, z!);
}

function snapshot(bot: Bot, pos: Vec3): CellState | undefined {
  const block = bot.blockAt(pos);
  if (!block) return;
  return { name: block.name, state: block.stateId, properties: { ...getBlockProperties(block) } };
}

function matches(a: CellState | undefined, b: CellState | undefined) {
  if (!a || !b) return false;
  if (isAirBlock(a.name) && isAirBlock(b.name)) return true;
  return (
    a.name === b.name &&
    a.state === b.state &&
    Object.entries(b.properties).every(([key, value]) => a.properties[key] === value)
  );
}

function occupied(bot: Bot, pos: Vec3, allowSelf: boolean) {
  return [
    ...Object.values(bot.entities ?? {}),
    ...Object.values(bot.players ?? {}).map((player) => player.entity),
    bot.entity,
  ].some(
    (e) =>
      e?.position &&
      (!allowSelf || e !== bot.entity) &&
      e.isValid !== false &&
      e.name !== "item" &&
      Math.abs(e.position.x - pos.x - 0.5) < 0.5 + (e.width || 0.6) / 2 &&
      Math.abs(e.position.z - pos.z - 0.5) < 0.5 + (e.width || 0.6) / 2 &&
      e.position.y <= pos.y + 1.1 &&
      e.position.y + (e.height || 1.8) > pos.y,
  );
}

export interface Edit {
  attempt: string;
  purpose: string;
  pos: Vec3;
  support?: Vec3;
  item?: string;
  expected: string;
  dependents?: Vec3[];
  allowance?: Allowance;
  retain: boolean;
}

/** The project persists before-images. Permission to automatically remove a
 * support is stronger evidence and never survives a connection or life. */
export class TerrainJournal {
  readonly grants: TerrainGrants;
  private lifetime = 0;
  private readonly owned = new Map<string, Permit>();
  private readonly supportClicks = new Map<string, SupportClick>();
  private readonly events = new Map<string, CellUpdate>();
  private readonly predicted = new Set<string>();
  private readonly writing = new Set<string>();
  private readonly unresolved = new Set<string>();

  constructor(
    private readonly bot: Bot,
    private readonly store: ObservationStore,
    private readonly data: TerrainData,
    private readonly reserve: (submit: () => void) => void,
    private readonly changed: () => void,
  ) {
    this.grants = new TerrainGrants(data.grants);
    for (const [key, change] of Object.entries(data.cells)) {
      if (change.pending) this.unresolved.add(key);
    }
  }

  revoke() {
    this.lifetime++;
    this.owned.clear();
    this.supportClicks.clear();
  }

  /** A matching block alone cannot tell us who placed it. Only a fresh
   * server update of this hand slot can corroborate a temporary placement. */
  private trackUse(item: string) {
    const held = this.bot.heldItem;
    if (held?.name !== item || !Number.isInteger(held.slot)) return;
    const { slot, count } = held;
    const slots = this.store.inventory.player;
    const previous = slots.get(slot);
    const lifetime = this.lifetime;
    return () => {
      const current = slots.get(slot);
      if (lifetime !== this.lifetime || current === previous || current === undefined) return false;
      if (count > 1) return current?.name === item && current.count === count - 1;
      return item.endsWith("_bucket")
        ? current?.name === "bucket" && current.count === 1
        : current === null;
    };
  }

  private async verifyPrediction(key: string, cancelled: () => boolean, used?: () => boolean) {
    // A correction to the old block can precede the actual block change.
    // Acknowledge the changed cell, never a predicted value or a sequence ack.
    const pending = this.data.cells[key]?.pending;
    const waiting = () =>
      this.predicted.has(key) ||
      (pending &&
        this.events.get(key)?.after === pending.before.name &&
        pending.expected !== pending.before.name);
    const end = Date.now() + Math.min(1200, 350 + (this.bot.player?.ping ?? 0) * 2);
    while (waiting() && Date.now() < end && !cancelled()) await delay(10);
    if (waiting())
      throw new Error("Waiting for server evidence at " + key + ". Do not repeat this change.");
    // Paper can follow the block with an identical state and a delayed slot
    // update. Missing hand evidence denies cleanup, never retries placement.
    if (used && this.events.has(key)) {
      const until = Math.min(end, Date.now() + 150 + (this.bot.player?.ping ?? 0));
      while (!used() && !cancelled() && Date.now() < until) await delay(10);
    }
  }

  observe(pos: Vec3, before: string, after?: string, server = true) {
    const key = formatBlockKey(pos);
    const cell = this.data.cells[key];
    if (!cell) return;
    // Server placement replies may echo the clicked face before changing
    // its neighbour. Suspend permission even for this echo until settlement.
    const click = this.supportClicks.get(key);
    if (click) {
      click.echo =
        server && before === after && !this.events.has(click.target)
          ? this.permit(pos, snapshot(this.bot, pos))
          : undefined;
    }
    this.owned.delete(key);
    if (!server) {
      this.predicted.add(key);
      return;
    }
    this.predicted.delete(key);
    if (cell.pending) {
      const first = this.events.get(key);
      const state = snapshot(this.bot, pos);
      if (!first) this.events.set(key, { before, after, state, sequence: "changed" });
      else if (
        this.writing.has(key) &&
        first.sequence === "changed" &&
        first.after === before &&
        before === after &&
        matches(state, first.state)
      )
        first.sequence = "echoed";
      else this.events.set(key, { before, after, state, sequence: "ambiguous" });
    }
  }

  private permit(pos: Vec3, state: CellState | undefined) {
    const permit = this.owned.get(formatBlockKey(pos));
    if (permit && this.store.blockRef(pos) === permit.ref && matches(state, permit.state)) return permit;
  }

  owns(pos: Vec3, owner: string, allowSelf = false) {
    return (
      this.permit(pos, snapshot(this.bot, pos))?.owner === owner && !occupied(this.bot, pos, allowSelf)
    );
  }

  conflicts(pos: Vec3) {
    const key = formatBlockKey(pos);
    if (!this.writing.has(key) && this.unresolved.has(key)) this.reconcile(key, false);
    return this.data.cells[key]?.pending ? this.data.cells[key]!.attempt : undefined;
  }

  begin(edit: Edit, submit: () => void) {
    if (this.data.unavailable)
      throw new Error(
        "The terrain record is unavailable. Inspect project storage before changing cells.",
      );
    const source = formatBlockKey(edit.pos);
    const cells = new Map([edit.pos, ...(edit.dependents ?? [])].map((p) => [formatBlockKey(p), p]));
    const previous = new Map<string, CellChange | undefined>();
    const batch: Record<string, CellChange> = {};
    for (const [key, pos] of cells) {
      if (this.conflicts(pos))
        throw new Error("Awaiting evidence for a previous change at " + key + ".");
      const live = snapshot(this.bot, pos);
      if (this.predicted.has(key) || !live || !this.store.blockRef(pos))
        throw new Error("Missing pre-change evidence at " + key + ".");
      const old = this.data.cells[key];
      previous.set(key, old);
      batch[key] = {
        original: old?.original ?? live,
        attempt: edit.attempt,
        purpose: edit.purpose,
        dependsOn: key === source ? old?.dependsOn : source,
        pending: {
          before: live,
          expected: edit.expected,
          at: Date.now(),
          allowance: key === source ? edit.allowance?.reference : undefined,
        },
      };
    }
    if (Object.keys(this.data.cells).length + [...previous.values()].filter((v) => !v).length > 4096)
      throw new Error("The repair record is full. Review the outstanding changes before continuing.");
    const rollback = () => {
      if (edit.allowance) edit.allowance.reserved--;
      for (const [key, old] of previous) {
        if (old) this.data.cells[key] = old;
        else delete this.data.cells[key];
        this.writing.delete(key);
        this.events.delete(key);
      }
    };
    if (edit.allowance) edit.allowance.reserved++;
    Object.assign(this.data.cells, batch);
    try {
      this.reserve(submit);
    } catch (error) {
      rollback();
      throw error;
    }
    for (const key of cells.keys()) this.writing.add(key);
    const support = edit.support && formatBlockKey(edit.support);
    const clicked = support && !cells.has(support) && this.owned.has(support) ? support : undefined;
    if (clicked) this.supportClicks.set(clicked, { target: source });
    const temporary = temporaryPurposes.has(edit.purpose);
    const used = edit.item && (clicked || temporary) ? this.trackUse(edit.item) : undefined;
    let finished = false;
    const finish = (sent: boolean, continuous: boolean) => {
      if (finished) return;
      finished = true;
      const echo = clicked ? this.supportClicks.get(clicked)?.echo : undefined;
      if (clicked) this.supportClicks.delete(clicked);
      if (!sent) {
        rollback();
        this.changed();
        return;
      }
      for (const key of cells.keys()) {
        this.writing.delete(key);
        this.unresolved.add(key);
        const verified = this.reconcile(key, key === source && continuous && !!used?.());
        if (verified && clicked && echo && edit.support) {
          const ref = this.store.blockRef(edit.support);
          if (ref && matches(snapshot(this.bot, edit.support), echo.state))
            this.owned.set(clicked, { ...echo, ref });
        }
        if (!edit.retain && !previous.get(key) && !this.unresolved.has(key) && key === source)
          delete this.data.cells[key];
      }
      this.changed();
    };
    return {
      finish,
      verify: (cancelled: () => boolean) => this.verifyPrediction(source, cancelled, used),
    };
  }

  private reconcile(key: string, verifiedUse: boolean) {
    const cell = this.data.cells[key];
    const pending = cell?.pending;
    if (!pending || this.writing.has(key) || this.predicted.has(key)) return;
    const pos = position(key);
    const actual = snapshot(this.bot, pos);
    if (!actual || matches(actual, pending.before)) return;
    const expected =
      actual.name === pending.expected || (isAirBlock(pending.expected) && isAirBlock(actual.name));
    const event = this.events.get(key);
    const verified =
      verifiedUse &&
      event &&
      event.sequence !== "ambiguous" &&
      matches(actual, event.state) &&
      event.before === pending.before.name &&
      event.after === actual.name &&
      expected;
    const grant = this.data.grants.find((g) => g.reference === pending.allowance);
    if (grant && !expected) return;
    if (grant) {
      grant.reserved--;
      grant.used++;
    }
    const ref = this.store.blockRef(pos);
    const owner =
      grant?.purpose === "temporary_passage"
        ? grant.reference
        : cell.purpose === "scaffold" || cell.purpose === "cushion"
          ? cell.purpose
          : undefined;
    if (verified && owner && ref && isAirBlock(pending.before.name) && !isAirBlock(actual.name))
      this.owned.set(key, { ref, owner, state: actual });
    cell.observed = actual;
    delete cell.pending;
    this.events.delete(key);
    this.unresolved.delete(key);
    this.changed();
    return verified;
  }

  /** A review ends uncertainty. It cannot create ownership or return an unverified credit. */
  review(attempt: string) {
    let found = false;
    for (const key of this.unresolved) {
      const cell = this.data.cells[key];
      if (cell?.attempt !== attempt || this.writing.has(key)) continue;
      found = true;
      this.reconcile(key, false);
      if (!cell.pending) continue;
      delete cell.pending;
      this.unresolved.delete(key);
      this.events.delete(key);
    }
    if (found) this.changed();
    return found;
  }

  summary(params?: ActivityParams, offset = 0) {
    const counts: Record<string, number> = {};
    const changes = [];
    let total = 0;
    const restored = new Set<string>();
    const supports = new Map<string, Set<string>>();
    for (const [key, cell] of Object.entries(this.data.cells)) {
      if (cell.pending) this.reconcile(key, false);
      const live = snapshot(this.bot, position(key));
      const item = blockToInventoryItemName(cell.original.name);
      const status =
        cell.pending || !live || this.predicted.has(key)
          ? "unknown"
          : matches(live, cell.original)
            ? "restored"
            : cell.observed && !matches(live, cell.observed)
              ? "changed_elsewhere"
              : temporaryPurposes.has(cell.purpose) && isAirBlock(cell.original.name)
                ? "temporary"
                : !isAirBlock(live.name)
                  ? "substitute"
                  : !countInventoryItem(this.bot, item)
                    ? "missing_material"
                    : "open";
      counts[status] = (counts[status] ?? 0) + 1;
      if (cell.dependsOn && this.data.cells[cell.dependsOn]) {
        for (const [a, b] of [
          [key, cell.dependsOn],
          [cell.dependsOn, key],
        ] as const) {
          if (!supports.has(a)) supports.set(a, new Set());
          supports.get(a)!.add(b);
        }
      }
      if (status === "restored") {
        restored.add(key);
        continue;
      }
      if (total++ < offset || changes.length >= 24) continue;
      changes.push({
        cell: key,
        status,
        ownership: this.permit(position(key), live) ? "verified" : "unverified",
        before: cell.original,
        live,
        attempt: cell.attempt,
        expected: cell.pending?.expected,
        support: cell.dependsOn,
        purpose: cell.purpose,
      });
    }
    // Keep the original of a repaired support until its whole dependency
    // group is intact. A subsequent change can reopen a previously fixed cell.
    const outstanding = [...supports.keys()].filter((k) => !restored.has(k));
    for (const key of outstanding)
      for (const neighbour of supports.get(key) ?? [])
        if (restored.delete(neighbour)) outstanding.push(neighbour);
    for (const key of restored) {
      delete this.data.cells[key];
      this.owned.delete(key);
    }
    if (restored.size) this.changed();
    return {
      ...this.grants.summary(params),
      unavailable: this.data.unavailable,
      counts,
      total,
      changes,
      next_offset: total > offset + changes.length ? offset + changes.length : undefined,
    };
  }
}
