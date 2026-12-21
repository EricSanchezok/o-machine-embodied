/**
 * Action Skill (`action/skills/interaction.ts`) — Unified world interaction primitive covering
 * vehicles/mounts, villagers/NPCs, animals, containers, beds (with Nether/End safety), doors/gates/
 * trapdoors (with iron-door clarity), switches, and plugin blocks.
 *
 * Responsibility: Walk within reach and interact with world blocks or entities, recording bed
 * landmarks in `WorldRecord` and unreachable coordinates in `UnreachableBlocks`.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import { eyeHeight } from "../../../observation/read/self.js";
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
import { PROJECTILE_WEAPONS } from "../../../knowledge/items.js";
import { ATTACK_EXCLUDED } from "../../evidence.js";
import { beginItemUse } from "../primitives/item_use.js";
import { isHangingEntityItem } from "../../../knowledge/placement.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { frameTransfer, selectDeliveryStack } from "./delivery.js";
import { decodeEntityDisplayedItem } from "../../../observation/decode/entities.js";
import {
  collectRecentServerFeedback,
  formatServerFeedbackSuffix,
  summarizeOpenWindow,
} from "../../../observation/read/scans.js";
import { meleeBlocker, nearbyPlayerPositions, risksPlayerSweep } from "../../../observation/read/combat_geometry.js";
import { firstObstruction } from "../../../observation/read/sight.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import {
  forceReleaseSneak,
  getBlockInteractionRange,
  getBlockProperties,
  getEntityInteractionRange,
  getRawClient,
  writeBlockPlacePacket,
  writeUseEntityPacket,
} from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import {
  aimImmediate,
  flushLookForServerRaycast,
  smoothLookAt,
  waitOnePhysicsTick,
} from "../../kinematics.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { captureEntityTarget, type EntityTarget } from "../../target.js";
import { mountVehicle } from "../mobility/vehicles.js";
import { type BlockActionOutcome, findReachableBlocks } from "../primitives/blocks.js";
import { intersectRayBlockFace } from "../primitives/block_face.js";
import { prepareStationHand } from "../primitives/loadout.js";
import { writeSignText } from "../primitives/fluids_and_signs.js";
import { readDoor, sameDoor, toggleDoor, type DoorState } from "../primitives/doorway.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";
import { transferContainerItems } from "./containers.js";
import { resolveCarriedItem } from "../../../observation/read/carried_item.js";
import { emptyHandsSafe } from "./inventory_ops.js";

const { goals } = pathfinderPkg;

/**
 * Returns the true geometric aim center for an entity.
 * Hanging entities (`item_frame`, `glow_item_frame`, `painting`) store center coordinates in
 * `entity.position`, whereas standing mobs/vehicles store feet coordinates.
 */
export function getEntityAimPoint(entity: {
  name?: string;
  position: Vec3;
  height?: number;
}): Vec3 {
  if (entity.name && isHangingEntityItem(entity.name)) {
    return entity.position.clone();
  }
  const halfHeight = Math.min(1.6, Math.max(0.4, (entity.height ?? 1.0) * 0.5));
  return entity.position.offset(0, halfHeight, 0);
}

function summarizeDisplayedFrameItem(bot: Bot, entity: unknown, store?: ObservationStore) {
  const decoded = decodeEntityDisplayedItem(
    entity,
    getMinecraftRegistry(bot),
    store?.getServerItemRegistries(),
  );
  if (!decoded) return null;
  return {
    name: decoded.name,
    ...(decoded.custom_name ? { display_name: decoded.custom_name } : {}),
    count: decoded.count,
  };
}

