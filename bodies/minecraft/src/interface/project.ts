/**
 * Interface (`interface/project.ts`) — World-scoped work record with unique `attempt_id`,
 * bounded settled history and atomic persistence.
 *
 * Responsibility: Persist waypoints, death markers, active design snapshots, and unresolved
 * reconciliation records per `(bodyId, server, username, uuid, dimension, worldIdentity)`.
 * Non-responsibility: Does NOT store secrets, leases, chat logs, or executable instructions.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  openSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { TerrainJournal, terrainSchema, type TerrainData } from "../action/terrain_journal.js";
import { bindTerrain } from "../action/terrain.js";
import type { ActivityParams } from "../shared/activity.js";
import { affectedResources, writesResources } from "../action/resources.js";
import { floorPos } from "../action/space_types.js";
import path from "node:path";
import { hasMatchedReceipt, type SettleAttempt } from "../action/evidence.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getRawClient } from "../shared/mineflayer_ext.js";
import type { BlueprintBuilder } from "../action/skills/building/building.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { ActionEffect, AtomicActionParams, HandoffEvidence } from "../shared/actions.js";

const RECONCILE_WINDOW_MS = 15_000;
const MAX_PENDING_ENTRIES = 32;
const MAX_RECENT_ENTRIES = 16;
const COMMIT_DEBOUNCE_MS = 150;

interface Effect {
  attempt_id: string;
  key: string;
  resources?: string[];
  beforeBlock?: { name: string; stateId: number };
  reported?: boolean;
  optionId?: string;
  activity_at_submission?: ActivityParams["activity"];
  at: number;
  inFlight?: boolean;
  status?:
    | "in_flight"
    | "reconciled"
    | "unconfirmed"
    | "uncertain_expired"
    | "needs_review"
    | "reviewed";
  operation: AtomicActionParams;
  before: Record<string, number>;
  after?: Record<string, number>;
  outcome?: string;
  effect?: ActionEffect;
  transferred?: Record<string, number>;
}

interface RecordData {
  terrain?: TerrainData;
  note?: string;
  updated?: number;
  pending: Effect[];
  recent: Effect[];
  death?: ObservationStore["lastDeath"];
  waypoints?: Array<{ name: string; pos: Vec3; note?: string; updatedAtMs?: number }>;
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
  const descriptor = openSync(next, "w", 0o600);
  try {
    writeFileSync(descriptor, JSON.stringify(data));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(next, file);
  // Persist the directory entry as well as the bytes on POSIX filesystems.
  if (process.platform !== "win32") {
    const directory = openSync(path.dirname(file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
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

/** A cooldown expiring in an old record never proves an effect did not occur. */
function restorePending(entry: Effect): Effect {
  const { operation } = entry;
  // Older named uses keyed the verb. Recover the shared inventory claim
  // from the recorded selection only, never from today's hand or slot.
  const restoreItem = (operation.action === "consume" || operation.action === "use") && operation.target;
  return {
    ...entry,
    ...(restoreItem && {
      resources: [...new Set([...(entry.resources ?? []), ...affectedResources(operation)])],
    }),
    attempt_id: entry.attempt_id || randomUUID().slice(0, 8),
    status: entry.status === "uncertain_expired" ? "needs_review" : "unconfirmed",
    effect: entry.inFlight ? "unknown" : (entry.effect ?? "unknown"),
    inFlight: false,
  };
}

function unresolved(entry: Effect) {
  return (
    entry.status !== "reconciled" &&
    entry.status !== "reviewed" &&
    writesResources(entry.operation) &&
    (entry.status === "uncertain_expired" ||
      entry.status === "unconfirmed" ||
      entry.effect === "unknown" ||
      entry.effect === "partial")
  );
}

export class WorldProject {
  private static readonly dirtyByFile = new Map<string, WorldProject>();
  private file?: string;
  get viewDirectory() { return this.file && this.file + ".views"; }
  private data: RecordData = { pending: [], recent: [] };
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private bot?: Bot;
  private pendingDesign: unknown | null = null;
  private deleteDesignPending = false;
  private dirtyData = false;
  private reservationRevision = 0;
  terrain?: TerrainJournal;

