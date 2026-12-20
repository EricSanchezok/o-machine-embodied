/**
 * Observation Record (`observation/record/store.ts`) — Unified session store combining all
 * observed records populated by `observation/ingest/*` and read by `observation/read/*`.
 *
 * Responsibility: Compose cohesive sub-records (`worldRecord`, `combat`, `mobility`, `dialogue`,
 * `serverRecipes`, `eventLog`, `inventory`, `history`, `pages`), permitted server commands,
 * chunk-bucketed block replacements, bounded map LRU, recent item-collect facts, and latest HUD
 * action bar text, with clean lifecycle reset methods.
 * Non-responsibility: Does NOT attach Mineflayer listeners (`observation/ingest/*`), format
 * projection frames (`projection/*`), or hold policy/action state.
 */

import type { Vec3 } from "vec3";
import { unixNowMs } from "@omachine/body-sdk";

import type { MinecraftRegistry } from "../../knowledge/registry.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import type { SystemMessageKind } from "../decode/commands.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ServerItemRegistries } from "../decode/items.js";
import { VisualMemory } from "./visual_memory.js";
import { ChangeHistory } from "./changes.js";
import {
  CombatTelemetryRecord,
  type ArmorSlotSnapshot,
  type OffhandSlotSnapshot,
} from "./combat_telemetry.js";
import { DialogueTracker } from "./dialogue.js";
import { EventLog } from "./event_log.js";
import { InventoryRecord } from "./inventory.js";
import { MobilityRecord } from "./mobility_record.js";
import { QueryPages } from "./pages.js";
import { DynamicRecipeRegistry } from "./server_recipes.js";
import { WorldRecord } from "./world_record.js";

const MAX_CACHED_MAPS = 32;
const MAX_RECENT_COLLECTS = 64;
const MAX_RECENT_STIMULI = 32;
const MAX_RECENT_SYSTEM_MESSAGES = 24;
const SYSTEM_MESSAGE_DEDUP_MS = 1_500;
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

export interface SystemMessageRecord {
  kind: SystemMessageKind;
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
  outgoing?: boolean;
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
  armor?: Record<string, ArmorSlotSnapshot>;
  offhand?: OffhandSlotSnapshot | null;
  cause?: string | null;
  recovered?: boolean;
  despawnAtMs?: number;
}

export class ObservationStore {
  lastDeath: LastDeathRecord | null = null;
  serverFlying = false;
  serverAllowFlying = false;

  /** Cohesive real-time combat telemetry sub-record. */
  readonly combat = new CombatTelemetryRecord();
  /** Cohesive cross-dimension portal, temporary traversal block, and MLG state sub-record. */
  readonly mobility = new MobilityRecord((pos) => this.blockRef(pos));

  air: AirReading | null = null;
  previousAir: AirReading | null = null;
  lastMotion: { y: number; observedAtMs: number; rising: boolean } | null = null;
  viewAnchor: { yaw: number; pitch: number; sinceMs: number } | null = null;
  positionCorrection = 0;
  /** Incremented whenever a chunk loads/unloads or a block updates. */
  blockVersion = 0;
  /** Incremented only when a block/chunk within the local neighborhood radius changes. */
  localBlockVersion = 0;
  /** Cached spatial neighborhood scan owned by `observation/read/sensors.ts`. */
  neighborhoodCache: {
    connection: number;
    world: number;
    toolSig: string;
    localBlockVersion: number;
    origin: Vec3;
    atMs: number;
    data: unknown;
  } | null = null;
  /** Cached 48m deep ore-vein radar scan owned by `observation/read/resources.ts`. */
  veinScanCache: {
    connection: number;
    world: number;
    targetSig: string;
    localBlockVersion: number;
    origin: Vec3;
    atMs: number;
    veins: unknown[];
  } | null = null;

  resetBody() {
    this.air = null;
    this.previousAir = null;
    this.lastMotion = null;
    this.viewAnchor = null;
    this.serverFlying = false;
    this.serverAllowFlying = false;
    this.positionCorrection++;
    this.combat.resetForBody();
    this.mobility.resetForBody();
  }

  readonly objectives = new Map<
    string,
    { title: string; scores: Map<string, { label: string; value: number }> }
  >();
  sidebar: string | null = null;
  readonly pages = new QueryPages();
  readonly history = new ChangeHistory();
  readonly views = new VisualMemory();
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
  private readonly replacements = new Map<string, { revision: number; structure: number }>();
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

  readonly worldRecord: WorldRecord;
  readonly serverRecipes: DynamicRecipeRegistry;
  readonly eventLog: EventLog;
  readonly dialogue = new DialogueTracker();

