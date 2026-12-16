/**
 * Projection Menu (`projection/menu/social.ts`) — Companion follow/spacing/gifts, orthogonal
 * combat options (`shoot:<id>`, `melee:<id>`, `reposition`, `retreat`), injured teammate aid,
 * and nearby item drops.
 */

import { getMobCombatProfile } from "../../knowledge/combat.js";
import { coordinate, point, type MenuBuilderContext, type Target } from "./context.js";

/** Raw bulk mining/terrain rubble suppressed from unrequested `give:<player>:<item>` menu noise. */
const UNREQUESTED_GIFT_RUBBLE = new Set([
  "cobblestone",
  "cobbled_deepslate",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "gravel",
  "sand",
  "red_sand",
  "stone",
  "deepslate",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "calcite",
  "dripstone_block",
  "netherrack",
  "basalt",
  "blackstone",
  "soul_sand",
  "soul_soil",
  "end_stone",
  "rotten_flesh",
  "spider_eye",
  "poisonous_potato",
  "wheat_seeds",
  "beetroot_seeds",
  "melon_seeds",
  "pumpkin_seeds",
  "flint",
  "clay_ball",
  "snowball",
]);

function isGiftWorthyOption(
  material: string,
  explicitItem: string | null,
  heldItem: string | null,
  distinctInventoryCount: number,
): boolean {
  if (explicitItem === material || heldItem === material || distinctInventoryCount <= 4) {
    return true;
  }
  if (
    UNREQUESTED_GIFT_RUBBLE.has(material) ||
    material.endsWith("_leaves") ||
    material.endsWith("_sapling")
  ) {
    return false;
  }
  return true;
}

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
    const target: Target = { player: name, ref: player.ref, pos: point(player.pos) };
    gaze.set("at_" + name, target);
    gaze.set("with_" + name, target);
    gazeChoices["at_" + name] =
      player.relative_dir === "ahead"
        ? `Focus directly on ${name}, already ahead of you`
        : `Turn to glance at ${name} (${player.relative_dir})`;
    gazeChoices["with_" + name] = `Look where ${name} looks (${player.looking_at})`;
    if (!params.partner || params.partner === name) {
      move(
        "follow",
        "follow:" + name,
        `Walk with ${name}, continuously match their movement and leave personal space`,
        target,
      );
    }
    const horizDist = Math.hypot(
      player.pos.x - view.position.x,
      player.pos.z - view.position.z,
    );
    if (horizDist > 2.6 || Math.abs(player.height_diff) > 1.7) {
      move("approach", "approach:" + name, "Get within talking distance of " + name, target);
    }
    if (player.distance_m < 10.5) {
      move("away", "away:" + name, "Give " + name + " more space", target);
    }
    const suppressOffTaskGive =
      (ctx.isActiveBuild || ctx.isActiveGather) &&
      !params.partner &&
      !ctx.allowed?.has("give") &&
      !item;
    if (
      !suppressOffTaskGive &&
      (!view.lastGiftTossAtMs || view.nowMs - view.lastGiftTossAtMs > 2_000) &&
      (!params.partner || params.partner === name)
    ) {
      const inventoryKeys = Object.keys(view.inventoryCounts);
      for (const material of inventoryKeys) {
        if ((item && material !== item) || available(material) < count) continue;
        if (!isGiftWorthyOption(material, item, view.heldItem, inventoryKeys.length)) continue;
        act(
          `give:${name}:${material}`,
          `Offer ${count} ${material} to ${name} by tossing`,
          { action: "give", player: name, target: material, count },
          target,
        );
      }
    }
  }
}

