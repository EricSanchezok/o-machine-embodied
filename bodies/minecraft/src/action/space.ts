/**
 * Action (`action/space.ts`) — Unified orthogonal atomic action space shared by BOTH
 * System-2 `act(...)` tool calls and System-1 discrete options.
 *
 * Responsibility: Validate inputs, wake from bed when needed, and dispatch atomic actions
 * across three cohesive domain routers (`dispatchMobilityAction`, `dispatchCombatAndSurvivalAction`,
 * `dispatchWorldAndInventoryAction`), normalizing block coordinates with `Math.floor`.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold execution locks, or select targets
 * on behalf of the decision policy.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  isBedBlock,
  isContainerBlock,
  isFluidBlock,
  isFluidSourceBlock,
  isFurnaceBlock,
  isSignBlock,
} from "../knowledge/blocks.js";
import { isPlaceableItem } from "../knowledge/items.js";
import { isBoatItemName } from "../knowledge/mobility.js";
import { getMinecraftRegistry } from "../knowledge/registry.js";
import { countInventoryItem, readCarriedItems } from "../observation/read/inventory.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { WorldRecord } from "../observation/record/world_record.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { smoothLookAngles, smoothLookAt } from "./kinematics.js";
import type { UnreachableBlocks } from "./reachability.js";
import { engageHostileBurst } from "./skills/combat/combat.js";
import {
  aidTeammate,
  consumeSurvivalItem,
  extinguishSelf,
  recoverCorpse,
} from "./skills/combat/survival.js";
import { interactWithOpenWindow, transferContainerItems } from "./skills/logistics/containers.js";
import { compressCarryInventory, craftRecipeBatches } from "./skills/logistics/crafting.js";
import { farmRegeneratingCell } from "./skills/logistics/farm_cell.js";
import { operateFurnace } from "./skills/logistics/furnace.js";
import {
  chopWildTree,
  mineOreVein,
  mineSpecialOrSmartBlock,
} from "./skills/logistics/harvest.js";
import { huntForResource } from "./skills/logistics/hunting.js";
import { interactWithWorldTarget } from "./skills/logistics/interaction.js";
import {
  dropInventoryItem,
  equipSpecificItem,
  giveItemToPlayer,
  useEquippedItem,
} from "./skills/logistics/inventory_ops.js";
import {
  auditWarehouseContainers,
  depositSortedToWarehouse,
  restockGoalsFromWarehouse,
} from "./skills/logistics/warehouse.js";
import { escapeSuffocation } from "./skills/mobility/entrapment.js";
import {
  elytraTravelToTarget,
  throwEnderPearlToTarget,
  traversePortal,
} from "./skills/mobility/flight.js";
import { travelToTarget } from "./skills/mobility/travel.js";
import { deployBoatOnWater, dismountVehicle, mountVehicle } from "./skills/mobility/vehicles.js";
import {
  findNearbyPlacement,
  mineTargetBlock,
  placeBlockAtPosition,
} from "./skills/primitives/blocks.js";
import {
  createSignOpenWaiter,
  pourFluidAtPosition,
  scoopFluidSource,
  writeSignText,
} from "./skills/primitives/fluids_and_signs.js";
import { syncCombatEquipment } from "./skills/primitives/loadout.js";

export interface AtomicActionContext {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  store?: ObservationStore;
  isCancelled: () => boolean;
  markProgress?: () => void;
  onCue?: (text: string) => void;
  onGiftTossed?: () => void;
  onSubmitted?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
  onTemporaryBlockPlaced?: (pos: Vec3) => void;
  allowContainerDemolition?: boolean;
  reserve?: Record<string, number>;
  blueprintMissing?: Record<string, number>;
  targetChanged?: () => boolean;
}

export interface AtomicActionOutcome {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  deliveryStatus?: "confirmed_received" | "tossed_uncollected";
}

function floorPos(pos: { x: number; y: number; z: number }): Vec3 {
  return new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
}

/** Executes any orthogonal atomic physical action cleanly, with zero whitelists. */
export async function executeAtomicAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  if (!bot.entity) {
    return { ok: false, summary: "Not connected to a Minecraft server." };
  }
  const { isCancelled } = context;

  // Check cancellation BEFORE waking from bed so cancelled calls never have side effects.
  if (isCancelled()) return { ok: false, summary: "Action interrupted." };

  if (bot.isSleeping && params.action !== "interact" && params.action !== "look") {
    await bot.wake().catch(() => {});
    if (isCancelled()) return { ok: false, summary: "Action interrupted." };
  }

  if (
    params.count !== undefined &&
    (!Number.isInteger(params.count) || params.count < 1 || params.count > 64)
  ) {
    return { ok: false, summary: "Choose a positive whole count up to 64." };
  }
  if (
    params.action === "mine" &&
    (params.count ?? 1) > 1 &&
    params.mode !== "vein" &&
    params.mode !== "tree" &&
    params.mode !== "farm_cell"
  ) {
    return {
      ok: false,
      summary:
        "Mine one block at a time (or use mode='vein'|'tree'|'farm_cell' for multi-block harvest).",
    };
  }
  const bulkChestModes = new Set(["inspect", "deposit_sorted", "restock", "audit"]);
  if (
    params.action === "chest" &&
    !bulkChestModes.has((params.mode ?? "inspect").toLowerCase()) &&
    (!params.pos || !params.target)
  ) {
    return { ok: false, summary: "Choose an exact container position and item to transfer." };
  }

  const mobilityResult = await dispatchMobilityAction(bot, params, context);
  if (mobilityResult) return mobilityResult;

  const combatResult = await dispatchCombatAndSurvivalAction(bot, params, context);
  if (combatResult) return combatResult;

  return dispatchWorldAndInventoryAction(bot, params, context);
}

