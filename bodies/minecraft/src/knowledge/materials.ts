/**
 * `knowledge/materials.ts` — Warehouse-aware multi-modal supply-chain estimator.
 *
 * Computes a complete production & acquisition DAG for any item goals:
 * 1. Deducts carried inventory (respecting `reserve`), then known warehouse stock (`warehouse_withdrawals`).
 * 2. Expands reversible-compression-safe crafting recipes and furnace/blast_furnace/smoker smelting.
 * 3. Maps remaining raw shortages to concrete multi-modal acquisition routes (`mine_vein`,
 *    `mine_tree`, `mine_special`, `scoop_fluid`, `entity_extract`, `hunt_mob`) via `knowledge/resources.ts`.
 * 4. Injects tool/equipment prerequisites (e.g. `diamond_pickaxe` for `obsidian`, `bucket` for
 *    `lava_bucket`, `shears` for leaves/cobweb/wool) when the bot lacks them.
 */
import { isSmeltableInFurnaceType } from "./items.js";
import type { RecipeSearchEntry } from "./recipes.js";
import {
  pickaxeNameForTier,
  resolveResourceRoutes,
  TOOL_TIER_RANK,
  type ResourceSourceRoute,
  type ToolTier,
} from "./resources.js";

type Counts = Record<string, number>;

export interface CarriedToolCapabilities {
  bestPickaxeTier: ToolTier;
  hasSilkTouch: boolean;
  hasFortune: boolean;
  hasShears: boolean;
  hasBucket: boolean;
  hasGlassBottle: boolean;
}

export interface EstimateMaterialsOptions {
  /** Known container/warehouse totals (auto-deducted after carried inventory). */
  warehouseStock?: Counts;
  /** Optional current tool capabilities so tool prerequisites are flagged automatically. */
  carriedTools?: CarriedToolCapabilities;
  /** Current world dimension name (e.g. `overworld`, `the_nether`) for dimension mismatch hints. */
  currentDimension?: string | null;
}

export interface ToolPrerequisite {
  tool: string;
  reason: string;
  for_items: string[];
}

export interface AcquisitionRouteEntry {
  item: string;
  missing_count: number;
  routes: ResourceSourceRoute[];
  dimension_mismatch?: string;
}

