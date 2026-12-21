/**
 * Projection Menu (`projection/menu/social.ts`) — Companion follow/spacing/gifts, orthogonal
 * combat options (`shoot:<id>`, `melee:<id>`, `shield:<id>`, `reposition`, `retreat`), injured teammate aid,
 * and nearby item drops.
 */

import { ATTACK_START_RANGE } from "../../shared/actions.js";
import { inApproachRange } from "../../shared/coords.js";
import { assistsPartner, FOLLOW_DISTANCE } from "../../shared/activity.js";
import { DIRECT_IMPACT_PROJECTILES } from "../../knowledge/entities.js";
import type { HostileInfo, IncomingProjectileInfo } from "../../observation/read/threats.js";
import { threatensSelf } from "../../observation/read/companion.js";
import { getMobCombatProfile, isSword, remainingMeleeCooldownMs } from "../../knowledge/combat.js";
import { mayBreakOnStrike, selectMeleeEquipment } from "../../observation/read/inventory.js";
import type { ItemRichInfo } from "../../observation/decode/items.js";
import { compareExposures, describeDirectClose } from "../threat_summary.js";
import { coordinate, type MenuBuilderContext, type Target } from "./context.js";

function isValuableOrNeededDrop(
  itemName: string | null,
  neededMaterials: Map<string, number>,
  explicitItem: string | null,
): boolean {
  if (!itemName) return true;
  if (itemName === explicitItem || neededMaterials.has(itemName)) return true;
  return (
    itemName.startsWith("raw_") ||
    itemName.endsWith("_ore") ||
    itemName.endsWith("_ingot") ||
    itemName.endsWith("_pickaxe") ||
    itemName.endsWith("_sword") ||
    itemName.endsWith("_axe") ||
    itemName.endsWith("_shovel") ||
    itemName.endsWith("_helmet") ||
    itemName.endsWith("_chestplate") ||
    itemName.endsWith("_leggings") ||
    itemName.endsWith("_boots") ||
    itemName === "diamond" ||
    itemName === "emerald" ||
    itemName === "coal" ||
    itemName === "redstone" ||
    itemName === "lapis_lazuli" ||
    itemName === "ancient_debris" ||
    itemName === "netherite_scrap" ||
    itemName === "amethyst_shard" ||
    itemName === "totem_of_undying" ||
    itemName === "shield" ||
    itemName === "bow" ||
    itemName === "ender_pearl" ||
    itemName === "blaze_rod"
  );
}

export function offerCompanionship(ctx: MenuBuilderContext): void {
  const { view, params, item, count, gaze, gazeChoices, available, act, move } = ctx;

  for (const player of view.players) {
    const name = player.username;
    const target: Target = { player: name, ref: player.ref, pos: player.pos };
    gaze.set("at_" + name, target);
    gaze.set("with_" + name, target);
    gazeChoices["at_" + name] =
      player.relative_dir === "ahead"
        ? `Focus directly on ${name}, already ahead of you`
        : `Turn to glance at ${name} (${player.relative_dir})`;
    gazeChoices["with_" + name] = `Look where ${name} looks (${player.looking_at})`;
    const exposure = params.partner === name ? ctx.companionRisk : undefined;
    if ((!params.partner || params.partner === name) && params.activity !== "guard") {
      move(
        "follow",
        "follow:" + name,
        `Walk with ${name}, continuously match their movement and leave personal space`,
        target,
      );
    }
    if (!inApproachRange(view.position, player.pos)) {
      // This walk ends near the player. It neither intercepts attacks nor finds shelter.
      move(
        "approach",
        "approach:" + name,
        exposure
          ? `Regroup with ${name} (${player.distance_m}m away). Movement only, they may still be exposed`
          : "Get within talking distance of " + name,
        target,
        Boolean(exposure?.hurt),
        exposure ? "aid" : undefined,
      );
    }
    if (view.position.distanceTo(player.pos) < 10.5) {
      move("away", "away:" + name, "Give " + name + " more space", target);
    }
    if (
      item &&
      params.partner === name &&
      !player.tossBlocked &&
      ctx.allowed?.has("give") &&
      !params.transfer &&
      available(item) >= count &&
      (!view.lastGiftTossAtMs || view.nowMs - view.lastGiftTossAtMs > 2_000)
    ) {
      act(
        `give:${name}:${item}`,
        `Offer ${count} ${item} to ${name} by tossing`,
        { action: "give", player: name, target: item, count },
        target,
      );
    }
  }
}

