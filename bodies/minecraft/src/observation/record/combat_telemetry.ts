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
  projectilePositionAtMs?: number;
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
  targetPosition?: Vec3;
  deathAtMs?: number;
  targetRef: string;
  target: string;
  via: "direct" | "indirect" | "unknown";
  atMs: number;
}

type RecordedHit = DamageDealt & { sequence: number };

export type ContactReview = Pick<CombatTelemetryRecord, "contactsDuring" | "lastContactAt">;

interface CombatReport {
  entity_id: number;
  target_ref: string;
  target: string;
  hits_by_you: number;
  direct_hits: number;
  indirect_hits: number;
  unknown_hits: number;
  count_scope: string;
  first_hit_at_ms: number;
  last_hit_at_ms: number;
  death_observed_at_ms?: number;
}

interface ShieldSignal {
  readonly atMs: number;
  readonly via: "status" | "sound";
}

interface MeleeInterruption {
  target_ref: string | null;
  weapon: string | null;
  held_item: string | null;
  at_ms: number;
}

const INJURY_WINDOW_MS = 10_000;
const COMBAT_HISTORY_MS = 30_000;
const MAX_PLAYER_INJURIES = 12;
const MAX_SHIELD_SIGNALS = 12;
const MAX_ATTRIBUTED_HITS = 128;
const MAX_REPORTED_TARGETS = 12;
const HIT_SCOPE = `last ${MAX_ATTRIBUTED_HITS} hits attributed to you across targets within ${COMBAT_HISTORY_MS / 1000}s`;
const EXCHANGE_WINDOW_MS = 5_000;
const SLOT_CLEAR_BURST_MS = 250;

function describeDamage({ sourceRef, causeName, causeEntityId, directEntityId, atMs }: SelfDamageRecord) {
  return {
    source_ref: sourceRef ?? null,
    source: causeName,
    via: causeEntityId === null || directEntityId === null
      ? "unknown"
      : causeEntityId === directEntityId ? "direct" : "indirect",
    at_ms: atMs,
  };
}

export class CombatTelemetryRecord {
  private alive?: LoadoutSnapshot;
  private clearing?: { before: LoadoutSnapshot; atMs: number };
  private fatal?: LoadoutSnapshot;
  pendingDeathCause?: string;
  readonly recentSelfDamages: SelfDamageRecord[] = [];
  private dead = new WeakMap<object, string | null>();
  private readonly damageDealt: RecordedHit[] = [];
  private recordedHits = 0;
  private interruptedHand?: MeleeInterruption;
  lastSwingAt = 0;
  private readonly shieldSignals: ShieldSignal[] = [];

  recordShieldSignal(via: ShieldSignal["via"], atMs = Date.now()) {
    this.shieldSignals.push({ via, atMs });
    if (this.shieldSignals.length > MAX_SHIELD_SIGNALS) this.shieldSignals.shift();
  }

  get lastShieldSignal() {
    return this.shieldSignals.at(-1);
  }

  recordMeleeInterruption(event: MeleeInterruption) {
    this.interruptedHand = { ...event };
  }

  recentMeleeInterruption(nowMs: number) {
    const event = this.interruptedHand;
    return event && nowMs - event.at_ms <= COMBAT_HISTORY_MS ? { ...event } : undefined;
  }

  // An observation and the next packet can share a clock tick.
  get hitSequence() {
    return this.recordedHits;
  }

  recordDamageDealt(event: DamageDealt) {
    this.damageDealt.push({ ...event, sequence: ++this.recordedHits });
    if (this.damageDealt.length > MAX_ATTRIBUTED_HITS) this.damageDealt.shift();
  }

  recordDeath(entity: object, ref: string | null, atMs: number) {
    this.dead.set(entity, ref);
    if (!ref) return;
    for (const event of this.damageDealt) {
      if (event.targetRef === ref && event.atMs <= atMs) event.deathAtMs ??= atMs;
    }
  }

  observedDeath(entity: object, ref: string | null) {
    return this.dead.get(entity) === ref;
  }

  /** Clear live state on either end of an ID's lifetime, keeping receipts
   * for the original instance available to pending work. */
  clearEntityState(id: number) {
    this.provokedNeutrals.delete(id);
    this.entityCombatMeta.delete(id);
  }

