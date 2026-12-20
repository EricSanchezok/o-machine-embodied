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
  causeName: string | null;
  directEntityId: number | null;
  sourcePos: Vec3 | null;
}

export interface CompanionAttackRecord {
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

export interface LoadoutSnapshot {
  total: number;
  inventory: Record<string, number>;
  armor: Record<string, ArmorSlotSnapshot>;
  offhand: OffhandSlotSnapshot | null | undefined;
}

interface DamageDealt {
  targetRef: string;
  target: string;
  via: "direct" | "indirect" | "unknown";
  atMs: number;
}

const SLOT_CLEAR_BURST_MS = 250;

export class CombatTelemetryRecord {
  private alive?: LoadoutSnapshot;
  private clearing?: { before: LoadoutSnapshot; atMs: number };
  private fatal?: LoadoutSnapshot;
  pendingDeathCause?: string;
  readonly recentSelfDamages: SelfDamageRecord[] = [];
  private readonly damageDealt: DamageDealt[] = [];
  lastSwingAt = 0;
  lastShieldBlockAt = 0;

  recordDamageDealt(event: DamageDealt) {
    this.damageDealt.push(event);
    if (this.damageDealt.length > 12) this.damageDealt.shift();
  }

  observedContact(targetRef: string | null | undefined, since: number) {
    return this.damageDealt.some(
      (event) => event.targetRef === targetRef && event.via === "direct" && event.atMs >= since,
    );
  }

  recentDamageDealt(nowMs: number) {
    return this.damageDealt
      .slice(-4)
      .filter((event) => nowMs - event.atMs < 5_000)
      .map(({ targetRef, target, via, atMs }) => ({ target_ref: targetRef, target, via, at_ms: atMs }));
  }

  readonly companionAttacks = new Map<string, CompanionAttackRecord>();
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
    this.companionAttacks.set(entry.playerUsername.toLowerCase(), entry);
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

  getActiveCompanionAttacks(nowMs = Date.now(), maxAgeMs = 10_000): CompanionAttackRecord[] {
    const active: CompanionAttackRecord[] = [];
    for (const [key, rec] of this.companionAttacks) {
      if (nowMs - rec.atMs > maxAgeMs) {
        this.companionAttacks.delete(key);
      } else {
        active.push(rec);
      }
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
