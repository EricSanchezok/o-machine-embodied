/**
 * Observation Record (`observation/record/combat_telemetry.ts`) — Cohesive sub-record owning
 * real-time Java 1.21.4 combat telemetry: damage attribution, companion peel tracking, provoked
 * neutral mobs, item cooldowns (shield / ender pearl), entity combat metadata, and the loadout
 * at the boundary of a life.
 */

import type { Vec3 } from "vec3";

export interface ArmorSlotSnapshot {
  name: string;
  enchants?: Array<{ name: string; level: number }>;
  durability_pct?: number | null;
}

export interface OffhandSlotSnapshot {
  name: string;
  count: number;
  enchants?: Array<{ name: string; level: number }>;
  durability_pct?: number | null;
}

export interface SelfDamageRecord {
  atMs: number;
  causeEntityId: number | null;
  sourceRef?: string | null;
  causeName: string | null;
  directEntityId: number | null;
  sourcePos: Vec3 | null;
}

export interface CompanionAttackRecord {
  aidSubmitted?: boolean;
  victimRef?: string | null;
  attackerRef?: string | null;
  sourcePos?: Vec3 | null;
  playerUsername: string;
  attackerEntityId: number | null;
  attackerName: string | null;
  atMs: number;
  playerPos: Vec3 | null;
}

export interface EntityCombatMeta {
  creeperSwellDir?: number;
  creeperSwellSinceMs?: number | null;
  creeperCoolUntilMs?: number | null;
  creeperIgnited?: boolean;
  creeperPowered?: boolean;
  handActive?: boolean;
  handActiveSinceMs?: number | null;
  mobAggressive?: boolean;
  pillagerCharging?: boolean;
  ghastCharging?: boolean;
  endermanAggro?: boolean;
  wardenAnger?: number;
  arrowInGround?: boolean;
  updatedAtMs: number;
}

export function hasActiveFuse(meta?: Partial<EntityCombatMeta>) {
  return (meta?.creeperSwellDir ?? 0) > 0 || meta?.creeperIgnited === true;
}

export interface LoadoutSnapshot {
  total: number;
  inventory: Record<string, number>;
  armor: Record<string, ArmorSlotSnapshot>;
  offhand: OffhandSlotSnapshot | null | undefined;
}

interface DamageDealt {
  targetId: number;
  deathAtMs?: number;
  targetRef: string;
  target: string;
  via: "direct" | "indirect" | "unknown";
  atMs: number;
}

const INJURY_WINDOW_MS = 10_000;
const COMBAT_HISTORY_MS = 30_000;
const MAX_RECORDED_HITS = 12;
const HIT_SCOPE = `last ${MAX_RECORDED_HITS} hits across targets within ${COMBAT_HISTORY_MS / 1000}s`;
const EXCHANGE_WINDOW_MS = 5_000;
const SLOT_CLEAR_BURST_MS = 250;

export class CombatTelemetryRecord {
  private alive?: LoadoutSnapshot;
  private clearing?: { before: LoadoutSnapshot; atMs: number };
  private fatal?: LoadoutSnapshot;
  pendingDeathCause?: string;
  readonly recentSelfDamages: SelfDamageRecord[] = [];
  private dead = new WeakSet<object>();
  private readonly damageDealt: DamageDealt[] = [];
  private interruptedHand?: { weapon: string | null; held_item: string | null; at_ms: number };
  lastSwingAt = 0;
  lastShieldBlockAt = 0;

  recordMeleeInterruption(weapon: string | null, held: string | null, atMs: number) {
    this.interruptedHand = { weapon, held_item: held, at_ms: atMs };
  }

  recentMeleeInterruption(nowMs: number) {
    const event = this.interruptedHand;
    return event && nowMs - event.at_ms <= COMBAT_HISTORY_MS ? { ...event } : undefined;
  }

  recordDamageDealt(event: DamageDealt) {
    this.damageDealt.push(event);
    if (this.damageDealt.length > MAX_RECORDED_HITS) this.damageDealt.shift();
  }

  recordDeath(entity: object, ref: string | null, atMs: number) {
    this.dead.add(entity);
    if (!ref) return;
    for (const event of this.damageDealt) {
      if (event.targetRef === ref && event.atMs <= atMs) event.deathAtMs ??= atMs;
    }
  }

  observedDeath(entity: object) {
    return this.dead.has(entity);
  }