  /** A late request by ID may refer to an earlier exchange. Check all
   * retained hits before limiting the list of reports shown to the player. */
  uniqueTargetRef(id: number, nowMs: number) {
    let ref: string | null = null;
    for (const hit of this.damageDealt) {
      if (hit.targetId !== id || hit.atMs > nowMs || nowMs - hit.atMs > COMBAT_HISTORY_MS) continue;
      if (ref && ref !== hit.targetRef) return null;
      ref = hit.targetRef;
    }
    return ref;
  }

  lastContactAt(partner?: string) {
    const nearby = partner ? this.companionAttacks.get(partner.toLowerCase()) : undefined;
    return Math.max(
      this.damageDealt.at(-1)?.atMs ?? 0,
      this.recentSelfDamages.at(-1)?.atMs ?? 0,
      this.lastShieldSignal?.atMs ?? 0,
      nearby?.at(-1)?.atMs ?? 0,
    );
  }

  /** A review excludes its baseline and includes the final sample. */
  contactsDuring(startMs: number, endMs: number, partner?: { name: string; ref: string }) {
    const during = (event: { atMs: number }) => event.atMs > startMs && event.atMs <= endMs;
    const mayBeTrimmed = (events: { atMs: number }[], limit: number) =>
      events.length === limit && events[0]!.atMs > startMs;
    const reports = this.targetReports(startMs + 1, endMs, MAX_ATTRIBUTED_HITS, "observed interval");
    const damage = this.recentSelfDamages.filter(during);
    const attacks = partner ? this.companionAttacks.get(partner.name.toLowerCase()) ?? [] : [];
    const partnerDamage = attacks.filter(hit => during(hit) && hit.victimRef === partner?.ref);
    const partnerHistoryLimited = Boolean(partner) && (
      endMs - startMs > COMBAT_HISTORY_MS || mayBeTrimmed(attacks, MAX_PLAYER_INJURIES) ||
      attacks.some(hit => during(hit) && hit.victimRef !== partner?.ref)
    );
    return {
      targets: reports.length,
      deaths: reports.filter(report => report.death_observed_at_ms !== undefined).length,
      injuries: damage.length,
      lastInjury: damage.at(-1),
      lastShield: this.shieldSignals.filter(during).at(-1),
      reports,
      partnerDamage,
      limited: mayBeTrimmed(this.damageDealt, MAX_ATTRIBUTED_HITS) ||
        mayBeTrimmed(this.recentSelfDamages, MAX_PLAYER_INJURIES) ||
        partnerHistoryLimited,
    };
  }

  /** Review the most recent target instances without letting one long fight
   * evict every other target. Death and source attribution are separate facts. */
  recentCombat(nowMs: number) {
    return this.targetReports(nowMs - COMBAT_HISTORY_MS, nowMs, MAX_REPORTED_TARGETS, HIT_SCOPE);
  }

  private targetReports(firstMs: number, nowMs: number, limit: number, scope: string) {
    const reports = new Map<string, CombatReport>();
    for (let i = this.damageDealt.length - 1; i >= 0; i--) {
      const hit = this.damageDealt[i]!;
      if (hit.atMs > nowMs || hit.atMs < firstMs) continue;
      let report = reports.get(hit.targetRef);
      if (!report) {
        if (reports.size >= limit) continue;
        report = {
          entity_id: hit.targetId,
          target_ref: hit.targetRef,
          target: hit.target,
          hits_by_you: 0,
          direct_hits: 0,
          indirect_hits: 0,
          unknown_hits: 0,
          count_scope: scope,
          first_hit_at_ms: hit.atMs,
          last_hit_at_ms: hit.atMs,
        };
        reports.set(hit.targetRef, report);
      }
      report.hits_by_you++;
      report[`${hit.via}_hits`]++;
      report.first_hit_at_ms = hit.atMs;
      if (hit.deathAtMs !== undefined && hit.deathAtMs <= nowMs)
        report.death_observed_at_ms = hit.deathAtMs;
    }
    return Array.from(reports.values()).reverse();
  }

  lastDirectHit(targetRef: string | null | undefined, since = 0): Readonly<RecordedHit> | undefined {
    for (let i = this.damageDealt.length - 1; i >= 0; i--) {
      const hit = this.damageDealt[i]!;
      if (hit.targetRef === targetRef && hit.via === "direct" && hit.atMs >= since) return hit;
    }
  }