export function describeIncoming(shot: IncomingProjectileInfo) {
  const recipient = shot.target === "self" ? "you" : shot.target;
  return `incoming ${shot.name} toward ${recipient} (~${Math.round(shot.eta_ms)}ms)`;
}

function describeMelee(threat: HostileInfo) {
  const name = threat.display_name ?? threat.name;
  const melee = threat.melee;
  switch (melee?.opening) {
    case "clear":
      return `Strike ${name} in reach`;
    case "out_of_reach": {
      const gap = melee.minimum_approach_m > 0
        ? `at least ${melee.minimum_approach_m.toFixed(1)}m`
        : "the last gap";
      const step = melee.strike_step_m === undefined
        ? ""
        : ` (one step ~${melee.strike_step_m.toFixed(1)}m has a clear angle)`;
      return `Close ${gap}${step} and strike ${name}`;
    }
    case "player_in_way":
      return `Find an angle past a player to strike ${name}`;
    case "angle_needed":
      return `Seek a clear angle to strike ${name}`;
    default:
      return `Approach ${name} and check reach before striking`;
  }
}

interface MeleeHand {
  item?: ItemRichInfo;
  heldItem?: string;
  cost?: string;
}

/** Bind a reserve by name so the action cannot reselect an unsafe sword. */
function meleeHands(gear: ReturnType<typeof selectMeleeEquipment>, threat: HostileInfo) {
  const { weapon, tool, alternatives } = gear;
  const preferred = alternatives ? selectMeleeEquipment(alternatives, threat.name).weapon : weapon;
  const sword = isSword(preferred?.name) && threat.melee?.opening === "clear" && threat.melee.sword;
  const hands: MeleeHand[] = [];
  if (sword === "unsafe") {
    const reserves = alternatives?.filter(item => !isSword(item.name)) ?? [];
    const reserve = selectMeleeEquipment(reserves, threat.name).weapon;
    if (reserve) hands.push({ item: reserve, heldItem: reserve.name });
  } else {
    hands.push({ item: preferred, cost: sword ? "sprint avoids sweeping a player" : undefined });
  }
  const first = hands[0]?.item;
  if (tool && (!first || mayBreakOnStrike(first))) {
    hands.push({ item: tool, heldItem: tool.name, cost: "harder hits than unarmed, slower, tool wear" });
  }
  return hands;
}

