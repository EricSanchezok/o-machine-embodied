/**
 * Action (`action/space.ts`) — Unified orthogonal atomic action space shared by BOTH
 * System-2 `act(...)` tool calls and System-1 discrete options.
 *
 * Responsibility: Route atomic action requests (`interact`, `dismount`, `mine`, `place`, `craft`,
 * `smelt`, `chest`, `give`, `drop`, `equip`, `use`, `move_to`, `window`) to `action/skills/*`
 * and record placed beds/stations as landmarks in `WorldRecord`.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold execution locks, or select targets on behalf of the decision policy.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { isBedBlock, isContainerBlock, isFurnaceBlock } from "../knowledge/blocks.js";
import { isPlaceableItem } from "../knowledge/items.js";
import { syncInventoryWithServer } from "./inventory_resync.js";
import { countInventoryItem } from "../observation/read/sensors.js";
import type { WorldRecord } from "../observation/record/world_record.js";
import type { UnreachableBlocks } from "./reachability.js";
import { mineTargetBlock, placeBlockAtPosition, findNearbyPlacement } from "./skills/blocks.js";
import { interactWithWorldTarget } from "./skills/interaction.js";
import {
  craftRecipeBatches,
  dropInventoryItem,
  equipSpecificItem,
  giveItemToPlayer,
  interactWithOpenWindow,
  operateFurnace,
  transferContainerItems,
  useEquippedItem,
} from "./skills/items.js";
import { navigateToGoal } from "./skills/navigation.js";

const { goals } = pathfinderPkg;

import type { AtomicActionParams } from "../shared/actions.js";

export interface AtomicActionContext {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  isCancelled: () => boolean;
  onCue?: (text: string) => void;
  onGiftTossed?: () => void;
  onSubmitted?: () => void;
  targetChanged?: () => boolean;
}

export interface AtomicActionOutcome {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
}

/**
 * Executes any orthogonal atomic physical action cleanly, with zero whitelists.
 */
