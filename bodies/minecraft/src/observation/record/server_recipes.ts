import type { ServerRecipeRecord } from "../../knowledge/recipes.js";
import type { MinecraftRegistry } from "../../knowledge/registry.js";
import { decodeRecipe } from "../decode/recipes.js";

/** The server assigns transient display ids. Two recipes may have the same output. */
export class DynamicRecipeRegistry {
  private readonly recipesById = new Map<string, ServerRecipeRecord>();
  version = 0;

  clear(): void {
    if (this.recipesById.size > 0) {
      this.recipesById.clear();
      this.version++;
    }
  }
  size(): number {
    return this.recipesById.size;
  }
  list(): ServerRecipeRecord[] {
    return [...this.recipesById.values()];
  }

  ingestPacket(packetName: string, packet: unknown, registry: MinecraftRegistry): void {
    if (!packet || typeof packet !== "object") return;
    const data = packet as Record<string, unknown>;
    if (packetName === "recipe_book_remove") {
      if (Array.isArray(data.recipeIds)) {
        let removed = false;
        for (const id of data.recipeIds) {
          if (this.recipesById.delete(String(id))) removed = true;
        }
        if (removed) this.version++;
      }
      return;
    }

    let changed = false;
    if (data.replace === true && this.recipesById.size > 0) {
      this.recipesById.clear();
      changed = true;
    }

    const entries = data.entries ?? data.recipes;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const recipe = decodeRecipe(entry, registry);
        if (recipe) {
          this.recipesById.set(recipe.id, recipe);
          changed = true;
        }
      }
    }

    // 1.21.4 `declare_recipes` also delivers `stoneCutterRecipes` separately.
    const stonecutter = data.stoneCutterRecipes ?? data.stonecutter_recipes;
    if (Array.isArray(stonecutter)) {
      for (const [idx, entry] of stonecutter.entries()) {
        const raw =
          entry && typeof entry === "object"
            ? {
                displayId: `stonecutter_${idx}`,
                type: "stonecutting",
                ...(entry as Record<string, unknown>),
              }
            : entry;
        const recipe = decodeRecipe(raw, registry);
        if (recipe) {
          this.recipesById.set(recipe.id, recipe);
          changed = true;
        }
      }
    }

    if (changed) this.version++;
  }
}
