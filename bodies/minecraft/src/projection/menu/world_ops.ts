/**
 * Projection Menu (`projection/menu/world_ops.ts`) — World interactables (chests, furnaces,
 * doors, beds, animals), resource/crop harvesting, inventory equip/eat/use/place, and crafting.
 */

import { CROP_REPLANT_SEED, MATURE_CROP_MAX_AGE } from "../../knowledge/blocks.js";
import { ARROW_ITEM_NAMES, isValidFuel, pickBestSafeFoodFromCounts } from "../../knowledge/items.js";
import { COMPRESSIBLE_STORAGE_RECIPES } from "../../knowledge/resources.js";
import { blockCenter, coordinate, point, type MenuBuilderContext, type Target } from "./context.js";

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
    neededMaterials,
    available,
    atSite,
    mutable,
    act,
    move,
  } = ctx;

  for (const entry of view.interactables) {
    const pos = point(entry.pos);
    const target: Target = {
      ref: entry.ref,
      pos,
      entity: entry.entity_id,
      block: entry.kind === "block" ? entry.target : undefined,
    };
    const key = entry.entity_id !== undefined ? "e" + entry.entity_id : coordinate(pos);
    const what = `${entry.display_name ?? entry.target} @${key} ${entry.distance_m}m`;
    if (
      entry.distance_m > 3 &&
      (!isActiveBuild || entry.kind === "entity" || (atSite(pos) && site)) &&
      (!dense || (atSite(pos) && site) || entry.kind === "entity")
    ) {
      move("approach", "approach:" + key, "Approach " + what, target);
    }
    if (!mutable(pos)) continue;
    // Canonical door mode symmetry: `"open"` | `"closed"`.
    const mode = entry.open === undefined ? undefined : entry.open ? "closed" : "open";
    if (entry.category === "container") {
      act("inspect:" + key, "Inspect " + what, { action: "chest", mode: "inspect", pos }, target);
      const remembered = view.containers.find((c) => pos.equals(c.pos));
      const inventoryNames = Object.keys(view.inventoryCounts);
      const allowBulkStore =
        Boolean(item) ||
        Boolean(allowed?.has("chest")) ||
        Boolean(site) ||
        view.freeSlots <= 4 ||
        (!isActiveBuild && !dense && entry.distance_m <= 5 && inventoryNames.length <= 8);
      if (allowBulkStore) {
        for (const material of inventoryNames) {
          if (dense && !site && entry.distance_m > 4 && !remembered && material !== item) {
            continue;
          }
          if ((item && material !== item) || available(material) < count) continue;
          act(
            `store:${key}:${material}`,
            `Put ${count} ${material} in ${what}`,
            { action: "chest", mode: "store", pos, target: material, count },
            target,
          );
        }
      }
      const allowChestRestock = params.allow_chest_restock !== false;
      if (allowChestRestock || allowed?.has("chest") || Boolean(item) || !isActiveBuild) {
        for (const [material, total] of Object.entries(remembered?.items ?? {})) {
          if (item && material !== item) continue;
          if (isActiveBuild && !allowed?.has("chest") && !item && !neededMaterials.has(material)) {
            continue;
          }
          const neededQty = neededMaterials.get(material);
          const takeCount =
            neededQty !== undefined && !params.once
              ? Math.min(Math.max(1, neededQty), total, 64)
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
      if (entry.category === "furnace") {
        act(
          "check:" + key,
          "Inspect furnace at " + key,
          { action: "smelt", mode: "check", pos },
          target,
        );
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
      // `craft:*` uses nearby crafting tables directly without manual GUI interaction.
      if (!(isActiveBuild && entry.target === "crafting_table" && !site)) {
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
  const perMaterial = new Map<string, number>();
  for (const resource of [...view.matureCrops, ...view.harvestableResources]) {
    const { name, pos, ref } = resource;
    if (
      Object.hasOwn(MATURE_CROP_MAX_AGE, name) &&
      params.replant === true &&
      available(CROP_REPLANT_SEED[name] ?? "") < 1
    ) {
      continue;
    }
    if (
      !mutable(pos) ||
      building?.footprint?.has(coordinate(pos)) ||
      ("near_build" in resource && resource.near_build) ||
      pos.equals(view.position.floored().offset(0, -1, 0))
    ) {
      continue;
    }
    const seen = perMaterial.get(name) ?? 0;
    if (seen >= 4 && name !== item && !site && !Object.hasOwn(MATURE_CROP_MAX_AGE, name)) {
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
}

export function offerInventoryActions(ctx: MenuBuilderContext): void {
  const {
    view,
    params,
    item,
    count,
    reserve,
    site,
    building,
    hasDanger,
    isActiveBuild,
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
    const skipNoisyEquip =
      (ARROW_ITEM_NAMES.has(name) && name !== item) ||
      (isActiveBuild &&
        view.placeable.includes(name) &&
        name !== item &&
        !name.includes("torch") &&
        !name.includes("lantern"));
    if (view.heldItem !== name && !skipNoisyEquip) {
      act("equip:" + name, "Hold " + name, { action: "equip", target: name });
    }
    const foodNow = view.food ?? 20;
    const healthNow = view.health ?? 20;
    const shouldOfferEat =
      name === unreservedSafeFood && (foodNow <= 18 || (healthNow < 18 && foodNow < 20));
    const urgentEat = foodNow < 7 || (healthNow <= 12 && foodNow < 18);
    if (shouldOfferEat) {
      act(
        "eat:" + name,
        urgentEat
          ? `URGENT: Eat ${name} (HP=${Math.round(healthNow)}/20, food=${foodNow}/20)`
          : "Eat " + name,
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
    for (const { pos, ref } of view.airSpaces) {
      const center = blockCenter(pos);
      if (
        !mutable(pos) ||
        building?.footprint?.has(coordinate(pos)) ||
        (!site && center.distanceTo(view.position) > 2.2) ||
        view.players.some((p) => point(p.pos).distanceTo(center) < 1.15)
      ) {
        continue;
      }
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

  const canAutoPlaceTable =
    available("crafting_table") > 0 ||
    Object.keys(view.inventoryCounts).some((n) => n.endsWith("_planks") && available(n) >= 4);
  for (const recipe of view.craftableRecipes) {
    if (!recipe.craftable_now || recipe.unresolved) continue;
    if (recipe.needs_table && !view.nearbyCraftingTable && !(isActiveBuild && canAutoPlaceTable)) {
      continue;
    }
    if (params.strict_count && recipe.item === item && recipe.result_count > count) continue;
    if (Object.entries(recipe.ingredients).some(([name, n]) => available(name) < n)) continue;
    if (isActiveBuild && neededMaterials.size > 0 && recipe.item !== item) {
      const isEmergencyCombatCraft =
        hasDanger &&
        (recipe.item === "shield" ||
          recipe.item === "arrow" ||
          recipe.item === "bow" ||
          recipe.item === "bread" ||
          recipe.item.endsWith("_sword") ||
          recipe.item.endsWith("_helmet") ||
          recipe.item.endsWith("_chestplate") ||
          recipe.item.endsWith("_leggings") ||
          recipe.item.endsWith("_boots"));
      const isBuildRelevant =
        isEmergencyCombatCraft ||
        neededMaterials.has(recipe.item) ||
        recipe.item === "crafting_table" ||
        recipe.item === "stick" ||
        recipe.item === "torch" ||
        recipe.item === "scaffolding" ||
        recipe.item.endsWith("_planks") ||
        recipe.item.endsWith("_pickaxe") ||
        recipe.item.endsWith("_axe") ||
        recipe.item.endsWith("_shovel");
      if (!isBuildRelevant) continue;
    }
    const neededQty = neededMaterials.get(recipe.item);
    let batches = 1;
    if (neededQty !== undefined && !params.once && !params.strict_count) {
      const maxAffordable = Math.min(
        ...Object.entries(recipe.ingredients).map(([ing, n]) => Math.floor(available(ing) / n)),
      );
      const targetBatches = Math.ceil(neededQty / Math.max(1, recipe.result_count));
      batches = Math.max(1, Math.min(targetBatches, maxAffordable, 16));
    }
    act(
      "craft:" + recipe.item,
      `Craft ${recipe.result_count * batches} ${recipe.item} (${batches}×) using ${JSON.stringify(recipe.ingredients)}`,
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
