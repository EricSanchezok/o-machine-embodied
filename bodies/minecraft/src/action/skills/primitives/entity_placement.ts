/**
 * Tier-0 Primitive (`action/skills/primitives/entity_placement.ts`) — First-class Java 1.21.4
 * placement for entity-spawning items (`item_frame`, `glow_item_frame`, `painting`, `armor_stand`).
 *
 * Responsibility: Emit direct `block_place` on the validated support face (with sneak-flush on
 * interactable backing blocks) and verify via spawned matching entity or inventory decrement.
 * Non-responsibility: Does NOT handle block placement, navigation, or `action/arbiter.ts`.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  HORIZONTAL_DIRECTIONS,
  isHangingEntityItem,
  selectPlacementFace,
} from "../../../knowledge/placement.js";
import { isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import {
  directionToFaceName,
  faceVectorToDirection,
  writeBlockPlacePacket,
} from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";

export type PlacementFailureCode =
  | "cancelled"
  | "unloaded"
  | "invalid_part"
  | "occupied"
  | "no_support"
  | "headroom_blocked"
  | "out_of_reach"
  | "no_item"
  | "server_rejected";

export interface PlacedEntityInfo {
  id: number;
  name: string;
  pos: { x: number; y: number; z: number };
  facing: string;
  wall_pos: { x: number; y: number; z: number };
}

export type PlacementOutcome =
  | { ok: true; entity?: PlacedEntityInfo }
  | { ok: false; code: PlacementFailureCode; detail: string };

export function isReplaceableForPlacement(blockName: string): boolean {
  return isAirBlock(blockName) || REPLACEABLE_BLOCK_NAMES.has(blockName);
}

export function clearPlacementSite(bot: Bot, site: Vec3): boolean {
  const support = bot.blockAt(site.offset(0, -1, 0));
  const atSite = bot.blockAt(site);
  return (
    !site.equals(bot.entity.position.floored()) &&
    Boolean(atSite && isReplaceableForPlacement(atSite.name)) &&
    support?.boundingBox === "block" &&
    support.name !== "farmland"
  );
}

export function resolveBedDirection(bot: Bot, foot: Vec3, facing?: string) {
  return HORIZONTAL_DIRECTIONS.find(
    (d) =>
      (facing === undefined || facing === d.name) &&
      clearPlacementSite(bot, foot.offset(d.dx, 0, d.dz)),
  );
}

/** Choose the site before sending any placement interaction. */
export function findNearbyPlacement(bot: Bot, itemName: string, facing?: string): Vec3 | null {
  const here = bot.entity.position.floored();
  const wantsWall = isHangingEntityItem(itemName);
  for (let radius = 1; radius <= 4; radius++) {
    for (let x = -radius; x <= radius; x++) {
      for (let z = -radius; z <= radius; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) !== radius) continue;
        for (const y of wantsWall ? [1, 0, 2] : [0, 1, -1]) {
          const site = here.offset(x, y, z);
          if (wantsWall) {
            const atSite = bot.blockAt(site);
            if (!atSite || !isReplaceableForPlacement(atSite.name)) continue;
            const hasWallFace = selectPlacementFace(
              itemName,
              facing ? { facing } : {},
              (dx, dy, dz) => {
                const neighbor = bot.blockAt(site.offset(dx, dy, dz));
                return Boolean(neighbor && neighbor.boundingBox === "block");
              },
            );
            if (!hasWallFace) continue;
            return site;
          }
          if (!clearPlacementSite(bot, site)) continue;
          if (itemName.endsWith("_bed") && !resolveBedDirection(bot, site, facing)) continue;
          const above = bot.blockAt(site.offset(0, 1, 0));
          if (
            (itemName.endsWith("_door") || itemName === "armor_stand") &&
            (!above || !isReplaceableForPlacement(above.name))
          ) {
            continue;
          }
          return site;
        }
      }
    }
  }
  return null;
}

export interface EntityPlacementParams {
  bot: Bot;
  itemName: string;
  floored: Vec3;
  targetCenter: Vec3;
  referenceBlock: NonNullable<ReturnType<Bot["blockAt"]>>;
  placementFace: Vec3;
  requiresSneak: boolean;
  isCancelled: () => boolean;
  onSubmitted?: () => void;
  markProgress?: () => void;
}

