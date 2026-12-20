import { eyeHeight } from "../../../observation/read/self.js";
import type { Bot } from "mineflayer";
import pathfinder from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { extractEntityDisplayName } from "../../../observation/decode/entities.js";
import { loadoutDeficit, loadoutTotals, readInventory } from "../../../observation/read/inventory.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { hasLineOfSightBetween } from "../../../observation/read/tactical_terrain.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import {
  forceReleaseSneak,
  getEntityInteractionRange,
  writeUseEntityPacket,
} from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { waitForGuiClickOutcome } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { travelToTarget } from "../mobility/travel.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { syncCombatEquipment } from "../primitives/loadout.js";
import { navigateToGoal } from "../primitives/navigation.js";

type Entity = Bot["entity"];
interface RecoveryRequest {
  store?: ObservationStore;
  entityId?: number;
  targetPos?: { x: number; y: number; z: number };
  isCancelled: () => boolean;
  markProgress?: () => void;
  onSubmitted?: () => void;
}

function isMarker(entity: Entity) {
  return entity.name === "armor_stand" || entity.name === "interaction";
}

/** A nearby stand alone might be a display, shop or another player's grave.
 * Associate a unique interaction target and owner label in the death column. */
function ownedMarker(bot: Bot, site: Vec3) {
  if (!bot.username) return;
  const column = Object.values(bot.entities).filter(
    (e) =>
      e !== bot.entity &&
      e.isValid !== false &&
      Math.abs(e.position.y - site.y) <= 2 &&
      Math.floor(e.position.x) === site.x &&
      Math.floor(e.position.z) === site.z,
  );
  const targets = column.filter(isMarker);
  if (targets.length !== 1) return;
  const labels = column
    .filter((e) => e === targets[0] || e.name === "text_display")
    .map(extractEntityDisplayName)
    .filter((s): s is string => !!s);
  if (labels.some((text) => text.split(/[^\p{L}\p{N}_]+/u).includes(bot.username))) return targets[0];
}

function quantity(items: Record<string, number>) {
  return Object.values(items).reduce((total, n) => total + n, 0);
}

function inventory(bot: Bot, request: RecoveryRequest) {
  return loadoutTotals(readInventory(bot, request.store?.inventory));
}

async function approach(bot: Bot, pos: Vec3, range: number, request: RecoveryRequest) {
  if (pos.distanceTo(bot.entity.position) <= range) return;
  await navigateToGoal(bot, new pathfinder.goals.GoalNear(pos.x, pos.y, pos.z, range), {
    pace: "urgent",
    timeoutMs: 2500,
    isCancelled: request.isCancelled,
  });
}

/** Never follow a slot click into a different menu, even if the server reuses the id.
 * A decrease on one side is a click observation, not proof of a recovered item. */
async function collectWindow(bot: Bot, request: RecoveryRequest, missing?: Map<string, number>) {
  const win = bot.currentWindow;
  if (!win || win.inventoryStart <= 0 || win.selectedItem) return 0;
  const active = () => !request.isCancelled() && bot.currentWindow === win;
  const remaining = missing && new Map(missing);
  let moved = 0;
  const contents = win.slots.slice(0, win.inventoryStart);
  for (const [slot, item] of contents.entries()) {
    if (!active() || win.selectedItem) break;
    if (!item || win.slots[slot] !== item) continue;
    const count = item.count;
    const needed = remaining?.get(item.name) ?? 0;
    if (remaining && count > needed) continue;
    request.onSubmitted?.();
    await waitForGuiClickOutcome(bot, win.id, slot, () => bot.clickWindow(slot, 0, 1));
    remaining?.set(item.name, needed - count);
    if (active() && (win.slots[slot]?.count ?? 0) < count) moved++;
  }
  if (active() && !win.selectedItem) bot.closeWindow(win);
  return moved;
}

