/**
 * Observation Record (`observation/record/store.ts`) — Unified session store combining all
 * observed records populated by `observation/ingest/*` and read by `observation/read/*`.
 *
 * Responsibility: Own `worldRecord`, `serverRecipes`, `eventLog`, permitted server commands,
 * chunk-bucketed block replacements, bounded map LRU, recent item-collect facts, and latest HUD
 * action bar text, with clean lifecycle reset methods.
 * Non-responsibility: Does NOT attach Mineflayer listeners (`observation/ingest/*`), format
 * projection frames (`projection/*`), or hold policy/action state.
 */

import type { Vec3 } from "vec3";
import { unixNowMs } from "@omachine/body-sdk";

import type { MinecraftRegistry } from "../../knowledge/registry.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ServerItemRegistries } from "../decode/items.js";
import { QueryPages } from "./pages.js";
import { ChangeHistory } from "./changes.js";
import { DialogueTracker } from "./dialogue.js";
import { InventoryRecord } from "./inventory.js";
import { EventLog } from "./event_log.js";
import { DynamicRecipeRegistry } from "./server_recipes.js";
import { WorldRecord } from "./world_record.js";

const MAX_CACHED_MAPS = 32;
const MAX_RECENT_COLLECTS = 64;
const MAX_RECENT_STIMULI = 32;
const STIMULUS_RETENTION_MS = 12_000;

export type SalientStimulusKind =
  | "sound"
  | "explosion"
  | "player_swing"
  | "player_hurt"
  | "self_hurt"
  | "creeper_fuse"
  | "player_speech"
  | "hostile_appeared";

export type SalientUrgency = "ambient" | "social" | "alert";

export interface SalientStimulus {
  id: number;
  kind: SalientStimulusKind;
  urgency: SalientUrgency;
  label: string;
  pos: Vec3 | null;
  entityId?: number;
  entityRef?: string | null;
  speaker?: string;
  atMs: number;
}

export interface ActionBarRecord {
  text: string;
  timestampMs: number;
}

export interface AirReading {
  positionCorrection: number;
  ticks: number;
  observedAtMs: number;
  revision: number;
}

export interface CollectFact {
  collector_id: number;
  collector_name: string | null;
  item_entity_id: number;
  item_name: string | null;
  count: number;
  at_ms: number;
}

export interface LastDeathRecord {
  dimension: string | null;
  pos: Vec3;
  at: number;
  inventory: Record<string, number>;
  /** Full armor + offhand snapshot (with enchantments/durability) for accurate corpse recovery. */
  armor?: Record<
    string,
    { name: string; enchants?: Array<{ name: string; level: number }>; durability_pct?: number | null }
  >;
  offhand?: {
    name: string;
    count: number;
    enchants?: Array<{ name: string; level: number }>;
    durability_pct?: number | null;
  } | null;
  cause?: string | null;
  recovered?: boolean;
  despawnAtMs?: number;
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
  armor: NonNullable<LastDeathRecord["armor"]>;
  offhand: LastDeathRecord["offhand"];
}

export class ObservationStore {
  lastDeath: LastDeathRecord | null = null;
  lastDeathCause: string | null = null;
  /** Short 3s ring of alive loadout snapshots so pre-death slot stripping never wipes death records. */
  readonly recentAliveLoadouts: AliveLoadoutSnapshot[] = [];

  recordAliveLoadout(snapshot: AliveLoadoutSnapshot): void {
    const nowMs = snapshot.atMs;
    while (this.recentAliveLoadouts.length > 0 && nowMs - this.recentAliveLoadouts[0]!.atMs > 3_500) {
      this.recentAliveLoadouts.shift();
    }
    this.recentAliveLoadouts.push(snapshot);
    while (this.recentAliveLoadouts.length > 16) this.recentAliveLoadouts.shift();
  }

  getPeakRecentAliveLoadout(nowMs = Date.now(), windowMs = 2_500): AliveLoadoutSnapshot | null {
    let best: AliveLoadoutSnapshot | null = null;
    for (const snap of this.recentAliveLoadouts) {
      if (nowMs - snap.atMs > windowMs) continue;
      if (!best || snap.total > best.total || (snap.total === best.total && snap.atMs > best.atMs)) {
        best = snap;
      }
    }
    return best;
  }

  /** Pending cross-dimension portal departure recorded immediately before dimension respawn. */
  pendingPortalDeparture: {
    dimension: string;
    pos: Vec3;
    atMs: number;
    arrivedDimension?: string;
  } | null = null;
  /** Disposable temporary blocks placed by Substrate B traversal (`pillarUp`/`bridgeGap`) for clean reclaim. */
  readonly temporaryTraversalCells = new Set<string>();