  private availableCommands: string[] = [];
  private totalCommandCount = 0;
  private lastActionBar: ActionBarRecord | null = null;
  private readonly recentSystemMessages: SystemMessageRecord[] = [];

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
      kind === "block_change" ||
      kind === "block_update" ||
      kind === "multi_block_change" ||
      kind === "map_chunk" ||
      kind === "unload_chunk"
    ) {
      this.blockVersion++;
    }
    return revision;
  }

  /** Marks local neighborhood cache dirty only when a point lies within `radius` blocks of the active scan/bot. */
  markLocalBlockDirtyAtPoint(
    x: number,
    y: number,
    z: number,
    refPos?: { x: number; y: number; z: number } | null,
    radius = 26,
  ): boolean {
    const anchor = refPos ?? this.neighborhoodCache?.origin ?? null;
    if (
      !anchor ||
      (Math.abs(x - anchor.x) <= radius &&
        Math.abs(z - anchor.z) <= radius &&
        Math.abs(y - anchor.y) <= radius)
    ) {
      this.localBlockVersion++;
      return true;
    }
    return false;
  }

  /** Marks local neighborhood cache dirty only when a 16×16 chunk column intersects the local scan sphere. */
  markLocalBlockDirtyAtChunk(
    chunkX: number,
    chunkZ: number,
    refPos?: { x: number; y: number; z: number } | null,
    radius = 34,
  ): boolean {
    const anchor = refPos ?? this.neighborhoodCache?.origin ?? null;
    if (
      !anchor ||
      (Math.abs(chunkX * 16 + 8 - anchor.x) <= radius &&
        Math.abs(chunkZ * 16 + 8 - anchor.z) <= radius)
    ) {
      this.localBlockVersion++;
      return true;
    }
    return false;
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

  recordStimulus(
    input: Omit<SalientStimulus, "id" | "atMs"> & { atMs?: number },
  ): SalientStimulus | null {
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

  markBlockReplacement(pos: Vec3, revision: number, stateOnly = false) {
    const key = [pos.x, pos.y, pos.z].join(",");
    const chunkKey = `${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`;
    const structure = stateOnly
      ? (this.replacements.get(key)?.structure ?? this.columns.get(chunkKey)?.revision ?? 0)
      : revision;
    this.replacements.set(key, { revision, structure });
    this.mobility.companion.invalidate(pos);
    let bucket = this.replacementsByChunk.get(chunkKey);
    if (!bucket) {
      bucket = new Set();
      this.replacementsByChunk.set(chunkKey, bucket);
    }
    bucket.add(key);
    this.blockVersion++;
    this.markLocalBlockDirtyAtPoint(pos.x, pos.y, pos.z);
  }

  entityRef(id: number, uuid?: string) {
    const generation = this.trackedEntities.get(id) ?? uuid;
    return generation === undefined
      ? null
      : [this.connection, this.world, id, generation].join(":");
  }

  /** The strict revision also changes on a same-state echo. A container
   * interaction can keep its structure through a lid state update. */
  blockRef({ x, y, z }: Vec3, field: "revision" | "structure" = "revision"): string | null {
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
    const generation = replacement?.[field] ?? column?.revision ?? 0;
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
    this.markLocalBlockDirtyAtChunk(x, z);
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
    this.views.reset();
    this.world++;
    this.mobility.resetForWorld();
    this.combat.resetForWorld();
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
    this.localBlockVersion++;
    this.neighborhoodCache = null;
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

  getActionBarSince(sinceMs: number, previousText?: string | null): string | null {
    const bar = this.lastActionBar;
    if (!bar || bar.timestampMs < sinceMs) return null;
    if (previousText !== undefined && previousText !== null && bar.text === previousText) {
      return null;
    }
    return bar.text;
  }

  recordSystemMessage(
    kind: SystemMessageKind,
    text: string,
    timestampMs = unixNowMs(),
  ): void {
    const clean = text.trim();
    if (!clean) return;
    const prev = this.recentSystemMessages.at(-1);
    if (prev && prev.text === clean && timestampMs - prev.timestampMs <= SYSTEM_MESSAGE_DEDUP_MS) {
      prev.timestampMs = timestampMs;
      return;
    }
    this.recentSystemMessages.push({ kind, text: clean, timestampMs });
    while (this.recentSystemMessages.length > MAX_RECENT_SYSTEM_MESSAGES) {
      this.recentSystemMessages.shift();
    }
  }

  getRecentSystemMessages(
    options: { sinceMs?: number; maxAgeMs?: number; limit?: number; nowMs?: number } = {},
  ): SystemMessageRecord[] {
    const nowMs = options.nowMs ?? unixNowMs();
    const minTs = Math.max(
      options.sinceMs ?? 0,
      options.maxAgeMs !== undefined ? nowMs - options.maxAgeMs : 0,
    );
    const filtered = this.recentSystemMessages.filter((entry) => entry.timestampMs >= minTs);
    const limit = options.limit ?? filtered.length;
    return limit >= filtered.length ? filtered : filtered.slice(-limit);
  }

  /**
   * Clears server-connection ephemera (permitted command tree, pushed recipes, action bar)
   * on disconnect or pre-spawn reconnect setup.
   */
  clearConnectionState(keepHistory = false): void {
    if (!keepHistory) {
      this.history.reset();
      this.lastDeath = null;
    }
    this.lastDimension = null;
    this.serverFlying = false;
    this.serverAllowFlying = false;
    this.resetWorld({ preservePortalLinks: false });
    this.combat.clearConnection();
    this.mobility.clearConnection();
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
    this.recentSystemMessages.length = 0;
    this.cachedItemTagsVersion = -1;
    this.cachedItemTags.clear();
  }

  /** Clears all observation records for a fresh server session. */
  reset(): void {
    this.clearConnectionState();
  }
}