async function collectMarker(
  bot: Bot,
  entity: Entity,
  request: RecoveryRequest,
  missing?: Map<string, number>,
) {
  const anchor = entity.position.clone();
  const active = () =>
    !request.isCancelled() &&
    !!bot.entity &&
    entity.isValid !== false &&
    bot.entities[entity.id] === entity &&
    entity.position.equals(anchor) &&
    !bot.currentWindow;
  if (!active()) return 0;
  await approach(bot, entity.position, 2, request);
  if (!active()) return 0;
  const height = Math.min(1.4, (entity.height || 1.9) * 0.75);
  const target = entity.position.offset(0, height, 0);
  const visible = () => {
    const eye = bot.entity.position.offset(0, eyeHeight(bot), 0);
    return (
      eye.distanceTo(target) <= getEntityInteractionRange(bot) &&
      hasLineOfSightBetween(bot, eye, target) === true
    );
  };
  if (!visible()) return 0;
  await aimImmediate(bot, target);
  if (!active()) return 0;
  const before = quantity(inventory(bot, request));
  try {
    bot.setControlState("sneak", true);
    await waitOnePhysicsTick(bot);
    if (!active() || !visible()) return 0;
    const death = request.store?.lastDeath;
    if (request.entityId === undefined && (!death || ownedMarker(bot, death.pos) !== entity)) return 0;
    if (
      death &&
      missing &&
      (death.recovered || !loadoutDeficit(death.inventory, inventory(bot, request)).total)
    )
      return 0;
    request.onSubmitted?.();
    if (
      !writeUseEntityPacket(bot, entity.id, {
        mouse: 2,
        targetOffset: { x: 0, y: height, z: 0 },
        sneaking: true,
        swingArm: false,
      })
    )
      await bot.activateEntity(entity);
    const deadline = Date.now() + Math.max(450, Math.min(1500, (bot.player?.ping || 0) * 2 + 200));
    while (
      !request.isCancelled() &&
      !bot.currentWindow &&
      Date.now() < deadline &&
      quantity(inventory(bot, request)) === before
    )
      await delay(40);
  } finally {
    if (!request.isCancelled()) forceReleaseSneak(bot);
  }
  if (request.isCancelled() || !bot.currentWindow) return 0;
  return collectWindow(bot, request, missing);
}

async function sweepDrops(
  bot: Bot,
  site: Vec3,
  expected: Record<string, number>,
  request: RecoveryRequest,
) {
  let sweeps = 0;
  const visited = new Set<number>();
  const remaining = () => {
    const { missing } = loadoutDeficit(expected, inventory(bot, request));
    if (!missing.size) return [];
    return findNearbyDrops(bot, request.store, 10).filter(
      (drop) =>
        drop.pos.distanceTo(site) <= 9.5 &&
        drop.item_name &&
        missing.has(drop.item_name) &&
        !drop.behind_solid_wall,
    );
  };
  while (sweeps < 16 && !request.isCancelled() && !bot.currentWindow) {
    const candidates = remaining();
    if (!candidates.length) break;
    const { carried } = readInventory(bot, request.store?.inventory);
    const next = candidates.find(
      (drop) =>
        !visited.has(drop.id) &&
        (carried.length < 36 ||
          carried.some(
            (item) => item.name === drop.item_name && item.max_stack && item.count < item.max_stack,
          )),
    );
    if (!next) break;
    visited.add(next.id);
    const before = loadoutDeficit(expected, inventory(bot, request)).total;
    await approach(bot, next.pos, 0.9, request);
    if (request.isCancelled()) break;
    await delay(140);
    if (!request.isCancelled() && loadoutDeficit(expected, inventory(bot, request)).total < before)
      request.markProgress?.();
    sweeps++;
  }
  return { sweeps, remaining_drops: request.isCancelled() ? null : remaining().length };
}

