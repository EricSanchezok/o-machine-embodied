/**
 * Action Skill (`action/skills/primitives/dig_safety.ts`) — Physics-causal six-face and underfoot
 * landing dig-safety analyzer.
 *
 * Responsibility: Evaluate real physical consequences of breaking a block (underfoot drop height,
 * unloaded void, hazards at or adjacent to the landing spot, lava/water/gravity above, and
 * uncontained adjacent lava) without rigid non-physical bans.
 * Non-responsibility: Does NOT move the bot, dig blocks, or mutate observation records.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../../knowledge/blocks.js";
import { isGravityBlock } from "../../../knowledge/placement.js";

export interface DigSafetyOptions {
  /** Allow digging a regenerating cell adjacent to contained lava (e.g. cobblestone generator). */
  allowContainedAdjacentLava?: boolean;
  /** Allow digging obsidian whose underneath lava has already been doused with water. */
  allowDousedLavaBelow?: boolean;
  /** Allow digging underwater blocks (caller monitors oxygen/S0 breathing). */
  allowUnderwater?: boolean;
  /** Allow digging gravity columns (sand/gravel) when caller handles top-down or torch collapse. */
  allowGravityAbove?: boolean;
}

export interface DigSafetyReport {
  safe: boolean;
  hazard?:
    | "underfoot_void"
    | "underfoot_hazard"
    | "underfoot_drop"
    | "undiggable"
    | "lava_above"
    | "lava_side"
    | "lava_below"
    | "water_above"
    | "falling_column_above";
  mitigation?: "dig_top_down" | "water_douse_below" | "farm_cell_contained";
  reason?: string;
}

const UNDERFOOT_HAZARD_BLOCKS = new Set([
  "lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
  "campfire",
  "soul_campfire",
  "sweet_berry_bush",
  "powder_snow",
  "pointed_dripstone",
]);

const HORIZONTAL_OFFSETS = [
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
];

function isPassThroughSpace(block: { name: string; boundingBox?: string }): boolean {
  return isAirBlock(block.name) || (block.boundingBox === "empty" && block.name !== "water");
}

/**
 * Evaluates the actual physical landing beneath a block directly underfoot (`feet - (0,1,0)`).
 * Permits mining underfoot ores or demolition cells whenever safe loaded solid ground or water
 * sits within a 0-damage drop (`d <= 3`, i.e., at most 2 empty cells beneath the broken block),
 * while blocking real hazards (lava/fire/magma/cactus/powder_snow/dripstone, unloaded void,
 * deep 4+ block drops, or uncontained lava adjacent to the landing spot).
 */
function inspectUnderfootLanding(bot: Bot, floored: Vec3): DigSafetyReport {
  const maxSafeDepth = 3;
  for (let d = 1; d <= maxSafeDepth + 1; d++) {
    const pos = floored.offset(0, -d, 0);
    const below = bot.blockAt(pos);
    if (!below) {
      return {
        safe: false,
        hazard: "underfoot_void",
        reason: "Unloaded chunk or void lies beneath the underfoot block.",
      };
    }
    if (UNDERFOOT_HAZARD_BLOCKS.has(below.name)) {
      return {
        safe: false,
        hazard: "underfoot_hazard",
        reason: `Hazard (${below.name}) lies ${d} block(s) beneath the underfoot block.`,
      };
    }
    if (below.name === "water" || !isPassThroughSpace(below)) {
      if (d > maxSafeDepth && below.name !== "water") {
        return {
          safe: false,
          hazard: "underfoot_drop",
          reason: `Deep drop (${d}+ blocks) lies beneath the underfoot block.`,
        };
      }
      const landingAirPos = floored.offset(0, -(d - 1), 0);
      for (const offset of HORIZONTAL_OFFSETS) {
        const adjAir = bot.blockAt(landingAirPos.plus(offset));
        const adjFloor = bot.blockAt(pos.plus(offset));
        if (adjAir?.name === "lava" || adjFloor?.name === "lava") {
          return {
            safe: false,
            hazard: "underfoot_hazard",
            reason: "Lava sits adjacent to the landing spot beneath the underfoot block.",
          };
        }
      }
      return { safe: true };
    }
  }
  return {
    safe: false,
    hazard: "underfoot_drop",
    reason: "Deep drop (4+ blocks) lies beneath the underfoot block.",
  };
}

/**
 * Six-face & causal-underfoot physics dig safety analyzer:
 * - Evaluates underfoot blocks by real landing physics (`inspectUnderfootLanding`),
 * - Distinguishes falling gravity columns (sand/gravel/concrete powder) so callers can mine
 *   top-down instead of deadlocking,
 * - Flags `lava_below` under obsidian so callers can douse before mining,
 * - Permits contained regenerating cells (cobblestone/basalt generators) when the bot stands
 *   safely outside the lava trench (`allowContainedAdjacentLava: true`).
 */
export function analyzeDigSafety(
  bot: Bot,
  targetPosition: Vec3,
  options: DigSafetyOptions = {},
): DigSafetyReport {
  const floored = targetPosition.floored();
  const targetBlock = bot.blockAt(floored);
  if (bot.entity && bot.entity.position.floored().offset(0, -1, 0).equals(floored)) {
    const landing = inspectUnderfootLanding(bot, floored);
    if (!landing.safe) return landing;
  }

  const blockAbove = bot.blockAt(floored.offset(0, 1, 0));
  if (blockAbove) {
    if (blockAbove.name === "lava") {
      return { safe: false, hazard: "lava_above", reason: "Lava sits directly above target block." };
    }
    if (blockAbove.name === "water" && !options.allowUnderwater) {
      return {
        safe: false,
        hazard: "water_above",
        reason: "Water sits directly above target block.",
      };
    }
    if (isGravityBlock(blockAbove.name) && !options.allowGravityAbove) {
      return {
        safe: false,
        hazard: "falling_column_above",
        mitigation: "dig_top_down",
        reason: `Falling block (${blockAbove.name}) sits directly above target; mine from top down.`,
      };
    }
  }

  const blockBelow = bot.blockAt(floored.offset(0, -1, 0));
  if (blockBelow && blockBelow.name === "lava" && !options.allowDousedLavaBelow) {
    return {
      safe: false,
      hazard: "lava_below",
      mitigation: targetBlock?.name === "obsidian" ? "water_douse_below" : undefined,
      reason: "Lava sits directly underneath target block.",
    };
  }

  for (const offset of HORIZONTAL_OFFSETS) {
    const neighbor = bot.blockAt(floored.plus(offset));
    if (neighbor && neighbor.name === "lava") {
      if (options.allowContainedAdjacentLava) {
        const botFeet = bot.entity?.position.floored();
        if (botFeet && botFeet.distanceTo(floored.plus(offset)) >= 1.5) {
          continue;
        }
      }
      return {
        safe: false,
        hazard: "lava_side",
        reason: "Uncontained lava sits horizontally adjacent to target block.",
      };
    }
  }

  return { safe: true };
}

/** Convenience boolean facade over `analyzeDigSafety`. */
export function isDigSafe(
  bot: Bot,
  targetPosition: Vec3,
  options: DigSafetyOptions = {},
): boolean {
  return analyzeDigSafety(bot, targetPosition, options).safe;
}
