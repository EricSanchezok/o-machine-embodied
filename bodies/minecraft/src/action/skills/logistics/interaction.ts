/**
 * Action Skill (`action/skills/interaction.ts`) — Unified world interaction primitive covering
 * vehicles/mounts, villagers/NPCs, animals, containers, beds (with Nether/End safety), doors/gates/
 * trapdoors (with iron-door clarity), switches, and plugin blocks.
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
  isAirBlock,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isHandOpenableDoorLike,
  isSignBlock,
} from "../../../knowledge/blocks.js";
import { isVehicleOrMount } from "../../../knowledge/entities.js";
import { summarizeOpenWindow } from "../../../observation/read/scans.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import {
  forceReleaseSneak,
  getBlockProperties,
  getRawClient,
} from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { mountVehicle } from "../mobility/vehicles.js";
import { type BlockActionOutcome, findReachableBlocks } from "../primitives/blocks.js";
import { writeSignText } from "../primitives/fluids_and_signs.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";
import { transferContainerItems } from "./containers.js";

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
    signText?: string[];
    sneak?: boolean;
    worldRecord: WorldRecord;
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    onSubmitted?: () => void;
    markProgress?: () => void;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable, store } = options;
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
  ) {
    return { ok: false, summary: "The selected entity is no longer present." };
  }
  if (entityMatch && !options.pos) {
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
        return mountVehicle(bot, {
          entityId: entityMatch.id,
          target: entityMatch.name ?? undefined,
          isCancelled,
          onSubmitted: options.onSubmitted,
          markProgress: options.markProgress,
        });
      }
      options.onSubmitted?.();
      if (options.sneak) {
        try {
          bot.setControlState("sneak", true);
          await delay(60);
          const client = getRawClient(bot);
          if (client?.write) {
            client.write("use_entity", {
              target: entityMatch.id,
              mouse: 2,
              x: 0,
              y: 1.0,
              z: 0,
              hand: 0,
              sneaking: true,
            });
            client.write("use_entity", {
              target: entityMatch.id,
              mouse: 0,
              hand: 0,
              sneaking: true,
            });
          } else {
            await bot.activateEntity(entityMatch);
          }
          await delay(220);
        } finally {
          forceReleaseSneak(bot);
        }
      } else {
        await bot.activateEntity(entityMatch);
        await delay(220);
      }
      if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
      options.markProgress?.();
      if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
      const openWindow = summarizeOpenWindow(bot, { store });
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
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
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

  if (!targetBlock || isAirBlock(targetBlock.name)) {
    return {
      ok: false,
      summary: `No interactable target '${targetName ?? "nearby"}' found${options.pos ? ` at (${options.pos.x},${options.pos.y},${options.pos.z})` : " within 24m"}.`,
    };
  }

  const reached = await approachBlockWithinReach(bot, targetBlock.position, {
    walkThreshold: 3.2,
    standDistance: 2.3,
    maxReach: 4.5,
    timeoutMs: 8_000,
    isCancelled,
  });
  if (!reached) {
    if (!isCancelled()) unreachable.mark(targetBlock.position);
    return {
      ok: false,
      summary: `Could not walk within reach of ${targetBlock.name} at (${targetBlock.position.x},${targetBlock.position.y},${targetBlock.position.z}).`,
    };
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
  ) {
    return { ok: false, summary: "Target block changed or is no longer loaded." };
  }

  // 2a. Sign editing via Java 1.21.4 `open_sign_entity` -> `update_sign`.
  if (isSignBlock(freshBlock.name) && options.signText && options.signText.length > 0) {
    return writeSignText(bot, freshBlock.position, options.signText, {
      openFirst: true,
      isCancelled,
      onSubmitted: options.onSubmitted,
      markProgress: options.markProgress,
    });
  }

  // 2b. Container -> inspect contents.
  if (isContainerBlock(freshBlock.name) && freshBlock.name !== "ender_chest") {
    return transferContainerItems(bot, {
      mode: "inspect",
      pos: {
        x: freshBlock.position.x,
        y: freshBlock.position.y,
        z: freshBlock.position.z,
      },
      worldRecord,
      store,
      unreachable,
      markProgress: options.markProgress,
      isCancelled,
    });
  }

  // 2b. Bed -> refuse in Nether/End to prevent catastrophic explosion; honest ok on sleep failure.
  if (isBedBlock(freshBlock.name)) {
    const dimension = String(bot.game?.dimension ?? "").toLowerCase();
    if (dimension.includes("nether") || dimension.includes("end")) {
      return {
        ok: false,
        summary: `Refused to use ${freshBlock.name} in dimension '${dimension}' (beds explode outside the Overworld).`,
        data: { block: freshBlock.name, dimension, refused: true },
      };
    }

    const wrappedTick = (((bot.time?.timeOfDay ?? 0) % 24_000) + 24_000) % 24_000;
    const canSleepNow = wrappedTick >= 12_541 || bot.thunderState > 0;
    worldRecord.setLandmark("shelter", freshBlock.position, "shelter", "Bed / spawn point");

    if (canSleepNow) {
      try {
        options.onSubmitted?.();
        await bot.sleep(freshBlock);
        options.markProgress?.();
        return {
          ok: true,
          summary: `Slept in ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}).`,
          data: { block: freshBlock.name, slept: true, pos: freshBlock.position },
        };
      } catch (error) {
        if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
        const note = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          summary: `Could not sleep in ${freshBlock.name}: ${note}.`,
          data: { block: freshBlock.name, slept: false, note },
        };
      }
    }
    options.onSubmitted?.();
    await bot.activateBlock(freshBlock);
    options.markProgress?.();
    return {
      ok: true,
      summary: `Touched ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}) to request a daytime respawn point. Await server confirmation.`,
      data: { block: freshBlock.name, respawn_confirmed: false, pos: freshBlock.position },
    };
  }

  // 2c. Door / Fence Gate / Trapdoor -> explicit iron-door error + idempotent `open | closed | toggle`.
  if (isDoorLikeBlock(freshBlock.name)) {
    if (!isHandOpenableDoorLike(freshBlock.name)) {
      return {
        ok: false,
        summary: `${freshBlock.name} cannot be opened by hand; it requires a redstone signal (button, lever, or pressure plate).`,
        data: { block: freshBlock.name, hand_openable: false, pos: freshBlock.position },
      };
    }
    const propertiesBefore = getBlockProperties(freshBlock);
    const wasOpen = Boolean(propertiesBefore["open"]);
    const desiredMode = (options.mode ?? "toggle").toLowerCase();
    if (desiredMode === "open" && wasOpen) {
      return {
        ok: true,
        summary: `${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) is already open.`,
        data: { block: freshBlock.name, open: true, changed: false, pos: freshBlock.position },
      };
    }
    if (desiredMode === "closed" && !wasOpen) {
      return {
        ok: true,
        summary: `${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) is already closed.`,
        data: { block: freshBlock.name, open: false, changed: false, pos: freshBlock.position },
      };
    }
    options.onSubmitted?.();
    await bot.activateBlock(freshBlock);
    await delay(160);
    options.markProgress?.();
    const updatedBlock = bot.blockAt(freshBlock.position);
    const propertiesAfter = getBlockProperties(updatedBlock);
    const nowOpen = Boolean(propertiesAfter["open"]);
    if (
      updatedBlock?.name !== freshBlock.name ||
      typeof propertiesAfter.open !== "boolean" ||
      wasOpen === nowOpen
    ) {
      return { ok: false, summary: "The door change was not confirmed." };
    }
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

  // 2d. Any other interactable block (lever, button, bell, note_block, anvil, plugin blocks, etc.).
  if (options.item) {
    const heldItem = bot.inventory.items().find((entry) => entry.name === options.item);
    if (!heldItem) return { ok: false, summary: "The requested item is unavailable." };
    await bot.equip(heldItem, "hand");
    if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  }
  options.onSubmitted?.();
  if (options.sneak) {
    try {
      bot.setControlState("sneak", true);
      await delay(60);
      await bot.activateBlock(freshBlock);
      await delay(220);
    } finally {
      forceReleaseSneak(bot);
    }
  } else {
    await bot.activateBlock(freshBlock);
    await delay(220);
  }
  if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  options.markProgress?.();
  if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
  const openWindow = summarizeOpenWindow(bot, { store });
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
