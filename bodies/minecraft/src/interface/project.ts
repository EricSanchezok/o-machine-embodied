/**
 * Interface (`interface/project.ts`) — World-scoped work record with unique `attempt_id`,
 * bounded 15s reconciliation window (never permanently self-locking repeated `give`, interrupted
 * `eat`, or bricking at 32 entries), corrupt-JSON recovery, and debounced atomic persistence.
 *
 * Responsibility: Persist waypoints, death markers, active design snapshots, and short-lived
 * reconciliation records per `(bodyId, server, username, uuid, dimension, worldIdentity)`.
 * Non-responsibility: Does NOT store secrets, leases, chat logs, or executable instructions.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getRawClient } from "../shared/mineflayer_ext.js";
import type { BlueprintBuilder } from "../action/skills/building/building.js";
import type { ObservationStore } from "../observation/record/store.js";
import { NON_LOCKING_ACTION_SET, type AtomicActionParams } from "../shared/actions.js";

const RECONCILE_WINDOW_MS = 15_000;
const MAX_PENDING_ENTRIES = 32;
const MAX_RECENT_ENTRIES = 16;
const COMMIT_DEBOUNCE_MS = 150;

interface Effect {
  attempt_id: string;
  key: string;
  optionId?: string;
  at: number;
  inFlight?: boolean;
  status?: "in_flight" | "reconciled" | "unconfirmed" | "uncertain_expired";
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

function inventory(bot: Bot): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    totals[item.name] = (totals[item.name] ?? 0) + item.count;
  }
  return totals;
}

function saveSync(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next.${process.pid}`;
  writeFileSync(next, JSON.stringify(data), { mode: 0o600 });
  renameSync(next, file);
}

async function saveAsync(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next.${process.pid}.${Date.now()}`;
  await writeFile(next, JSON.stringify(data), { mode: 0o600 });
  await rename(next, file);
}

function backupCorruptFile(file: string): void {
  try {
    if (existsSync(file)) {
      renameSync(file, `${file}.corrupt.${Date.now()}`);
    }
  } catch {
    // Best-effort backup on corrupt JSON.
  }
}

export class WorldProject {
  private static readonly dirtyByFile = new Map<string, WorldProject>();
  private file?: string;
  private data: RecordData = { pending: [], recent: [] };
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingDesign: unknown | null = null;
  private deleteDesignPending = false;
  private dirtyData = false;

  constructor(
    private readonly directory: string,
    private readonly bodyId: string,
  ) {}

  open(bot: Bot, server: string, store: ObservationStore, plans: BlueprintBuilder): void {
    this.flushSync();
    const identity = [
      this.bodyId,
      server,
      bot.username,
      // Login precedes spawn, but the tab-list entry can arrive after it.
      getRawClient(bot)?.uuid,
      bot.game.dimension,
      store.worldIdentity,
    ];
    const file = path.join(
      this.directory,
      createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
    );
    const previousDirty = WorldProject.dirtyByFile.get(file);
    if (previousDirty && previousDirty !== this) {
      previousDirty.flushSync();
    }
    this.file = undefined;
    this.data = { pending: [], recent: [] };
    plans.clear();

    if (existsSync(file)) {
      try {
        const record = JSON.parse(readFileSync(file, "utf8")) as Partial<RecordData>;
        for (const saved of record.waypoints ?? []) {
          if (saved?.name && saved.pos) {
            store.worldRecord.setLandmark(
              saved.name,
              new Vec3(saved.pos.x, saved.pos.y, saved.pos.z),
              "waypoint",
              saved.note,
            );
          }
        }
        if (!store.lastDeath && record.death?.pos && !record.death.recovered) {
          const { x, y, z } = record.death.pos;
          store.lastDeath = { ...record.death, pos: new Vec3(x, y, z) };
        }
        // Any in-flight marker from a previous process crash is no longer in flight.
        const restoredPending = Array.isArray(record.pending)
          ? record.pending.map((entry) => ({
              ...entry,
              attempt_id: entry.attempt_id || randomUUID().slice(0, 8),
              inFlight: false,
            }))
          : [];
        const restoredRecent = Array.isArray(record.recent) ? record.recent : [];
        this.data = {
          note: record.note,
          updated: record.updated,
          pending: restoredPending,
          recent: restoredRecent,
          death: record.death,
          waypoints: record.waypoints,
        };
      } catch {
        backupCorruptFile(file);
        this.data = { pending: [], recent: [] };
      }
    }

    const designFile = file + ".design";
    if (existsSync(designFile)) {
      try {
        const restored = JSON.parse(readFileSync(designFile, "utf8"));
        plans.restore(bot, restored);
      } catch {
        backupCorruptFile(designFile);
        plans.clear();
      }
    }

    this.file = file;
    this.reconcileAndExpire();
  }

  saveDesign(plans: BlueprintBuilder): void {
    if (!this.file) return;
    const plan = plans.getActive() ?? plans.getLastCompleted();
    if (plan) {
      this.pendingDesign = structuredClone(plan);
      this.deleteDesignPending = false;
    } else {
      this.pendingDesign = null;
      this.deleteDesignPending = true;
    }
    WorldProject.dirtyByFile.set(this.file, this);
    this.scheduleCommit();
  }

  remember(store: ObservationStore): void {
    this.data.death = store.lastDeath;
    this.data.waypoints = store.worldRecord.listLandmarks().filter((p) => p.kind === "waypoint");
    this.dirtyData = true;
    this.scheduleCommit();
  }

  flushSync(): void {
    this.cancelPendingCommit();
    if (!this.file) return;
    if (this.dirtyData) {
      this.data.updated = Date.now();
      try {
        saveSync(this.file, this.data);
      } catch {
        // Ignore flush error on shutdown.
      }
      this.dirtyData = false;
    }
    if (this.pendingDesign !== null) {
      try {
        saveSync(this.file + ".design", this.pendingDesign);
      } catch {
        // Ignore flush error on shutdown.
      }
      this.pendingDesign = null;
      this.deleteDesignPending = false;
    } else if (this.deleteDesignPending) {
      try {
        rmSync(this.file + ".design", { force: true });
      } catch {
        // Ignore cleanup error on shutdown.
      }
      this.deleteDesignPending = false;
    }
    if (WorldProject.dirtyByFile.get(this.file) === this) {
      WorldProject.dirtyByFile.delete(this.file);
    }
  }

  private cancelPendingCommit(): void {
    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
  }

  private scheduleCommit(): void {
    this.data.updated = Date.now();
    if (!this.file) return;
    this.dirtyData = true;
    WorldProject.dirtyByFile.set(this.file, this);
    if (this.commitTimer) return;
    const targetFile = this.file;
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      if (this.file !== targetFile) return;
      const shouldWriteData = this.dirtyData;
      const snapshot = shouldWriteData ? (JSON.parse(JSON.stringify(this.data)) as RecordData) : null;
      const designSnapshot = this.pendingDesign;
      const shouldDeleteDesign = this.deleteDesignPending;
      this.dirtyData = false;
      this.pendingDesign = null;
      this.deleteDesignPending = false;
      if (WorldProject.dirtyByFile.get(targetFile) === this) {
        WorldProject.dirtyByFile.delete(targetFile);
      }
      this.writeChain = this.writeChain
        .then(async () => {
          if (snapshot) await saveAsync(targetFile, snapshot);
          if (designSnapshot !== null) await saveAsync(targetFile + ".design", designSnapshot);
          else if (shouldDeleteDesign) await rm(targetFile + ".design", { force: true });
        })
        .catch(() => {});
    }, COMMIT_DEBOUNCE_MS);
    this.commitTimer.unref?.();
  }

  /**
   * Moves completed-but-expired reconciliation items out of `pending` into `recent` so stale
   * unconfirmed records NEVER permanently lock out future actions or hit a global brick ceiling.
   */
  reconcileAndExpire(nowMs = Date.now()): void {
    if (this.data.pending.length === 0) return;
    let changed = false;
    const stillPending: Effect[] = [];
    for (const effect of this.data.pending) {
      if (!effect.inFlight && nowMs - effect.at >= RECONCILE_WINDOW_MS) {
        effect.status = "uncertain_expired";
        this.data.recent = [...this.data.recent.slice(-(MAX_RECENT_ENTRIES - 1)), effect];
        changed = true;
      } else {
        stillPending.push(effect);
      }
    }
    if (stillPending.length > MAX_PENDING_ENTRIES) {
      const overflow = stillPending.length - MAX_PENDING_ENTRIES;
      const evicted = stillPending.splice(0, overflow);
      for (const entry of evicted) {
        entry.inFlight = false;
        entry.status = "uncertain_expired";
        this.data.recent = [...this.data.recent.slice(-(MAX_RECENT_ENTRIES - 1)), entry];
      }
      changed = true;
    }
    if (changed) {
      this.data.pending = stillPending;
      this.scheduleCommit();
    }
  }

  summary() {
    this.reconcileAndExpire();
    return {
      ...this.data,
      pending: this.data.pending.map(({ inFlight: _omit, ...rest }) => rest),
      recent: this.data.recent.slice(-4).map(({ inFlight: _omit, ...rest }) => rest),
    };
  }

  pendingOption(keyOrAttemptId: string): string | undefined {
    this.reconcileAndExpire();
    return this.data.pending.find(
      (effect) => effect.key === keyOrAttemptId || effect.attempt_id === keyOrAttemptId,
    )?.optionId;
  }

  update(note: string, reviewed?: string): void {
    this.reconcileAndExpire();
    if (!note.trim() || note.length > 4096) {
      throw new Error("Give a short record of the agreement, evidence and remaining work.");
    }
    if (reviewed) {
      const match = this.data.pending.find(
        (effect) => effect.key === reviewed || effect.attempt_id === reviewed,
      );
      if (!match) {
        throw new Error("That operation is no longer pending.");
      }
      this.data.pending = this.data.pending.filter((effect) => effect !== match);
      match.inFlight = false;
      match.status = "reconciled";
      this.data.recent = [...this.data.recent.slice(-(MAX_RECENT_ENTRIES - 1)), match];
    }
    this.data.note = note;
    this.scheduleCommit();
  }

  /**
   * Reserves an attempt with a unique `attempt_id`. Only blocks concurrent duplicate in-flight
   * submissions to the exact same target (or non-reconciled mutating actions inside the short
   * 15s reconciliation window) — never permanently locking `give`, interrupted `eat`, or the bot.
   */
  submit(bot: Bot, operation: AtomicActionParams, optionId?: string) {
    const now = Date.now();
    this.reconcileAndExpire(now);

    const p = operation.pos;
    const itemsKey = operation.items
      ? Object.entries(operation.items)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join(",")
      : "";
    const key = [
      operation.action,
      operation.target || itemsKey,
      operation.player,
      operation.entity_id,
      operation.mode,
      operation.slot,
      p ? Math.floor(p.x) : "",
      p ? Math.floor(p.y) : "",
      p ? Math.floor(p.z) : "",
    ]
      .map((v) => v ?? "")
      .join(":");

    const isNonLocking = NON_LOCKING_ACTION_SET.has(operation.action);
    const blockingEntry = this.data.pending.find((entry) => {
      if (entry.key !== key) return false;
      if (entry.inFlight) return true;
      if (isNonLocking) return false;
      return now - entry.at < RECONCILE_WINDOW_MS;
    });

    if (blockingEntry) {
      throw new Error(
        `Action '${key}' (attempt ${blockingEntry.attempt_id}) remains uncertain or in progress. Check current evidence before repeating.`,
      );
    }

    const beforeBlockPos =
      (operation.action === "place" || operation.action === "mine") && p
        ? new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
        : null;
    const beforeBlockStateId = beforeBlockPos ? bot.blockAt(beforeBlockPos)?.stateId : undefined;

    const effect: Effect = {
      attempt_id: randomUUID().slice(0, 8),
      key,
      optionId,
      at: now,
      inFlight: true,
      status: "in_flight",
      operation,
      before: inventory(bot),
    };
    const record = this.data;
    record.pending.push(effect);
    this.scheduleCommit();

    return (confirmed: boolean, summary: string) => {
      if (record !== this.data) return;
      effect.inFlight = false;
      effect.after = inventory(bot);
      effect.outcome = summary.slice(0, 340);
      // If an interrupted place/mine left the live world block 100% unchanged, release the
      // pending lock immediately (0ms) instead of trapping subsequent retries for 15s!
      const verifiedUnchangedAfterInterrupt =
        !confirmed &&
        summary.toLowerCase().includes("interrupted") &&
        beforeBlockPos !== null &&
        beforeBlockStateId !== undefined &&
        bot.blockAt(beforeBlockPos)?.stateId === beforeBlockStateId;
      if (confirmed || isNonLocking || verifiedUnchangedAfterInterrupt) {
        effect.status = confirmed ? "reconciled" : "unconfirmed";
        record.pending = record.pending.filter((current) => current !== effect);
        record.recent = [...record.recent.slice(-(MAX_RECENT_ENTRIES - 1)), effect];
      } else {
        effect.status = "unconfirmed";
        effect.at = Date.now();
      }
      this.scheduleCommit();
    };
  }
}
