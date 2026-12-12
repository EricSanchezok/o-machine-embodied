/**
 * Observation Record (`observation/record/store.ts`) — Unified session store combining all
 * observed records populated by `observation/ingest/*` and read by `observation/read/*`.
 *
 * Responsibility: Own `worldRecord`, `serverRecipes`, `eventLog`, permitted server commands,
 * and latest HUD action bar text, with clean lifecycle reset methods.
 * Non-responsibility: Does NOT attach Mineflayer listeners (`observation/ingest/*`), format
 * projection frames (`projection/*`), or hold policy/action state.
 */

import type { Vec3 } from "vec3";
import { unixNowMs } from "@omachine/body-sdk";

import type { SecretRedactor } from "../../shared/redaction.js";
import { publicEvidence } from "../decode/evidence.js";
import { QueryPages } from "./pages.js";
import { ChangeHistory } from "./changes.js";
import { InventoryRecord } from "./inventory.js";
import { EventLog } from "./event_log.js";
import { DynamicRecipeRegistry } from "./server_recipes.js";
import { WorldRecord } from "./world_record.js";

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

export class ObservationStore {
  lastDeath: {
    dimension: string | null;
    pos: Vec3;
    at: number;
    inventory: Record<string, number>;
  } | null = null;
  air: AirReading | null = null;
  previousAir: AirReading | null = null;
  lastMotion: { y: number; observedAtMs: number; rising: boolean } | null = null;
  viewAnchor: { yaw: number; pitch: number; sinceMs: number } | null = null;
  positionCorrection = 0;

  resetBody() {
    this.air = null;
    this.previousAir = null;
    this.lastMotion = null;
    this.viewAnchor = null;
    this.positionCorrection++;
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
  readonly replacements = new Map<string, number>();
  connection = 0;
  world = 0;
  worldIdentity: string | null = null;
  registryVersion = 0;
  readonly completions = new Map<
    number,
    { input: string; tree_revision: number | null; request: number; expires: number }
  >();
  commandTree: unknown;
  readonly redactor?: SecretRedactor;
  get revision(): number {
    return this.history.revision;
  }

  record(kind: string, data: Record<string, unknown>, source = "server") {
    const now = Date.now();
    const revision = this.history.record(
      kind,
      {
        ...(publicEvidence(data, this.redactor) as Record<string, unknown>),
        source,
        connection: this.connection,
        world: this.world,
        registry_version: this.registryVersion,
      },
      now,
    );
    this.channels.set(kind, { observedAtMs: now, revision });
    return revision;
  }

  entityRef(id: number, uuid?: string) {
    const generation = this.trackedEntities.get(id) ?? uuid;
    return generation === undefined
      ? null
      : [this.connection, this.world, id, generation].join(":");
  }

  blockRef({ x, y, z }: Vec3) {
    const key = [x, y, z].join(",");
    const column = this.columns.get(Math.floor(x / 16) + "," + Math.floor(z / 16));
    const generation = this.replacements.get(key) ?? column?.revision ?? 0;
    return [this.connection, this.world, key, generation].join(":");
  }

  unloadColumn(x: number, z: number) {
    this.columns.delete(x + "," + z);
    this.worldRecord.unloadColumn(x, z);
    for (const key of this.replacements.keys()) {
      const [blockX, , blockZ] = key.split(",").map(Number);
      if (Math.floor(blockX! / 16) === x && Math.floor(blockZ! / 16) === z)
        this.replacements.delete(key);
    }
  }

  resetWorld() {
    this.resetBody();
    this.pages.clear();
    this.world++;
    this.worldIdentity = null;
    this.worldRecord.reset();
    this.columns.clear();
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
      )
        this.server.delete(key);
    }
    this.trackedEntities.clear();
    this.replacements.clear();
    this.inventory.reset();
    this.lastActionBar = null;
  }

  readonly worldRecord: WorldRecord;
  readonly serverRecipes: DynamicRecipeRegistry;
  readonly eventLog: EventLog;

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
    }
    this.resetWorld();
    this.channels.clear();
    this.objectives.clear();
    this.sidebar = null;
    this.eventLog.clear();
    this.server.clear();
    this.maps.clear();
    this.completions.clear();
    this.commandTree = undefined;
    this.availableCommands = [];
    this.totalCommandCount = 0;
    this.serverRecipes.clear();
    this.lastActionBar = null;
  }

  /**
   * Clears all observation records for a fresh server session.
   */
  reset(): void {
    this.clearConnectionState();
  }
}