async function dispatchMobilityAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, markProgress } = context;
  switch (params.action) {
    case "dismount":
      return dismountVehicle(bot, {
        reclaimBoat: params.reclaim_boat ?? params.mode === "reclaim_boat",
        store,
        isCancelled,
        markProgress,
      });

    case "mount": {
      const wantDeployBoat =
        params.mode === "deploy_boat" ||
        (params.target &&
          isBoatItemName(params.target) &&
          readCarriedItems(bot).some((i) => i.name === params.target) &&
          params.entity_id === undefined);
      if (wantDeployBoat) {
        return deployBoatOnWater(bot, {
          waterPos: params.pos ? floorPos(params.pos) : undefined,
          boatItem: params.target,
          isCancelled,
          markProgress,
        });
      }
      return mountVehicle(bot, {
        entityId: params.entity_id,
        target: params.target,
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
      });
    }

    case "pearl":
      if (!params.pos) {
        return {
          ok: false,
          summary: "pearl requires target landing coordinate 'pos' ({ x, y, z }).",
        };
      }
      return throwEnderPearlToTarget(bot, floorPos(params.pos), {
        store,
        isCancelled,
        onSubmitted: context.onSubmitted,
        markProgress,
      });

    case "glide":
      if (!params.pos) {
        return {
          ok: false,
          summary: "glide requires target landing coordinate 'pos' ({ x, y, z }).",
        };
      }
      return elytraTravelToTarget(bot, floorPos(params.pos), {
        store,
        isCancelled,
        markProgress,
      });

    case "portal":
      return traversePortal(bot, { pos: params.pos, store, isCancelled, markProgress });

    case "look":
      return executeLookAction(bot, params, isCancelled);

    case "move_to":
      return executeMoveToAction(bot, params, context);

    default:
      return null;
  }
}

async function executeLookAction(
  bot: Bot,
  params: AtomicActionParams,
  isCancelled: () => boolean,
): Promise<AtomicActionOutcome> {
  if (typeof params.yaw === "number" && Number.isFinite(params.yaw)) {
    const pitch =
      typeof params.pitch === "number" && Number.isFinite(params.pitch) ? params.pitch : 0;
    await smoothLookAngles(bot, params.yaw, pitch, { speed: "purposeful", isCancelled });
    return {
      ok: true,
      summary: `Looked to yaw=${params.yaw.toFixed(2)}, pitch=${pitch.toFixed(2)}.`,
      data: { yaw: params.yaw, pitch },
    };
  }
  if (params.player) {
    const playerEntity = bot.players[params.player]?.entity;
    if (!playerEntity) {
      return { ok: false, summary: `Player '${params.player}' is not visible nearby.` };
    }
    await smoothLookAt(
      bot,
      playerEntity.position.offset(0, (playerEntity.height ?? 1.8) * 0.88, 0),
      { speed: "purposeful", isCancelled },
    );
    return { ok: true, summary: `Looked at player ${params.player}.` };
  }
  if (params.entity_id !== undefined) {
    const entity = bot.entities[params.entity_id];
    if (!entity) {
      return { ok: false, summary: `Entity id=${params.entity_id} is not visible nearby.` };
    }
    await smoothLookAt(bot, entity.position.offset(0, (entity.height ?? 1.4) * 0.7, 0), {
      speed: "purposeful",
      isCancelled,
    });
    return { ok: true, summary: `Looked at ${entity.name ?? "entity"} (id=${entity.id}).` };
  }
  if (params.pos) {
    const target = new Vec3(params.pos.x, params.pos.y, params.pos.z);
    await smoothLookAt(bot, target, { speed: "purposeful", isCancelled });
    return {
      ok: true,
      summary: `Looked toward (${params.pos.x}, ${params.pos.y}, ${params.pos.z}).`,
    };
  }
  return {
    ok: false,
    summary: "look requires 'yaw' (and optional 'pitch'), 'pos', 'player', or 'entity_id'.",
  };
}

