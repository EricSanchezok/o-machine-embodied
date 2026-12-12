/**
 * Layer 2 (`motor/actions.ts`) — Unified orthogonal atomic action dispatcher shared by BOTH
 * System-2 `act(...)` tool calls and System-1 discrete options.
 *
 * Thin, readable router over `navigation.ts`, `blocks.ts`, `items.ts`, and `interaction.ts`.
 * Imports ONLY Layer 0 (`protocol/inventory_sync.ts`), Layer 1 (`perception/*`),
 * and Layer 2 (`motor/*`). Never imports `control/` or `runtime/`.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  isBedBlock,
  isContainerBlock,
  isFurnaceBlock,
} from "../knowledge/blocks.js";
import { isPlaceableItem } from "../knowledge/items.js";
import { syncInventoryWithServer } from "../observation/ingest/inventory_resync.js";
import { countInventoryItem } from "../observation/read/sensors.js";
import type { WorldMemory } from "../perception/memory.js";
import {
  mineTargetBlocks,
  placeBlockAtPosition,
  placeItemOnNearbyGround,
} from "./blocks.js";
import { interactWithWorldTarget } from "./interaction.js";
import {
  craftRecipeBatches,
  dropInventoryItem,
  equipSpecificItem,
  giveItemToPlayer,
  interactWithOpenWindow,
  smeltInFurnace,
  transferContainerItems,
  useEquippedItem,
} from "./items.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

export type AtomicActionName =
  | "interact"
  | "dismount"
  | "mine"
  | "place"
  | "craft"
  | "smelt"
  | "chest"
  | "give"
  | "drop"
  | "equip"
  | "use"
  | "move_to"
  | "window";

export interface AtomicActionParams {
  action: AtomicActionName;
  target?: string;
  pos?: { x: number; y: number; z: number };
  entity_id?: number;
  player?: string;
  count?: number;
  mode?: string;
  slot?: string | number;
  fuel?: string;
  item?: string;
  replant?: boolean;
}

export interface AtomicActionContext {
  memory: WorldMemory;
  isCancelled: () => boolean;
  onCue?: (text: string) => void;
  onGiftTossed?: () => void;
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
  const { isCancelled, memory } = context;

  // Wake cleanly from bed before executing physical actions other than resting in bed.
  if (bot.isSleeping && params.action !== "interact") {
    await bot.wake().catch(() => {});
  }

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
      const reached = await navigateToGoal(
        bot,
        new goals.GoalNear(destination.x, destination.y, destination.z, arrivalRange),
        { timeoutMs: 10_000, isCancelled },
      );
      const currentPosition = bot.entity.position;
      const distanceMeters = Number(currentPosition.distanceTo(destination).toFixed(1));
      const arrived = reached || distanceMeters <= arrivalRange + 1.5;
      return {
        ok: arrived,
        summary: arrived
          ? `Moved to ${targetLabel} (now at (${Math.round(currentPosition.x)}, ${Math.round(currentPosition.y)}, ${Math.round(currentPosition.z)}), dist=${distanceMeters}m).`
          : `Could not fully reach ${targetLabel} (stopped ${distanceMeters}m away at (${Math.round(currentPosition.x)}, ${Math.round(currentPosition.y)}, ${Math.round(currentPosition.z)})).`,
        data: {
          pos: {
            x: Math.round(currentPosition.x),
            y: Math.round(currentPosition.y),
            z: Math.round(currentPosition.z),
          },
          distance_m: distanceMeters,
        },
      };
    }

    case "interact":
      return interactWithWorldTarget(bot, {
        target: params.target,
        entityId: params.entity_id,
        pos: params.pos,
        mode: params.mode,
        item: params.item,
        memory,
        isCancelled,
      });

    case "chest":
      return transferContainerItems(bot, {
        mode: params.mode,
        target: params.target,
        count: params.count,
        pos: params.pos,
        memory,
        isCancelled,
      });

    case "mine":
      return mineTargetBlocks(bot, {
        target: params.target,
        pos: params.pos,
        count: params.count,
        replant: params.replant,
        memory,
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

      if (params.pos) {
        const targetPosition = new Vec3(
          Math.round(params.pos.x),
          Math.round(params.pos.y),
          Math.round(params.pos.z),
        );
        const placed = await placeBlockAtPosition(bot, targetPosition, itemName, isCancelled);
        if (!placed) {
          return {
            ok: false,
            summary: `Could not place '${itemName}' at (${targetPosition.x}, ${targetPosition.y}, ${targetPosition.z}) (check reach, solid neighbor face, or target already occupied).`,
          };
        }
        recordPlacedLandmark(memory, itemName, targetPosition);
        context.onCue?.(
          `Placed ${itemName} at (${targetPosition.x},${targetPosition.y},${targetPosition.z})`,
        );
        return {
          ok: true,
          summary: `Placed ${itemName} at (${targetPosition.x}, ${targetPosition.y}, ${targetPosition.z}).`,
          data: {
            item: itemName,
            pos: { x: targetPosition.x, y: targetPosition.y, z: targetPosition.z },
            remaining: countInventoryItem(bot, itemName),
          },
        };
      }

      const placedPosition = await placeItemOnNearbyGround(bot, itemName, isCancelled);
      if (!placedPosition) {
        return {
          ok: false,
          summary: `Could not find clear flat ground nearby to place '${itemName}'.`,
        };
      }
      recordPlacedLandmark(memory, itemName, placedPosition);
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
      const batches = Math.max(1, Math.min(64, Math.round(params.count ?? 1)));
      const result = await craftRecipeBatches(bot, itemName, batches, isCancelled);
      context.onCue?.(`Crafted ${itemName} (+${result.delta}, total=${result.total})`);
      return {
        ok: true,
        summary: `Crafted ${itemName} (${result.crafted} batch(es), +${result.delta}, inventory total=${result.total}).`,
        data: {
          item: itemName,
          batches: result.crafted,
          delta: result.delta,
          total: result.total,
        },
      };
    }

    case "smelt": {
      const inputName = params.target?.trim();
      if (!inputName) {
        return { ok: false, summary: "smelt requires 'target' (smeltable input item name)." };
      }
      const count = Math.max(1, Math.min(8, Math.round(params.count ?? 2)));
      const result = await smeltInFurnace(bot, inputName, count, isCancelled, params.fuel);
      context.onCue?.(`Smelted ${result.smelted}x ${inputName} -> ${result.output}`);
      return {
        ok: result.smelted > 0,
        summary: `Smelted ${result.smelted}x ${inputName} into ${result.output}.`,
        data: { input: inputName, output: result.output, smelted: result.smelted },
      };
    }

    case "give":
      return giveItemToPlayer(bot, {
        player: params.player,
        target: params.target,
        count: params.count,
        isCancelled,
        onCue: context.onCue,
        onGiftTossed: context.onGiftTossed,
      });

    case "drop":
      return dropInventoryItem(bot, { target: params.target, count: params.count });

    case "equip":
      return equipSpecificItem(bot, { target: params.target, slot: params.slot });

    case "use":
      return useEquippedItem(bot, { target: params.target, pos: params.pos, isCancelled });

    case "window":
      return interactWithOpenWindow(bot, { mode: params.mode, slot: params.slot });
  }
}

function recordPlacedLandmark(memory: WorldMemory, itemName: string, position: Vec3): void {
  if (isBedBlock(itemName)) {
    memory.setLandmark("shelter", position, "shelter", `Placed ${itemName}`);
  } else if (
    itemName === "crafting_table" ||
    isFurnaceBlock(itemName) ||
    isContainerBlock(itemName)
  ) {
    memory.setLandmark(itemName, position, "station", `Placed ${itemName}`);
  }
}