  air: AirReading | null = null;
  previousAir: AirReading | null = null;
  lastMotion: { y: number; observedAtMs: number; rising: boolean } | null = null;
  viewAnchor: { yaw: number; pitch: number; sinceMs: number } | null = null;
  positionCorrection = 0;
  /** Incremented whenever a chunk loads/unloads or a block updates (invalidates spatial scan caches). */
  blockVersion = 0;
  /** Cached spatial neighborhood scan owned by `observation/read/sensors.ts`. */
  neighborhoodCache: { key: string; atMs: number; data: unknown } | null = null;

  /** Structured real-time combat telemetry fed by 1.21.4 packets & world events. */
  readonly recentSelfDamages: SelfDamageRecord[] = [];
  readonly companionAttacks = new Map<string, CompanionAttackRecord>();
  readonly provokedNeutrals = new Map<number, number>();
  readonly itemCooldowns = new Map<string, number>();
  readonly entityCombatMeta = new Map<number, EntityCombatMeta>();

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

  resetBody() {
    this.air = null;
    this.previousAir = null;
    this.lastMotion = null;
    this.viewAnchor = null;
    this.positionCorrection++;
    this.itemCooldowns.clear();
  }

  readonly objectives = new Map<
    string,
    { title: string; scores: Map<string, { label: string; value: number }> }
  >();
  sidebar: string | null = null;
  readonly pages = new QueryPages();
  readonly history = new ChangeHistory();
  readonly inventory = new InventoryRecord();
  readonly maps = new Map<string, (number | null)[]>();
  readonly channels = new Map<string, { observedAtMs: number; revision: number }>();
  readonly server = new Map<string, unknown>();
  readonly trackedEntities = new Map<number, number>();
  readonly columns = new Map<
    string,
    {
      revision: number;
      blockLight: bigint;
      skyLight: bigint;
      biomes: boolean;
      biomeIds?: Uint32Array;
    }
  >();
  /** Flat view + O(1) chunk-bucketed map of block replacement revisions. */
  readonly replacements = new Map<string, number>();
  private readonly replacementsByChunk = new Map<string, Set<string>>();
  readonly recentCollects: CollectFact[] = [];
  readonly recentStimuli: SalientStimulus[] = [];
  private nextStimulusId = 1;

  connection = 0;
  world = 0;
  worldIdentity: string | null = null;
  lastDimension: string | null = null;
  registryVersion = 0;
  readonly completions = new Map<
    number,
    { input: string; tree_revision: number | null; request: number; expires: number }
  >();
  commandTree: unknown;
  readonly redactor?: SecretRedactor;

  private cachedItemTagsVersion = -1;
  private cachedItemTags: Map<string, string[]> = new Map();

  get revision(): number {
    return this.history.revision;
  }

  record(
    kind: string,
    data: Record<string, unknown>,
    source = "server",
    alreadySanitized = false,
  ) {
    const now = Date.now();
    const cleaned = alreadySanitized
      ? data
      : (publicEvidence(data, this.redactor) as Record<string, unknown>);
    const payload: Record<string, unknown> = {
      ...cleaned,
      source,
      connection: this.connection,
      world: this.world,
      registry_version: this.registryVersion,
    };
    const revision = this.history.record(kind, payload, now, true);
    this.channels.set(kind, { observedAtMs: now, revision });
    if (
      kind === "block_update" ||
      kind === "multi_block_change" ||
      kind === "map_chunk" ||
      kind === "unload_chunk"
    ) {
      this.blockVersion++;
      this.neighborhoodCache = null;
    }
    return revision;
  }

  touchChannel(kind: string, now = Date.now()) {
    this.channels.set(kind, { observedAtMs: now, revision: this.history.revision });
  }

  setMapPixels(id: string, pixels: (number | null)[]) {
    this.maps.delete(id);
    this.maps.set(id, pixels);
    while (this.maps.size > MAX_CACHED_MAPS) {
      const oldest = this.maps.keys().next().value;
      if (oldest === undefined) break;
      this.maps.delete(oldest);
    }
  }

  recordCollect(fact: CollectFact) {
    this.recentCollects.push(fact);
    if (this.recentCollects.length > MAX_RECENT_COLLECTS) {
      this.recentCollects.shift();
    }
  }

