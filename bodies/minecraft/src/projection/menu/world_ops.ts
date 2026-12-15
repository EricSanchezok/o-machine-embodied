/**
 * Projection Menu (`projection/menu/world_ops.ts`) — World interactables (chests, furnaces,
 * doors, beds, animals), resource/crop harvesting, inventory equip/eat/use/place, and crafting.
 */

import { getCropSpec } from "../../knowledge/agriculture.js";
import { ARROW_ITEM_NAMES, isValidFuel, pickBestSafeFoodFromCounts } from "../../knowledge/items.js";
import {
  COMPRESSIBLE_STORAGE_RECIPES,
  parseToolTier,
  pickaxeNameForTier,
  requiredPickaxeTierForBlock,
  TOOL_TIER_RANK,
} from "../../knowledge/resources.js";
import { formatHealthValue } from "../../shared/mineflayer_ext.js";
import { blockCenter, coordinate, makeTopic, point, type MenuBuilderContext, type Target } from "./context.js";

const UTILITY_PLACEABLE_ITEMS = new Set([
  "torch",
  "soul_torch",
  "lantern",
  "soul_lantern",
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "chest",
  "barrel",
]);

function isUtilityPlaceable(name: string): boolean {
  return UTILITY_PLACEABLE_ITEMS.has(name) || name.endsWith("_bed");
}

const HELD_USABLE_ITEMS = new Set([
  "water_bucket",
  "lava_bucket",
  "ender_pearl",
  "flint_and_steel",
  "fishing_rod",
  "spyglass",
  "firework_rocket",
  "wind_charge",
  "bone_meal",
  "splash_potion",
  "lingering_potion",
  "experience_bottle",
  "snowball",
  "egg",
  "goat_horn",
  "writable_book",
  "written_book",
  "map",
  "filled_map",
  "shears",
]);

function isEssentialSupplyItem(name: string): boolean {
  return (
    name === "torch" ||
    name === "arrow" ||
    name === "shield" ||
    name === "bow" ||
    name === "crafting_table" ||
    name === "bread" ||
    name === "golden_apple" ||
    name.startsWith("cooked_") ||
    name.endsWith("_pickaxe") ||
    name.endsWith("_axe") ||
    name.endsWith("_shovel") ||
    name.endsWith("_sword")
  );
}

function isLowStockEssential(name: string, carried: number): boolean {
  if (!isEssentialSupplyItem(name)) return false;
  if (name === "torch" || name === "bread" || name.startsWith("cooked_")) return carried < 8;
  if (name === "arrow") return carried < 16;
  return carried === 0;
}

