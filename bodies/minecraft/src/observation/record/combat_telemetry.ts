/**
 * Observation Record (`observation/record/combat_telemetry.ts`) — Cohesive sub-record owning
 * real-time Java 1.21.4 combat telemetry: damage attribution, companion peel tracking, provoked
 * neutral mobs, item cooldowns (shield / ender pearl), entity combat metadata, and recent alive
 * loadout snapshots for pre-death inventory stripping resilience.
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

export interface AliveLoadoutSnapshot {
  atMs: number;
  total: number;
  inventory: Record<string, number>;
  armor: Record<string, ArmorSlotSnapshot>;
  offhand: OffhandSlotSnapshot | null | undefined;
}

export class CombatTelemetryRecord {
  /** Short 3.5s ring of alive loadout snapshots so pre-death slot stripping never wipes death records. */
  readonly recentAliveLoadouts: AliveLoadoutSnapshot[] = [];
  readonly recentSelfDamages: SelfDamageRecord[] = [];
  readonly companionAttacks = new Map<string, CompanionAttackRecord>();
  readonly provokedNeutrals = new Map<number, number>();
  readonly itemCooldowns = new Map<string, number>();
  readonly entityCombatMeta = new Map<number, EntityCombatMeta>();

  recordAliveLoadout(snapshot: AliveLoadoutSnapshot): void {
    const nowMs = snapshot.atMs;
    while (
      this.recentAliveLoadouts.length > 0 &&
      nowMs - this.recentAliveLoadouts[0]!.atMs > 3_500
    ) {
      this.recentAliveLoadouts.shift();
    }
    this.recentAliveLoadouts.push(snapshot);
    while (this.recentAliveLoadouts.length > 16) this.recentAliveLoadouts.shift();
  }

  getPeakRecentAliveLoadout(nowMs = Date.now(), windowMs = 2_500): AliveLoadoutSnapshot | null {
    let best: AliveLoadoutSnapshot | null = null;
    for (const snap of this.recentAliveLoadouts) {
      if (nowMs - snap.atMs > windowMs) continue;
      if (
        !best ||
        snap.total > best.total ||
        (snap.total === best.total && snap.atMs > best.atMs)
      ) {
        best = snap;
      }
    }
    return best;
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
    this.itemCooldowns.clear();
  }

  resetForWorld(): void {
    this.recentSelfDamages.length = 0;
    this.companionAttacks.clear();
    this.provokedNeutrals.clear();
    this.entityCombatMeta.clear();
  }

  clearConnection(): void {
    this.resetForBody();
    this.resetForWorld();
    this.recentAliveLoadouts.length = 0;
  }
}