  recordStimulus(input: Omit<SalientStimulus, "id" | "atMs"> & { atMs?: number }): SalientStimulus | null {
    const nowMs = input.atMs ?? unixNowMs();
    const cooldownMs =
      input.urgency === "ambient" ? 5_000 : input.urgency === "social" ? 1_200 : 750;
    const duplicate = this.recentStimuli.find(
      (entry) =>
        nowMs - entry.atMs < cooldownMs &&
        entry.kind === input.kind &&
        entry.label === input.label &&
        entry.speaker === input.speaker &&
        entry.entityId === input.entityId,
    );
    if (duplicate && input.kind !== "player_speech") {
      return null;
    }
    const stimulus: SalientStimulus = {
      ...input,
      id: this.nextStimulusId++,
      atMs: nowMs,
      pos: input.pos ? input.pos.clone() : null,
    };
    this.recentStimuli.push(stimulus);
    const cutoff = nowMs - STIMULUS_RETENTION_MS;
    while (this.recentStimuli.length > 0 && this.recentStimuli[0]!.atMs < cutoff) {
      this.recentStimuli.shift();
    }
    while (this.recentStimuli.length > MAX_RECENT_STIMULI) {
      this.recentStimuli.shift();
    }
    return stimulus;
  }

  getRecentStimuli(nowMs = unixNowMs(), maxAgeMs = 6_000): SalientStimulus[] {
    const cutoff = nowMs - maxAgeMs;
    return this.recentStimuli.filter((entry) => entry.atMs >= cutoff);
  }

  markBlockReplacement(pos: Vec3, revision: number) {
    const key = [pos.x, pos.y, pos.z].join(",");
    const chunkKey = `${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`;
    this.replacements.set(key, revision);
    let bucket = this.replacementsByChunk.get(chunkKey);
    if (!bucket) {
      bucket = new Set();
      this.replacementsByChunk.set(chunkKey, bucket);
    }
    bucket.add(key);
    this.blockVersion++;
    this.neighborhoodCache = null;
  }

  entityRef(id: number, uuid?: string) {
    const generation = this.trackedEntities.get(id) ?? uuid;
    return generation === undefined
      ? null
      : [this.connection, this.world, id, generation].join(":");
  }

  blockRef({ x, y, z }: Vec3): string | null {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    const key = `${fx},${fy},${fz}`;
    const column = this.columns.get(`${Math.floor(fx / 16)},${Math.floor(fz / 16)}`);
    const replacement = this.replacements.get(key);
    // When chunk tracking is active (`columns.size > 0`), unloaded chunks have no authoritative ref.
    if (this.columns.size > 0 && !column && replacement === undefined) {
      return null;
    }
    const generation = replacement ?? column?.revision ?? 0;
    return [this.connection, this.world, key, generation].join(":");
  }

  unloadColumn(x: number, z: number) {
    const chunkKey = `${x},${z}`;
    this.columns.delete(chunkKey);
    this.worldRecord.unloadColumn(x, z);
    const bucket = this.replacementsByChunk.get(chunkKey);
    if (bucket) {
      for (const key of bucket) this.replacements.delete(key);
      this.replacementsByChunk.delete(chunkKey);
    }
    this.blockVersion++;
    this.neighborhoodCache = null;
  }

  getServerItemRegistries(): ServerItemRegistries {
    const extractKeys = (regKey: string): string[] | undefined => {
      const reg = this.server.get(regKey) as { entries?: Array<{ key?: string }> } | undefined;
      if (!Array.isArray(reg?.entries)) return undefined;
      return reg.entries.map((entry) => String(entry?.key ?? "").replace(/^minecraft:/, ""));
    };
    return {
      enchantments: extractKeys("registry:minecraft:enchantment"),
      potions: extractKeys("registry:minecraft:potion"),
    };
  }

  getItemTags(registry: MinecraftRegistry): ReadonlyMap<string, readonly string[]> {
    const tagsRev = this.channels.get("tags")?.revision ?? 0;
    if (this.cachedItemTagsVersion === tagsRev) {
      return this.cachedItemTags;
    }
    const map = new Map<string, string[]>();
    const rawTags = this.server.get("tags") as
      | { tags?: Array<{ tagType?: string; tags?: Array<{ tagName?: string; entries?: number[] }> }> }
      | undefined;
    const tagGroups = Array.isArray(rawTags?.tags) ? rawTags.tags : [];
    for (const group of tagGroups) {
      const type = String(group?.tagType ?? "").replace(/^minecraft:/, "");
      if (type !== "item") continue;
      for (const tag of group?.tags ?? []) {
        const tagName = String(tag?.tagName ?? "").replace(/^minecraft:/, "");
        if (!tagName || !Array.isArray(tag?.entries)) continue;
        const itemNames: string[] = [];
        for (const id of tag.entries) {
          const itemName = (registry.items as Record<number, { name?: string }>)[id]?.name;
          if (itemName) itemNames.push(itemName);
        }
        if (itemNames.length > 0) map.set(tagName, itemNames);
      }
    }
    this.cachedItemTags = map;
    this.cachedItemTagsVersion = tagsRev;
    return map;
  }

