/**
 * Observation Record (`observation/record/server_recipes.ts`) — Dynamic recipes pushed by the
 * connected Minecraft server (`declare_recipes` / `recipe_book_add`).
 *
 * Responsibility: Decode and store server-sent custom/datapack/plugin recipes so `knowledge/recipes.ts`
 * and `observation/read/query.ts` can search them alongside static `minecraft-data` recipes.
 * Non-responsibility: Does NOT rank craftables for System-1, trigger crafting actions, or mutate bot state.
 */

import type { ServerRecipeRecord } from "../../knowledge/recipes.js";
import type { MinecraftRegistry } from "../../knowledge/registry.js";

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
    const packetRecord = packet as Record<string, unknown>;
    const itemsById = registry.items as Record<number, { name?: string }> | undefined;

    const resolveItemName = (raw: unknown): string | null => {
      if (typeof raw === "number") {
        return itemsById?.[raw]?.name ?? null;
      }
      if (typeof raw === "string") {
        return raw.replace(/^minecraft:/, "");
      }
      if (raw && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        if (typeof record["itemId"] === "number") return itemsById?.[record["itemId"]]?.name ?? null;
        if (typeof record["id"] === "number") return itemsById?.[record["id"]]?.name ?? null;
        if (typeof record["id"] === "string") return record["id"].replace(/^minecraft:/, "");
        if (record["item"]) return resolveItemName(record["item"]);
        if (record["result"]) return resolveItemName(record["result"]);
      }
      return null;
    };

    const rawEntries = Array.isArray(packetRecord["recipes"])
      ? (packetRecord["recipes"] as unknown[])
      : [];
    for (let index = 0; index < rawEntries.length; index++) {
      const entry = rawEntries[index];
      if (!entry || typeof entry !== "object") continue;
      const entryRecord = entry as Record<string, unknown>;
      const recipeId = String(
        entryRecord["name"] ??
          entryRecord["id"] ??
          entryRecord["recipeId"] ??
          `${packetName}_${index}`,
      );
      const recipePayload = (
        entryRecord["data"] && typeof entryRecord["data"] === "object"
          ? entryRecord["data"]
          : entryRecord["display"] && typeof entryRecord["display"] === "object"
            ? entryRecord["display"]
            : entryRecord
      ) as Record<string, unknown>;

      const resultObject =
        recipePayload["result"] ?? recipePayload["output"] ?? entryRecord["result"];
      const resultItem = resolveItemName(resultObject);
      if (!resultItem) continue;

      const resultRecord =
        resultObject && typeof resultObject === "object"
          ? (resultObject as Record<string, unknown>)
          : null;
      const resultCount =
        resultRecord && typeof resultRecord["itemCount"] === "number"
          ? Number(resultRecord["itemCount"])
          : resultRecord && typeof resultRecord["count"] === "number"
            ? Number(resultRecord["count"])
            : 1;

      const ingredientSet = new Set<string>();
      const rawIngredients =
        recipePayload["ingredients"] ?? recipePayload["inShape"] ?? recipePayload["ingredient"];
      const collectIngredients = (node: unknown, depth: number) => {
        if (depth > 4 || !node) return;
        if (Array.isArray(node)) {
          for (const child of node) collectIngredients(child, depth + 1);
          return;
        }
        const resolvedName = resolveItemName(node);
        if (resolvedName) {
          ingredientSet.add(resolvedName);
          return;
        }
        if (typeof node === "object") {
          const objectNode = node as Record<string, unknown>;
          if (objectNode["items"]) collectIngredients(objectNode["items"], depth + 1);
          if (objectNode["value"]) collectIngredients(objectNode["value"], depth + 1);
        }
      };
      collectIngredients(rawIngredients, 0);

      const category = String(entryRecord["type"] ?? recipePayload["type"] ?? "crafting");
      this.recipesById.set(recipeId, {
        id: recipeId,
        resultItem,
        resultCount: Math.max(1, resultCount),
        ingredients: [...ingredientSet].slice(0, 12),
        category,
      });
    }
  }
}