export function offerInteractions(ctx: MenuBuilderContext): void {
  const {
    view,
    params,
    item,
    count,
    site,
    allowed,
    dense,
    isActiveBuild,
    isActiveGather,
    neededMaterials,
    available,
    atSite,
    mutable,
    actions,
    act,
    move,
  } = ctx;

  const isUndergroundNow = view.depthBand !== "surface";
  const accessibleInteractables =
    isUndergroundNow && !site
      ? view.interactables.filter((e) => Math.abs(e.pos.y - view.position.y) < 6)
      : view.interactables;
  const containerEntries = accessibleInteractables.filter((e) => e.category === "container");
  const isWarehouseScale = containerEntries.length >= 4 && !site;

  // High-leverage warehouse batch actions replace O(M x N) container x inventory Cartesian spam!
  if (containerEntries.length > 0) {
    const nearestContainer = containerEntries[0]!;
    const nearestPos = point(nearestContainer.pos);
    const nearestTarget: Target = {
      ref: nearestContainer.ref,
      pos: nearestPos,
      block: nearestContainer.target,
    };

    const hasDepositableInventory = Object.keys(view.inventoryCounts).some((n) => available(n) > 0);
    const wantWarehouseDeposit =
      hasDepositableInventory &&
      (isActiveBuild
        ? view.freeSlots <= 2
        : view.freeSlots <= 6 || Boolean(allowed?.has("chest")) || Boolean(site) || !item);
    if (wantWarehouseDeposit) {
      act(
        "warehouse:deposit_sorted",
        `Auto-sort carried loot into nearby Warehouse (${containerEntries.length} chest(s), ${view.freeSlots} free slot(s))`,
        { action: "chest", mode: "deposit_sorted" },
        nearestTarget,
      );
    }

    const restockItems: Record<string, number> = {};
    if (neededMaterials.size > 0 && params.allow_chest_restock !== false) {
      const aggregateKnown: Record<string, number> = {};
      for (const c of view.containers) {
        for (const [mat, qty] of Object.entries(c.items)) {
          aggregateKnown[mat] = (aggregateKnown[mat] ?? 0) + qty;
        }
      }
      for (const [mat, neededQty] of neededMaterials.entries()) {
        const stockHere = aggregateKnown[mat] ?? 0;
        if (stockHere > 0 && neededQty > 0) {
          restockItems[mat] = Math.min(neededQty, stockHere);
        }
      }
    }
    if (isActiveBuild && params.allow_chest_restock !== false && view.buildingSupplies) {
      for (const [mat, amount] of Object.entries(view.buildingSupplies.ingredients_in_known_chests)) {
        restockItems[mat] = (restockItems[mat] ?? 0) + amount;
      }
    }
    if (Object.keys(restockItems).length > 0) {
      const summary = Object.entries(restockItems)
        .slice(0, 4)
        .map(([k, v]) => `${k}×${v}`)
        .join(", ");
      act(
        "warehouse:restock",
        `Restock missing materials from Warehouse (${summary})`,
        { action: "chest", mode: "restock", items: restockItems },
        nearestTarget,
      );
    }

    const hasUninspectedContainer = containerEntries.some(
      (e) => !view.containers.some((c) => point(e.pos).equals(c.pos)),
    );
    if (isWarehouseScale && hasUninspectedContainer && !isActiveBuild) {
      act(
        "warehouse:audit",
        `Audit uninspected Warehouse chests (${containerEntries.length} nearby)`,
        { action: "chest", mode: "audit" },
        nearestTarget,
      );
    }
  }

  // O(1) brewing stand collection option when any tracked stand is ready (zero per-station Cartesian bloat!).
  const readyBrewingStands = (view.activeBrewingStands ?? []).filter(
    (s) => s.estimatedReadyAtMs <= view.nowMs && s.remainingSteps.length === 0,
  );
  if (readyBrewingStands.length > 0 && view.freeSlots > 0) {
    const firstStand = readyBrewingStands[0]!;
    const standNames = readyBrewingStands
      .slice(0, 2)
      .map((s) => `${s.containerKind}(${s.targetPotion})`)
      .join(", ");
    act(
      "brew:collect_ready",
      `Collect finished potions from ${readyBrewingStands.length} ready brewing stand(s) (${standNames})`,
      { action: "station", mode: "brewing_stand:collect" },
      { ref: null, pos: firstStand.pos, block: "brewing_stand" },
    );
  }

  for (const entry of accessibleInteractables) {
    const pos = point(entry.pos);
    const target: Target = {
      ref: entry.ref,
      pos,
      entity: entry.entity_id,
      block: entry.kind === "block" ? entry.target : undefined,
    };
    const key = entry.entity_id !== undefined ? "e" + entry.entity_id : coordinate(pos);
    const what = `${entry.display_name ?? entry.target} @${key} ${entry.distance_m}m`;
    // `interact`/`inspect`/`check` already walk within reach for mutable blocks; only emit
    // `approach:*` for entities (animals/villagers) or non-mutable blocks to eliminate 2x duplicates.
    if (
      entry.distance_m > 3 &&
      (entry.kind === "entity" || !mutable(pos)) &&
      (!isWarehouseScale || entry.category !== "container") &&
      (!(isActiveBuild || isActiveGather) ||
        (atSite(pos) && site) ||
        (entry.kind === "entity" && ctx.targetDropMobs.has(entry.target))) &&
      (!dense || (atSite(pos) && site) || entry.kind === "entity")
    ) {
      move("approach", "approach:" + key, "Approach " + what, target);
    }
    if (!mutable(pos)) continue;
    // Canonical door mode symmetry: `"open"` | `"closed"`.
    const mode = entry.open === undefined ? undefined : entry.open ? "closed" : "open";
    if (entry.category === "container") {
      const remembered = view.containers.find((c) => pos.equals(c.pos));
      const suppressIdleInspect =
        (isActiveBuild || isActiveGather) &&
        !site &&
        !allowed?.has("chest") &&
        (Boolean(remembered) || neededMaterials.size === 0);
      if (!suppressIdleInspect) {
        act("inspect:" + key, "Inspect " + what, { action: "chest", mode: "inspect", pos }, target);
      }
      // Targeted single-chest store ONLY when directive pins a specific item + exact site (zero M x N spam!).
      if (item && site && atSite(pos) && available(item) >= count) {
        act(
          `store:${key}:${item}`,
          `Put ${count} ${item} in ${what}`,
          { action: "chest", mode: "store", pos, target: item, count },
          target,
        );
      }
      const allowChestRestock = params.allow_chest_restock !== false;
      const skipRedundantBuildTake =
        (isActiveBuild || isActiveGather) &&
        !item &&
        !site &&
        !allowed?.has("chest") &&
        actions.has("warehouse:restock");
      if (
        !skipRedundantBuildTake &&
        (!isWarehouseScale || Boolean(item) || Boolean(site)) &&
        (allowChestRestock || allowed?.has("chest") || Boolean(item) || !isActiveBuild)
      ) {
        for (const [material, total] of Object.entries(remembered?.items ?? {})) {
          if (item && material !== item) continue;
          if (
            (isActiveBuild || isActiveGather) &&
            !allowed?.has("chest") &&
            !item &&
            !neededMaterials.has(material) &&
            !isLowStockEssential(material, available(material))
          ) {
            continue;
          }
          const neededQty = neededMaterials.get(material);
          const takeCount =
            neededQty !== undefined && !params.once
              ? Math.min(Math.max(1, neededQty), total, 2304)
              : count;
          if (total < takeCount) continue;
          act(
            `take:${key}:${material}`,
            `Take ${takeCount} ${material} from ${what} if still there`,
            { action: "chest", mode: "take", pos, target: material, count: takeCount },
            target,
          );
        }
      }
    } else {
      if (
        entry.category === "bed" &&
        !view.isNightOrDusk &&
        view.landmarks.some((mark) => mark.name === "respawn" && mark.pos.equals(pos))
      ) {
        continue;
      }
      const needsSmeltedMaterial =
        !isActiveGather ||
        Boolean(site) ||
        Boolean(allowed?.has("smelt")) ||
        view.smeltableNow.some((s) => neededMaterials.has(s.output));
      if (
        entry.category === "furnace" &&
        (!isActiveBuild || Boolean(site) || allowed?.has("smelt")) &&
        needsSmeltedMaterial
      ) {
        if (!isWarehouseScale || Boolean(site)) {
          act(
            "check:" + key,
            "Inspect furnace at " + key,
            { action: "smelt", mode: "check", pos },
            target,
          );
        }
        act(
          "collect_all_furnaces",
          item
            ? `Collect ${item} from nearby furnaces`
            : "Collect finished outputs from nearby furnaces",
          { action: "smelt", mode: "collect_all", ...(item ? { target: item } : {}) },
          target,
        );
        const fuel = Object.keys(view.inventoryCounts).find(
          (name) => isValidFuel(name) && available(name) > 0,
        );
        for (const { input, output } of view.smeltableNow) {
          const maxInput = available(input) - (input === fuel ? 1 : 0);
          if (!fuel || maxInput < 1) continue;
          const batchQty = Math.min(64, maxInput);
          act(
            `batch_smelt:${input}`,
            `Parallel-smelt ${batchQty} ${input} -> ${output} using nearby furnaces (${fuel})`,
            { action: "smelt", mode: "batch_smelt", target: input, count: batchQty, fuel },
            target,
          );
        }
      }
      const location = entry.kind === "entity" ? { entity_id: entry.entity_id } : { pos };
      const actionVerb =
        mode === "closed" ? "Close" : mode === "open" ? "Open" : "Interact with";
      // `craft:*` uses nearby crafting tables directly; furnaces use `batch_smelt`/`collect_all`.
      // Keep physical doors/gates and night/dusk beds reachable even during build/gather so
      // shelter control stays available without redundant crafting-table click clutter.
      const keepDoorOrNightBed =
        entry.category === "door" || (entry.category === "bed" && view.isNightOrDusk);
      const suppressFocusedInteract =
        (isActiveBuild || isActiveGather) &&
        !site &&
        !allowed?.has("interact") &&
        !keepDoorOrNightBed &&
        !(entry.category === "npc" && allowed?.has("trade"));
      if (
        !suppressFocusedInteract &&
        !((isActiveBuild || isActiveGather) && entry.target === "crafting_table" && !site) &&
        !(isWarehouseScale && entry.category === "furnace" && !site)
      ) {
        act(
          `interact:${entry.target}:${key}`,
          `${actionVerb} ${what}`,
          { action: "interact", target: entry.target, ...location, mode },
          target,
        );
      }
      if (entry.target === "sheep" && available("shears") > 0) {
        act(
          "shear:" + key,
          "Shear " + what,
          { action: "interact", target: "sheep", ...location, held_item: "shears" },
          target,
        );
      }
    }
  }
}