async function prepareInteractionHands(
  bot: Bot,
  store: ObservationStore | undefined,
  options: { item?: string; slot?: number; isCancelled: () => boolean },
): Promise<BlockActionOutcome | null> {
  const requested = options.item?.trim();
  const lower = requested?.toLowerCase();
  if (lower === "empty" || lower === "none") {
    const res = await emptyHandsSafe(bot, "hand", options.isCancelled);
    return res.ok ? null : res;
  }
  if (lower === "empty_both") {
    const res = await emptyHandsSafe(bot, "both", options.isCancelled);
    return res.ok ? null : res;
  }
  if (requested || options.slot !== undefined) {
    const found = resolveCarriedItem(bot, store, { target: requested, slot: options.slot });
    if (!found) {
      return {
        ok: false,
        summary:
          options.slot !== undefined
            ? `Inventory slot ${options.slot} is empty.`
            : "The requested item is unavailable.",
      };
    }
    if (options.slot !== undefined && requested && requested !== found.name)
      return { ok: false, summary: "Selected slot no longer matches the requested item." };
    const selected = selectDeliveryStack(bot, found.name, options.slot);
    if (!selected.ok) return selected;
    await bot.equip(found, "hand");
    if (!selected.matches(bot.heldItem))
      return { ok: false, summary: "The selected item changed during equip. Check the held item." };
    if (options.isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  }
  return null;
}

interface InteractionOptions {
  allowAttacks?: boolean;
  target?: string;
  entityId?: number;
  pos?: { x: number; y: number; z: number };
  mode?: string;
  item?: string;
  slot?: number;
  signText?: string[];
  sneak?: boolean;
  worldRecord: WorldRecord;
  store?: ObservationStore;
  unreachable: UnreachableBlocks;
  onSubmitted?: () => void;
  markProgress?: () => void;
  isCancelled: () => boolean;
}

/** Both stationary clicks and approach-then-use share the final identity,
 * reach, submission and evidence checks. A left click also needs a clear arc. */
async function clickEntity(
  bot: Bot,
  target: EntityTarget,
  options: InteractionOptions,
  aim: Vec3,
  mode?: "raycast_right" | "raycast_left",
): Promise<BlockActionOutcome> {
  const { isCancelled, store } = options;
  const { entity } = target;
  if (!target.current() || isCancelled() || !bot.entity)
    return { ok: false, summary: "Lost the selected entity. No click sent." };
  const identity = { entity_id: entity.id, target_ref: target.ref, target: entity.name };
  const reach = getEntityInteractionRange(bot);
  const attack = mode === "raycast_left";
  const startedAtMs = Date.now();
  const prevActionBar = store?.getLastActionBar()?.text ?? null;
  const transfer = frameTransfer(
    bot,
    entity,
    !attack && (!!options.item || options.slot !== undefined),
  );
  const send = async () => {
    if (isCancelled() || !bot.entity || !target.current()) return false;
    const eye = bot.entity.position.offset(0, eyeHeight(bot), 0);
    if (eye.distanceTo(getEntityAimPoint(entity)) > reach + 0.5) return false;
    if (attack) {
      const players = nearbyPlayerPositions(bot, eye, reach + 2);
      if (risksPlayerSweep(bot, entity, players) || meleeBlocker(bot, eye, aim, entity, players, reach))
        return false;
    }

    const interactAt = entity.name === "armor_stand" || entity.name === "interaction";
    options.onSubmitted?.();
    const wrote = writeUseEntityPacket(bot, entity.id, {
      mouse: attack ? 1 : interactAt ? 2 : 0,
      sneaking: Boolean(options.sneak),
      hand: 0,
    });
    if (!wrote) {
      if (attack) bot.attack(entity);
      else await bot.activateEntity(entity);
    }
    await delay(220);
    return true;
  };

  let sent: boolean;
  if (options.sneak) {
    try {
      bot.setControlState("sneak", true);
      await waitOnePhysicsTick(bot);
      sent = await send();
    } finally {
      if (!isCancelled()) forceReleaseSneak(bot);
    }
  } else {
    sent = await send();
  }
  if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  if (!sent)
    return { ok: false, summary: "Lost a clear line to the selected entity. No click sent." };
  options.markProgress?.();
  if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
  const openWindow = summarizeOpenWindow(bot, { store });
  const feedback = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
  const current = target.current();
  const displayedItem = current ? summarizeDisplayedFrameItem(bot, entity, store) : null;
  if (transfer && (!current || !transfer())) {
    return {
      ok: false,
      summary: "Frame transfer unconfirmed. Inspect the frame and held stack before retrying.",
      data: { ...identity, displayed_item: displayedItem },
    };
  }
  const click = mode ? `Sent ${mode} on` : "Interacted with";
  const detail = openWindow
    ? ` and opened '${openWindow.title}'`
    : displayedItem
      ? ` [displaying ${displayedItem.display_name ?? displayedItem.name}]`
      : "";
  return {
    ok: true,
    summary: `${click} ${identity.target ?? "entity"} (id=${identity.entity_id})${detail}.${formatServerFeedbackSuffix(feedback)}`,
    data: {
      ...identity,
      ...(mode && { mode, entity_reach_m: Number(reach.toFixed(2)) }),
      ...(displayedItem && { displayed_item: displayedItem }),
      ...(openWindow && { open_window: openWindow }),
      ...feedback,
    },
  };
}

/**
 * Interacts with any nearby entity (vehicle, mount, villager, animal, item frame, chest minecart)
 * or block (container, bed, door/gate/trapdoor, switch, station, plugin block), or performs a
 * stationary remote raycast click (`mode: "raycast_right" | "raycast_left"`).
 */
export async function interactWithWorldTarget(
  bot: Bot,
  options: InteractionOptions,
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable, store } = options;
  const targetName = options.target?.trim();
  const origin = bot.entity.position;
  const rawMode = options.mode?.trim().toLowerCase();
  const hasExplicitHandControl =
    Boolean(options.sneak) || Boolean(options.item?.trim()) || options.slot !== undefined;

  // 0. Universal stationary remote raycast click (`raycast_right` | `raycast_left`).
  if (rawMode === "raycast_right" || rawMode === "raycast_left") {
    const targetEntity = options.entityId !== undefined ? bot.entities[options.entityId] : undefined;
    if (options.entityId !== undefined && !targetEntity) {
      return {
        ok: false,
        summary: `Entity id=${options.entityId} is no longer present.`,
      };
    }
    const target = targetEntity && captureEntityTarget(bot, targetEntity, store);
    const blockPos = options.pos
      ? new Vec3(options.pos.x, options.pos.y, options.pos.z).floored()
      : null;
    const aimVec = blockPos
      ? blockPos.offset(0.5, 0.5, 0.5)
      : targetEntity?.position
        ? getEntityAimPoint(targetEntity)
        : null;
    if (!aimVec) {
      return {
        ok: false,
        summary: `interact(mode='${rawMode}') requires target 'pos' or 'entity_id'.`,
      };
    }
    const handErr = await prepareInteractionHands(bot, store, {
      item: options.item,
      slot: options.slot,
      isCancelled,
    });
    if (handErr) return handErr;

    const liveEyePos = bot.entity.position.offset(0, eyeHeight(bot), 0);
    const entityReach = getEntityInteractionRange(bot);
    // 0a. Direct stationary entity raycast (`entity_id` provided without `pos`): verify real entity
    //     reach and emit `use_entity` directly instead of clicking the wall block behind the entity.
    if (targetEntity && target && !options.pos) {
      const entityDist = liveEyePos.distanceTo(aimVec);
      if (entityDist > entityReach + 0.5) {
        return {
          ok: false,
          summary: `Entity ${targetEntity.name ?? "target"} (id=${targetEntity.id}) is ${entityDist.toFixed(1)}m away (entity_interaction_range=${entityReach.toFixed(1)}m); move closer before clicking it.`,
          data: {
            mode: rawMode,
            entity_id: targetEntity.id,
            target: targetEntity.name,
            distance_m: Number(entityDist.toFixed(2)),
            entity_reach_m: Number(entityReach.toFixed(2)),
          },
        };
      }
      await flushLookForServerRaycast(bot, aimVec, isCancelled);
      if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };

      return clickEntity(bot, target, options, aimVec, rawMode);
    }

    // 0b. Block/remote raycast (`pos` provided): perform deterministic 2-tick >10° look flush so
    //     Paper/Spigot ALWAYS fires `PlayerMoveEvent` at the exact final look vector before click.
    const { eyePos } = await flushLookForServerRaycast(bot, aimVec, isCancelled);
    if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };

    const startedAtMs = Date.now();
    const prevActionBar = store?.getLastActionBar()?.text ?? null;
    // Align 1:1 with Paper 1.21.4 `ServerGamePacketListenerImpl.handleAnimate()` / `player.pick()`:
    // read the live server-authoritative `player.block_interaction_range` (default 4.5, up to 12+
    // with server/plugin attributes) and raycast along the actual look vector.
    const blockReach = getBlockInteractionRange(bot);
    const rayDelta = aimVec.minus(eyePos);
    const rayDist = rayDelta.norm();
    const rayDir = rayDist > 1e-6 ? rayDelta.scaled(1 / rayDist) : new Vec3(0, -1, 0);
    let hitBlock: ReturnType<Bot["blockAt"]> = null;
    if (rayDist > 1e-4) {
      const rayEnd = eyePos.plus(rayDir.scaled(blockReach));
      const obstruction = firstObstruction(bot, eyePos, rayEnd, false);
      if (obstruction.collision_blocked === true && obstruction.first_collision) {
        const struck = bot.blockAt(obstruction.first_collision.pos);
        if (struck && !isAirBlock(struck.name)) {
          hitBlock = struck;
        }
      }
    }
    if (!hitBlock && blockPos && rayDist <= blockReach) {
      const direct = bot.blockAt(blockPos);
      if (direct && !isAirBlock(direct.name)) {
        hitBlock = direct;
      }
    }
    const faceHit = hitBlock ? intersectRayBlockFace(eyePos, rayDir, hitBlock) : null;
    const heldBeforeName = bot.heldItem?.name ?? null;
    const trackSpawnedHanging =
      rawMode === "raycast_right" &&
      Boolean(heldBeforeName && isHangingEntityItem(heldBeforeName));
    const existingEntityIds = trackSpawnedHanging
      ? new Set(
          Object.values(bot.entities ?? {})
            .filter((e): e is NonNullable<typeof e> => Boolean(e))
            .map((e) => e.id),
        )
      : null;

    const runClick = async () => {
      if (isCancelled() || !bot.entity) return;
      // Recheck the real hand after equipping and aiming.
      if (
        rawMode === "raycast_right" && options.allowAttacks === false &&
        bot.heldItem && PROJECTILE_WEAPONS.has(bot.heldItem.name)
      ) return { ok: false, summary: ATTACK_EXCLUDED, effect: "not_submitted" as const };
      options.onSubmitted?.();
      if (rawMode === "raycast_right") {
        if (hitBlock && !isAirBlock(hitBlock.name) && faceHit) {
          // Emit exact hit-face Java 1.21.4 `block_place` directly without `bot.activateBlock`
          // resetting direction to top (+Y) or overwriting the flushed look vector.
          const wrote = writeBlockPlacePacket(
            bot,
            hitBlock.position,
            faceHit.direction,
            faceHit.cursor,
          );
          if (!wrote) {
            await bot.activateBlock(hitBlock);
          }
        } else {
          const hold = beginItemUse(bot, "use");
          try {
            await delay(60);
          } finally {
            if (!isCancelled()) hold.release();
          }
        }
      } else {
        const client = getRawClient(bot);
        if (hitBlock && !isAirBlock(hitBlock.name) && faceHit && client?.write) {
          client.write("block_dig", {
            status: 0,
            location: hitBlock.position,
            face: faceHit.direction,
            sequence: 0,
          });
          if (typeof bot.swingArm === "function") bot.swingArm("right");
          client.write("block_dig", {
            status: 1,
            location: hitBlock.position,
            face: faceHit.direction,
            sequence: 0,
          });
        } else if (typeof bot.swingArm === "function") {
          bot.swingArm("right");
        }
      }
      await delay(220);
    };
    try {
      if (options.sneak) {
        bot.setControlState("sneak", true);
        await waitOnePhysicsTick(bot);
      }
      const rejected = await runClick();
      if (rejected) return rejected;
    } finally {
      if (options.sneak && !isCancelled()) forceReleaseSneak(bot);
    }
    if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
    options.markProgress?.();
    if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
    const openWindow = summarizeOpenWindow(bot, { store });
    const feedback = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
    const spawnedHanging =
      existingEntityIds && hitBlock
        ? Object.values(bot.entities ?? {})
            .filter(
              (e): e is NonNullable<typeof e> =>
                Boolean(e?.position) &&
                !existingEntityIds.has(e.id) &&
                e.name === heldBeforeName &&
                e.position.distanceTo(hitBlock.position.offset(0.5, 0.5, 0.5)) <= 3.5,
            )
            .sort(
              (a, b) =>
                a.position.distanceTo(hitBlock.position.offset(0.5, 0.5, 0.5)) -
                b.position.distanceTo(hitBlock.position.offset(0.5, 0.5, 0.5)),
            )[0] ?? null
        : null;
    return {
      ok: true,
      summary: `Sent ${rawMode} toward (${Number(aimVec.x.toFixed(1))}, ${Number(aimVec.y.toFixed(1))}, ${Number(aimVec.z.toFixed(1))})${faceHit ? ` [face=${faceHit.faceName}]` : ""}${spawnedHanging ? ` (placed ${spawnedHanging.name} entity_id=${spawnedHanging.id})` : ""}.${formatServerFeedbackSuffix(feedback)}`,
      data: {
        mode: rawMode,
        target_pos: { x: aimVec.x, y: aimVec.y, z: aimVec.z },
        block_reach_m: Number(blockReach.toFixed(2)),
        ...(hitBlock && faceHit
          ? {
              hit_block: {
                name: hitBlock.name,
                pos: { x: hitBlock.position.x, y: hitBlock.position.y, z: hitBlock.position.z },
                face: faceHit.faceName,
              },
            }
          : {}),
        ...(spawnedHanging
          ? {
              placed_entity_id: spawnedHanging.id,
              entity_type: spawnedHanging.name,
            }
          : {}),
        ...(openWindow ? { open_window: openWindow } : {}),
        ...feedback,
      },
    };
  }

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
      const target = captureEntityTarget(bot, entityMatch, store);
      const entityReach = getEntityInteractionRange(bot);
      const approachLimit = Math.max(1.8, Math.min(entityReach - 0.35, 2.7));
      const aimCenter = getEntityAimPoint(entityMatch);
      const initialEyeDist = bot.entity.position
        .offset(0, eyeHeight(bot), 0)
        .distanceTo(aimCenter);
      if (initialEyeDist > approachLimit) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(
            entityMatch.position.x,
            entityMatch.position.y,
            entityMatch.position.z,
            Math.max(1.5, approachLimit - 0.4),
          ),
          { timeoutMs: 8_000, isCancelled },
        );
      }
      if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };
      if (!target.current()) return {ok:false, summary:"Lost the selected entity before interaction."};
      const postApproachDist = bot.entity.position
        .offset(0, eyeHeight(bot), 0)
        .distanceTo(getEntityAimPoint(entityMatch));
      if (postApproachDist > entityReach + 0.5) {
        return {
          ok: false,
          summary: `Could not get within entity_interaction_range (${entityReach.toFixed(1)}m) of ${entityMatch.name} (id=${entityMatch.id}; ${postApproachDist.toFixed(1)}m away).`,
          data: {
            entity_id: entityMatch.id,
            target: entityMatch.name,
            distance_m: Number(postApproachDist.toFixed(2)),
            entity_reach_m: Number(entityReach.toFixed(2)),
          },
        };
      }
      const handErr = await prepareInteractionHands(bot, store, {
        item: options.item,
        slot: options.slot,
        isCancelled,
      });
      if (handErr) return handErr;
      if (!target.current() || isCancelled()) return {ok:false, summary:"The selected interaction was interrupted."};
      if (!hasExplicitHandControl && isVehicleOrMount(bot, entityMatch.name ?? "")) {
        return mountVehicle(bot, {
          entityId: entityMatch.id,
          store,
          target: entityMatch.name ?? undefined,
          isCancelled,
          onSubmitted: options.onSubmitted,
          markProgress: options.markProgress,
        });
      }
      const aim = getEntityAimPoint(entityMatch);
      await aimImmediate(bot, aim);
      await waitOnePhysicsTick(bot);
      if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };

      return clickEntity(bot, target, options, aim);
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

  // 2b. Container -> inspect contents (bypassed when sneaking or using a specific item/slot,
  // e.g. shift-right-clicking a barrel station or placing a carried entity on a container).
  if (!hasExplicitHandControl && isContainerBlock(freshBlock.name) && freshBlock.name !== "ender_chest") {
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

  // Own the turn separately from the click. Mineflayer's activateBlock awaits
  // a walking update internally, so cancellation there can otherwise leave an
  // unobservable click pending until a later owner turns the head.
  const activateTarget = async (door?: DoorState) => {
    if (isCancelled() || !bot.entity) throw new Error("Interaction interrupted before aiming.");
    if (!hasExplicitHandControl) prepareStationHand(bot);
    const pos = freshBlock.position;
    const center = pos.offset(0.5, 0.5, 0.5);
    await smoothLookAt(bot, center, { speed: "snappy", isCancelled });
    if (isCancelled() || !bot.entity) throw new Error("Interaction interrupted before clicking.");
    const live = bot.blockAt(pos);
    if (!live || live.name !== freshBlock.name || (door && !sameDoor(bot, door)))
      throw new Error("Target block changed while aiming.");
    const eye = bot.entity.position.offset(0, eyeHeight(bot), 0);
    const hit = intersectRayBlockFace(eye, center.minus(eye).normalize(), live);
    const point = pos.offset(hit.cursor.x, hit.cursor.y, hit.cursor.z);
    if (eye.distanceTo(point) > getBlockInteractionRange(bot)) {
      throw new Error("Target moved out of reach while aiming. Check the current position.");
    }
    options.onSubmitted?.();
    if (!writeBlockPlacePacket(bot, pos, hit.direction, hit.cursor)) await bot.activateBlock(live);
  };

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
    await activateTarget();
    options.markProgress?.();
    return {
      ok: true,
      summary: `Touched ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}) to request a daytime respawn point. Await server confirmation.`,
      data: { block: freshBlock.name, respawn_confirmed: false, pos: freshBlock.position },
    };
  }

  // 2c. Door / Fence Gate / Trapdoor -> explicit iron-door error + idempotent `open | closed | toggle`.
  if (!hasExplicitHandControl && isDoorLikeBlock(freshBlock.name)) {
    if (!isHandOpenableDoorLike(freshBlock.name)) {
      return {
        ok: false,
        summary: `${freshBlock.name} cannot be opened by hand; it requires a redstone signal (button, lever, or pressure plate).`,
        data: { block: freshBlock.name, hand_openable: false, pos: freshBlock.position },
      };
    }
    const before = readDoor(bot, freshBlock);
    if (!before) return { ok: false, summary: "Door state or collision is unknown." };
    const wasOpen = before.open;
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
    const after = await toggleDoor(bot, before, () => activateTarget(before), isCancelled);
    if (!after) return { ok: false, summary: "The door change was not confirmed." };
    options.markProgress?.();
    const nowOpen = after.open;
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

  // 2d. Any other interactable block (lever, button, bell, note_block, jukebox, plugin stations,
  // sneak-right-click barrels/stations, or placing carried items/entities onto blocks).
  const handErr = await prepareInteractionHands(bot, store, {
    item: options.item,
    slot: options.slot,
    isCancelled,
  });
  if (handErr) return handErr;
  const poweredBefore = getBlockProperties(freshBlock)["powered"];
  const startedAtMs = Date.now();
  const prevActionBar = store?.getLastActionBar()?.text ?? null;
  if (options.sneak) {
    try {
      bot.setControlState("sneak", true);
      await delay(60);
      await activateTarget();
      await delay(220);
    } finally {
      if (!isCancelled()) forceReleaseSneak(bot);
    }
  } else {
    await activateTarget();
    await delay(220);
  }
  if (isCancelled()) return { ok: false, summary: "Interaction interrupted." };
  options.markProgress?.();
  if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
  const openWindow = summarizeOpenWindow(bot, { store });
  const feedback = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
  const current = bot.blockAt(freshBlock.position);
  const powered = current?.name === freshBlock.name ? getBlockProperties(current)["powered"] : undefined;
  const powerObserved = typeof poweredBefore === "boolean" && typeof powered === "boolean";
  const state = powerObserved ? ` Power ${poweredBefore} -> ${powered}.` : "";
  const unconfirmed = rawMode === "toggle" && !hasExplicitHandControl && !openWindow &&
    typeof poweredBefore === "boolean" && (!powerObserved || powered === poweredBefore);
  return {
    ok: !unconfirmed,
    summary: unconfirmed
      ? `Clicked ${freshBlock.name}. No power change was confirmed.${state}`
      : openWindow
      ? `Interacted with ${freshBlock.name} at (${freshBlock.position.x},${freshBlock.position.y},${freshBlock.position.z}) and opened '${openWindow.title}'.${formatServerFeedbackSuffix(feedback)}`
      : `Clicked ${freshBlock.name} at (${freshBlock.position.x}, ${freshBlock.position.y}, ${freshBlock.position.z}).${state}${formatServerFeedbackSuffix(feedback)}`,
    data: {
      block: freshBlock.name,
      ...(powerObserved ? { powered_before: poweredBefore, powered } : {}),
      pos: { x: freshBlock.position.x, y: freshBlock.position.y, z: freshBlock.position.z },
      ...(openWindow ? { open_window: openWindow } : {}),
      ...feedback,
    },
  };
}