export function estimateMaterials(
  goals: Counts,
  inventory: Counts,
  reserve: Counts,
  recipes: RecipeSearchEntry[],
  smelting: Map<string, string[]>,
  sources: string[] = [],
  options: EstimateMaterialsOptions = {},
) {
  const stock: Counts = Object.create(null);
  const warehousePool: Counts = Object.create(null);
  const warehouseWithdrawals: Counts = Object.create(null);
  const missing: Counts = Object.create(null);
  const produced: Counts = Object.create(null);
  const steps: Array<{
    item: string;
    batches: number;
    output: number;
    inputs: Counts;
    station: string;
    variant?: number;
    recipe_id?: string;
  }> = [];

  const choices = new Map<string, RecipeSearchEntry[]>();
  for (const recipe of recipes) {
    if (recipe.unresolved || !recipe.result_count || !Object.keys(recipe.ingredients).length) {
      continue;
    }
    const variants = choices.get(recipe.item) ?? [];
    variants.push(recipe);
    choices.set(recipe.item, variants);
  }

  for (const [name, n] of Object.entries(inventory)) {
    stock[name] = Math.max(0, n - (reserve[name] ?? 0));
  }
  for (const [name, n] of Object.entries(options.warehouseStock ?? {})) {
    if (n > 0) warehousePool[name] = n;
  }

  const isReversibleDecompression = (outputName: string, recipe: RecipeSearchEntry): boolean => {
    const inputNames = Object.keys(recipe.ingredients);
    if (inputNames.length !== 1) return false;
    const onlyInput = inputNames[0]!;
    if ((recipe.ingredients[onlyInput] ?? 0) !== 1 || recipe.result_count < 4) return false;
    const reverseRecipes = choices.get(onlyInput) ?? [];
    return reverseRecipes.some((rev) => {
      const revInputs = Object.keys(rev.ingredients);
      return (
        revInputs.length === 1 &&
        revInputs[0] === outputName &&
        (rev.ingredients[outputName] ?? 0) === recipe.result_count
      );
    });
  };

  const path = new Set<string>();
  let visits = 0;
  let heat = 0;
  const totalAvailable = (name: string) => (stock[name] ?? 0) + (warehousePool[name] ?? 0);
  const shortage = (name: string, n: number) => Math.max(0, n - totalAvailable(name));

  function consumeAvailable(name: string, n: number): number {
    let remaining = n;
    const fromInv = Math.min(remaining, stock[name] ?? 0);
    if (fromInv > 0) {
      stock[name] = (stock[name] ?? 0) - fromInv;
      remaining -= fromInv;
    }
    if (remaining > 0) {
      const fromWh = Math.min(remaining, warehousePool[name] ?? 0);
      if (fromWh > 0) {
        warehousePool[name] = (warehousePool[name] ?? 0) - fromWh;
        warehouseWithdrawals[name] = (warehouseWithdrawals[name] ?? 0) + fromWh;
        remaining -= fromWh;
      }
    }
    return remaining;
  }

  function need(name: string, n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || ++visits > 20000) {
      throw new Error("Split this estimate into smaller sections.");
    }
    const amount = consumeAvailable(name, n);
    if (!amount) return;

    if (!sources.includes(name) && !path.has(name) && path.size < 24) {
      // 2-hop availability score: if an ingredient `item` is short (e.g. `oak_planks`), check
      // whether a 1-hop recipe for `item` (e.g. `oak_log -> 4 oak_planks`) is already covered by
      // carried/warehouse stock! Prevents wood-variant recipes like `piston` or `chest` from
      // blindly picking `acacia_planks` when the player carries `oak_log`.
      const effectiveShortage = (item: string, qty: number): number => {
        const directGap = shortage(item, qty);
        if (directGap === 0) return 0;
        const subRecipes = choices.get(item);
        if (!subRecipes || subRecipes.length === 0) return directGap;
        let bestSub = directGap;
        for (const sub of subRecipes) {
          if (Object.keys(sub.ingredients).some((k) => k === item || k === name || path.has(k))) {
            continue;
          }
          if (isReversibleDecompression(item, sub)) continue;
          const subBatches = Math.ceil(directGap / sub.result_count);
          const subGap = Object.entries(sub.ingredients).reduce(
            (sum, [k, c]) => sum + shortage(k, c * subBatches),
            0,
          );
          if (subGap < bestSub) bestSub = subGap;
        }
        return bestSub;
      };
      const score = (recipe: RecipeSearchEntry) =>
        Object.entries(recipe.ingredients).reduce(
          (total, [item, count]) =>
            total + effectiveShortage(item, count * Math.ceil(amount / recipe.result_count)),
          0,
        );

      const optionsList = (choices.get(name) ?? [])
        .filter((recipe) =>
          Object.keys(recipe.ingredients).every((input) => input !== name && !path.has(input)),
        )
        // Skip decompressing a storage block (e.g. iron_block -> 9 iron_ingot) unless we hold it.
        .filter((recipe) => !isReversibleDecompression(name, recipe) || score(recipe) === 0)
        // Skip N->1 secondary conversions (e.g. 4 rabbit_hide -> 1 leather) when the target itself
        // has a direct raw mob-drop route and we don't already carry the secondary inputs.
        .filter((recipe) => {
          const directRoutes = resolveResourceRoutes(name);
          const hasDirectMobOrFluid = directRoutes.some(
            (r) => r.kind === "hunt_mob" || r.kind === "scoop_fluid" || r.kind === "entity_extract",
          );
          if (!hasDirectMobOrFluid) return true;
          return score(recipe) < amount;
        });

      const best = optionsList.sort((a, b) => score(a) - score(b))[0];
      const feed = smelting
        .get(name)
        ?.filter((item) => !path.has(item))
        .sort((a, b) => shortage(a, amount) - shortage(b, amount))[0];

      if (best || feed) {
        const recipe = best && (!feed || score(best) <= shortage(feed, amount)) ? best : undefined;
        const batches = Math.ceil(amount / (recipe?.result_count ?? 1));
        const output = batches * (recipe?.result_count ?? 1);
        const inputs = Object.fromEntries(
          Object.entries(recipe?.ingredients ?? { [feed!]: 1 }).map(([key, count]) => [
            key,
            count * batches,
          ]),
        );
        path.add(name);
        for (const [input, count] of Object.entries(inputs)) need(input, count);
        path.delete(name);
        let station = "inventory";
        if (!recipe) {
          heat += batches;
          const smeltFeed = feed!;
          station = isSmeltableInFurnaceType("blast_furnace", smeltFeed)
            ? "blast_furnace"
            : isSmeltableInFurnaceType("smoker", smeltFeed)
              ? "smoker"
              : "furnace";
        } else if (recipe.needs_table) {
          station = "crafting_table";
        }
        stock[name] = (stock[name] ?? 0) + output - amount;
        produced[name] = (produced[name] ?? 0) + output;
        steps.push({
          item: name,
          batches,
          output,
          inputs,
          station,
          variant: recipe?.variant,
          recipe_id: recipe?.recipe_id,
        });
        return;
      }
    }
    missing[name] = (missing[name] ?? 0) + amount;
  }

  for (const [name, n] of Object.entries(goals)) need(name, n);
  const surplus = Object.fromEntries(
    Object.keys(produced)
      .filter((name) => stock[name]! > 0)
      .map((name) => [name, stock[name]]),
  );

  // Build concrete multi-modal acquisition plan and tool prerequisites for remaining raw shortages.
  const normDim = options.currentDimension?.toLowerCase().replace(/^minecraft:/, "") ?? null;
  const acquisitionPlan: AcquisitionRouteEntry[] = [];
  const toolPrereqMap = new Map<string, { reason: string; items: Set<string> }>();
  const addPrereq = (tool: string, reason: string, item: string) => {
    const entry = toolPrereqMap.get(tool) ?? { reason, items: new Set<string>() };
    entry.items.add(item);
    toolPrereqMap.set(tool, entry);
  };

  for (const [item, count] of Object.entries(missing)) {
    const routes = [...resolveResourceRoutes(item)];
    const primary = routes[0];
    let dimensionMismatch: string | undefined;
    if (normDim && routes.length > 0 && routes.every((r) => r.dimensionHint && r.dimensionHint !== normDim)) {
      dimensionMismatch = `Requires dimension '${routes[0]!.dimensionHint}' (currently in '${normDim}').`;
    }
    acquisitionPlan.push({
      item,
      missing_count: count,
      routes,
      ...(dimensionMismatch ? { dimension_mismatch: dimensionMismatch } : {}),
    });

    if (options.carriedTools && primary) {
      const cap = options.carriedTools;
      const reqTier = primary.special?.requiredPickaxeTier;
      if (reqTier && TOOL_TIER_RANK[cap.bestPickaxeTier] < TOOL_TIER_RANK[reqTier]) {
        const neededPick = pickaxeNameForTier(reqTier);
        addPrereq(
          neededPick,
          `Requires at least ${neededPick} (currently carrying ${cap.bestPickaxeTier}).`,
          item,
        );
      }
      if (primary.special?.requiresSilkTouch && !cap.hasSilkTouch) {
        addPrereq("silk_touch_tool", "Requires Silk Touch enchantment to drop intact.", item);
      }
      if ((primary.special?.requiresShears || primary.requiredItem === "shears") && !cap.hasShears) {
        addPrereq("shears", "Requires shears for intact/renewable harvest.", item);
      }
      if (primary.requiredItem === "bucket" && !cap.hasBucket) {
        addPrereq("bucket", "Requires an empty bucket to scoop fluid or milk.", item);
      }
      if (primary.requiredItem === "glass_bottle" && !cap.hasGlassBottle) {
        addPrereq("glass_bottle", "Requires a glass bottle to collect liquid.", item);
      }
    }
  }

  const toolPrerequisites: ToolPrerequisite[] = [...toolPrereqMap.entries()].map(
    ([tool, info]) => ({
      tool,
      reason: info.reason,
      for_items: [...info.items],
    }),
  );

  return {
    goals,
    missing,
    warehouse_withdrawals: warehouseWithdrawals,
    steps,
    surplus,
    acquisition_plan: acquisitionPlan,
    tool_prerequisites: toolPrerequisites,
    smelting_operations: heat,
    coal_equivalent: Math.ceil(heat / 8),
    stations: [
      ...new Set(steps.map((step) => step.station).filter((name) => name !== "inventory")),
    ],
  };
}