export async function executeAtomicAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  if (!bot.entity) {
    return { ok: false, summary: "Not connected to a Minecraft server." };
  }
  const { isCancelled, worldRecord, unreachable } = context;

  // Wake cleanly from bed before executing physical actions other than resting in bed.
  if (bot.isSleeping && params.action !== "interact") {
    await bot.wake().catch(() => {});
  }

  if (isCancelled()) return { ok: false, summary: "Action interrupted." };
  if (
    params.count !== undefined &&
    (!Number.isInteger(params.count) || params.count < 1 || params.count > 64)
  )
    return { ok: false, summary: "Choose a positive whole count up to 64." };
  if (params.action === "mine" && (params.count ?? 1) > 1)
    return {
      ok: false,
      summary:
        "Mine one block at a time. For sustained gathering, agree on the material, quantity and when to stop.",
    };
  if (params.action === "chest" && params.mode !== "inspect" && (!params.pos || !params.target))
    return { ok: false, summary: "Choose an exact container position and item to transfer." };
  switch (params.action) {
    case "dismount": {
      const mountedVehicle = (bot as unknown as { vehicle?: unknown }).vehicle;
      if (!mountedVehicle) {
        return { ok: true, summary: "Not currently mounted on any vehicle or animal." };
      }
      await bot.dismount();
      return { ok: true, summary: "Dismounted cleanly." };
    }

    case "move_to": {
      let destination: Vec3 | null = null;
      let targetLabel = "";
      if (params.player) {
        const playerEntity = bot.players[params.player]?.entity;
        if (!playerEntity) {
          return {
            ok: false,
            summary: `Player '${params.player}' is not currently visible nearby.`,
          };
        }
        destination = playerEntity.position.clone();
        targetLabel = `player ${params.player}`;
      } else if (params.pos) {
        destination = new Vec3(params.pos.x, params.pos.y, params.pos.z);
        targetLabel = `(${params.pos.x}, ${params.pos.y}, ${params.pos.z})`;
      } else {
        return { ok: false, summary: "move_to requires either 'pos' or 'player'." };
      }

      const arrivalRange = params.player ? 2.4 : 1.5;
      const cell = destination.floored();
      // GoalNear compares integer nodes, so a node on a different floor can
      // satisfy it before the avatar has climbed a step.
      const standHere =
        !params.player &&
        bot.blockAt(cell)?.boundingBox === "empty" &&
        bot.blockAt(cell.offset(0, 1, 0))?.boundingBox === "empty" &&
        bot.blockAt(cell.offset(0, -1, 0))?.boundingBox === "block";
      const goal = standHere
        ? new goals.GoalBlock(cell.x, cell.y, cell.z)
        : new goals.GoalNear(destination.x, destination.y, destination.z, arrivalRange);
      await navigateToGoal(bot, goal, { timeoutMs: 10_000, isCancelled });
      const currentPosition = bot.entity.position;
      if (params.player) {
        const player = bot.players[params.player]?.entity;
        if (!player)
          return {
            ok: false,
            summary: "The player left sight. The last position cannot confirm arrival.",
          };
        destination = player.position;
      }
      const distance = currentPosition.distanceTo(destination);
      const distanceMeters = Number(distance.toFixed(1));
      const feetCell = currentPosition.floored();
      const targetCellReached = feetCell.equals(destination.floored());
      const arrived = !isCancelled() && (standHere ? targetCellReached : distance <= arrivalRange);
      return {
        ok: arrived,
        summary: arrived
          ? `Moved to ${targetLabel} (now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${distanceMeters}m).`
          : `Could not fully reach ${targetLabel} (stopped ${distanceMeters}m away at (${feetCell.x}, ${feetCell.y}, ${feetCell.z})).`,
        data: {
          pos: { x: currentPosition.x, y: currentPosition.y, z: currentPosition.z },
          feet_cell: feetCell,
          distance_m: distanceMeters,
          target_cell_reached: targetCellReached,
        },
      };
    }

    case "interact":
      return interactWithWorldTarget(bot, {
        target: params.target,
        entityId: params.entity_id,
        pos: params.pos,
        mode: params.mode,
        item: params.held_item,
        onSubmitted: context.onSubmitted,
        worldRecord,
        unreachable,
        isCancelled,
      });

    case "chest":
      return transferContainerItems(bot, {
        mode: params.mode,
        targetChanged: context.targetChanged,
        onSubmitted: context.onSubmitted,
        target: params.target,
        count: params.count,
        pos: params.pos,
        worldRecord,
        unreachable,
        isCancelled,
      });

    case "mine":
      return mineTargetBlock(bot, {
        target: params.target,
        pos: params.pos,
        replant: params.replant,
        mode: params.mode,
        onSubmitted: context.onSubmitted,
        unreachable,
        isCancelled,
      });

    case "place": {
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "place requires 'target' (item name from inventory)." };
      }
      await syncInventoryWithServer(bot);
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
      )
        return {
          ok: false,
          summary:
            "Place a bed at the foot or a door at its lower half. Leave space for both blocks.",
        };
      const placedPosition = params.pos
        ? new Vec3(Math.round(params.pos.x), Math.round(params.pos.y), Math.round(params.pos.z))
        : findNearbyPlacement(
            bot,
            itemName,
            params.properties?.facing === undefined ? undefined : String(params.properties.facing),
          );
      if (!placedPosition)
        return {
          ok: false,
          summary:
            "No clear supported space nearby. Inspect the site before choosing another location.",
        };
      const placed = await placeBlockAtPosition(
        bot,
        placedPosition,
        itemName,
        isCancelled,
        context.onSubmitted,
        params.properties,
      );
      if (!placed)
        return {
          ok: false,
          summary: `Could not confirm '${itemName}' at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z}). Check support, clearance, orientation and inventory before retrying.`,
        };
      recordPlacedLandmark(worldRecord, itemName, placedPosition);
      context.onCue?.(
        `Placed ${itemName} at (${placedPosition.x},${placedPosition.y},${placedPosition.z})`,
      );
      return {
        ok: true,
        summary: `Placed ${itemName} at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z}).`,
        data: {
          item: itemName,
          pos: { x: placedPosition.x, y: placedPosition.y, z: placedPosition.z },
          remaining: countInventoryItem(bot, itemName),
        },
      };
    }

    case "craft": {
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "craft requires 'target' (recipe output item name)." };
      }
      const batches = params.count ?? 1;
      const result = await craftRecipeBatches(
        bot,
        itemName,
        batches,
        isCancelled,
        context.onSubmitted,
        params.ingredients,
      );
      context.onCue?.(`Crafted ${itemName} (+${result.delta}, total=${result.total})`);
      return {
        ok: result.crafted === batches,
        summary: `Crafted ${itemName} (${result.crafted} batch(es), +${result.delta}, inventory total=${result.total}).`,
        data: {
          item: itemName,
          batches: result.crafted,
          delta: result.delta,
          total: result.total,
        },
      };
    }

    case "smelt":
      return operateFurnace(bot, params, context);

    case "give":
      return giveItemToPlayer(bot, {
        player: params.player,
        target: params.target,
        count: params.count,
        isCancelled,
        onCue: context.onCue,
        onGiftTossed: context.onGiftTossed,
        onSubmitted: context.onSubmitted,
      });

    case "drop":
      return dropInventoryItem(bot, {
        onSubmitted: context.onSubmitted,
        isCancelled,
        target: params.target,
        count: params.count,
      });

    case "equip":
      return equipSpecificItem(bot, { isCancelled, target: params.target, slot: params.slot });

    case "use":
      return useEquippedItem(bot, {
        onSubmitted: context.onSubmitted,
        target: params.target,
        pos: params.pos,
        isCancelled,
      });

    case "window":
      return interactWithOpenWindow(bot, {
        isCancelled,
        mode: params.mode,
        slot: params.slot,
        onSubmitted: context.onSubmitted,
      });
  }
}

function recordPlacedLandmark(worldRecord: WorldRecord, itemName: string, position: Vec3): void {
  if (isBedBlock(itemName)) {
    worldRecord.setLandmark("shelter", position, "shelter", `Placed ${itemName}`);
  } else if (
    itemName === "crafting_table" ||
    isFurnaceBlock(itemName) ||
    isContainerBlock(itemName)
  ) {
    worldRecord.setLandmark(itemName, position, "station", `Placed ${itemName}`);
  }
}
