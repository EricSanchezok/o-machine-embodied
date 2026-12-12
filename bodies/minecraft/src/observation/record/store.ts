/**
 * Observation Record (`observation/record/store.ts`) — Unified session store combining all
 * observed records populated by `observation/ingest/*` and read by `observation/read/*`.
 *
 * Responsibility: Own `worldRecord`, `serverRecipes`, `eventLog`, permitted server commands,
 * and latest HUD action bar text, with clean lifecycle reset methods.
 * Non-responsibility: Does NOT attach Mineflayer listeners (`observation/ingest/*`), format
 * projection frames (`projection/*`), or hold policy/action state.
 */

import { unixNowMs } from "@omachine/body-sdk";

import type { SecretRedactor } from "../../shared/redaction.js";
import { EventLog } from "./event_log.js";
import { DynamicRecipeRegistry } from "./server_recipes.js";
import { WorldRecord } from "./world_record.js";

export interface ActionBarRecord {
  text: string;
  timestampMs: number;
}

export class ObservationStore {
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
    this.lastActionBar = { text, timestampMs };
  }

  getLastActionBar(): ActionBarRecord | null {
    return this.lastActionBar;
  }

  /**
   * Clears server-connection ephemera (permitted command tree, pushed recipes, action bar)
   * on disconnect or pre-spawn reconnect setup.
   */
  clearConnectionState(): void {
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
    this.worldRecord.reset();
    this.eventLog.clear();
  }
}