function buildPlacedEntityInfo(
  entity: { id: number; name?: string; position: Vec3 },
  fallbackName: string,
  faceName: string,
  wallPos: Vec3,
): PlacedEntityInfo {
  return {
    id: entity.id,
    name: entity.name ?? fallbackName,
    pos: {
      x: Number(entity.position.x.toFixed(2)),
      y: Number(entity.position.y.toFixed(2)),
      z: Number(entity.position.z.toFixed(2)),
    },
    facing: faceName,
    wall_pos: {
      x: wallPos.x,
      y: wallPos.y,
      z: wallPos.z,
    },
  };
}

/**
 * Places an entity-spawning item (`item_frame`, `glow_item_frame`, `painting`, `armor_stand`)
 * by writing Java 1.21.4 `block_place` directly on `referenceBlock`/`placementFace` and
 * verifying success via spawned entity discovery or confirmed inventory decrement.
 */
export async function placeEntityItemAtPosition(
  params: EntityPlacementParams,
): Promise<PlacementOutcome> {
  const {
    bot,
    itemName,
    floored,
    targetCenter,
    referenceBlock,
    placementFace,
    requiresSneak,
    isCancelled,
    onSubmitted,
    markProgress,
  } = params;
  const fail = (code: PlacementFailureCode, detail: string): PlacementOutcome => ({
    ok: false,
    code,
    detail,
  });
  const coordStr = `(${floored.x}, ${floored.y}, ${floored.z})`;
  const faceDir = faceVectorToDirection(placementFace);
  const faceName = directionToFaceName(faceDir);
  const cursor = {
    x: 0.5 + placementFace.x * 0.5,
    y: 0.5 + placementFace.y * 0.5,
    z: 0.5 + placementFace.z * 0.5,
  };
  const clickPoint = referenceBlock.position.offset(cursor.x, cursor.y, cursor.z);
  const existingEntityIds = new Set(
    Object.values(bot.entities ?? {})
      .filter((e): e is NonNullable<typeof e> => Boolean(e))
      .map((e) => e.id),
  );
  const beforeCount = countInventoryItem(bot, itemName);

  let readyEntityPlace = false;
  try {
    await aimImmediate(bot, clickPoint);
    await waitOnePhysicsTick(bot);
    if (isCancelled() || !bot.entity) return fail("cancelled", "Placement cancelled.");
    readyEntityPlace = true;
  } finally {
    if (!readyEntityPlace && requiresSneak && !isCancelled()) {
      bot.setControlState("sneak", false);
    }
  }

  onSubmitted?.();
  try {
    const wrote = writeBlockPlacePacket(bot, referenceBlock.position, faceDir, cursor);
    if (!wrote) {
      await bot.placeBlock(referenceBlock, placementFace);
    }
    markProgress?.();
  } catch {
    await delay(120);
  } finally {
    if (requiresSneak && !isCancelled()) bot.setControlState("sneak", false);
  }

  const maxDist = itemName === "painting" ? 3.2 : 2.2;
  const findMatchingEntity = (onlyNew: boolean) => {
    const candidates = Object.values(bot.entities ?? {}).filter(
      (e): e is NonNullable<typeof e> =>
        Boolean(e?.position) &&
        (!onlyNew || !existingEntityIds.has(e.id)) &&
        e.name === itemName &&
        e.position.distanceTo(targetCenter) <= maxDist,
    );
    candidates.sort(
      (a, b) => a.position.distanceTo(targetCenter) - b.position.distanceTo(targetCenter),
    );
    return candidates[0] ?? null;
  };

  let spawned = findMatchingEntity(true);
  const deadline = Date.now() + 450;
  while (!spawned && Date.now() < deadline && !isCancelled()) {
    await delay(45);
    spawned = findMatchingEntity(true);
  }
  if (!spawned) {
    await syncInventoryWithServer(bot, 180);
    spawned = findMatchingEntity(true);
  }
  const afterCount = countInventoryItem(bot, itemName);
  if (spawned) {
    return {
      ok: true,
      entity: buildPlacedEntityInfo(spawned, itemName, faceName, referenceBlock.position),
    };
  }
  if (afterCount < beforeCount) {
    const nearbyExisting = findMatchingEntity(false);
    return {
      ok: true,
      ...(nearbyExisting
        ? {
            entity: buildPlacedEntityInfo(
              nearbyExisting,
              itemName,
              faceName,
              referenceBlock.position,
            ),
          }
        : {}),
    };
  }
  return fail(
    "server_rejected",
    `Server rejected placing '${itemName}' at ${coordStr} on '${faceName}' face of (${referenceBlock.position.x}, ${referenceBlock.position.y}, ${referenceBlock.position.z}) (check wall backing, clear space without overlapping frames/entities, and line of sight).`,
  );
}
