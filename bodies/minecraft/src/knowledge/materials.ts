/**
 * `knowledge/materials.ts` — Inventory accounting for one feasible recipe choice per item.
 *
 * Uses true reversible-compression detection (checking whether an output->input reverse recipe
 * exists) instead of `result_count < 9`, so high-yield recipes like `glass_pane` (16), `rail` (16),
 * and `iron_bars` (16) expand their real raw materials cleanly.
 */
import type { RecipeSearchEntry } from "./recipes.js";

type Counts = Record<string, number>;

export function estimateMaterials(
  goals: Counts,
  inventory: Counts,
  reserve: Counts,
  recipes: RecipeSearchEntry[],
  smelting: Map<string, string[]>,
  sources: string[] = [],
) {
  const stock: Counts = Object.create(null);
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
  const shortage = (name: string, n: number) => Math.max(0, n - (stock[name] ?? 0));

  function need(name: string, n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || ++visits > 20000) {
      throw new Error("Split this estimate into smaller sections.");
    }
    const amount = shortage(name, n);
    stock[name] = Math.max(0, (stock[name] ?? 0) - n);
    if (!amount) return;

    if (!sources.includes(name) && !path.has(name) && path.size < 24) {
      const score = (recipe: RecipeSearchEntry) =>
        Object.entries(recipe.ingredients).reduce(
          (total, [item, count]) =>
            total + shortage(item, count * Math.ceil(amount / recipe.result_count)),
          0,
        );

      const options = (choices.get(name) ?? [])
        .filter((recipe) =>
          Object.keys(recipe.ingredients).every((input) => input !== name && !path.has(input)),
        )
        // Skip decompressing a storage block (e.g. iron_block -> 9 iron_ingot) unless we actually hold it.
        .filter((recipe) => !isReversibleDecompression(name, recipe) || score(recipe) === 0);

      const best = options.sort((a, b) => score(a) - score(b))[0];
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
        if (!recipe) heat += batches;
        stock[name] = (stock[name] ?? 0) + output - amount;
        produced[name] = (produced[name] ?? 0) + output;
        steps.push({
          item: name,
          batches,
          output,
          inputs,
          station: !recipe ? "furnace" : recipe.needs_table ? "crafting_table" : "inventory",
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
  return {
    goals,
    missing,
    steps,
    surplus,
    smelting_operations: heat,
    coal_equivalent: Math.ceil(heat / 8),
    stations: [
      ...new Set(steps.map((step) => step.station).filter((name) => name !== "inventory")),
    ],
  };
}