export function offerResponsesToEntities(ctx: MenuBuilderContext): void {
  const { view, danger, gaze, gazeChoices, available, move, act } = ctx;

  // Two distinct 3D survival movement primitives whenever active danger is present:
  // - `reposition`: short in-fight micro-positioning (3-8m cover, bow angle, potion sidestep, pit climb)
  // - `retreat`: full tactical disengagement (12-24m exit out of enclosed rooms / surrounds to open safety)
  // Skip unsolicited ground-combat movement while server-controlled flight is active (e.g. elevated
  // minigame camera or creative flight) unless directly taking close-range danger.
  if (
    !view.isFlying &&
    (danger.immediateThreats.length > 0 || view.incomingProjectiles.length > 0)
  ) {
    const top = danger.immediateThreats[0];
    const swellingCount = danger.immediateThreats.filter((h) => h.is_swelling).length;
    const footing = view.tacticalFooting;
    const terrainHint = footing?.isPitOrPocket
      ? " — climb out of pit/pocket to open high ground"
      : footing?.overhead === "low_overhang"
        ? " — step clear of low overhang"
        : footing && footing.rangedLosThreatCount > 0
          ? " — break ranged/potion line of sight or take cover"
          : "";
    const urgentReposition = swellingCount > 0 || view.incomingProjectiles.length > 0;
    if (urgentReposition || !view.repositionCoolingDown) {
      const repositionLabel =
        swellingCount > 0
          ? `Reposition clear of ${swellingCount} swelling creeper(s) & ${danger.immediateThreats.length} exposed threat(s) (3-8m)${terrainHint}`
          : top
            ? `Reposition in fight (3-8m; ${danger.immediateThreats.length} exposed threat(s), closest: ${top.display_name ?? top.name} ${top.distance.toFixed(1)}m ${top.relative_dir})${terrainHint}`
            : `Reposition clear of incoming ${view.incomingProjectiles[0]!.name} (3-8m)${terrainHint}`;
      act(
        "reposition",
        repositionLabel,
        { action: "reposition" },
        undefined,
        urgentReposition,
        "survival",
      );
    }

    const urgentRetreat =
      (view.health ?? 20) <= 10 ||
      danger.immediateThreats.length >= 3 ||
      (view.armorEquipped.length === 0 && danger.immediateThreats.length >= 2);
    const retreatContext =
      footing && footing.overhead !== "open_sky"
        ? " — exit enclosed room to open sky"
        : " — break contact toward open safe ground";
    act(
      "retreat",
      `Retreat / disengage (12-24m; ${danger.immediateThreats.length} exposed threat(s))${retreatContext}`,
      { action: "retreat" },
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
  for (const threat of danger.immediateThreats.slice(0, 6)) {
    if (threat.access === "unknown" || threat.access === "blocked_by_barrier") continue;
    const target: Target = { entity: threat.id, ref: threat.ref ?? null, pos: threat.pos };
    const elevNote =
      threat.height_diff >= 2
        ? `, +${threat.height_diff}m upstairs`
        : threat.height_diff <= -2
          ? `, ${threat.height_diff}m below`
          : "";
    const tags: string[] = [];
    if (threat.targeting_player) tags.push(`engaged near ${threat.targeting_player}`);
    if (threat.is_swelling) tags.push("swelling");
    if (threat.is_charging_ranged) tags.push("drawing ranged");
    if (threat.magic_splash) tags.push("magic potions bypass shield");
    if (threat.has_axe) tags.push("axe");
    if (threat.is_provoked) tags.push("provoked");
    tags.push(threat.access === "open_path" ? "open path" : threat.has_los ? "direct LOS" : "occluded");
    const detail = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const sameFloorTeammatePeel =
      Boolean(threat.targeting_player) && Math.abs(threat.height_diff) <= 2;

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
        `Shoot ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote})${detail}`,
        { action: "shoot", entity_id: threat.id, target: threat.name },
        target,
        threat.is_swelling || (sameFloorTeammatePeel && threat.distance <= 14),
        sameFloorTeammatePeel ? "aid" : "assignment_primary",
      );
      shootOffered++;
    }

    if (meleeOffered < 4) {
      act(
        "melee:" + threat.id,
        `Melee ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote})${detail}`,
        { action: "melee", entity_id: threat.id, target: threat.name },
        target,
        threat.is_swelling || (sameFloorTeammatePeel && threat.distance <= 8),
        sameFloorTeammatePeel ? "aid" : "assignment_primary",
      );
      meleeOffered++;
    }

    // Fulfill gaze axis promise: expose top 2 immediate threats as explicit gaze targets.
    if (gaze.size < 40 && danger.immediateThreats.indexOf(threat) < 2) {
      const gazeId = `threat:${threat.id}`;
      gaze.set(gazeId, target);
      gazeChoices[gazeId] =
        `Watch threat ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir}${elevNote})`;
    }
  }

  // Companion healing / supply aid when a nearby player just took damage and bot has surplus supplies.
  const hurtCompanionName =
    view.companionUnderAttack?.player ??
    view.recentStimuli.find((s) => s.kind === "player_hurt" && s.age_ms <= 8_000)?.speaker ??
    null;
  if (hurtCompanionName) {
    const mate = view.players.find((p) => p.username === hurtCompanionName);
    const hasAidSupply =
      available("splash_potion") > 0 ||
      available("golden_apple") > 0 ||
      (view.bestSafeFood !== null && available(view.bestSafeFood) >= 2);
    if (mate && mate.distance_m <= 16 && hasAidSupply) {
      act(
        `aid_heal:${mate.username}`,
        `Aid injured teammate ${mate.username} (${mate.distance_m.toFixed(1)}m) with healing/food supply`,
        { action: "aid_heal", player: mate.username },
        { player: mate.username, ref: mate.ref, pos: point(mate.pos) },
        true,
        "aid",
      );
    }
  }

  // Suppress redundant 20-36 single-drop `collect:<id>` spam right next to an active death site
  // because `recover_corpse` sweeps all corpse drops in one clean batch.
  const corpseSweepActive = Boolean(
    view.lastDeath &&
      !view.lastDeath.recovered &&
      view.lastDeath.missing_items_count > 0 &&
      view.lastDeath.distance_m !== null &&
      view.lastDeath.distance_m <= 16,
  );
  const trappedValuableDrops: typeof view.drops = [];
  for (const drop of view.drops) {
    if (corpseSweepActive && view.lastDeath && drop.pos.distanceTo(view.lastDeath.pos) <= 10) {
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
    const cluster = trappedValuableDrops.filter((d) => d.pos.distanceTo(lead.pos) <= 4.5);
    const totalCount = cluster.reduce((sum, d) => sum + (d.count ?? 1), 0);
    const names = [...new Set(cluster.map((d) => d.item_name ?? "item"))].slice(0, 3).join(", ");
    const dy = Math.round(lead.pos.y - view.position.y);
    const coord = coordinate(leadPos);
    act(
      `excavate_drops:${coord}`,
      `Tunnel safely to recover ${totalCount} trapped ${names} drop(s) behind solid rock @${coord} (${lead.distance_m}m, dy=${dy >= 0 ? "+" : ""}${dy})`,
      { action: "mine", mode: "recover_drops", pos: leadPos },
      { ref: null, pos: leadPos },
    );
  }
}