  /** A slower decision may arrive after the body has already fought. Keep the
   * server's damage attribution separate from a later death or loss of sight. */
  recentCombat(nowMs: number) {
    const reports = new Map<
      string,
      {
        entity_id: number;
        target_ref: string;
        target: string;
        hits_by_you: number;
        count_scope: string;
        first_hit_at_ms: number;
        last_hit_at_ms: number;
        death_observed_at_ms?: number;
      }
    >();
    for (const hit of this.damageDealt) {
      if (nowMs - hit.atMs > COMBAT_HISTORY_MS) continue;
      const report = reports.get(hit.targetRef);
      reports.set(hit.targetRef, {
        entity_id: hit.targetId,
        target_ref: hit.targetRef,
        target: hit.target,
        hits_by_you: (report?.hits_by_you ?? 0) + 1,
        count_scope: HIT_SCOPE,
        first_hit_at_ms: report?.first_hit_at_ms ?? hit.atMs,
        last_hit_at_ms: hit.atMs,
        ...(hit.deathAtMs !== undefined && { death_observed_at_ms: hit.deathAtMs }),
      });
    }
    return Array.from(reports.values());
  }

  observedContact(targetRef: string | null | undefined, since: number) {
    return this.damageDealt.some(
      (event) => event.targetRef === targetRef && event.via === "direct" && event.atMs >= since,
    );
  }

  recentDamageDealt(nowMs: number) {
    return this.damageDealt
      .slice(-4)
      .filter((event) => nowMs - event.atMs < EXCHANGE_WINDOW_MS)
      .map(({ targetRef, target, via, atMs }) => ({ target_ref: targetRef, target, via, at_ms: atMs }));
  }

  recentDamageTaken(nowMs: number) {
    return this.recentSelfDamages
      .slice(-4)
      .filter((hit) => nowMs - hit.atMs < EXCHANGE_WINDOW_MS)
      .map(({ sourceRef, causeName, causeEntityId, directEntityId, atMs }) => ({
        source_ref: sourceRef ?? null,
        source: causeName,
        via: causeEntityId === null || directEntityId === null
          ? "unknown"
          : causeEntityId === directEntityId ? "direct" : "indirect",
        at_ms: atMs,
      }));
  }

  private readonly companionAttacks = new Map<string, CompanionAttackRecord[]>();
  readonly provokedNeutrals = new Map<number, number>();
  readonly itemCooldowns = new Map<string, number>();
  readonly entityCombatMeta = new Map<number, EntityCombatMeta>();

  // A self death notification precedes equipment removal on servers that
  // clear the player one slot at a time. Duplicate signals share one boundary.
  recordFatalLoadout(read: () => LoadoutSnapshot) {
    this.fatal ??= read();
  }

  recordAliveLoadout(read: () => LoadoutSnapshot, source: "health" | "slot", nowMs = Date.now()) {
    if (source === "health") {
      this.fatal = undefined;
      this.pendingDeathCause = undefined;
    }
    if (this.fatal) return;
    const current = read();
    // Health-only protocols sometimes clear every slot before reporting zero.
    // Retain the start of that burst, never a historical maximum across transfers.
    if (source === "health" || !this.alive || current.total >= this.alive.total) {
      this.clearing = undefined;
    } else if (!this.clearing || nowMs - this.clearing.atMs > SLOT_CLEAR_BURST_MS) {
      this.clearing = { before: this.alive, atMs: nowMs };
    }
    this.alive = current;
  }

  deathLoadout(read: () => LoadoutSnapshot, nowMs = Date.now()) {
    if (this.fatal) return this.fatal;
    const live = read();
    if (
      this.clearing &&
      nowMs - this.clearing.atMs <= SLOT_CLEAR_BURST_MS &&
      live.total < this.clearing.before.total
    )
      return this.clearing.before;
    return live;
  }

  recordSelfDamage(entry: SelfDamageRecord): void {
    this.recentSelfDamages.push(entry);
    while (this.recentSelfDamages.length > 8) this.recentSelfDamages.shift();
  }

  recordCompanionAttack(entry: CompanionAttackRecord): void {
    const key = entry.playerUsername.toLowerCase();
    const hits = this.companionAttacks.get(key) ?? [];
    if (hits.at(-1)?.victimRef !== entry.victimRef) hits.length = 0;
    hits.push(entry);
    if (hits.length > MAX_RECORDED_HITS) hits.shift();
    this.companionAttacks.set(key, hits);
  }

  recentInjury(player: string, nowMs = Date.now()) {
    const injury = this.companionAttacks.get(player.toLowerCase())?.at(-1);
    if (injury && nowMs - injury.atMs <= INJURY_WINDOW_MS) return injury;
  }

  observedHits(player: string, nowMs: number) {
    const hits = this.companionAttacks.get(player.toLowerCase()) ?? [];
    return hits.filter((hit) => nowMs - hit.atMs <= INJURY_WINDOW_MS).length;
  }