  resetWorld(
    options: {
      preserveWorldRecord?: boolean;
      preservePortalLinks?: boolean;
      preserveInventory?: boolean;
      preserveWorldIdentity?: boolean;
    } = {},
  ) {
    this.resetBody();
    this.pages.clear();
    this.world++;
    this.temporaryTraversalCells.clear();
    if (!options.preserveWorldIdentity) {
      this.worldIdentity = null;
    }
    if (!options.preserveWorldRecord) {
      this.worldRecord.reset(Boolean(options.preservePortalLinks));
    }
    this.columns.clear();
    this.replacements.clear();
    this.replacementsByChunk.clear();
    this.blockVersion++;
    this.neighborhoodCache = null;
    this.recentSelfDamages.length = 0;
    this.companionAttacks.clear();
    this.provokedNeutrals.clear();
    this.entityCombatMeta.clear();
    for (const key of this.server.keys()) {
      if (
        key.startsWith("world_border_") ||
        [
          "initialize_world_border",
          "set_title_text",
          "set_title_subtitle",
          "set_title_time",
          "camera",
          "spawn_position",
          "update_view_position",
          "update_time",
        ].includes(key)
      ) {
        this.server.delete(key);
      }
    }
    this.trackedEntities.clear();
    this.recentStimuli.length = 0;
    if (!options.preserveInventory) {
      this.inventory.reset();
    } else {
      this.inventory.close();
    }
    this.lastActionBar = null;
  }

  readonly worldRecord: WorldRecord;
  readonly serverRecipes: DynamicRecipeRegistry;
  readonly eventLog: EventLog;
  readonly dialogue = new DialogueTracker();

  private availableCommands: string[] = [];
  private totalCommandCount = 0;
  private lastActionBar: ActionBarRecord | null = null;

  constructor(
    options: {
      redactor?: SecretRedactor;
      worldRecord?: WorldRecord;
      serverRecipes?: DynamicRecipeRegistry;
      eventLog?: EventLog;
    } = {},
  ) {
    this.redactor = options.redactor;
    this.worldRecord = options.worldRecord ?? new WorldRecord();
    this.serverRecipes = options.serverRecipes ?? new DynamicRecipeRegistry();
    this.eventLog = options.eventLog ?? new EventLog(options.redactor);
  }

  setAvailableCommands(commands: string[], totalCount: number): void {
    this.availableCommands = [...commands];
    this.totalCommandCount = totalCount;
  }

  getAvailableCommands(): { commands: string[]; totalCount: number } {
    return {
      commands: [...this.availableCommands],
      totalCount: this.totalCommandCount,
    };
  }

  setActionBar(text: string, timestampMs = unixNowMs()): void {
    this.lastActionBar = text ? { text, timestampMs } : null;
  }

  getLastActionBar(): ActionBarRecord | null {
    return this.lastActionBar;
  }

  /**
   * Clears server-connection ephemera (permitted command tree, pushed recipes, action bar)
   * on disconnect or pre-spawn reconnect setup.
   */
  clearConnectionState(keepHistory = false): void {
    if (!keepHistory) {
      this.history.reset();
      this.lastDeath = null;
      this.lastDeathCause = null;
    }
    this.lastDimension = null;
    this.resetWorld({ preservePortalLinks: false });
    this.pendingPortalDeparture = null;
    this.channels.clear();
    this.objectives.clear();
    this.sidebar = null;
    this.eventLog.clear();
    this.dialogue.resetWorld();
    this.server.clear();
    this.maps.clear();
    this.recentCollects.length = 0;
    this.recentStimuli.length = 0;
    this.completions.clear();
    this.commandTree = undefined;
    this.availableCommands = [];
    this.totalCommandCount = 0;
    this.serverRecipes.clear();
    this.lastActionBar = null;
    this.cachedItemTagsVersion = -1;
    this.cachedItemTags.clear();
  }

  /**
   * Clears all observation records for a fresh server session.
   */
  reset(): void {
    this.clearConnectionState();
  }
}
