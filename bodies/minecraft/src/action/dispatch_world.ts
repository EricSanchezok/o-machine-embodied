/**
 * Action Domain Sub-Router (`action/dispatch_world.ts`) — Dispatches world-modification, mining,
 * crafting, smelting, containers/warehouse, inventory transfer, and open-window atomic actions.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  isBedBlock,
  isContainerBlock,
  isFluidBlock,
  isFluidSourceBlock,
  isFurnaceBlock,
  isSignBlock,
} from "../knowledge/blocks.js";
import { ALWAYS_CONSUMABLE_ITEMS } from "../knowledge/combat.js";
import { isEdibleItem, isPlaceableItem } from "../knowledge/items.js";
import { getMinecraftRegistry } from "../knowledge/registry.js";
import { countInventoryItem } from "../observation/read/inventory.js";
import type { WorldRecord } from "../observation/record/world_record.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { consumeSurvivalItem } from "./skills/combat/consume.js";
import { interactWithOpenWindow, transferContainerItems } from "./skills/logistics/containers.js";
import {
  compressCarryInventory,
  craftBatchPlan,
  craftRecipeBatches,
} from "./skills/logistics/crafting.js";
import { farmRegeneratingCell } from "./skills/logistics/farm_cell.js";
import { operateFurnace } from "./skills/logistics/furnace.js";
import {
  chopWildTree,
  mineOreVein,
  mineSpecialOrSmartBlock,
} from "./skills/logistics/harvest.js";
import {
  excavateAndCollectDrops,
  excavateToPosition,
  excavateToSurface,
} from "./skills/logistics/subterranean_miner.js";
import { huntForResource } from "./skills/logistics/hunting.js";
import { interactWithWorldTarget } from "./skills/logistics/interaction.js";
import {
  dropInventoryItem,
  equipSpecificItem,
  giveItemToPlayer,
  parseNumericInventorySlot,
  useEquippedItem,
} from "./skills/logistics/inventory_ops.js";
import {
  auditWarehouseContainers,
  restockGoalsFromWarehouse,
} from "./skills/logistics/warehouse.js";
import {
  findNearbyPlacement,
  mineTargetBlock,
  placeBlockAtPositionDetailed,
} from "./skills/primitives/blocks.js";
import {
  createSignOpenWaiter,
  pourFluidAtPosition,
  scoopFluidSource,
  writeSignText,
} from "./skills/primitives/fluids_and_signs.js";
import {
  floorPos,
  type AtomicActionContext,
  type AtomicActionOutcome,
} from "./space_types.js";

export async function dispatchWorldAndInventoryAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, worldRecord, unreachable, store, markProgress } = context;
  switch (params.action) {
    case "interact":
      return interactWithWorldTarget(bot, {
        target: params.target,
        entityId: params.entity_id,
        pos: params.pos,
        mode: params.mode,
        item: params.held_item,
        slot: parseNumericInventorySlot(params.slot),
        signText: params.sign_text,
        sneak: params.sneak,
        onSubmitted: context.onSubmitted,
        markProgress,
        worldRecord,
        store,
        unreachable,
        isCancelled,
      });

    case "chest": {
      const chestMode = (params.mode ?? "inspect").toLowerCase();
      if (chestMode === "restock") {
        const goals: Record<string, number> = params.items
          ? { ...params.items }
          : params.target?.trim()
            ? { [params.target.trim()]: params.count ?? 64 }
            : { ...(context.blueprintMissing ?? {}) };
        return restockGoalsFromWarehouse(bot, {
          goals,
          store,
          worldRecord,
          unreachable,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (chestMode === "audit") {
        return auditWarehouseContainers(bot, {
          store,
          worldRecord,
          unreachable,
          isCancelled,
          markProgress,
        });
      }
      return transferContainerItems(bot, {
        mode: params.mode,
        targetChanged: context.targetChanged,
        onSubmitted: context.onSubmitted,
        markProgress,
        target: params.target,
        count: params.count,
        items: params.items,
        pos: params.pos,
        worldRecord,
        store,
        unreachable,
        isCancelled,
      });
    }

    case "mine": {
      if (params.mode === "clear" && params.pos && !context.allowContainerDemolition) {
        const targetCell = floorPos(params.pos);
        const liveBlock = bot.blockAt(targetCell);
        if (liveBlock && (isContainerBlock(liveBlock.name) || isFurnaceBlock(liveBlock.name))) {
          const remembered = worldRecord.getContainerAt(targetCell);
          const knownEmpty = Boolean(remembered && Object.keys(remembered.items).length === 0);
          if (!knownEmpty) {
            return {
              ok: false,
              summary: `Refusing to break ${liveBlock.name} at (${targetCell.x}, ${targetCell.y}, ${targetCell.z}) because its contents are ${remembered ? "non-empty" : "uninspected"}. Inspect and empty it first (or set allow_container_demolition=true).`,
            };
          }
        }
      }
      if (params.mode === "recover_drops") {
        if (!params.pos) {
          return { ok: false, summary: "mine(mode='recover_drops') requires target drop 'pos'." };
        }
        const dropCell = floorPos(params.pos);
        const outcome = await excavateAndCollectDrops(bot, dropCell, {
          store,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
        if (
          !outcome.ok &&
          outcome.data?.aborted_reason !== "cancelled" &&
          outcome.data?.aborted_reason !== "combat_or_damage"
        ) {
          unreachable.mark(dropCell, 30_000);
        }
        return outcome;
      }
      if (params.mode === "tunnel_to") {
        if (!params.pos) {
          return { ok: false, summary: "mine(mode='tunnel_to') requires target 'pos'." };
        }
        return excavateToPosition(bot, floorPos(params.pos), {
          maxSteps: params.count,
          store,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (params.mode === "tunnel_surface") {
        return excavateToSurface(bot, {
          preferPos: params.pos ? floorPos(params.pos) : undefined,
          store,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (params.mode === "vein") {
        return mineOreVein(bot, {
          target: params.target,
          pos: params.pos,
          maxBlocks: params.count,
          store,
          unreachable,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (params.mode === "tree") {
        return chopWildTree(bot, {
          target: params.target,
          pos: params.pos,
          store,
          unreachable,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (params.mode === "farm_cell") {
        return farmRegeneratingCell(bot, {
          pos: params.pos,
          count: params.count,
          target: params.target,
          store,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (params.mode === "clear") {
        return mineTargetBlock(bot, {
          target: params.target,
          pos: params.pos,
          replant: params.replant,
          mode: params.mode,
          serverRegistries: store?.getServerItemRegistries(),
          onSubmitted: context.onSubmitted,
          markProgress,
          unreachable,
          isCancelled,
        });
      }
      return mineSpecialOrSmartBlock(bot, {
        target: params.target,
        pos: params.pos,
        replant: params.replant,
        store,
        unreachable,
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
      });
    }

    case "hunt":
      return huntForResource(bot, {
        target: params.target,
        entityId: params.entity_id,
        store,
        isCancelled,
        onSubmitted: context.onSubmitted,
        callbacks: {
          markProgress,
          onCombatSwing: context.onCombatSwing,
          onArrowShot: context.onArrowShot,
        },
      });

    case "place": {
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "place requires 'target' (item name from inventory)." };
      }
      if (
        itemName === "water" ||
        itemName === "lava" ||
        itemName === "powder_snow" ||
        itemName === "water_bucket" ||
        itemName === "lava_bucket" ||
        itemName === "powder_snow_bucket"
      ) {
        if (!params.pos) {
          return { ok: false, summary: `Pouring '${itemName}' requires exact target 'pos'.` };
        }
        return pourFluidAtPosition(bot, floorPos(params.pos), itemName, {
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (countInventoryItem(bot, itemName) === 0) {
        return { ok: false, summary: `No '${itemName}' in inventory to place.` };
      }
      if (!isPlaceableItem(bot, itemName)) {
        return {
          ok: false,
          summary: `'${itemName}' is not a placeable block/item (use action='use' or 'equip' instead).`,
        };
      }
      if (
        (itemName.endsWith("_bed") && params.properties?.part === "head") ||
        (itemName.endsWith("_door") && params.properties?.half === "upper")
      ) {
        return {
          ok: false,
          summary:
            "Place a bed at the foot or a door at its lower half. Leave space for both blocks.",
        };
      }
      const placedPosition = params.pos
        ? floorPos(params.pos)
        : findNearbyPlacement(
            bot,
            itemName,
            params.properties?.facing === undefined ? undefined : String(params.properties.facing),
          );
      if (!placedPosition) {
        return {
          ok: false,
          summary:
            "No clear supported space nearby. Inspect the site before choosing another location.",
        };
      }
      const wantsSignWrite =
        Boolean(params.sign_text && params.sign_text.length > 0) &&
        (isSignBlock(itemName) || Boolean(params.expected_block && isSignBlock(params.expected_block)));
      const signWaiter = wantsSignWrite ? createSignOpenWaiter(bot, placedPosition) : undefined;
      let placeOutcome: Awaited<ReturnType<typeof placeBlockAtPositionDetailed>>;
      try {
        placeOutcome = await placeBlockAtPositionDetailed(
          bot,
          placedPosition,
          itemName,
          isCancelled,
          context.onSubmitted,
          params.properties,
          markProgress,
          params.expected_block,
        );
      } catch (err) {
        signWaiter?.dispose();
        throw err;
      }
      if (!placeOutcome.ok) {
        signWaiter?.dispose();
        return {
          ok: false,
          summary: placeOutcome.detail,
          data: {
            code: placeOutcome.code,
            item: itemName,
            pos: { x: placedPosition.x, y: placedPosition.y, z: placedPosition.z },
          },
        };
      }
      let signSummary = "";
      if (wantsSignWrite && params.sign_text) {
        const signOutcome = await writeSignText(bot, placedPosition, params.sign_text, {
          signOpenWaiter: signWaiter,
          isCancelled,
          markProgress,
        });
        if (!signOutcome.ok) {
          return {
            ok: false,
            summary: `Placed ${itemName} at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z}), but writing sign text failed: ${signOutcome.summary}`,
            data: {
              item: itemName,
              pos: { x: placedPosition.x, y: placedPosition.y, z: placedPosition.z },
              sign_error: signOutcome.summary,
            },
          };
        }
        signSummary = ` with text "${params.sign_text.join(" / ")}"`;
      } else {
        signWaiter?.dispose();
      }
      recordPlacedLandmark(worldRecord, itemName, placedPosition);
      context.onCue?.(
        `Placed ${itemName} at (${placedPosition.x},${placedPosition.y},${placedPosition.z})${signSummary}`,
      );
      const placedEntity = placeOutcome.entity;
      const entitySuffix = placedEntity
        ? ` (entity_id=${placedEntity.id}, facing=${placedEntity.facing})`
        : "";
      return {
        ok: true,
        summary: `Placed ${itemName}${entitySuffix} at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z})${signSummary}.`,
        data: {
          item: itemName,
          pos: { x: placedPosition.x, y: placedPosition.y, z: placedPosition.z },
          remaining: countInventoryItem(bot, itemName),
          ...(placedEntity
            ? {
                placed_entity_id: placedEntity.id,
                entity_type: placedEntity.name,
                entity_pos: placedEntity.pos,
                facing: placedEntity.facing,
                wall_pos: placedEntity.wall_pos,
              }
            : {}),
          ...(wantsSignWrite ? { sign_text: params.sign_text } : {}),
        },
      };
    }

    case "craft": {
      if (params.mode === "compress") {
        return compressCarryInventory(bot, {
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
          onTemporaryBlockPlaced: context.onTemporaryBlockPlaced,
        });
      }
      if (params.items && Object.keys(params.items).length > 0) {
        const batchResult = await craftBatchPlan(bot, params.items, {
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
          serverRecipes: store?.serverRecipes.list(),
          itemTags: store?.getItemTags(getMinecraftRegistry(bot)),
          allowPlaceTable: true,
          onTemporaryBlockPlaced: context.onTemporaryBlockPlaced,
        });
        if (batchResult.ok) context.onCue?.(batchResult.summary);
        return batchResult;
      }
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "craft requires 'target' (recipe output item name) or 'items' map." };
      }
      const batches = params.count ?? 1;
      const result = await craftRecipeBatches(
        bot,
        itemName,
        batches,
        isCancelled,
        context.onSubmitted,
        params.ingredients,
        {
          serverRecipes: store?.serverRecipes.list(),
          itemTags: store?.getItemTags(getMinecraftRegistry(bot)),
          markProgress,
          recursive: params.recursive ?? !params.ingredients,
          allowPlaceTable: true,
          onTemporaryBlockPlaced: context.onTemporaryBlockPlaced,
        },
      );
      context.onCue?.(`Crafted ${itemName} (+${result.delta}, total=${result.total})`);
      return {
        ok: result.crafted > 0,
        summary: `Crafted ${itemName} (${result.crafted}/${batches} batch(es), +${result.delta}, inventory total=${result.total}).`,
        data: {
          item: itemName,
          batches: result.crafted,
          requested_batches: batches,
          delta: result.delta,
          total: result.total,
        },
      };
    }

    case "smelt":
      return operateFurnace(bot, params, {
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
        serverRecipes: store?.serverRecipes.list(),
        worldRecord,
        store,
      });

    case "give":
      return giveItemToPlayer(bot, {
        player: params.player,
        target: params.target,
        slot: parseNumericInventorySlot(params.slot),
        count: params.count,
        store,
        isCancelled,
        onCue: context.onCue,
        onGiftTossed: context.onGiftTossed,
        onSubmitted: context.onSubmitted,
        markProgress,
      });

    case "drop":
      return dropInventoryItem(bot, {
        onSubmitted: context.onSubmitted,
        markProgress,
        isCancelled,
        target: params.target,
        slot: parseNumericInventorySlot(params.slot),
        count: params.count,
        store,
      });

    case "equip":
      return equipSpecificItem(bot, {
        isCancelled,
        target: params.target,
        slot: params.slot,
        store,
      });

    case "use": {
      const targetName = params.target?.trim();
      if (
        targetName === "bucket" ||
        targetName === "glass_bottle" ||
        params.mode === "scoop" ||
        targetName === "water" ||
        targetName === "lava" ||
        targetName === "powder_snow"
      ) {
        const containerItem: "bucket" | "glass_bottle" =
          targetName === "glass_bottle" ? "glass_bottle" : "bucket";
        const explicitFluid =
          targetName === "water" || targetName === "lava" || targetName === "powder_snow"
            ? targetName
            : params.mode === "lava" || params.mode === "water" || params.mode === "powder_snow"
              ? params.mode
              : undefined;
        const posBlock = params.pos ? bot.blockAt(floorPos(params.pos)) : null;
        if (
          explicitFluid ||
          params.mode === "scoop" ||
          (posBlock && (isFluidBlock(posBlock.name) || isFluidSourceBlock(posBlock)))
        ) {
          return scoopFluidSource(bot, {
            fluid: explicitFluid,
            containerItem,
            pos: params.pos,
            isCancelled,
            onSubmitted: context.onSubmitted,
            markProgress,
          });
        }
      }
      if (
        (targetName === "water_bucket" ||
          targetName === "lava_bucket" ||
          targetName === "powder_snow_bucket") &&
        params.pos
      ) {
        return pourFluidAtPosition(bot, floorPos(params.pos), targetName, {
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
      if (
        targetName &&
        !params.pos &&
        (isEdibleItem(bot, targetName) || ALWAYS_CONSUMABLE_ITEMS.has(targetName))
      ) {
        return consumeSurvivalItem(bot, targetName, {
          store,
          isCancelled,
          markProgress,
          onSubmitted: context.onSubmitted,
        });
      }
      return useEquippedItem(bot, {
        onSubmitted: context.onSubmitted,
        markProgress,
        store,
        target: params.target,
        slot: parseNumericInventorySlot(params.slot),
        pos: params.pos,
        isCancelled,
      });
    }

    case "window":
      return interactWithOpenWindow(bot, {
        isCancelled,
        mode: params.mode,
        slot: params.slot,
        store,
        onSubmitted: context.onSubmitted,
        markProgress,
      });

    default:
      return { ok: false, summary: `Unsupported atomic action '${String(params.action)}'.` };
  }
}

function recordPlacedLandmark(worldRecord: WorldRecord, itemName: string, position: Vec3): void {
  if (isBedBlock(itemName)) {
    worldRecord.setLandmark("shelter", position, "shelter", `Placed ${itemName}`);
  } else if (
    itemName === "crafting_table" ||
    itemName === "enchanting_table" ||
    itemName === "anvil" ||
    itemName === "grindstone" ||
    itemName === "smithing_table" ||
    itemName === "brewing_stand" ||
    itemName === "stonecutter" ||
    itemName === "beacon" ||
    isFurnaceBlock(itemName) ||
    isContainerBlock(itemName)
  ) {
    worldRecord.setLandmark(itemName, position, "station", `Placed ${itemName}`);
  }
}
