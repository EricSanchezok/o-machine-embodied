import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { beneficialSplash, extractItemRichInfo } from "../../../observation/decode/items.js";
import { clearSplash, readAidSupplies, SPLASH_REACH_M } from "../../../observation/read/aid.js";
import { readInventory } from "../../../observation/read/inventory.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import { aimImmediate } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import { giveItemToPlayer } from "../logistics/inventory_ops.js";
import { navigateToGoal } from "../primitives/navigation.js";

/** One selection, one recipient, one submission. Only a direct request may include a walk. */
export async function aidTeammate(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { store, autonomous, isCancelled, markProgress } = context;
  const name = params.player;
  if (!name) return { ok: false, summary: "aid_heal requires a player name." };
  const player = bot.players[name]?.entity;
  const sender = bot.entity;
  const interrupted = (summary: string): AtomicActionOutcome => ({
    ok: false, effect: "not_submitted", disposition: autonomous ? "benign" : "blocked", summary,
  });
  if (!sender || !player) return interrupted(`Check whether ${name} is still in view.`);
  const injury = store?.combat.recentInjury(name);
  const current = () =>
    !isCancelled() && bot.entity === sender && bot.players[name]?.entity === player &&
    player.isValid !== false &&
    (!autonomous || (!!injury && !injury.aidSubmitted &&
      injury === store?.combat.recentInjury(name) &&
      (!injury.victimRef || store?.entityRef(player.id, player.uuid) === injury.victimRef)));
  if (!current()) return interrupted("The recipient or need for supplies changed.");
  const submit = () => {
    context.onSubmitted?.();
    if (injury) injury.aidSubmitted = true;
  };

  const registries = store?.getServerItemRegistries();
  const supplies = () => readAidSupplies(
    bot, readInventory(bot, undefined, registries), context.reserve, params,
  );
  const { food, splash } = supplies();
  const canSplash = (impact = player.position.offset(0, 0.3, 0)) =>
    clearSplash(bot, player, impact, findNearestHostiles(bot, 10, store));

  if (splash && (!food || canSplash())) {
    if (!autonomous && player.position.distanceTo(sender.position) > SPLASH_REACH_M) {
      const { x, y, z } = player.position;
      await navigateToGoal(bot, new pathfinderPkg.goals.GoalNear(x, y, z, 3.2), {
        pace: "urgent", timeoutMs: 4_000, isCancelled,
      });
    }
    const safe = (item: unknown) => {
      const info = extractItemRichInfo(item, bot.registry, 0, registries);
      return beneficialSplash(info) && info?.potion === splash.potion;
    };
    const potion = bot.inventory.slots[splash.slot];
    if (!current() || !canSplash() || !potion || !safe(potion) || !supplies().splash)
      return interrupted("The remedy, recipient or splash area changed. Nothing thrown.");
    await bot.equip(potion, "hand").catch(() => {});
    if (!current() || !safe(bot.heldItem)) return interrupted("Could not verify the selected remedy.");
    const impact = player.position.offset(0, 0.3, 0);
    await aimImmediate(bot, impact);
    // Equipping can move a stack. Verify the held effect and remaining quota independently.
    const carried = readInventory(bot, undefined, registries).totals.splash_potion ?? 0;
    if (!current() || !safe(bot.heldItem) || !canSplash(impact) ||
        carried <= (context.reserve?.splash_potion ?? 0))
      return interrupted("No clear, isolated splash area or available remedy. Nothing thrown.");
    submit();
    bot.activateItem();
    markProgress?.();
    return {
      ok: true,
      summary: `Threw a beneficial splash toward ${name}. Healing unconfirmed.`,
      data: { player: name, item: "splash_potion", partial: true, healing_observed: false },
    };
  }
  if (!food) return interrupted("No matching surplus food or healing potion.");
  return giveItemToPlayer(bot, {
    player: name,
    target: food.name,
    slot: food.slot,
    count: 1,
    store,
    isCancelled,
    markProgress,
    approach: !autonomous,
    canSubmit: () => {
      const remaining = supplies().food;
      return current() && remaining?.slot === food.slot && remaining.name === food.name;
    },
    onGiftTossed: context.onGiftTossed,
    onSubmitted: submit,
  });
}