export async function recoverCorpse(bot: Bot, options: RecoveryRequest): Promise<BlockActionOutcome> {
  const { store, entityId, targetPos } = options;
  const death = store?.lastDeath;
  const cancelled = () => options.isCancelled() || !bot.entity || store?.lastDeath !== death;
  let submitted = false;
  const request = {
    ...options,
    isCancelled: cancelled,
    onSubmitted: () => {
      options.onSubmitted?.();
      submitted = true;
    },
  };
  const interrupted = { ok: false, summary: "Recovery interrupted." };
  if (cancelled()) return interrupted;
  const explicit = entityId !== undefined ? bot.entities[entityId] : undefined;
  if (entityId !== undefined && (!explicit || explicit.isValid === false || !isMarker(explicit)))
    return {
      ok: false,
      summary: "The selected grave marker is not available. Inspect nearby entities.",
    };
  const site =
    explicit?.position.floored() ??
    (targetPos ? new Vec3(targetPos.x, targetPos.y, targetPos.z).floored() : death?.pos);
  if (!site) return { ok: false, summary: "No active death location recorded." };
  const sameWorld = !death?.dimension || death.dimension === bot.game?.dimension;
  if (!sameWorld && !explicit) return { ok: false, summary: "The death site is in another dimension." };
  const expected =
    death && sameWorld && death.pos.distanceTo(site) <= 4.5 && quantity(death.inventory) > 0
      ? death.inventory
      : undefined;
  if (!expected && !explicit)
    return {
      ok: false,
      summary: "No matching death loadout. Identify a grave entity or inspect the site.",
    };
  const before = inventory(bot, request);
  const deficit = () => (expected ? loadoutDeficit(expected, inventory(bot, request)) : undefined);
  const needed = deficit();
  if (death && expected && (death.recovered || needed?.total === 0)) {
    death.recovered = true;
    store?.worldRecord.removeLandmark("last_death");
    return {
      ok: true,
      summary: "The death loadout was already accounted for. No recovery attempted.",
      data: { recovered: true, items_gained: 0, missing_items: needed?.total ?? 0 },
    };
  }

  if (bot.entity.position.distanceTo(site) > 4.5) {
    const travel = await travelToTarget(bot, site, {
      ...request,
      arrivalRange: 3,
      allowAutoElytra: true,
      timeoutMs: 12000,
    });
    if (cancelled()) return interrupted;
    const remaining = bot.entity.position.distanceTo(site);
    if (remaining > 4.5)
      return {
        ...travel,
        data: { ...travel.data, arrived: false, remaining_m: Number(remaining.toFixed(1)) },
      };
  }
  const missing = deficit();
  const marker = explicit ?? (death && missing?.total ? ownedMarker(bot, death.pos) : undefined);
  const slots =
    marker && missing?.total !== 0 ? await collectMarker(bot, marker, request, missing?.missing) : 0;
  if (cancelled()) return interrupted;
  const drops = expected
    ? await sweepDrops(bot, site, expected, request)
    : { sweeps: 0, remaining_drops: null };
  if (cancelled()) return interrupted;
  const current = inventory(bot, request);
  const after = expected ? loadoutDeficit(expected, current) : undefined;
  // An unrelated pickup during the approach is not a recovered item.
  const gained =
    needed && after
      ? [...needed.missing].reduce(
          (sum, [name, count]) => sum + Math.max(0, count - (after.missing.get(name) ?? 0)),
          0,
        )
      : loadoutDeficit(current, before).total;
  const recovered = !!death && after?.total === 0 && !bot.currentWindow;
  if (recovered) {
    death.recovered = true;
    store?.worldRecord.removeLandmark("last_death");
  }
  if (gained) request.markProgress?.();
  const equipped = gained && !bot.currentWindow ? await syncCombatEquipment(bot, cancelled) : [];
  if (cancelled()) return interrupted;
  return {
    ok: recovered || submitted || gained > 0,
    summary: recovered
      ? `Death loadout accounted for. Gained ${gained} items.`
      : `Recovery unconfirmed. Gained ${gained} items. ${after ? after.total + " missing." : "No loadout to compare."} Inspect the site before retrying.`,
    data: {
      arrived: true,
      items_gained: gained,
      grave_slots_looted: slots,
      ...drops,
      equipped,
      recovered,
      missing_items: after?.total ?? null,
      ...(after?.total ? { missing: Object.fromEntries(after.missing) } : {}),
    },
  };
}
