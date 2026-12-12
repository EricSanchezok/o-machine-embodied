import type { MinecraftRegistry } from "../../knowledge/registry.js";
import type { ServerRecipeRecord } from "../../knowledge/recipes.js";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? (value as Fields) : {};
}

/** A composite is one ingredient slot with several alternatives. Slots retain multiplicity. */
function choices(raw: unknown, items: MinecraftRegistry["items"]): string[] {
  if (Array.isArray(raw)) return raw.flatMap((entry) => choices(entry, items));
  if (typeof raw === "number") return [items[raw]?.name ?? "unknown_item_" + raw];
  if (typeof raw === "string") return [raw.replace(/^minecraft:/, "")];
  const slot = fields(raw);
  if (slot.type === "tag") return ["#" + String(slot.data)];
  const value = slot.itemId ?? slot.id ?? slot.item ?? slot.items ?? slot.value ?? slot.data;
  return value == null ? [] : choices(value, items);
}

export function decodeRecipe(raw: unknown, registry: MinecraftRegistry): ServerRecipeRecord | null {
  const entry = fields(raw);
  const recipe = fields(entry.recipe ?? entry);
  const display = fields(recipe.display ?? recipe);
  const data = fields(display.data ?? display);
  const output = data.result ?? data.output;
  const stack = fields(fields(output).data ?? output);
  const [resultItem] = choices(output, registry.items);
  const id = recipe.displayId ?? recipe.name ?? recipe.id ?? recipe.recipeId;
  if (id == null || !resultItem) return null;
  const slots = data.ingredients ?? data.ingredient ?? data.input ?? data.inShape;
  const inputs = Array.isArray(slots) ? slots : [slots];
  const alternatives = inputs.map((slot) => choices(slot, registry.items));
  return {
    id: String(id),
    resultItem,
    resultCount: Number(stack.itemCount ?? stack.count ?? 1),
    ingredients: alternatives.flatMap((options) => (options.length === 1 ? options : [])),
    alternatives,
    category: String(display.type ?? "crafting"),
    ...(typeof data.width === "number" ? { width: data.width, height: Number(data.height) } : {}),
  };
}
