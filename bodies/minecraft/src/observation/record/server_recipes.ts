import type { ServerRecipeRecord } from "../../knowledge/recipes.js";
import type { MinecraftRegistry } from "../../knowledge/registry.js";
import { decodeRecipe } from "../decode/recipes.js";

/** The server assigns transient display ids. Two recipes may have the same output. */
export class DynamicRecipeRegistry {
  private readonly recipesById = new Map<string, ServerRecipeRecord>();

  clear(): void {
    this.recipesById.clear();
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
        for (const id of data.recipeIds) this.recipesById.delete(String(id));
      }
      return;
    }
    const entries = data.entries ?? data.recipes;
    if (!Array.isArray(entries)) return;
    if (data.replace === true) this.clear();
    for (const entry of entries) {
      const recipe = decodeRecipe(entry, registry);
      if (recipe) this.recipesById.set(recipe.id, recipe);
    }
  }
}