  hasNewDirectHit(targetRef: string | null | undefined, observedHitSequence: number) {
    return this.hitSequence > observedHitSequence &&
      (this.lastDirectHit(targetRef)?.sequence ?? 0) > observedHitSequence;
  }

  recentDirectHitPosition(targetRef: string | null | undefined, nowMs: number) {
    const hit = this.lastDirectHit(targetRef, nowMs - EXCHANGE_WINDOW_MS);
    if (hit && hit.atMs <= nowMs && nowMs - hit.atMs < EXCHANGE_WINDOW_MS) return hit.targetPosition;
  }

  recentDamageDealt(nowMs: number) {
    return this.damageDealt
      .slice(-4)
      .filter((event) => event.atMs <= nowMs && nowMs - event.atMs < EXCHANGE_WINDOW_MS)
      .map(({ targetRef, target, via, atMs }) => ({ target_ref: targetRef, target, via, at_ms: atMs }));
  }

  /** Personal review is bounded like player damage. Shield feedback identifies
   * this avatar, but it cannot identify a shooter or beneficiary. */
  recentDefense(nowMs: number) {
    const recent = (at: number) => at <= nowMs && nowMs - at <= COMBAT_HISTORY_MS;
    const hits = this.recentSelfDamages.filter(hit => recent(hit.atMs));
    const signals = this.shieldSignals.filter(signal => recent(signal.atMs));
    const last = signals.at(-1);
    if (!hits.length && !last) return;
    return {
      window_ms: COMBAT_HISTORY_MS,
      damage_event_limit: MAX_PLAYER_INJURIES,
      damage_events: hits.length,
      ...(hits.length && {
        damage: hits.map(describeDamage),
        first_damage_at_ms: hits[0]!.atMs,
        last_damage_at_ms: hits[hits.length - 1]!.atMs,
      }),
      // One contact can arrive as both status and sound. Keep observations, never count arrows.
      ...(last && {
        last_shield_block_at_ms: last.atMs,
        shield_signal_limit: MAX_SHIELD_SIGNALS,
        shield_signals: signals.map(({ atMs, via }) => ({ at_ms: atMs, via })),
      }),
    };
  }

  recentDamageTaken(nowMs: number) {
    return this.recentSelfDamages
      .slice(-4)
      .filter((hit) => hit.atMs <= nowMs && nowMs - hit.atMs < EXCHANGE_WINDOW_MS)
      .map(describeDamage);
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
    while (this.recentSelfDamages.length > MAX_PLAYER_INJURIES) this.recentSelfDamages.shift();
  }

  recordCompanionAttack(entry: CompanionAttackRecord): void {
    const key = entry.playerUsername.toLowerCase();
    const hits = this.companionAttacks.get(key) ?? [];
    if (hits.at(-1)?.victimRef !== entry.victimRef) hits.length = 0;
    hits.push(entry);
    if (hits.length > MAX_PLAYER_INJURIES) hits.shift();
    this.companionAttacks.set(key, hits);
  }

  recentInjury(player: string, nowMs = Date.now()) {
    const injury = this.companionAttacks.get(player.toLowerCase())?.at(-1);
    if (injury && injury.atMs <= nowMs && nowMs - injury.atMs <= INJURY_WINDOW_MS) return injury;
  }

  recentInjuries(player: string, nowMs: number) {
    const hits = this.companionAttacks.get(player.toLowerCase()) ?? [];
    return hits.filter((hit) => hit.atMs <= nowMs && nowMs - hit.atMs <= INJURY_WINDOW_MS)
      .map(hit => ({ source_ref: hit.attackerRef ?? null, at_ms: hit.atMs }));
  }

  /** Longer-lived evidence for review does not confer permission to act. */
  recentPlayerDamage(nowMs: number) {
    return [...this.companionAttacks.values()]
      .flat()
      .filter((hit) => hit.atMs <= nowMs && nowMs - hit.atMs <= COMBAT_HISTORY_MS)
      .sort((a, b) => a.atMs - b.atMs)
      .slice(-MAX_PLAYER_INJURIES)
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
    this.dead = new WeakMap();
    this.lastSwingAt = 0;
    this.shieldSignals.length = 0;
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