export function offerHarvest(ctx: MenuBuilderContext): void {
  const { view, params, item, site, building, hasBlueprintMaterialGap, available, mutable, act } =
    ctx;

  // During active construction, still allow harvesting whenever blueprint materials are short.
  if (params.build_revision !== undefined && !hasBlueprintMaterialGap) return;
  const hasUnreachedDestination = Boolean(
    ctx.destination &&
      (Math.hypot(ctx.destination.x + 0.5 - view.position.x, ctx.destination.z + 0.5 - view.position.z) >= 2.2 ||
        Math.abs(ctx.destination.y - view.position.y) > 1.5),
  );
  const travelHarvestCapOnly =
    hasUnreachedDestination &&
    !ctx.isActiveGather &&
    !ctx.isActiveBuild &&
    !site &&
    !ctx.allowed?.has("mine");

  // High-leverage regenerating contraption farming when directive targets an exact farm cell.
  if (site && (item === "cobblestone" || item === "stone" || item === "basalt" || ctx.neededMaterials.has("cobblestone"))) {
    const farmQty = Math.min(64, Math.max(8, ctx.neededMaterials.get(item ?? "cobblestone") ?? 16));
    act(
      `farm_cell:${coordinate(site)}`,
      `Farm regenerating ${item ?? "cobblestone"} cell @${coordinate(site)} (up to ${farmQty})`,
      { action: "mine", mode: "farm_cell", pos: site, target: item ?? undefined, count: farmQty },
      { ref: null, pos: site, block: item ?? "cobblestone" },
    );
  }

  // High-leverage O(1) polyculture harvest option replaces O(N) per-crop menu spam on real farms!
  const matureActionable = view.matureCrops.filter((c) => {
    const spec = getCropSpec(c.name);
    if (spec?.replantItem && params.replant === true && available(spec.replantItem) < 1) {
      return false;
    }
    return (
      mutable(c.pos) &&
      !building?.footprint?.has(coordinate(c.pos)) &&
      (!item || c.name.includes(item))
    );
  });
  const isFarmScale = matureActionable.length >= 4 && !site;
  if (matureActionable.length > 0 && !site && (!ctx.isActiveBuild || matureActionable.some((c) => ctx.neededMaterials.has(c.name)))) {
    const firstCrop = matureActionable[0]!;
    const cropTypes = [...new Set(matureActionable.map((c) => c.name))].slice(0, 4).join(", ");
    act(
      "farm:harvest_mature",
      `Harvest ${matureActionable.length} mature crop(s) nearby (${cropTypes}) and replant safely`,
      {
        action: "farm",
        mode: "harvest",
        ...(item ? { target: item } : {}),
        replant: params.replant !== false,
      },
      { ref: firstCrop.ref, pos: firstCrop.pos, block: firstCrop.name },
    );
  }

  // High-leverage ore-vein / tree / mob-drop options when directive has active inventory goals.
  const offeredVeinTargets = new Set<string>();
  const offeredTreeTargets = new Set<string>();
  const deepVeinBlocksOffered = new Set<string>();
  const carriedPickaxeTier = view.bestPickaxe ? parseToolTier(view.bestPickaxe.name) : "none";
  const carriedPickaxeRank = TOOL_TIER_RANK[carriedPickaxeTier];
  const hasPlanksForTableAndSticks =
    Object.keys(view.inventoryCounts).some((n) => n.endsWith("_planks") && available(n) >= 6) ||
    Object.keys(view.inventoryCounts).some((n) => n.endsWith("_log") && available(n) >= 2);
  const canAutoCraftStonePickaxe =
    (available("cobblestone") >= 3 || available("cobbled_deepslate") >= 3) &&
    (available("stick") >= 2 ||
      Object.keys(view.inventoryCounts).some((n) => n.endsWith("_planks") && available(n) >= 2)) &&
    (view.nearbyCraftingTable || available("crafting_table") > 0 || hasPlanksForTableAndSticks);
  const effectivePickaxeRank = Math.max(carriedPickaxeRank, canAutoCraftStonePickaxe ? TOOL_TIER_RANK.stone : 0);
  let missingVeinToolNotice: { block: string; required: string } | null = null;
  const canHarvestOreVeinNow = (oreBlock: string): boolean => {
    const req = requiredPickaxeTierForBlock(oreBlock);
    if (req === "none") return true;
    if (effectivePickaxeRank >= TOOL_TIER_RANK[req]) return true;
    if (!missingVeinToolNotice) {
      missingVeinToolNotice = { block: oreBlock, required: pickaxeNameForTier(req) };
    }
    return false;
  };

  // Deep cached ore-vein radar (44m): expose top 1-2 clearest 3D auto-stair veins for requested ores.
  if (!site && (view.deepOreVeins?.length ?? 0) > 0) {
    const actionableDeepVeins = (view.deepOreVeins ?? []).filter((vein) => {
      const anchorPos = point(vein.anchor);
      return (
        (vein.block === item || ctx.targetSourceBlocks.has(vein.block)) &&
        canHarvestOreVeinNow(vein.block) &&
        !view.isUnreachableBlock?.(anchorPos) &&
        mutable(anchorPos) &&
        !building?.footprint?.has(coordinate(anchorPos))
      );
    });
    for (const vein of actionableDeepVeins.slice(0, 2)) {
      const anchorPos = point(vein.anchor);
      const anchorCoord = coordinate(anchorPos);
      const dyText = `${vein.dy >= 0 ? "+" : ""}${vein.dy}`;
      const exposure = vein.exposed ? "exposed" : "buried 3D auto-stair";
      const hazard = vein.has_lava_hazard ? ", lava nearby" : "";
      offeredVeinTargets.add(vein.block);
      deepVeinBlocksOffered.add(vein.block);
      act(
        `mine_vein:${vein.block}:${anchorCoord}`,
        `Mine ${vein.block} vein (${vein.count} blocks, ${vein.distance_m}m ${vein.bearing ?? "here"}, dy=${dyText}, ${exposure}${hazard}) — auto 3D stairs, torches & drop sweep`,
        {
          action: "mine",
          mode: "vein",
          target: vein.block,
          pos: anchorPos,
          count: Math.min(24, Math.max(8, vein.count)),
        },
        vein.anchor_ref
          ? { ref: vein.anchor_ref, pos: anchorPos, block: vein.block }
          : { ref: null, pos: anchorPos },
      );
    }
  }

  const perMaterial = new Map<string, number>();
  // On farm-scale fields (>= 4 mature crops), suppress O(N) per-crop `mine:<crop>:*` flood.
  const harvestList = isFarmScale
    ? [...view.harvestableResources]
    : [...view.matureCrops, ...view.harvestableResources];
  const focusGatherHarvest = ctx.isActiveGather && !site && !ctx.allowed?.has("mine");
  const hasVisibleTargetResource =
    focusGatherHarvest &&
    (deepVeinBlocksOffered.size > 0 ||
      harvestList.some(
        (r) =>
          !view.isUnreachableBlock?.(r.pos) &&
          mutable(r.pos) &&
          !building?.footprint?.has(coordinate(r.pos)) &&
          !("near_build" in r && r.near_build) &&
          (r.name === item || ctx.targetSourceBlocks.has(r.name)),
      ));
  const lacksWoodForTools =
    !Object.keys(view.inventoryCounts).some(
      (n) => (n.endsWith("_log") || n.endsWith("_planks")) && available(n) > 0,
    ) && available("stick") < 2;
  const lacksLightFuel = available("torch") < 4 && available("coal") < 2;
  let ambientGatherBlocks = 0;

  for (const resource of harvestList) {
    const { name, pos, ref } = resource;
    if (view.isUnreachableBlock?.(pos)) continue;
    const cropSpec = getCropSpec(name);
    if (
      cropSpec?.replantItem &&
      params.replant === true &&
      available(cropSpec.replantItem) < 1
    ) {
      continue;
    }
    const matchesTargetMaterial = name === item || ctx.targetSourceBlocks.has(name);
    const isUnderfoot = pos.equals(view.position.floored().offset(0, -1, 0));
    if (
      !mutable(pos) ||
      building?.footprint?.has(coordinate(pos)) ||
      ("near_build" in resource && resource.near_build) ||
      (isUnderfoot && !matchesTargetMaterial && !site)
    ) {
      continue;
    }
    const isNeededPrereqResource =
      (lacksWoodForTools && name.endsWith("_log")) ||
      (lacksLightFuel && (name === "coal_ore" || name === "deepslate_coal_ore"));
    if (travelHarvestCapOnly) {
      // During open travel, keep nearest low-supply essentials (wood/coal/crops) gently available
      // without flooding the menu with ambient stone/ore blocks.
      if (!isNeededPrereqResource && !cropSpec) continue;
      if ((perMaterial.get(name) ?? 0) >= 1) continue;
    } else if (focusGatherHarvest && !matchesTargetMaterial && !isNeededPrereqResource && !cropSpec) {
      if (hasVisibleTargetResource) {
        // Keep at most 1 nearest exposed wood/coal support resource gently accessible instead of hard-zeroing.
        const isGeneralSupport = name.endsWith("_log") || name === "coal_ore" || name === "deepslate_coal_ore";
        if (!isGeneralSupport || (perMaterial.get(name) ?? 0) >= 1) continue;
      } else if (ambientGatherBlocks >= 6 || (perMaterial.get(name) ?? 0) >= 1) {
        continue;
      } else {
        ambientGatherBlocks++;
      }
    }
    if (name.endsWith("_ore") && !offeredVeinTargets.has(name)) {
      if (!canHarvestOreVeinNow(name)) continue;
      offeredVeinTargets.add(name);
      act(
        `mine_vein:${name}:${coordinate(pos)}`,
        `Mine entire connected ${name} vein safely @${coordinate(pos)} — auto 3D stairs, torches & drop sweep`,
        { action: "mine", mode: "vein", target: name, pos, count: 16 },
        { ref, pos, block: name },
      );
    } else if (name.endsWith("_log") && !offeredTreeTargets.has(name)) {
      offeredTreeTargets.add(name);
      act(
        `chop_tree:${name}:${coordinate(pos)}`,
        `Fell full wild ${name} tree @${coordinate(pos)}`,
        { action: "mine", mode: "tree", target: name, pos },
        { ref, pos, block: name },
      );
    }
    // During focused gathering, suppress redundant single-block `mine:<ore>:*` whenever
    // `mine_vein:<ore>` already covers it (eliminates S1 option ambiguity without losing capability).
    if (focusGatherHarvest && name.endsWith("_ore") && offeredVeinTargets.has(name) && !site) {
      continue;
    }
    const seen = perMaterial.get(name) ?? 0;
    const hasBatchMacro = offeredVeinTargets.has(name) || offeredTreeTargets.has(name);
    const perMaterialCap = hasBatchMacro ? 2 : 4;
    if (seen >= perMaterialCap && !site && !cropSpec) {
      continue;
    }
    perMaterial.set(name, seen + 1);
    act(
      `mine:${name}:${coordinate(pos)}`,
      `Harvest ${name} @${coordinate(pos)}`,
      { action: "mine", target: name, pos, count: 1, replant: params.replant === true },
      { ref, pos, block: name },
    );
  }

  if (missingVeinToolNotice && offeredVeinTargets.size === 0) {
    const { block, required } = missingVeinToolNotice;
    const carried = view.bestPickaxe?.name ?? "no pickaxe";
    ctx.topics.missing_tool = makeTopic(
      `Need ${required} to mine ${block} (carrying ${carried}, no reachable crafting_table to craft one) — return to surface/base or restock tools.`,
      "normal",
    );
  }

  // Offer active hunting (`hunt`) for nearby hostile/mob-drop goals when requested by directive.
  if (ctx.neededMaterials.size > 0 || ctx.allowed?.has("hunt")) {
    const filterByTargetMobs =
      ctx.isActiveGather && !ctx.allowed?.has("hunt") && ctx.targetDropMobs.size > 0;
    const seenHuntTargets = new Set<string>();
    for (const h of view.hostiles) {
      if (seenHuntTargets.has(h.name) || h.distance > 28) continue;
      if (filterByTargetMobs && !ctx.targetDropMobs.has(h.name)) continue;
      if (ctx.isActiveGather && !ctx.allowed?.has("hunt") && ctx.targetDropMobs.size === 0) {
        continue;
      }
      seenHuntTargets.add(h.name);
      act(
        `hunt:${h.name}:${h.id}`,
        `Hunt ${h.name} (id=${h.id}, ${h.distance.toFixed(0)}m) for drops`,
        { action: "hunt", target: h.name, entity_id: h.id },
        { ref: h.ref ?? null, pos: point(h.pos), entity: h.id },
      );
    }
  }
}

