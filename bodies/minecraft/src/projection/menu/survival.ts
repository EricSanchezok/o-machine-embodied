/**
 * Projection Menu (`projection/menu/survival.ts`) — Survival, hazard escape, combat gear,
 * entrapment self-rescue, combat consumables, corpse recovery, and open window menu options.
 */

import { HAZARD_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { getArmorSlotKind, scoreArmorPiece } from "../../knowledge/combat.js";
import { FOOD_REGEN_MINIMUM, pickBestSafeFoodFromCounts } from "../../knowledge/items.js";
import { withinEvasionRange } from "../../observation/read/threats.js";
import type { AtomicActionParams } from "../../shared/actions.js";
import { formatHealthValue } from "../../shared/mineflayer_ext.js";
import { coordinate, makeTopic, type MenuBuilderContext } from "./context.js";

function offerConsumption(
  ctx: MenuBuilderContext,
  id: string,
  label: string,
  params: AtomicActionParams,
  urgent: boolean,
) {
  ctx.act(id, label + " in place, hand busy", params, undefined, urgent, "survival");
  if (
    !ctx.view.mobility?.mounted &&
    (!ctx.allowed || ctx.allowed.has("reposition")) &&
    ctx.view.tacticalFooting?.adjacentStandingCells !== 0 &&
    ctx.danger.immediateThreats.some(withinEvasionRange)
  ) {
    ctx.act(
      id + ":evade",
      label + " with one evasive step if possible, hand busy",
      { ...params, mode: "evade" },
      undefined,
      urgent,
      "survival",
    );
  }
}

export function offerFood(ctx: MenuBuilderContext) {
  const { view, available, reserve, hasDanger } = ctx;
  const name = view.bestSafeFood && available(view.bestSafeFood) > 0
    ? view.bestSafeFood
    : pickBestSafeFoodFromCounts(view.inventoryCounts, reserve);
  if (!name || ctx.actions.has("consume:" + name)) return;

  const food = view.food ?? 20;
  const hp = view.health ?? 20;
  if (food >= 20 || (food > FOOD_REGEN_MINIMUM && hp >= 18)) return;
  const needsRecovery = hasDanger && hp < 17 && (food < FOOD_REGEN_MINIMUM || (view.saturation ?? 0) <= 0.1);
  const urgent = food < 7 || hp <= 13 || needsRecovery;
  const recovery = food < FOOD_REGEN_MINIMUM
    ? `, food regen needs ${FOOD_REGEN_MINIMUM}`
    : hasDanger && hp <= 13 ? ", fast regen needs full food and saturation" : "";
  const vitals = urgent ? `HP=${formatHealthValue(hp)}/${formatHealthValue(view.maxHealth ?? 20)}, ` : "";
  offerConsumption(
    ctx,
    "eat:" + name,
    `Eat ${name} (${vitals}food=${food}/20${recovery})`,
    { action: "use", target: name },
    urgent,
  );
}

export function offerSurvivalAndWindow(ctx: MenuBuilderContext): void {
  const { view, params, destination, allowed, hasDanger, topics, available, add, act, move } = ctx;

  const approach = ctx.approach;
  const hold = approach && !approach.reached
    ? `Wait here, ${approach.distance.toFixed(1)} blocks away from the ${params.activity === "guard" ? "post" : "destination"}. This interrupts walking.`
    : "Stay here and observe. Leave others room.";
  const consequence = ctx.companionRisk?.hasRangedLine
    ? ` ${ctx.companionRisk.player} is in a ranged threat's line of fire.`
    : "";
  add("rest", "hold_position", hold + consequence, { kind: "hold" });
  if (view.hazards.includes("in_lava")) {
    add(
      "survival",
      "escape_lava",
      "Escape lava onto the nearest safe dry ground or water",
      { kind: "escape" },
      undefined,
      true,
      "survival",
    );
  }
  // Only offer `extinguish_self` when physically executable (water bucket or nearby water for fire,
  // or stepping off a hazardous block/powder snow) — prevents dry-land fire spin loops.
  const canDouseFire =
    view.onFire && !view.hasFireResistance && (view.hasWaterBucket || view.waterNearby);
  const canStepOffHazard =
    view.hazards.includes("hazard_block_contact") || view.freezing;
  if (canDouseFire || canStepOffHazard) {
    act(
      "extinguish_self",
      canDouseFire
        ? "Extinguish fire (step into water or quick water-bucket douse & scoop)"
        : "Step off hazardous surface block",
      { action: "extinguish" },
      undefined,
      true,
      "survival",
    );
  }
  if (view.isSubmerged || view.breathing.feetInWater || view.hazards.includes("in_water")) {
    if (view.isSubmerged !== false) {
      add(
        "survival",
        "surface",
        view.hazards.includes("low_oxygen")
          ? "Swim up to the surface for air (low oxygen)"
          : "Swim up for air",
        { kind: "surface" },
        undefined,
        true,
        "survival",
      );
    }
    // Cap water exit options to the 4 nearest safe dry landings (prevents 121-cell option flood).
    const safeExits = view.airSpaces
      .filter((cell) => !HAZARD_BLOCK_NAMES.has(cell.ground))
      .sort((a, b) => a.pos.distanceTo(view.position) - b.pos.distanceTo(view.position))
      .slice(0, 4);
    for (const { pos, ref, ground } of safeExits) {
      move(
        "exit",
        "exit:" + coordinate(pos),
        `Swim out over ${ground} at ${coordinate(pos)}`,
        { ref, pos, block: "air" },
        true,
        "survival",
      );
    }
  }
  if (view.mountedVehicle) {
    act(
      "dismount",
      hasDanger ? "Dismount vehicle (exposed threats nearby)" : "Dismount",
      { action: "dismount" },
      undefined,
      hasDanger,
      hasDanger ? "survival" : "assignment_primary",
    );
  }
  // Survival gear readiness: offer `equip_gear` whenever carrying better armor, shield, or totem during danger.
  if (hasDanger) {
    const equippedScores = new Map<string, number>();
    for (const piece of view.armorDetail) {
      const scored = scoreArmorPiece(piece);
      if (scored) equippedScores.set(scored.slot, scored.score);
    }
    const hasBetterArmor = Object.keys(view.inventoryCounts).some((name) => {
      const slot = getArmorSlotKind(name);
      if (!slot) return false;
      const candidateScore = scoreArmorPiece({ name })?.score ?? 0;
      return candidateScore > (equippedScores.get(slot) ?? 0);
    });
    const needsOffhandUpgrade =
      ((view.health ?? 20) <= 10 &&
        view.hasTotemInInventory &&
        view.offhandItem !== "totem_of_undying") ||
      (view.hasShieldInInventory &&
        view.offhandItem !== "shield" &&
        view.offhandItem !== "totem_of_undying");
    if (hasBetterArmor || needsOffhandUpgrade) {
      act(
        "equip_gear",
        "Equip best armor and ready offhand shield/totem for combat",
        { action: "equip_gear" },
        undefined,
        true,
        "survival",
      );
    }
  }
  // L2 Suffocation / Entanglement self-rescue (gravel cave-in, cobweb, powder snow, leaves).
  if (view.mobility?.suffocating_or_trapped?.blocked) {
    act(
      "escape_entrapment",
      `Break entrapping ${view.mobility.suffocating_or_trapped.block_name ?? "block"} to avoid suffocation`,
      { action: "move_to", mode: "escape_entrapment" },
      undefined,
      true,
      "survival",
    );
  }
  const hp = view.health ?? 20;
  const maxHp = view.maxHealth ?? 20;
  if (hp <= Math.max(12, maxHp * 0.6)) {
    const apple = ["enchanted_golden_apple", "golden_apple"].find(name => available(name) > 0);
    if (apple) {
      offerConsumption(
        ctx,
        "consume:" + apple,
        `Eat ${apple} for absorption and regeneration (HP=${formatHealthValue(hp)}/${formatHealthValue(maxHp)})`,
        { action: "consume", target: apple },
        hp <= Math.max(10, maxHp * 0.5),
      );
    }
  }
  if (available("potion") > 0) {
    for (const { slot, potion } of view.remedies ?? []) {
      const fire = potion.endsWith("fire_resistance");
      if (fire ? !view.onFire || view.hasFireResistance : hp > 13) continue;
      const id = "consume:potion:" + potion;
      if (ctx.actions.has(id)) continue;
      offerConsumption(
        ctx,
        id,
        `Drink ${potion} from slot ${slot}`,
        { action: "consume", target: "potion", slot, properties: { potion } },
        hp <= 10 || fire,
      );
    }
  }
  if (available("honey_bottle") > 0 && view.activeEffects.some((e) => e.name === "poison")) {
    offerConsumption(
      ctx, "consume:honey_bottle", "Drink honey to clear poison and retain other effects",
      { action: "consume", target: "honey_bottle" }, true,
    );
  }
  if (available("milk_bucket") > 0 && view.hasNegativeEffect) {
    offerConsumption(
      ctx, "consume:milk_bucket", "Drink milk to clear all effects, including beneficial ones",
      { action: "consume", target: "milk_bucket" },
      view.activeEffects.some((e) => e.name === "poison" || e.name === "wither"),
    );
  }
  // Corpse recovery is a deliberate tactical action (respects `params.allowed` and never hijacks
  // an unrelated travel `destination` such as heading home to a warehouse).
  const destinationConflictsWithCorpse = Boolean(
    destination &&
      view.lastDeath &&
      !allowed?.has("recover_corpse") &&
      Math.hypot(
        destination.x - view.lastDeath.pos.x,
        destination.y - view.lastDeath.pos.y,
        destination.z - view.lastDeath.pos.z,
      ) > 16,
  );
  if (
    view.lastDeath &&
    !view.lastDeath.recovered &&
    view.lastDeath.missing_items_count > 0 &&
    view.lastDeath.distance_m !== null &&
    !destinationConflictsWithCorpse
  ) {
    const deathCoord = coordinate(view.lastDeath.pos);
    // Quantize despawn ETA to 30s buckets so per-second countdown churn never busts steady-state continuation.
    const bucketedEta =
      view.lastDeath.despawn_eta_s !== null
        ? Math.max(30, Math.ceil(view.lastDeath.despawn_eta_s / 30) * 30)
        : null;
    const etaLabel = bucketedEta !== null ? `, despawn ~${bucketedEta}s` : "";
    act(
      "recover_corpse",
      `Recover dropped corpse gear (${view.lastDeath.missing_items_count} missing items @ ${deathCoord}, ${view.lastDeath.distance_m}m${etaLabel})`,
      { action: "recover_corpse", pos: view.lastDeath.pos },
      { ref: null, pos: view.lastDeath.pos },
      false,
      "assignment_primary",
    );
  }
  if (view.window) {
    act("window:close", "Close the current window", { action: "window", mode: "close" });
    const pinnedSlot = typeof params.window_slot === "number" ? params.window_slot : undefined;
    // Offer clickable GUI slots when Brain explicitly authorized `window` or pinned a slot;
    // unapproved plugin/shop popups only offer `window:close` + `topics.window` for safety.
    if (pinnedSlot !== undefined || allowed?.has("window")) {
      for (const { slot, item: slotItemName, count: slotCount } of view.window.slots) {
        if (pinnedSlot !== undefined && pinnedSlot !== slot) continue;
        act("window:" + slot, `Click ${slotItemName} ×${slotCount} in slot ${slot}`, {
          action: "window",
          mode: "click",
          slot,
        });
      }
    }
    topics.window = makeTopic(
      `Check the meaning of ${view.openWindowTitle} and any cost before confirming a choice.`,
    );
  }
}