export function offerResponsesToEntities(ctx: MenuBuilderContext): void {
  const { view, danger, gaze, gazeChoices, available, move, act } = ctx;
  const partner = view.players.find(player => player.username === ctx.params.partner);

  if (
    !view.isFlying &&
    (danger.immediateThreats.length > 0 || view.incomingProjectiles.length > 0)
  ) {
    const swellingCount = danger.immediateThreats.filter((h) => h.is_swelling).length;
    const footing = view.tacticalFooting;
    const incoming = view.incomingProjectiles.find(shot =>
      shot.target === "self" || !DIRECT_IMPACT_PROJECTILES.has(shot.name),
    );
    const urgentReposition = swellingCount > 0 || incoming !== undefined;
    if (urgentReposition || !view.repositionCoolingDown) {
      const conditions = [
        swellingCount && `${swellingCount} swelling`,
        incoming && describeIncoming(incoming),
        footing?.isPitOrPocket && "pit/pocket",
        footing?.overhead === "low_overhang" && "low ceiling",
        footing?.rangedLosThreatCount && `${footing.rangedLosThreatCount} open firing line(s)`,
      ].filter(Boolean);
      const nearby = assistsPartner(ctx.params) ? partner?.username : undefined;
      const step = nearby ? `Reposition yourself near ${nearby}` : "Reposition yourself 3–8m";
      const cost = "No strike, may put enemies farther out of reach";
      const exposure = nearby && (ctx.companionRisk?.hasRangedLine
        ? `An open line to ${nearby} can remain`
        : `${nearby} may still be exposed`);
      act(
        "reposition",
        [step, cost, exposure, conditions.join(", ")].filter(Boolean).join(". "),
        { action: "reposition", player: nearby },
        undefined,
        urgentReposition,
        "survival",
      );
    }

    const urgentRetreat =
      (view.health ?? 20) <= 10 ||
      danger.immediateThreats.length >= 3 ||
      (view.armorEquipped.length === 0 && danger.immediateThreats.length >= 2);
    act(
      "retreat",
      `Retreat to break contact (aim for 12–24m, ${danger.immediateThreats.length} exposed threat(s))` +
        (ctx.params.partner ? `. You may leave ${ctx.params.partner} exposed` : ""),
      { action: "retreat", player: ctx.params.partner },
      undefined,
      urgentRetreat,
      "survival",
    );
  }

  // Expose orthogonal `shoot:<id>` (pure ranged, never charges upstairs) and `melee:<id>` (CQC)
  // strictly for physically reachable (`direct_los` | `open_path`) threats.
  const canUseRanged = view.hasRangedBow || available("trident") > 0;
  let shootOffered = 0;
  let meleeOffered = 0;
  let gazeOffered = 0;
  const readiness = ({ item, cost }: MeleeHand) => {
    const remaining = item?.durability_remaining;
    const delay = remainingMeleeCooldownMs(item?.name, view.lastSwingAt, view.nowMs);
    return [
      item?.name ?? "unarmed, low damage",
      cost,
      remaining !== undefined && remaining + " durability left",
      delay > 0 && "ready in " + delay + "ms",
    ]
      .filter(Boolean)
      .join(", ");
  };

  const injured = ctx.companionRisk?.hurt;
  const exposed = ctx.companionRisk?.exposureByThreat;
  const candidates = view.hostiles.filter(
    (threat) =>
      !threat.is_neutral &&
      (exposed?.has(threat.id) ||
        (danger.immediateThreats.includes(threat) &&
          ((!ctx.params.activity && ctx.params.protection !== "self") || threatensSelf(threat)))),
  );
  const competingExposure = partner && exposed?.size ? compareExposures(candidates, exposed) : undefined;
  const currentAttacker = (id: number) => injured?.attackerId === id && exposed?.has(id) === true;
  const contactDistance = (threat: (typeof candidates)[number]) =>
    Math.min(threat.distance, exposed?.get(threat.id)?.distance ?? Infinity);
  const urgency = (threat: (typeof candidates)[number]) =>
    threat.threat_score +
    (currentAttacker(threat.id) ? 25 : 0) +
    (contactDistance(threat) <= 3 ? 25 : 0);
  const exchange = (label: string, hits: { at_ms: number }[]) => {
    const ago = Math.max(0, (view.nowMs - hits.at(-1)!.at_ms) / 1000).toFixed(1);
    return label + (hits.length > 1 ? " ×" + hits.length + " recently, last " : " ") + ago + "s ago";
  };
  for (const threat of candidates.sort((a, b) => urgency(b) - urgency(a))) {
    const target: Target = { entity: threat.id, ref: threat.ref ?? null, pos: threat.pos };
    const exposure = exposed?.get(threat.id);
    const step = exposure?.shieldStep;
    const competing = competingExposure?.(threat.id);
    const { focus = "", tradeoff = "" } = competing ?? {};
    const hits = partner && threat.ref
      ? view.recentPartnerDamage?.filter(hit => hit.source_ref === threat.ref)
      : undefined;
    const partnerHit = hits?.length && partner
      ? exchange("hit " + partner.username, hits)
      : threat.targeting_player && "hit " + threat.targeting_player;
    const draw = threat.bow_release_in_ms !== undefined
      ? `bow release in ~${threat.bow_release_in_ms}ms`
      : threat.is_charging_ranged && "charging";
    if (step !== undefined && partner) {
      const name = partner.username;
      const approach = step ? "Step " + step + "m" : "Already aligned";
      const source = threat.display_name ?? threat.name;
      const contact = [partnerHit, draw].filter(Boolean).join(", ");
      act(
        "shield:" + threat.id,
        approach + ", shield " + name + " from " + source + (contact ? " (" + contact + ")" : "") +
          ". Can block incoming shots. You risk a hit. Repeat to hold, switching lowers the shield" + tradeoff,
        { action: "shield", entity_id: threat.id, player: name },
        { ...target, recipient: { name, ref: partner.ref } },
        true,
        "aid",
      );
    }
    if (threat.access === "unknown" || threat.access === "blocked_by_barrier") continue;
    const elevNote =
      threat.height_diff >= 2
        ? `, +${threat.height_diff}m upstairs`
        : threat.height_diff <= -2
          ? `, ${threat.height_diff}m below`
          : "";
    const tags: string[] = [];
    const dealt = threat.ref ? view.recentDamageDealt?.filter(hit => hit.target_ref === threat.ref) : undefined;
    if (threat.ref) {
      const taken = view.recentDamageTaken?.filter(hit => hit.source_ref === threat.ref);
      if (taken?.length) tags.push(exchange("hit you", taken));
      if (dealt?.length) tags.push(exchange("you hit it", dealt));
    }
    if (threat.is_ranged && threat.has_los) tags.push("open line to you");
    if (partnerHit) tags.push(partnerHit);
    if (exposure) {
      const relation = exposure.rangedLine ? "open line to" : "from";
      tags.push(`${exposure.distance.toFixed(1)}m ${relation} ${exposure.player}`);
    }
    if (view.offhandItem === "shield")
      tags.push(view.shieldCooldownMs > 0 ? `shield ready in ${Math.ceil(view.shieldCooldownMs / 1000)}s` : "shield equipped");
    if (threat.is_swelling) tags.push("swelling");
    if (draw) tags.push(draw);
    if (threat.magic_splash) tags.push("magic potions bypass shield");
    if (threat.has_axe) tags.push("axe");
    if (threat.is_provoked) tags.push("provoked");
    tags.push(threat.access === "open_path" ? "open path" : threat.has_los ? "direct LOS" : "occluded");
    const detail = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const protect = exposed?.has(threat.id);
    const imminent =
      competing?.intercept === true ||
      threat.is_swelling ||
      contactDistance(threat) <= 3.6 ||
      exposure?.rangedLine === true ||
      currentAttacker(threat.id);

    const profile = getMobCombatProfile(threat.name, threat.has_axe);
    const canShootThreat =
      canUseRanged &&
      profile.allowArrows &&
      threat.distance <= 28 &&
      (threat.has_los === true ||
        (threat.access === "open_path" && Math.abs(threat.height_diff) <= 3 && threat.distance <= 18));
    if (canShootThreat && shootOffered < 4) {
      act(
        "shoot:" + threat.id,
        `${focus}Shoot ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote})${detail}${tradeoff}`,
        { action: "shoot", entity_id: threat.id, target: threat.name },
        target,
        imminent,
        protect ? "aid" : "survival",
      );
      shootOffered++;
    }

    if (
      meleeOffered < 4 &&
      threat.distance <= ATTACK_START_RANGE.melee &&
      (threat.distance <= 12 || protect) &&
      (Math.abs(threat.height_diff) <= 3 || threat.access === "open_path")
    ) {
      const attack = { action: "melee" as const, entity_id: threat.id, target: threat.name };
      let pursuit = "";
      if (partner && assistsPartner(ctx.params)) {
        const separation = threat.pos.distanceTo(partner.pos);
        if (Math.max(separation, view.position.distanceTo(partner.pos)) > FOLLOW_DISTANCE) {
          const gap = partner.distance_m.toFixed(1) + "m";
          pursuit = exposure
            ? `. You are ${gap} from ${partner.username}`
            : `. Target ${separation.toFixed(1)}m from ${partner.username}, you are ${gap} away`;
        }
      }
      // After confirmed contact the next commitment competes with the
      // other exposed line. Leave both subjects selectable by identity.
      const followUp = competing && dealt?.some(hit => hit.via === "direct");
      const closing = competing && partner
        ? describeDirectClose(view.position, threat, competing.other, partner)
        : "";
      const engagement = followUp ? "Follow up your hit. " : "";
      const hands = meleeHands(view.meleeEquipment, threat);
      for (const hand of hands) {
        const item = hand.heldItem;
        act(
          "melee:" + threat.id + (followUp ? ":follow_up" : "") + (item ? ":" + item : ""),
          `${focus}${closing}${engagement}${describeMelee(threat)} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote}, ${readiness(hand)})${detail}${pursuit}${tradeoff}`,
          item ? { ...attack, held_item: item } : attack,
          target,
          imminent,
          protect ? "aid" : "survival",
        );
      }
      if (hands.length) meleeOffered++;
    }

    // Offer the most urgent reachable threats first, including threats to the companion.
    if (gaze.size < 40 && gazeOffered < 2) {
      gazeOffered++;
      const gazeId = `threat:${threat.id}`;
      gaze.set(gazeId, target);
      gazeChoices[gazeId] =
        `Watch threat ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote})`;
    }
  }

  // Approach is its own choice. Neither emergency action pursues a moving target.
  if (partner && assistsPartner(ctx.params) && view.immediateAid) {
    const name = partner.username;
    const target = { player: name, ref: partner.ref, pos: partner.pos };
    const { food, splash } = view.immediateAid;
    if (food) {
      act(
        "aid_heal:" + name,
        `Toss one ${food.name} to ${name} on clear ground. They must pick it up and eat it`,
        { action: "aid_heal", player: name, target: food.name, slot: food.slot },
        target,
        true,
        "aid",
      );
    }
    if (splash?.potion) {
      act(
        "aid_heal:" + name + ":splash",
        `Use one ${splash.potion} splash at ${name}'s feet. Clear line, no visible enemy in the area`,
        { action: "aid_heal", player: name, target: splash.name, slot: splash.slot,
          properties: { potion: splash.potion } },
        target,
        true,
        "aid",
      );
    }
  }

  // A recovery covers missing gear only. Other drops may still serve the active task.
  const corpseSweepActive = Boolean(
    view.lastDeath &&
      !view.lastDeath.recovered &&
      view.lastDeath.missing_items_count > 0 &&
      view.lastDeath.distance_m !== null &&
      view.lastDeath.distance_m <= 16,
  );
  const trappedValuableDrops: typeof view.drops = [];
  for (const drop of view.drops) {
    if (
      corpseSweepActive &&
      view.lastDeath &&
      drop.item_name &&
      view.lastDeath.missing_items?.[drop.item_name] &&
      !drop.behind_solid_wall &&
      drop.pos.distanceTo(view.lastDeath.pos) <= 9.5
    ) {
      continue;
    }
    if (
      view.freeSlots === 0 &&
      !view.stacks.some((s) => s.name === drop.item_name && (s.room === null || s.room > 0))
    ) {
      continue;
    }
    const dropCell = drop.pos.floored();
    if (view.isUnreachableBlock?.(dropCell)) {
      continue;
    }
    if (drop.behind_solid_wall) {
      if (
        ctx.params.excavation &&
        view.bestPickaxe !== null &&
        drop.distance_m <= 14 &&
        isValuableOrNeededDrop(drop.item_name, ctx.neededMaterials, ctx.item)
      ) {
        trappedValuableDrops.push(drop);
      }
      continue;
    }
    const wanted = drop.item_name ? ctx.neededMaterials.get(drop.item_name) : undefined;
    const demand = ctx.isActiveBuild || ctx.isActiveGather
      ? `, carry ${available(drop.item_name ?? "")}, direct shortage ${wanted ?? 0}`
      : "";
    move(
      "collect",
      "collect:" + drop.id,
      `Collect ${drop.count ?? "?"} ${drop.item_name ?? "unknown drop"} at ${coordinate(drop.pos.floored())} (${drop.distance_m.toFixed(1)}m${demand})`,
      { entity: drop.id, ref: drop.ref, pos: drop.pos },
    );
  }
  if (trappedValuableDrops.length > 0 && !ctx.isActiveBuild) {
    const lead = trappedValuableDrops[0]!;
    const leadPos = lead.pos.floored();
    const cluster = view.drops.filter((d) => d.pos.floored().equals(leadPos));
    const totalCount = cluster.reduce((sum, d) => sum + (d.count ?? 1), 0);
    const names = [...new Set(cluster.map((d) => d.item_name ?? "item"))].slice(0, 3).join(", ");
    const dy = Math.round(lead.pos.y - view.position.y);
    const coord = coordinate(leadPos);
    act(
      `excavate_drops:${coord}`,
      `Try to collect ${totalCount} trapped ${names} drop(s), cutting only within the authorized area @${coord} (${lead.distance_m}m, dy=${dy >= 0 ? "+" : ""}${dy})`,
      { action: "mine", mode: "recover_drops", pos: leadPos },
      { entity: lead.id, ref: lead.ref, pos: leadPos },
    );
  }
}