export function offerInventoryActions(ctx: MenuBuilderContext): void {
  const {
    view,
    params,
    item,
    count,
    reserve,
    site,
    allowed,
    building,
    hasDanger,
    isActiveBuild,
    isActiveGather,
    neededMaterials,
    available,
    mutable,
    act,
  } = ctx;

  // If bestSafeFood is reserved, fall back to the next-best unreserved safe food in inventory.
  const unreservedSafeFood =
    view.bestSafeFood && available(view.bestSafeFood) > 0
      ? view.bestSafeFood
      : pickBestSafeFoodFromCounts(view.inventoryCounts, reserve);

  for (const name of Object.keys(view.inventoryCounts)) {
    if (available(name) <= 0) continue;
    // `mine`/`place`/`defend`/`hunt`/`eat`/`use`/`build_advance` auto-equip internally and
    // `equip_gear` equips optimal armor/shield/weapon; keep high-utility held tools (water bucket,
    // ender pearl, wind charge, shears, spyglass, etc.) accessible across all modes.
    const shouldOfferEquip =
      Boolean(allowed?.has("equip")) ||
      item === name ||
      HELD_USABLE_ITEMS.has(name);
    if (
      view.heldItem !== name &&
      shouldOfferEquip &&
      !(ARROW_ITEM_NAMES.has(name) && name !== item)
    ) {
      act("equip:" + name, "Hold " + name, { action: "equip", target: name });
    }
    const foodNow = view.food ?? 20;
    const healthNow = view.health ?? 20;
    const satNow = view.saturation ?? 0;
    const shouldOfferEat =
      name === unreservedSafeFood && (foodNow <= 18 || (healthNow < 18 && foodNow < 20));
    // Java 1.21.4 physics: natural health regen halts completely below food=18, and fast combat
    // regen (8x faster, +2 HP/s) requires full food=20 & saturation>0.
    const regenStopped = foodNow < 18;
    const needsFastCombatRegen = hasDanger && healthNow <= 13 && foodNow >= 18 && foodNow < 20;
    const needsCombatRegen =
      hasDanger && healthNow < 17 && (regenStopped || satNow <= 0.1) && foodNow < 20;
    const urgentEat =
      foodNow < 7 || (healthNow <= 13 && foodNow < 20) || needsCombatRegen;
    if (shouldOfferEat) {
      const regenNote = regenStopped
        ? ", regen stopped <18"
        : needsFastCombatRegen
          ? ", fast regen needs 20/20"
          : "";
      const maxHp = view.maxHealth ?? 20;
      const eatLabel = urgentEat
        ? `Eat ${name} (HP=${formatHealthValue(healthNow)}/${formatHealthValue(maxHp)}, food=${foodNow}/20${regenNote}; moves to cover while eating)`
        : `Eat ${name} (food=${foodNow}/20)`;
      act(
        "eat:" + name,
        eatLabel,
        { action: "use", target: name },
        undefined,
        urgentEat,
        "survival",
      );
    } else if (view.heldItem === name && HELD_USABLE_ITEMS.has(name)) {
      act("use:" + name, "Use held " + name, { action: "use", target: name });
    }
    if (params.discard === true && item === name && available(name) >= count) {
      act("drop:" + name, `Discard ${count} ${name}`, { action: "drop", target: name, count });
    }
    if (
      params.build_revision !== undefined ||
      (building && !site) ||
      !view.placeable.includes(name) ||
      (item && name !== item)
    ) {
      continue;
    }
    // Avoid O(placeable_items x airSpaces) Cartesian menu explosion when carrying bulk mined blocks:
    // outside explicit `material`/`site` directives, only offer free-form placement for utility
    // stations, lighting, and beds (capped to the closest clear cells).
    const explicitFreePlace = Boolean(item) || Boolean(site);
    if (!explicitFreePlace && !isUtilityPlaceable(name)) {
      continue;
    }
    let offeredFreePlaces = 0;
    for (const { pos, ref } of view.airSpaces) {
      if (!explicitFreePlace && offeredFreePlaces >= 2) break;
      const center = blockCenter(pos);
      if (
        !mutable(pos) ||
        building?.footprint?.has(coordinate(pos)) ||
        (!site && center.distanceTo(view.position) > 2.2) ||
        view.players.some((p) => point(p.pos).distanceTo(center) < 1.15)
      ) {
        continue;
      }
      offeredFreePlaces++;
      act(
        `place:${name}:${coordinate(pos)}`,
        pos.equals(view.position.floored())
          ? `Jump and place ${name} underfoot @${coordinate(pos)}`
          : `Place ${name} @${coordinate(pos)}`,
        { action: "place", target: name, pos },
        { ref, pos, block: "air" },
      );
    }
  }

  const hasCarriedTable = available("crafting_table") > 0;
  const canAutoPlaceTable =
    hasCarriedTable ||
    Object.keys(view.inventoryCounts).some((n) => n.endsWith("_planks") && available(n) >= 4);
  for (const recipe of view.craftableRecipes) {
    if (!recipe.craftable_now || recipe.unresolved) continue;
    if (
      recipe.needs_table &&
      !view.nearbyCraftingTable &&
      !hasCarriedTable &&
      !(isActiveBuild && canAutoPlaceTable)
    ) {
      continue;
    }
    if (params.strict_count && recipe.item === item && recipe.result_count > count) continue;
    // A planned intermediate can only spend stock left after allocating direct
    // components. Otherwise one bulk craft can consume the beams for the walls.
    const supplies = isActiveBuild ? view.buildingSupplies : undefined;
    const planned = supplies?.recipe_outputs[recipe.item];
    const spendable = (name: string) =>
      available(name) - (planned === undefined ? 0 : supplies?.in_inventory[name] ?? 0);
    if (Object.entries(recipe.ingredients).some(([name, n]) => spendable(name) < n)) continue;
    const neededQty = planned ?? neededMaterials.get(recipe.item);
    if (isActiveBuild && ctx.building?.missing[recipe.item] && !neededQty && recipe.item !== item) {
      continue;
    }
    if ((isActiveBuild || isActiveGather) && recipe.item !== item) {
      const isSurvivalOrUtilityCraft =
        recipe.item === "shield" ||
        recipe.item === "arrow" ||
        recipe.item === "bow" ||
        recipe.item === "bread" ||
        recipe.item === "golden_apple" ||
        recipe.item === "bucket" ||
        recipe.item.endsWith("_boat") ||
        recipe.item.endsWith("_sword") ||
        recipe.item.endsWith("_helmet") ||
        recipe.item.endsWith("_chestplate") ||
        recipe.item.endsWith("_leggings") ||
        recipe.item.endsWith("_boots");
      const isFocusedRelevant =
        isSurvivalOrUtilityCraft ||
        neededQty !== undefined ||
        recipe.item === "crafting_table" ||
        recipe.item === "stick" ||
        recipe.item === "torch" ||
        recipe.item === "scaffolding" ||
        recipe.item.endsWith("_planks") ||
        recipe.item.endsWith("_pickaxe") ||
        recipe.item.endsWith("_axe") ||
        recipe.item.endsWith("_shovel");
      if (!isFocusedRelevant) continue;
    }
    let batches = 1;
    if (neededQty !== undefined && !params.once && !params.strict_count) {
      const maxAffordable = Math.min(
        ...Object.entries(recipe.ingredients).map(([ing, n]) => Math.floor(spendable(ing) / n)),
      );
      const targetBatches = Math.ceil(neededQty / Math.max(1, recipe.result_count));
      batches = Math.max(1, Math.min(targetBatches, maxAffordable, 64));
    }
    act(
      "craft:" + recipe.item,
      `Craft ${recipe.result_count * batches} ${recipe.item} (have ${available(recipe.item)}, ${neededQty ?? 0} more requested, ${batches} batches) using ${JSON.stringify(recipe.ingredients)}`,
      { action: "craft", target: recipe.item, count: batches, ingredients: recipe.ingredients },
    );
  }

  // Offer 9->1 / 4->1 field inventory compression when slots are nearly full.
  if (view.freeSlots <= 3) {
    const hasCompressible = COMPRESSIBLE_STORAGE_RECIPES.some(
      (pair) => available(pair.input) >= pair.ratio,
    );
    if (hasCompressible) {
      act(
        "craft:compress_inventory",
        `Compress ores/ingots into storage blocks (9->1) to free inventory slots (${view.freeSlots} free)`,
        { action: "craft", mode: "compress" },
      );
    }
  }
}
