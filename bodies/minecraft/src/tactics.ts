/**
 * Interruptible System-1 tactical executor for Minecraft `discrete_choice` actions.
 *
 * Maps TypeSafe Jev / Cerebellum `option_id` + `axis_choices` directly onto
 * Mineflayer's pathfinder, collectblock, pvp, tool, and consume primitives, with
 * instant safe-stop cancellation on `body.stop`, option switch, or System-2 tool takeover.
 */

import type { ActiveExecution } from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  findEdibleFood,
  findNearestHostiles,
  LOG_BLOCK_NAMES,
  STONE_AND_ORE_NAMES,
} from "./perception.js";

const { Movements, goals } = pathfinderPkg;

export interface TacticalState {
  activeOptionId: string | null;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastPos: Vec3 | null;
  axisChoices: Record<string, string>;
  directiveRevision: number;
}

export class MinecraftTactics {
  private runToken = 0;
  private state: TacticalState = {
    activeOptionId: null,
    startedAtMs: 0,
    lastProgressAtMs: 0,
    lastPos: null,
    axisChoices: {},
    directiveRevision: 0,
  };
  private exploreAngle = 0;

  getActiveExecution(bot: Bot | null): ActiveExecution | null {
    if (!this.state.activeOptionId || !bot?.entity) {
      return null;
    }
    const now = unixNowMs();
    const pos = bot.entity.position;
    if (!this.state.lastPos || pos.distanceTo(this.state.lastPos) > 0.6) {
      this.state.lastPos = pos.clone();
      this.state.lastProgressAtMs = now;
    }
    const elapsedMs = Math.max(0, now - this.state.startedAtMs);
    const stalled =
      this.state.activeOptionId !== "hold_position" &&
      now - this.state.lastProgressAtMs > 10_000;
    return {
      action_id: this.state.activeOptionId,
      elapsed_ms: elapsedMs,
      interruptible: this.state.activeOptionId !== "eat_food",
      stalled,
    };
  }

  getLastAxisChoices(): Record<string, string> {
    return { ...this.state.axisChoices };
  }

  /**
   * Immediately halts all System-1 movement, pathfinding, digging, and PvP combat.
   */
  stopAll(bot: Bot | null): void {
    this.runToken += 1;
    this.state.activeOptionId = null;
    if (!bot) return;
    try {
      (bot as unknown as { pathfinder?: { stop: () => void } }).pathfinder?.stop();
    } catch {
      // ignore
    }
    try {
      (bot as unknown as { pvp?: { stop: () => void } }).pvp?.stop();
    } catch {
      // ignore
    }
    try {
      bot.stopDigging();
    } catch {
      // ignore
    }
    try {
      bot.clearControlStates();
    } catch {
      // ignore
    }
  }

