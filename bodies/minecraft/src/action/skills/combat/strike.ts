import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import {
  CONTACT_MARGIN,
  meleeBlocker,
  meleeBystanders,
  meleeEye,
  meleeLine,
  type MeleeApproach,
} from "../../../observation/read/combat_geometry.js";
import { isSword } from "../../../knowledge/combat.js";
import { readSwordOpening } from "../../../observation/read/combat_footwork.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";

const JUMP_APEX_BUDGET_MS = 340;

interface StrikeOptions {
  allowJump: boolean;
  allowSprint: boolean;
  preferContact: boolean;
  braceAtMs?: number;
  isCancelled(): boolean;
  ready(): boolean;
  onSubmit(): void;
  onSwing(aim: Vec3): void;
}

/** The measured shield window takes priority over the optional critical hit. */
async function jumpToApex(bot: Bot, isCancelled: () => boolean) {
  bot.setControlState("sprint", false);
  bot.setControlState("jump", true);
  const deadline = Date.now() + JUMP_APEX_BUDGET_MS;
  while (!isCancelled() && Date.now() < deadline && bot.entity) {
    if (!bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.04) break;
    await delay(25);
  }
  if (!isCancelled() && bot.entity) bot.setControlState("jump", false);
}

/** Reacquire the ray after jumping and the bystanders after aiming. Submit
 * exactly once, synchronously with the last clearance and ownership checks. */
export async function tryMeleeStrike(
  bot: Bot,
  melee: MeleeApproach<Bot["entity"]>,
  options: StrikeOptions,
) {
  const jump = options.allowJump && Date.now() + JUMP_APEX_BUDGET_MS < (options.braceAtMs ?? Infinity);
  if (jump) await jumpToApex(bot, options.isCancelled);
  if (!options.ready()) return "interrupted";

  const { aim } = meleeLine(bot, meleeEye(bot), melee);
  if (!aim) return "realign";
  await aimImmediate(bot, aim);
  if (!options.ready()) return "interrupted";
  const bystanders = meleeBystanders(bot, melee);
  const { target, reach } = melee;
  if (meleeBlocker(bot, meleeEye(bot), aim, target, bystanders, reach)) return "realign";

  // Make room for nearby players. Away from them extra knockback can push
  // a retreating shooter out of reach. Never substitute a sword sweep.
  const crowded = bystanders.some(pos => pos.distanceTo(target.position) <= CONTACT_MARGIN);
  const sprint = !jump && options.allowSprint && (!options.preferContact || crowded);
  const sword = isSword(bot.heldItem?.name) && readSwordOpening(bot, melee, bystanders);
  if (sword && (sword === "unsafe" || !sprint)) return "screened";
  bot.setControlState("sprint", sprint);
  try {
    if (sword && !bot.controlState?.sprint) return "screened";
    options.onSubmit();
    bot.attack(target);
    options.onSwing(aim);
    return "submitted";
  } finally {
    if (sprint && !options.isCancelled()) bot.setControlState("sprint", false);
  }
}