  /** Longer-lived evidence for review does not confer permission to act. */
  recentPlayerDamage(nowMs: number) {
    return [...this.companionAttacks.values()]
      .flat()
      .filter((hit) => nowMs - hit.atMs <= COMBAT_HISTORY_MS)
      .sort((a, b) => a.atMs - b.atMs)
      .slice(-MAX_RECORDED_HITS)
      .map((hit) => ({
        player: hit.playerUsername,
        player_ref: hit.victimRef ?? null,
        source: hit.attackerName,
        source_ref: hit.attackerRef ?? null,
        at_ms: hit.atMs,
      }));
  }

  markProvokedNeutral(entityId: number, ttlMs = 35_000, nowMs = Date.now()): void {
    this.provokedNeutrals.set(entityId, nowMs + ttlMs);
  }

  isNeutralProvoked(entityId: number, nowMs = Date.now()): boolean {
    const until = this.provokedNeutrals.get(entityId);
    if (until === undefined) return false;
    if (nowMs > until) {
      this.provokedNeutrals.delete(entityId);
      return false;
    }
    return true;
  }

  setItemCooldown(cooldownGroup: string, cooldownTicks: number, nowMs = Date.now()): void {
    const normalized = cooldownGroup.trim().toLowerCase().replace(/^minecraft:/, "");
    if (!normalized) return;
    if (cooldownTicks <= 0) {
      this.itemCooldowns.delete(normalized);
      return;
    }
    this.itemCooldowns.set(normalized, nowMs + cooldownTicks * 50);
  }

  getItemCooldownRemainingMs(cooldownGroup: string, nowMs = Date.now()): number {
    const normalized = cooldownGroup.trim().toLowerCase().replace(/^minecraft:/, "");
    const until = this.itemCooldowns.get(normalized);
    if (until === undefined) return 0;
    const remaining = until - nowMs;
    if (remaining <= 0) {
      this.itemCooldowns.delete(normalized);
      return 0;
    }
    return remaining;
  }

  updateEntityCombatMeta(
    entityId: number,
    patch: Partial<EntityCombatMeta>,
    nowMs = Date.now(),
  ): EntityCombatMeta {
    const current = this.entityCombatMeta.get(entityId) ?? { updatedAtMs: nowMs };
    const next: EntityCombatMeta = { ...current, ...patch, updatedAtMs: nowMs };
    // A reversing fuse unwinds by a tick per tick. A forced ignition can
    // keep burning even while the AI reports a negative swell direction.
    if (hasActiveFuse(next) !== hasActiveFuse(current)) {
      if (hasActiveFuse(next)) {
        const remaining = Math.max(0, (current.creeperCoolUntilMs ?? nowMs) - nowMs);
        next.creeperSwellSinceMs = nowMs - remaining;
        next.creeperCoolUntilMs = null;
      } else {
        next.creeperCoolUntilMs = nowMs + (nowMs - (current.creeperSwellSinceMs ?? nowMs));
        next.creeperSwellSinceMs = null;
      }
    }
    this.entityCombatMeta.set(entityId, next);
    if (this.entityCombatMeta.size > 256) {
      for (const [id, meta] of this.entityCombatMeta) {
        if (nowMs - meta.updatedAtMs > 60_000) this.entityCombatMeta.delete(id);
      }
    }
    return next;
  }

  getEntityCombatMeta(entityId: number): EntityCombatMeta | undefined {
    return this.entityCombatMeta.get(entityId);
  }

  getActiveCompanionAttacks(nowMs = Date.now()): CompanionAttackRecord[] {
    const active: CompanionAttackRecord[] = [];
    for (const [key, hits] of this.companionAttacks) {
      const latest = hits.at(-1);
      if (!latest || nowMs - latest.atMs > COMBAT_HISTORY_MS) this.companionAttacks.delete(key);
      else if (nowMs - latest.atMs <= INJURY_WINDOW_MS) active.push(latest);
    }
    return active;
  }

  resetForBody(): void {
    this.alive = undefined;
    this.clearing = undefined;
    this.fatal = undefined;
    this.pendingDeathCause = undefined;
    this.itemCooldowns.clear();
    this.damageDealt.length = 0;
    this.interruptedHand = undefined;
    this.dead = new WeakSet();
    this.lastSwingAt = 0;
    this.lastShieldBlockAt = 0;
    this.recentSelfDamages.length = 0;
    this.companionAttacks.clear();
  }

  resetForWorld(): void {
    this.provokedNeutrals.clear();
    this.entityCombatMeta.clear();
  }

  clearConnection(): void {
    this.resetForBody();
    this.resetForWorld();
  }
}