  constructor(
    private readonly directory: string,
    private readonly bodyId: string,
    private readonly currentTask: () => ActivityParams | undefined = () => undefined,
    private readonly onTransfer?: (
      params: ActivityParams,
      operation: AtomicActionParams,
      quantities: Record<string, number>,
      resources: string[],
    ) => void,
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
    this.terrain?.revoke();
    this.bot = bot;
    this.file = undefined;
    this.data = { pending: [], recent: [] };
    plans.clear();

    if (existsSync(file)) {
      try {
        const record = JSON.parse(readFileSync(file, "utf8")) as Partial<RecordData>;
        if (record.terrain !== undefined) record.terrain = terrainSchema.parse(record.terrain);
        else if (!existsSync(file + ".before-terrain")) {
          try {
            copyFileSync(file, file + ".before-terrain");
          } catch {
            record.terrain = { cells: {}, grants: [], unavailable: true };
          }
        }
        for (const saved of record.waypoints ?? []) {
          if (saved?.name && saved.pos) {
            store.worldRecord.setLandmark(
              saved.name,
              new Vec3(saved.pos.x, saved.pos.y, saved.pos.z),
              "waypoint",
              saved.note,
              saved.updatedAtMs ?? 0,
            );
          }
        }
        if (!store.lastDeath && record.death?.pos && !record.death.recovered) {
          const { x, y, z } = record.death.pos;
          store.lastDeath = { ...record.death, pos: new Vec3(x, y, z) };
        }
        // Any in-flight marker from a previous process crash is no longer in flight.
        const restoredPending = Array.isArray(record.pending)
          ? record.pending.filter((entry) => writesResources(entry.operation)).map(restorePending)
          : [];
        const restoredRecent = Array.isArray(record.recent) ? record.recent : [];
        this.data = {
          terrain: record.terrain,
          note: record.note,
          updated: record.updated,
          pending: [...restoredPending, ...restoredRecent.filter(unresolved).map(restorePending)],
          recent: restoredRecent.filter((entry) => !unresolved(entry)),
          death: record.death,
          waypoints: record.waypoints,
        };
      } catch {
        backupCorruptFile(file);
        this.data = { pending: [], recent: [], terrain: { cells: {}, grants: [], unavailable: true } };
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
    const record = this.data;
    const terrain = (record.terrain ??= { grants: [], cells: {} });
    this.terrain = new TerrainJournal(
      bot,
      store,
      terrain,
      (submit) => {
        if (this.data !== record || !this.file) throw new Error("World changed before writing.");
        // The staged cells and the first submission share a single commit.
        // Further cells of that attempt still need their own durable reservation.
        const revision = this.reservationRevision;
        submit();
        if (revision === this.reservationRevision) this.saveReservation(record);
      },
      () => {
        if (this.data === record) this.scheduleCommit();
      },
    );
    bindTerrain(bot, {
      journal: this.terrain,
      current: this.currentTask,
      planned: (pos) => {
        const plan = plans.getActive();
        return (
          !!plan &&
          plan.voxels.some(
            (v) =>
              pos.x === plan.origin.x + v.dx &&
              pos.y === plan.origin.y + v.dy &&
              pos.z === plan.origin.z + v.dz,
          )
        );
      },
    });
    if (terrain.unavailable) this.scheduleCommit();
    this.reconcilePending();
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
    // One writer. A queued snapshot must never overtake a newer reservation.
    this.commitTimer = setTimeout(() => this.flushSync(), COMMIT_DEBOUNCE_MS);
    this.commitTimer.unref?.();
  }

  private archive(effect: Effect): void {
    this.data.pending = this.data.pending.filter((entry) => entry !== effect);
    this.data.recent.push(effect);
    if (this.data.recent.length > MAX_RECENT_ENTRIES) this.data.recent.shift();
    this.scheduleCommit();
  }

  /** Late evidence may satisfy a goal. It cannot prove authorship. */
  private goalObserved(effect: Effect): boolean {
    const { action, mode, target, expected_block, pos, count, properties, sign_text } = effect.operation;
    if (action === "recover_corpse") {
      const death = this.data.death;
      return !!death?.recovered && !!effect.resources?.includes("death:" + death.at);
    }
    if (!this.bot || !effect.beforeBlock || !pos || (count ?? 1) !== 1 || properties || sign_text)
      return false;
    if (this.terrain?.conflicts(floorPos(pos))) return false;
    const current = this.bot.blockAt(floorPos(pos));
    if (
      !current ||
      (current.name === effect.beforeBlock.name && current.stateId === effect.beforeBlock.stateId)
    )
      return false;
    if (action === "place") return current.name === (expected_block ?? target);
    return (
      action === "mine" &&
      (!mode || mode === "clear" || mode === "harvest") &&
      !effect.operation.replant &&
      current.boundingBox === "empty" &&
      ["air", "cave_air", "void_air"].includes(current.name)
    );
  }

  reconcilePending(nowMs = Date.now()): void {
    for (const entry of this.data.pending) {
      if (entry.inFlight) continue;
      if (this.goalObserved(entry)) {
        entry.status = "reconciled";
        entry.outcome =
          entry.operation.action === "recover_corpse"
            ? "Loadout now accounted for. Source unknown."
            : "Goal now visible. Source of change and drops unknown.";
        this.archive(entry);
      } else if (entry.status !== "needs_review" && nowMs - entry.at >= RECONCILE_WINDOW_MS) {
        entry.status = "needs_review";
        this.scheduleCommit();
      }
    }
  }

  /** Read the same attempts that prevent duplicate writes. Late evidence belongs
   * to the original attempt, even after the controller has resumed travelling. */
  recentHandoffs(nowMs = Date.now()): HandoffEvidence[] {
    const handoffs: HandoffEvidence[] = [];
    for (const entry of [...this.data.recent, ...this.data.pending]) {
      const { action, player } = entry.operation;
      if (!player || (action !== "give" && action !== "aid_heal")) continue;
      if (entry.at > nowMs || nowMs - entry.at > 30_000) continue;
      handoffs.push({
        attempt_id: entry.attempt_id,
        at_ms: entry.at,
        activity_at_submission: entry.activity_at_submission,
        action,
        player,
        effect: entry.effect ?? "unknown",
        detail: entry.outcome,
        ...(entry.status === "reviewed" && { reviewed: true as const }),
      });
    }
    return handoffs.sort((a, b) => a.at_ms - b.at_ms).slice(-3);
  }

  pendingEffects() {
    return this.data.pending.map((entry) => ({
      optionId: entry.optionId ?? entry.key,
      detail: entry.outcome || `${entry.operation.action} in progress (${entry.attempt_id}).`,
      submittedAtMs: entry.at,
      attemptId: entry.attempt_id,
    }));
  }

  takeReviewNotice(blockedAttempts: ReadonlySet<string>, nowMs = Date.now()) {
    const due = this.data.pending.filter(
      (entry) =>
        !entry.inFlight &&
        !entry.reported &&
        (blockedAttempts.has(entry.attempt_id) || nowMs - entry.at >= RECONCILE_WINDOW_MS),
    );
    if (!due.length) return;
    for (const entry of due) entry.reported = true;
    this.scheduleCommit();
    const first = due[0]!;
    const outcome = first.outcome ?? "Awaiting evidence.";
    return `${due.length} unresolved at that time. ${first.operation.action} (${first.attempt_id}). ` +
      `Check this ID in server_status.project.pending. If still listed, verify the affected target before retrying. ${outcome}`;
  }

  summary(terrainOffset = 0) {
    this.reconcilePending();
    return {
      ...this.data,
      terrain: this.terrain?.summary(this.currentTask(), terrainOffset),
      pending: this.data.pending.map(({ inFlight: _omit, ...rest }) => rest),
      recent: this.data.recent.slice(-4).map(({ inFlight: _omit, ...rest }) => rest),
    };
  }

  update(note: string, reviewed?: string): void {
    this.reconcilePending();
    if (!note.trim() || note.length > 4096) {
      throw new Error("Give a short record of the agreement, evidence and remaining work.");
    }
    if (reviewed) {
      const match = this.data.pending.find(
        (effect) => effect.key === reviewed || effect.attempt_id === reviewed,
      );
      if (!match && this.terrain?.review(reviewed)) {
        this.data.note = note;
        this.scheduleCommit();
        return;
      }
      if (!match || match.inFlight) {
        throw new Error("That operation is no longer pending.");
      }
      this.data.pending = this.data.pending.filter((effect) => effect !== match);
      this.data.recent = this.data.recent.filter((effect) => effect !== match);
      this.terrain?.review(match.attempt_id);
      match.inFlight = false;
      match.status = "reviewed";
      this.data.recent = [...this.data.recent.slice(-(MAX_RECENT_ENTRIES - 1)), match];
    }
    this.data.note = note;
    this.scheduleCommit();
  }

  conflict(
    operation: AtomicActionParams,
    bot = this.bot,
    ownAttempt?: string,
  ): { reason: string; attemptId?: string } | undefined {
    if (!writesResources(operation)) return;
    const terrainAttempt = operation.pos && this.terrain?.conflicts(floorPos(operation.pos));
    if (terrainAttempt && terrainAttempt !== ownAttempt)
      return {
        attemptId: terrainAttempt,
        reason: "Terrain change " + terrainAttempt + " is unresolved. Inspect server_status.",
      };
    const pending = this.data.pending;
    if (!pending.length) return;
    const resources = affectedResources(operation, bot, this.data.death?.at);
    const entry = pending.find((candidate) =>
      (candidate.resources ?? affectedResources(candidate.operation, bot)).some((key) =>
        resources.includes(key),
      ),
    );
    if (entry) {
      const id = entry.attempt_id;
      return {
        attemptId: id,
        reason:
          `Action '${entry.key}' (attempt ${id}) remains uncertain or in progress. Check the affected target and server_status.` +
          (entry.inFlight
            ? ""
            : ` After verifying the effect, record it with update_project(note=..., reviewed="${id}").`),
      };
    }
    if (pending.length >= MAX_PENDING_ENTRIES)
      return {
        reason:
          "Unresolved action records are full. Inspect server_status and review an earlier result first.",
      };
  }

  duplicateReason(operation: AtomicActionParams) {
    this.reconcilePending();
    return this.conflict(operation)?.reason;
  }

  private saveReservation(record: RecordData) {
    if (this.data !== record || !this.file) throw new Error("World changed before writing.");
    try {
      saveSync(this.file, record);
      this.reservationRevision++;
    } catch {
      throw new Error("Cannot save the action record. Check project storage before making changes.");
    }
  }

  /** Recheck at the first side effect, since an earlier attempt can settle while queued. */
  submit(
    bot: Bot,
    operation: AtomicActionParams,
    optionId?: string,
    attemptId = randomUUID().slice(0, 12),
  ) {
    this.reconcilePending();
    const conflict = this.conflict(operation, bot, attemptId);
    if (conflict) throw new Error(conflict.reason);
    const resources = affectedResources(operation, bot, this.data.death?.at);
    const { action, pos } = operation;
    const beforeBlock =
      pos && (action === "mine" || action === "place") ? bot.blockAt(floorPos(pos)) : null;
    const agreement = this.currentTask();
    const effect: Effect = {
      ...(agreement?.activity && { activity_at_submission: agreement.activity }),
      resources,
      beforeBlock: beforeBlock ? { name: beforeBlock.name, stateId: beforeBlock.stateId } : undefined,
      attempt_id: attemptId,
      key: resources.join("|"),
      optionId,
      at: Date.now(),
      inFlight: true,
      status: "in_flight",
      operation: { ...operation, pages: undefined, sign_text: undefined },
      before: inventory(bot),
    };
    const record = this.data;
    record.pending.push(effect);
    if (this.file && writesResources(operation)) {
      try {
        this.saveReservation(record);
      } catch (error) {
        record.pending.pop();
        throw error;
      }
    }
    this.scheduleCommit();

    const settle: SettleAttempt = (confirmed, summary, result, data) => {
      if (record !== this.data) return;
      const late = !effect.inFlight;
      if (
        late &&
        !(
          hasMatchedReceipt(result, data) &&
          effect.effect === "unknown" &&
          record.pending.includes(effect)
        )
      )
        return;
      result ??= confirmed ? "confirmed" : "unknown";
      effect.effect = result;
      effect.inFlight = false;
      if (!late) effect.after = inventory(bot);
      effect.outcome = summary.slice(0, 340);
      const moved = data?.transferred ?? data?.withdrawn;
      if (operation.action === "chest" && moved && typeof moved === "object")
        effect.transferred = Object.fromEntries(
          Object.entries(moved).filter(([, n]) => Number.isSafeInteger(n) && n > 0),
        );
      if (
        !late &&
        agreement &&
        agreement === this.currentTask() &&
        result !== "no_effect" &&
        result !== "not_submitted"
      )
        this.onTransfer?.(agreement, operation, effect.transferred ?? {}, resources);
      // A completed physical effect may leave part of the task unfinished.
      // Archive the receipt without promoting the task to success.
      const settledPartial =
        result === "partial" &&
        !data?.unconfirmed &&
        (data?.receipt_confirmed === true ||
          (effect.transferred && Object.keys(effect.transferred).length > 0));
      if (
        confirmed ||
        settledPartial ||
        result === "no_effect" ||
        result === "not_submitted" ||
        !writesResources(operation)
      ) {
        effect.status = "reconciled";
        this.archive(effect);
      } else {
        effect.status = "unconfirmed";
        effect.at = Date.now();
      }
      this.scheduleCommit();
    };
    settle.attemptId = effect.attempt_id;
    return settle;
  }
}