async function executeMoveToAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, store, markProgress } = context;
  if (params.mode === "escape_entrapment") {
    return escapeSuffocation(bot, { isCancelled, markProgress });
  }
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
  const cellBlock = bot.blockAt(cell);
  const headBlock = bot.blockAt(cell.offset(0, 1, 0));
  const supportBlock = bot.blockAt(cell.offset(0, -1, 0));
  const isFluidCell = cellBlock?.name === "water" || cellBlock?.name === "lava";
  const isSlabFoot = Boolean(
    cellBlock?.name.endsWith("_slab") || supportBlock?.name.endsWith("_slab"),
  );
  const standHere =
    !params.player &&
    !isFluidCell &&
    !isSlabFoot &&
    cellBlock?.boundingBox === "empty" &&
    headBlock?.boundingBox === "empty" &&
    supportBlock?.boundingBox === "block";

  const initialDist = bot.entity.position.distanceTo(destination);
  const travelTimeoutMs = Math.min(90_000, Math.max(35_000, Math.round(initialDist * 650)));
  const res = await travelToTarget(bot, destination, {
    arrivalRange,
    standExactCell: standHere,
    allowTerrainBlocks: params.mode !== "no_blocks",
    allowAutoBoat: true,
    allowAutoElytra: !params.player,
    store,
    timeoutMs: travelTimeoutMs,
    isCancelled,
    markProgress,
  });

  const currentPosition = bot.entity.position;
  if (params.player) {
    const player = bot.players[params.player]?.entity;
    if (!player) {
      return {
        ok: false,
        summary: "The player left sight. The last position cannot confirm arrival.",
      };
    }
    destination = player.position;
  }
  const distance = currentPosition.distanceTo(destination);
  const distanceMeters = Number(distance.toFixed(1));
  const feetCell = currentPosition.floored();
  const targetCellReached =
    feetCell.equals(destination.floored()) ||
    (isSlabFoot &&
      feetCell.x === cell.x &&
      feetCell.z === cell.z &&
      Math.abs(currentPosition.y - destination.y) <= 0.65);
  const arrived =
    !isCancelled() && (standHere ? targetCellReached : res.ok || distance <= arrivalRange);
  return {
    ok: arrived,
    summary: arrived
      ? `Moved to ${targetLabel} (now at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}), dist=${distanceMeters}m).`
      : res.summary ||
        `Could not fully reach ${targetLabel} (stopped ${distanceMeters}m away at (${feetCell.x}, ${feetCell.y}, ${feetCell.z})).`,
    data: {
      ...(res.data ?? {}),
      pos: { x: currentPosition.x, y: currentPosition.y, z: currentPosition.z },
      feet_cell: feetCell,
      distance_m: distanceMeters,
      target_cell_reached: targetCellReached,
    },
  };
}

async function dispatchCombatAndSurvivalAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, markProgress } = context;
  switch (params.action) {
    case "defend": {
      let targetEntity =
        params.entity_id !== undefined ? bot.entities[params.entity_id] : undefined;
      if (!targetEntity && params.target) {
        const origin = bot.entity.position;
        targetEntity = Object.values(bot.entities ?? {})
          .filter(
            (e) =>
              Boolean(e) &&
              e.isValid &&
              e !== bot.entity &&
              e.name === params.target &&
              e.position.distanceTo(origin) <= 20,
          )
          .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
      }
      if (!targetEntity || !targetEntity.isValid) {
        return {
          ok: false,
          summary: `No hostile target '${params.target ?? String(params.entity_id ?? "")}' visible nearby.`,
        };
      }
      const mobName = targetEntity.name ?? params.target ?? "hostile";
      const engaged = await engageHostileBurst(bot, {
        entityId: targetEntity.id,
        mobName,
        store,
        isCancelled,
        callbacks: {
          markProgress,
          onCombatSwing: context.onCombatSwing,
          onArrowShot: context.onArrowShot,
        },
      });
      return {
        ok: engaged,
        summary: engaged
          ? `Engaged ${mobName} (id=${targetEntity.id}). Recheck nearby threats.`
          : `Could not engage ${mobName} (id=${targetEntity.id}).`,
        data: { entity_id: targetEntity.id, target: mobName },
      };
    }

    case "extinguish":
      return extinguishSelf(bot, { isCancelled, markProgress });

    case "consume":
      if (!params.target) {
        return {
          ok: false,
          summary:
            "consume requires 'target' item name (e.g. golden_apple, potion, milk_bucket).",
        };
      }
      return consumeSurvivalItem(bot, params.target, {
        isCancelled,
        markProgress,
        onSubmitted: context.onSubmitted,
      });

    case "equip_gear": {
      const equipped = await syncCombatEquipment(bot, isCancelled);
      markProgress?.();
      return {
        ok: true,
        summary:
          equipped.length > 0
            ? `Equipped combat gear: ${equipped.join(", ")}.`
            : "Already wearing optimal available armor and offhand gear.",
        data: { equipped },
      };
    }

    case "recover_corpse":
      return recoverCorpse(bot, {
        store,
        targetPos: params.pos,
        isCancelled,
        markProgress,
      });

    case "aid_heal":
      if (!params.player) {
        return { ok: false, summary: "aid_heal requires 'player' username." };
      }
      return aidTeammate(bot, params.player, {
        store,
        isCancelled,
        markProgress,
        onGiftTossed: context.onGiftTossed,
      });

    default:
      return null;
  }
}

async function dispatchWorldAndInventoryAction(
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
        signText: params.sign_text,
        onSubmitted: context.onSubmitted,
        markProgress,
        worldRecord,
        store,
        unreachable,
        isCancelled,
      });

    case "chest": {
      const chestMode = (params.mode ?? "inspect").toLowerCase();
      if (chestMode === "deposit_sorted") {
        return depositSortedToWarehouse(bot, {
          store,
          worldRecord,
          unreachable,
          reserve: context.reserve,
          onlyItem: params.target?.trim() || undefined,
          isCancelled,
          onSubmitted: context.onSubmitted,
          markProgress,
        });
      }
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
      // Native fluid placement (`water` / `lava` / `powder_snow` or their buckets) via Tier-0 pour!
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
      let placed = false;
      try {
        placed = await placeBlockAtPosition(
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
      if (!placed) {
        signWaiter?.dispose();
        return {
          ok: false,
          summary: `Could not confirm '${itemName}' at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z}). Check support, clearance, orientation and inventory before retrying.`,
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
      return {
        ok: true,
        summary: `Placed ${itemName} at (${placedPosition.x}, ${placedPosition.y}, ${placedPosition.z})${signSummary}.`,
        data: {
          item: itemName,
          pos: { x: placedPosition.x, y: placedPosition.y, z: placedPosition.z },
          remaining: countInventoryItem(bot, itemName),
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
      });

    case "give":
      return giveItemToPlayer(bot, {
        player: params.player,
        target: params.target,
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
        count: params.count,
      });

    case "equip":
      return equipSpecificItem(bot, { isCancelled, target: params.target, slot: params.slot });

    case "use": {
      const targetName = params.target?.trim();
      // Route fluid scooping (`bucket` / `glass_bottle`) cleanly through Tier-0 `scoopFluidSource`.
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
      return useEquippedItem(bot, {
        onSubmitted: context.onSubmitted,
        markProgress,
        store,
        target: params.target,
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
    isFurnaceBlock(itemName) ||
    isContainerBlock(itemName)
  ) {
    worldRecord.setLandmark(itemName, position, "station", `Placed ${itemName}`);
  }
}
