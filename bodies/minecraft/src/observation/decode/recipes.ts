import type { MinecraftRegistry } from "../../knowledge/registry.js";
import type { ServerRecipeRecord } from "../../knowledge/recipes.js";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? (value as Fields) : {};
}

/** A composite is one ingredient slot with several alternatives. Slots retain multiplicity. */
function choices(raw: unknown, items: MinecraftRegistry["items"], depth = 0): string[] {
  if (depth > 10 || raw == null) return [];
  if (Array.isArray(raw)) return raw.flatMap((entry) => choices(entry, items, depth + 1));
  if (typeof raw === "number") return [items[raw]?.name ?? "unknown_item_" + raw];
  if (typeof raw === "string") return [raw.replace(/^minecraft:/, "")];
  const slot = fields(raw);
  const slotType = String(slot.type ?? "").replace(/^minecraft:/, "");
  if (slotType === "empty") return [];
  if (slotType === "tag") {
    const tagVal = slot.data ?? slot.tag;
    return tagVal != null ? ["#" + String(tagVal).replace(/^minecraft:/, "")] : [];
  }
  if (slotType === "with_remainder") {
    const data = fields(slot.data);
    return choices(data.ingredient ?? slot.ingredient, items, depth + 1);
  }
  if (slotType === "smithing_trim") {
    const data = fields(slot.data);
    return choices(data.base ?? slot.base, items, depth + 1);
  }
  if (slotType === "composite") {
    const data = fields(slot.data);
    return choices(data.contents ?? data.options ?? slot.contents ?? slot.data, items, depth + 1);
  }
  const value =
    slot.itemId ?? slot.id ?? slot.item ?? slot.items ?? slot.value ?? slot.ingredient ?? slot.data;
  return value == null ? [] : choices(value, items, depth + 1);
}

export function decodeRecipe(raw: unknown, registry: MinecraftRegistry): ServerRecipeRecord | null {
  const entry = fields(raw);
  const recipe = fields(entry.recipe ?? entry);
  const display = fields(recipe.display ?? recipe);
  const data = fields(display.data ?? display);
  const displayType = String(display.type ?? recipe.type ?? "crafting").replace(/^minecraft:/, "");

  // Support 1.21.4 smithing (`template`, `base`, `addition`), stonecutter (`slotDisplay`), and standard recipes.
  const output = data.result ?? data.output ?? data.slotDisplay ?? entry.slotDisplay;
  const stack = fields(fields(output).data ?? output);
  const [resultItem] = choices(output, registry.items);
  const id = recipe.displayId ?? recipe.name ?? recipe.id ?? recipe.recipeId;
  if (id == null || !resultItem) return null;

  let inputs: unknown[];
  if (displayType.includes("smithing")) {
    inputs = [data.template, data.base, data.addition].filter((v) => v != null);
  } else {
    const slots = data.ingredients ?? data.ingredient ?? data.input ?? data.inShape ?? entry.input;
    inputs = Array.isArray(slots) ? slots : slots != null ? [slots] : [];
  }

  const alternatives = inputs.map((slot) => [...new Set(choices(slot, registry.items))]);
  return {
    id: String(id),
    resultItem,
    resultCount: Math.max(1, Number(stack.itemCount ?? stack.count ?? 1) || 1),
    ingredients: alternatives.flatMap((options) => (options.length === 1 ? options : [])),
    alternatives,
    category: displayType,
    ...(typeof data.width === "number" ? { width: data.width, height: Number(data.height) } : {}),
  };
}
