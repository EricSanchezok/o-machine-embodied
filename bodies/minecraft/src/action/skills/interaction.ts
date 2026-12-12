/**
 * Action Skill (`action/skills/interaction.ts`) — Unified world interaction primitive covering
 * vehicles/mounts, villagers/NPCs, animals, containers, beds, doors/gates/trapdoors, switches,
 * and plugin blocks.
 *
 * Responsibility: Walk within reach and interact with world blocks or entities, recording bed
 * landmarks in `WorldRecord` and unreachable coordinates in `UnreachableBlocks`.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  classifyInteractableBlock,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
} from "../../knowledge/blocks.js";
import { isVehicleOrMount } from "../../knowledge/entities.js";
import { syncInventoryWithServer } from "../inventory_resync.js";
import { summarizeOpenWindow } from "../../observation/read/scans.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import { delay } from "../../shared/timing.js";
import type { UnreachableBlocks } from "../reachability.js";
import { type BlockActionOutcome, findReachableBlocks } from "./blocks.js";
import { transferContainerItems } from "./items.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

/**
 * Interacts with any nearby entity (vehicle, mount, villager, animal) or block (container,
 * bed, door/gate/trapdoor with idempotent `open`/`closed`/`toggle`, switch, station, plugin block).
 */
export async function interactWithWorldTarget(
  bot: Bot,
  options: {
    target?: string;
    entityId?: number;
    pos?: { x: number; y: number; z: number };
    mode?: string;
    item?: string;
    worldRecord: WorldRecord;
    unreachable: UnreachableBlocks;
    onSubmitted?: () => void;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable } = options;
  const targetName = options.target?.trim();
  const origin = bot.entity.position;

  // 1. Explicit entity interaction by `entityId` or matching nearby entity name.
  const entityMatch =
    options.entityId !== undefined
      ? bot.entities[options.entityId]
      : targetName && !options.pos
        ? Object.values(bot.entities)
            .filter(
              (entity) =>
                Boolean(entity) &&
                entity !== bot.entity &&
                entity.name === targetName &&
                entity.position.distanceTo(origin) <= 22,
            )
            .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0]
        : undefined;

  if (
    options.entityId !== undefined &&
    (!entityMatch || (targetName && entityMatch.name !== targetName))
  )
    return { ok: false, summary: "The selected entity is no longer present." };
  if (entityMatch && !options.pos) {
    // Only prefer entity over block when no closer matching block exists (or entityId was explicit).
    const matchingBlock =
      options.entityId === undefined && targetName
        ? bot.findBlock({ matching: (block) => block.name === targetName, maxDistance: 16 })
        : null;
    if (
      !matchingBlock ||
      entityMatch.position.distanceTo(origin) <= matchingBlock.position.distanceTo(origin)
    ) {
      if (entityMatch.position.distanceTo(origin) > 3.0) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(
            entityMatch.position.x,
            entityMatch.position.y,
            entityMatch.position.z,
            2.4,
          ),
          { timeoutMs: 8_000, isCancelled },
        );
      }
      if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };
      if (options.item) {
        const heldItem = bot.inventory.items().find((entry) => entry.name === options.item);
        if (!heldItem) return { ok: false, summary: "The requested item is unavailable." };
        await bot.equip(heldItem, "hand");
        if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
      }
      if (isVehicleOrMount(bot, entityMatch.name ?? "")) {
        options.onSubmitted?.();
        await bot.mount(entityMatch);
        return {
          ok: true,
          summary: `Mounted ${entityMatch.name} (id=${entityMatch.id}). Use dismount to exit.`,
          data: { entity_id: entityMatch.id, target: entityMatch.name, mounted: true },
        };
      }
      options.onSubmitted?.();
      await bot.activateEntity(entityMatch);
      await delay(220);
      if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
      await syncInventoryWithServer(bot);
      const openWindow = summarizeOpenWindow(bot);
      return {
        ok: true,
        summary: openWindow
          ? `Interacted with ${entityMatch.name} and opened '${openWindow.title}'.`
          : `Interacted with ${entityMatch.name} (id=${entityMatch.id}).`,
        data: {
          entity_id: entityMatch.id,
          target: entityMatch.name,
          ...(openWindow ? { open_window: openWindow } : {}),
        },
      };
    }
  }

  // 2. Block interaction (exact `pos` or nearest matching interactable block).
  let targetBlock: ReturnType<Bot["blockAt"]> = null;
  if (options.pos) {
    targetBlock = bot.blockAt(
      new Vec3(Math.round(options.pos.x), Math.round(options.pos.y), Math.round(options.pos.z)),
    );
  } else if (targetName) {
    const candidates = findReachableBlocks(
      bot,
      unreachable,
      (block) =>
        block.name === targetName ||
        (targetName === "bed" && isBedBlock(block.name)) ||
        (targetName === "chest" && isContainerBlock(block.name)),
      24,
      5,
    );
    if (candidates.length > 0) {
      targetBlock = bot.blockAt(candidates[0]!);
    }
  } else {
    const candidates = findReachableBlocks(
      bot,
      unreachable,
      (block) => classifyInteractableBlock(block.name) !== null,
      16,
      5,
    );
    if (candidates.length > 0) targetBlock = bot.blockAt(candidates[0]!);
  }

  if (!targetBlock || targetBlock.name === "air") {
    return {
      ok: false,
      summary: `No interactable target '${targetName ?? "nearby"}' found${options.pos ? ` at (${options.pos.x},${options.pos.y},${options.pos.z})` : " within 24m"}.`,
    };
  }

  if (bot.entity.position.distanceTo(targetBlock.position.offset(0.5, 0.5, 0.5)) > 3.2) {
    const reached = await navigateToGoal(
      bot,
      new goals.GoalNear(
        targetBlock.position.x,
        targetBlock.position.y,
        targetBlock.position.z,
        2.3,
      ),
      { timeoutMs: 8_000, isCancelled },
    );
    if (!reached && bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
      unreachable.mark(targetBlock.position);
      return {
        ok: false,
        summary: `Could not walk within reach of ${targetBlock.name} at (${targetBlock.position.x},${targetBlock.position.y},${targetBlock.position.z}).`,
      };
    }
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };

  const freshBlock = bot.blockAt(targetBlock.position);
  if (
    !freshBlock ||
    freshBlock.name !== targetBlock.name ||
    (options.pos &&
      targetName &&
      targetName !== freshBlock.name &&
      !(targetName === "bed" && isBedBlock(freshBlock.name)) &&
      !(targetName === "chest" && isContainerBlock(freshBlock.name)))
  )
    return { ok: false, summary: "Target block changed or is no longer loaded." };

  // 2a. Container (chest / barrel / trapped_chest / shulker_box) -> inspect contents & record.
  if (isContainerBlock(freshBlock.name) && freshBlock.name !== "ender_chest") {
    return transferContainerItems(bot, {
      mode: "inspect",
      pos: {
        x: freshBlock.position.x,
        y: freshBlock.position.y,
        z: freshBlock.position.z,
      },
      worldRecord,
      unreachable,
      isCancelled,
    });
  }

  // 2b. Bed -> sleep at night/thunder, set respawn in daytime.
  if (isBedBlock(freshBlock.name)) {
    const wrappedTick = (((bot.time?.timeOfDay ?? 0) % 24_000) + 24_000) % 24_000;
    const canSleepNow = wrappedTick >= 12_541 || bot.thunderState > 0;
    worldRecord.setLandmark("shelter", freshBlock.position, "shelter", "Bed / spawn point");

    if (canSleepNow) {
      try {
        options.onSubmitted?.();
        await bot.sleep(freshBlock);
        return {
          ok: true,
          summary: `Slept in ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}).`,
          data: { block: freshBlock.name, slept: true, pos: freshBlock.position },
        };
      } catch (error) {
        if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
        options.onSubmitted?.();
        await bot.activateBlock(freshBlock).catch(() => {});
        const note = error instanceof Error ? error.message : String(error);
        return {
          ok: true,
          summary: `Touched ${freshBlock.name} (could not fall asleep yet: ${note}).`,
          data: { block: freshBlock.name, slept: false, note },
        };
      }
    }
    options.onSubmitted?.();
    await bot.activateBlock(freshBlock);
    return {
      ok: true,
      summary: `Touched ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}) to request a daytime respawn point. Await server confirmation.`,
      data: { block: freshBlock.name, respawn_confirmed: false, pos: freshBlock.position },
    };
  }

  // 2c. Door / Fence Gate / Trapdoor -> explicit idempotent `open | closed | toggle`.
  if (isDoorLikeBlock(freshBlock.name)) {
    const propertiesBefore =
      (
        freshBlock as unknown as { getProperties?: () => Record<string, unknown> }
      ).getProperties?.() ?? {};
    const wasOpen = Boolean(propertiesBefore["open"]);
    const desiredMode = (options.mode ?? "toggle").toLowerCase();
    if (desiredMode === "open" && wasOpen) {
      return {
        ok: true,
        summary: `${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) is already open.`,
        data: { block: freshBlock.name, open: true, changed: false, pos: freshBlock.position },
      };
    }
    if ((desiredMode === "closed" || desiredMode === "close") && !wasOpen) {
      return {
        ok: true,
        summary: `${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) is already closed.`,
        data: { block: freshBlock.name, open: false, changed: false, pos: freshBlock.position },
      };
    }
    options.onSubmitted?.();
    await bot.activateBlock(freshBlock);
    await delay(160);
    const updatedBlock = bot.blockAt(freshBlock.position);
    const propertiesAfter =
      (
        updatedBlock as unknown as { getProperties?: () => Record<string, unknown> } | null
      )?.getProperties?.() ?? {};
    const nowOpen = Boolean(propertiesAfter["open"]);
    if (
      updatedBlock?.name !== freshBlock.name ||
      typeof propertiesAfter.open !== "boolean" ||
      wasOpen === nowOpen
    )
      return { ok: false, summary: "The door change was not confirmed." };
    return {
      ok: true,
      summary: `${nowOpen ? "Opened" : "Closed"} ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}).`,
      data: {
        block: freshBlock.name,
        open: nowOpen,
        changed: nowOpen !== wasOpen,
        pos: freshBlock.position,
      },
    };
  }

  // 2d. Any other interactable block (lever, button, bell, note_block, waystone, anvil, etc.).
  if (options.item) {
    const heldItem = bot.inventory.items().find((entry) => entry.name === options.item);
    if (!heldItem) return { ok: false, summary: "The requested item is unavailable." };
    await bot.equip(heldItem, "hand");
    if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  }
  options.onSubmitted?.();
  await bot.activateBlock(freshBlock);
  await delay(220);
  if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  await syncInventoryWithServer(bot);
  const openWindow = summarizeOpenWindow(bot);
  return {
    ok: true,
    summary: openWindow
      ? `Interacted with ${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) and opened '${openWindow.title}'.`
      : `Activated ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}).`,
    data: {
      block: freshBlock.name,
      pos: { x: freshBlock.position.x, y: freshBlock.position.y, z: freshBlock.position.z },
      ...(openWindow ? { open_window: openWindow } : {}),
    },
  };
}