  /**
   * Executes or refreshes a discrete tactical option chosen by the remote Cerebellum.
   */
  executeOption(
    bot: Bot,
    optionId: string,
    axisChoices: Record<string, string>,
    directiveRevision: number,
    shelterPos: Vec3 | null,
    onEvent?: (kind: string, detail: string) => void,
  ): void {
    // If already executing the same option under the same directive and not stalled, let it keep running!
    const current = this.getActiveExecution(bot);
    if (
      this.state.activeOptionId === optionId &&
      this.state.directiveRevision === directiveRevision &&
      current &&
      !current.stalled &&
      optionId !== "flee_danger" &&
      optionId !== "engage_hostile"
    ) {
      this.state.axisChoices = { ...axisChoices };
      return;
    }

    this.stopAll(bot);
    const token = ++this.runToken;
    const now = unixNowMs();
    this.state = {
      activeOptionId: optionId,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastPos: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: { ...axisChoices },
      directiveRevision,
    };

    const pace = axisChoices["movement_pace"] ?? "normal";
    this.applyMovements(bot, pace);

    void this.runOptionAsync(bot, token, optionId, shelterPos, onEvent).catch(() => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
      }
    });
  }

  private applyMovements(bot: Bot, pace: string): void {
    const pf = (bot as unknown as { pathfinder?: { setMovements: (m: unknown) => void } }).pathfinder;
    if (!pf) return;
    const moves = new Movements(bot);
    moves.canDig = true;
    moves.allowSprinting = pace !== "cautious";
    moves.allowParkour = pace === "urgent";
    moves.maxDropDown = pace === "cautious" ? 2 : 3;
    pf.setMovements(moves);
  }

  private async runOptionAsync(
    bot: Bot,
    token: number,
    optionId: string,
    shelterPos: Vec3 | null,
    onEvent?: (kind: string, detail: string) => void,
  ): Promise<void> {
    const isStale = () => this.runToken !== token || !bot.entity;
    const pf = (
      bot as unknown as {
        pathfinder?: {
          goto: (goal: unknown) => Promise<void>;
          setGoal: (goal: unknown) => void;
        };
      }
    ).pathfinder;
    const toolPlugin = (
      bot as unknown as {
        tool?: { equipForBlock: (block: unknown, opts?: unknown) => Promise<void> };
      }
    ).tool;
    const pvpPlugin = (
      bot as unknown as {
        pvp?: { attack: (ent: unknown) => void; stop: () => void };
      }
    ).pvp;

    switch (optionId) {
      case "hold_position": {
        bot.clearControlStates();
        return;
      }

      case "chop_nearest_tree": {
        const block = bot.findBlock({
          matching: (b) => LOG_BLOCK_NAMES.has(b.name),
          maxDistance: 36,
        });
        if (!block || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        if (pf) {
          await pf.goto(
            new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2),
          );
        }
        if (isStale()) return;
        const fresh = bot.blockAt(block.position);
        if (fresh && LOG_BLOCK_NAMES.has(fresh.name)) {
          await toolPlugin?.equipForBlock(fresh).catch(() => {});
          if (isStale()) return;
          await bot.dig(fresh);
          onEvent?.("mined", fresh.name);
        }
        // Walk onto the drop quickly so logs enter inventory!
        if (!isStale() && pf) {
          await pf
            .goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 0.8))
            .catch(() => {});
        }
        this.clearIfCurrent(token);
        return;
      }

      case "mine_nearest_stone": {
        const block = bot.findBlock({
          matching: (b) => STONE_AND_ORE_NAMES.has(b.name),
          maxDistance: 24,
        });
        if (!block || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        if (pf) {
          await pf.goto(
            new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2),
          );
        }
        if (isStale()) return;
        const fresh = bot.blockAt(block.position);
        if (fresh && STONE_AND_ORE_NAMES.has(fresh.name)) {
          await toolPlugin?.equipForBlock(fresh).catch(() => {});
          if (isStale()) return;
          await bot.dig(fresh);
          onEvent?.("mined", fresh.name);
        }
        if (!isStale() && pf) {
          await pf
            .goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 0.8))
            .catch(() => {});
        }
        this.clearIfCurrent(token);
        return;
      }

      case "gather_drops": {
        const origin = bot.entity.position;
        const drop = Object.values(bot.entities)
          .filter((e) => e && e.name === "item" && e.position.distanceTo(origin) <= 14)
          .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
        if (!drop || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        if (pf) {
          await pf.goto(
            new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.7),
          );
        }
        this.clearIfCurrent(token);
        return;
      }

      case "eat_food": {
        const foodName = findEdibleFood(bot);
        if (!foodName || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        const item = bot.inventory.items().find((i) => i.name === foodName);
        if (item) {
          await bot.equip(item, "hand");
          if (isStale()) return;
          await bot.consume();
        }
        this.clearIfCurrent(token);
        return;
      }

      case "flee_danger": {
        const hostiles = findNearestHostiles(bot, 18);
        if (hostiles.length === 0 || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        const pos = bot.entity.position;
        // Vector away from closest hostile mob (or toward shelter if built!)
        let target: Vec3;
        if (shelterPos && pos.distanceTo(shelterPos) < 28) {
          target = shelterPos.clone();
        } else {
          const threat = hostiles[0]!.pos;
          const dx = pos.x - threat.x;
          const dz = pos.z - threat.z;
          const len = Math.hypot(dx, dz) || 1;
          target = new Vec3(pos.x + (dx / len) * 14, pos.y, pos.z + (dz / len) * 14);
        }
        bot.setControlState("sprint", true);
        if (pf) {
          await pf.goto(new goals.GoalXZ(Math.round(target.x), Math.round(target.z)));
        }
        bot.setControlState("sprint", false);
        this.clearIfCurrent(token);
        return;
      }

      case "engage_hostile": {
        const hostiles = findNearestHostiles(bot, 16);
        const target = hostiles[0];
        if (!target || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        const ent = bot.entities[target.id];
        if (!ent) {
          this.clearIfCurrent(token);
          return;
        }
        const weapon = bot.inventory
          .items()
          .find((i) => i.name.endsWith("_sword") || i.name.endsWith("_axe"));
        if (weapon) {
          await bot.equip(weapon, "hand").catch(() => {});
        }
        if (isStale()) return;
        if (pvpPlugin) {
          pvpPlugin.attack(ent);
          await sleep(2_500);
          if (this.runToken === token) {
            pvpPlugin.stop();
          }
        }
        this.clearIfCurrent(token);
        return;
      }

      case "retreat_to_shelter": {
        if (!shelterPos || isStale()) {
          this.clearIfCurrent(token);
          return;
        }
        if (pf) {
          await pf.goto(
            new goals.GoalNear(shelterPos.x, shelterPos.y, shelterPos.z, 1),
          );
        }
        this.clearIfCurrent(token);
        return;
      }

      case "explore_nearby": {
        const pos = bot.entity.position;
        this.exploreAngle = (this.exploreAngle + 1.1) % (Math.PI * 2);
        const tx = Math.round(pos.x + Math.cos(this.exploreAngle) * 12);
        const tz = Math.round(pos.z + Math.sin(this.exploreAngle) * 12);
        if (pf) {
          await pf.goto(new goals.GoalXZ(tx, tz));
        }
        this.clearIfCurrent(token);
        return;
      }

      default:
        this.clearIfCurrent(token);
    }
  }

  private clearIfCurrent(token: number): void {
    if (this.runToken === token) {
      this.state.activeOptionId = null;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
