/** A world-scoped work record. No leases, chat, login data or executable work. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlueprintBuilder } from "../action/skills/building.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { AtomicActionParams } from "../shared/actions.js";

interface Effect {
  key: string;
  optionId?: string;
  at: number;
  operation: AtomicActionParams;
  before: Record<string, number>;
  after?: Record<string, number>;
  outcome?: string;
}
interface RecordData {
  note?: string;
  updated?: number;
  pending: Effect[];
  recent: Effect[];
  death?: ObservationStore["lastDeath"];
  waypoints?: Array<{ name: string; pos: Vec3; note?: string }>;
}

function inventory(bot: Bot) {
  const totals: Record<string, number> = {};
  for (const item of bot.inventory.items())
    totals[item.name] = (totals[item.name] ?? 0) + item.count;
  return totals;
}
function save(file: string, data: unknown) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = file + ".next";
  writeFileSync(next, JSON.stringify(data), { mode: 0o600, flush: true });
  renameSync(next, file);
}

export class WorldProject {
  private file?: string;
  private data: RecordData = { pending: [], recent: [] };
  constructor(
    private readonly directory: string,
    private readonly bodyId: string,
  ) {}
  open(bot: Bot, server: string, store: ObservationStore, plans: BlueprintBuilder) {
    const identity = [
      this.bodyId,
      server,
      bot.username,
      bot.player?.uuid,
      bot.game.dimension,
      store.worldIdentity,
    ];
    const file = path.join(
      this.directory,
      createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
    );
    this.file = undefined;
    this.data = { pending: [], recent: [] };
    plans.clear();
    if (existsSync(file)) {
      const record = JSON.parse(readFileSync(file, "utf8")) as RecordData;
      for (const saved of record.waypoints ?? [])
        store.worldRecord.setLandmark(
          saved.name,
          new Vec3(saved.pos.x, saved.pos.y, saved.pos.z),
          "waypoint",
          saved.note,
        );
      if (!store.lastDeath && record.death) {
        const { x, y, z } = record.death.pos;
        store.lastDeath = { ...record.death, pos: new Vec3(x, y, z) };
      }
      this.data = record;
    }
    if (existsSync(file + ".design")) {
      const restored = JSON.parse(readFileSync(file + ".design", "utf8"));
      plans.restore(bot, restored);
    }
    this.file = file;
  }
  saveDesign(plans: BlueprintBuilder) {
    const plan = plans.getActive();
    if (this.file && plan) save(this.file + ".design", plan);
  }
  remember(store: ObservationStore) {
    this.data.death = store.lastDeath;
    this.data.waypoints = store.worldRecord.listLandmarks().filter((p) => p.kind === "waypoint");
    this.commit();
  }
  private commit() {
    this.data.updated = Date.now();
    if (this.file) save(this.file, this.data);
  }
  summary() {
    return { ...this.data, recent: this.data.recent.slice(-4) };
  }
  pendingOption(key: string) {
    return this.data.pending.find((effect) => effect.key === key)?.optionId;
  }
  update(note: string, reviewed?: string) {
    if (!note.trim() || note.length > 4096)
      throw new Error("Give a short record of the agreement, evidence and remaining work.");
    if (reviewed) {
      if (!this.data.pending.some((effect) => effect.key === reviewed))
        throw new Error("That operation is no longer pending.");
      this.data.pending = this.data.pending.filter((effect) => effect.key !== reviewed);
    }
    this.data.note = note;
    this.commit();
  }
  /** Reserve an effect synchronously before submission. An interruption leaves it unresolved. */
  submit(bot: Bot, operation: AtomicActionParams, optionId?: string) {
    const p = operation.pos;
    const key = [
      operation.action,
      operation.target,
      operation.player,
      operation.entity_id,
      operation.mode,
      operation.slot,
      p?.x,
      p?.y,
      p?.z,
    ]
      .map((v) => v ?? "")
      .join(":");
    if (this.data.pending.some((entry) => entry.key === key))
      throw new Error(
        "Previous submission remains uncertain. Check current evidence and review " +
          key +
          " before repeating.",
      );
    if (this.data.pending.length >= 32)
      throw new Error("Review outstanding effects before starting further changes.");
    const effect: Effect = { key, optionId, at: Date.now(), operation, before: inventory(bot) };
    const record = this.data;
    record.pending.push(effect);
    this.commit();
    return (confirmed: boolean, summary: string) => {
      if (record !== this.data) return;
      effect.after = inventory(bot);
      effect.outcome = summary.slice(0, 340);
      if (confirmed) {
        record.pending = record.pending.filter((current) => current !== effect);
        record.recent = [...record.recent.slice(-11), effect];
      }
      this.commit();
    };
  }
}
