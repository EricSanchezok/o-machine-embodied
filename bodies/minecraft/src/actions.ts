/**
 * Unified, zero-whitelist atomic physical action engine for `@omachine/body-minecraft`.
 *
 * Shared by both System-2 `act` (precision symbolic execution with exact item/count/pos)
 * and System-1 `tactics.ts` (reactive/continuous Jev options). Every mutating action uses
 * non-destructive `DoorAwareMovements` (`canDig = false`) and Paper 1.21.4 authoritative
 * `syncInventoryWithServer` verification.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  cleanComponentText,
  CROP_REPLANT_SEED,
  extractItemRichInfo,
  getMcData,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isEdibleItem,
  isFurnaceBlock,
  isLogBlock,
  isPlaceableItem,
  isVehicleOrMount,
  MATURE_CROP_MAX_AGE,
} from "./catalog.js";
import {
  countInventoryItem,
  craftItemOnce,
  placeBlockNear,
  placeItemNearby,
  smeltItemBurst,
} from "./crafting.js";
import { syncInventoryWithServer } from "./inventory_sync.js";
import type { WorldMemory } from "./memory.js";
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
  player?: string;
  pos?: { x: number; y: number; z: number };
  entity_id?: number;
  count?: number;
  mode?: string;
  slot?: string | number;
  fuel?: string;
  replant?: boolean;
  item?: string;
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

function summarizeOpenWindow(bot: Bot): Record<string, unknown> | null {
  const win = bot.currentWindow;
  if (!win) return null;
  const mcData = getMcData(bot);
  const title = cleanComponentText((win as unknown as { title?: unknown }).title) || String(win.type ?? "window");
  const containerEnd = win.inventoryStart ?? win.slots.length;
  const slots: Array<{ slot: number; item: ReturnType<typeof extractItemRichInfo> }> = [];
  for (let i = 0; i < containerEnd; i++) {
    const rich = extractItemRichInfo(win.slots[i], mcData, 6);
    if (rich) slots.push({ slot: i, item: rich });
  }
  return {
    window_id: win.id,
    type: String(win.type),
    title,
    total_slots: containerEnd,
    slots: slots.slice(0, 54),
  };
}

/**
 * Checks whether a natural tree log is standalone (not directly adjacent to planks/doors/glass/bed/chest)
 * when autonomously selecting a tree candidate by block name (never restricts explicit `pos`).
 */
export function isStandaloneTreeLog(bot: Bot, pos: Vec3 | null | undefined): boolean {
  if (!pos) return true;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const n = bot.blockAt(pos.offset(dx, dy, dz));
        if (
          n &&
          (n.name.endsWith("_planks") ||
            n.name.endsWith("_door") ||
            n.name.endsWith("_glass") ||
            n.name === "glass" ||
            n.name === "chest" ||
            n.name.endsWith("_bed"))
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Finds the nearest reachable block matching `predicate` while automatically skipping any
 * coordinates recently marked unreachable in `WorldMemory`.
 */
export function findCandidateBlocks(
  bot: Bot,
  memory: WorldMemory,
  predicate: (b: NonNullable<ReturnType<Bot["blockAt"]>>) => boolean,
  maxDistance: number,
  maxCandidates = 8,
  postFilter?: (pos: Vec3, block: NonNullable<ReturnType<Bot["blockAt"]>>) => boolean,
): Vec3[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const raw = bot.findBlocks({
    matching: (b) => Boolean(b) && predicate(b),
    maxDistance,
    count: Math.max(maxCandidates * 4, 32),
  });
  const out: Vec3[] = [];
  const sorted = raw
    .filter((p) => !memory.isBlockUnreachable(p))
    .sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
  for (const p of sorted) {
    if (out.length >= maxCandidates) break;
    if (postFilter) {
      const blk = bot.blockAt(p);
      if (!blk || !postFilter(p, blk)) continue;
    }
    out.push(p);
  }
  return out;
}

/**
 * Executes any orthogonal atomic physical action cleanly, with zero whitelists.
 */
export async function executeAtomicAction(
  bot: Bot,
  params: AtomicActionParams,
  ctx: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  if (!bot.entity) {
    return { ok: false, summary: "Not connected to a Minecraft server." };
  }
  const { isCancelled, memory } = ctx;
  const mcData = getMcData(bot);

  // Wake cleanly from bed before executing physical actions other than resting in bed.
  if (bot.isSleeping && params.action !== "interact") {
    await bot.wake().catch(() => {});
  }

  switch (params.action) {
    case "dismount": {
      const mounted = (bot as unknown as { vehicle?: unknown }).vehicle;
      if (!mounted) {
        return { ok: true, summary: "Not currently mounted on any vehicle or animal." };
      }
      await bot.dismount();
      return { ok: true, summary: "Dismounted cleanly." };
    }

    case "move_to": {
      let destPos: Vec3 | null = null;
      let label = "";
      if (params.player) {
        const pEnt = bot.players[params.player]?.entity;
        if (!pEnt) {
          return { ok: false, summary: `Player '${params.player}' is not currently visible nearby.` };
        }
        destPos = pEnt.position.clone();
        label = `player ${params.player}`;
      } else if (params.pos) {
        destPos = new Vec3(params.pos.x, params.pos.y, params.pos.z);
        label = `(${params.pos.x}, ${params.pos.y}, ${params.pos.z})`;
      } else {
        return { ok: false, summary: "move_to requires either 'pos' or 'player'." };
      }

      const range = params.player ? 2.4 : 1.5;
      const reached = await navigateToGoal(
        bot,
        new goals.GoalNear(destPos.x, destPos.y, destPos.z, range),
        { timeoutMs: 10_000, isCancelled },
      );
      const cur = bot.entity.position;
      const dist = Number(cur.distanceTo(destPos).toFixed(1));
      return {
        ok: reached || dist <= range + 1.5,
        summary:
          reached || dist <= range + 1.5
            ? `Moved to ${label} (now at (${Math.round(cur.x)}, ${Math.round(cur.y)}, ${Math.round(cur.z)}), dist=${dist}m).`
            : `Could not fully reach ${label} (stopped ${dist}m away at (${Math.round(cur.x)}, ${Math.round(cur.y)}, ${Math.round(cur.z)})).`,
        data: {
          pos: { x: Math.round(cur.x), y: Math.round(cur.y), z: Math.round(cur.z) },
          distance_m: dist,
        },
      };
    }

    case "interact": {
      return executeInteract(bot, params, ctx);
    }

    case "chest": {
      return executeChestTransfer(bot, params, ctx);
    }

    case "mine": {
      return executeMine(bot, params, ctx);
    }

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
        const targetPos = new Vec3(
          Math.round(params.pos.x),
          Math.round(params.pos.y),
          Math.round(params.pos.z),
        );
        const ok = await placeBlockNear(bot, targetPos, itemName, isCancelled);
        if (!ok) {
          return {
            ok: false,
            summary: `Could not place '${itemName}' at (${targetPos.x}, ${targetPos.y}, ${targetPos.z}) (check reach, solid neighbor face, or target already occupied).`,
          };
        }
        recordPlacedLandmark(memory, itemName, targetPos);
        ctx.onCue?.(`Placed ${itemName} at (${targetPos.x},${targetPos.y},${targetPos.z})`);
        return {
          ok: true,
          summary: `Placed ${itemName} at (${targetPos.x}, ${targetPos.y}, ${targetPos.z}).`,
          data: {
            item: itemName,
            pos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
            remaining: countInventoryItem(bot, itemName),
          },
        };
      }

      const placedPos = await placeItemNearby(bot, itemName, isCancelled);
      if (!placedPos) {
        return { ok: false, summary: `Could not find clear flat ground nearby to place '${itemName}'.` };
      }
      recordPlacedLandmark(memory, itemName, placedPos);
      ctx.onCue?.(`Placed ${itemName} at (${placedPos.x},${placedPos.y},${placedPos.z})`);
      return {
        ok: true,
        summary: `Placed ${itemName} at (${placedPos.x}, ${placedPos.y}, ${placedPos.z}).`,
        data: {
          item: itemName,
          pos: { x: placedPos.x, y: placedPos.y, z: placedPos.z },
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
      const res = await craftItemOnce(bot, itemName, batches, isCancelled);
      ctx.onCue?.(`Crafted ${itemName} (+${res.delta}, total=${res.total})`);
      return {
        ok: true,
        summary: `Crafted ${itemName} (${res.crafted} batch(es), +${res.delta}, inventory total=${res.total}).`,
        data: { item: itemName, batches: res.crafted, delta: res.delta, total: res.total },
      };
    }

    case "smelt": {
      const inputName = params.target?.trim();
      if (!inputName) {
        return { ok: false, summary: "smelt requires 'target' (smeltable input item name)." };
      }
      const count = Math.max(1, Math.min(8, Math.round(params.count ?? 2)));
      const res = await smeltItemBurst(bot, inputName, count, isCancelled, params.fuel);
      ctx.onCue?.(`Smelted ${res.smelted}x ${inputName} -> ${res.output}`);
      return {
        ok: res.smelted > 0,
        summary: `Smelted ${res.smelted}x ${inputName} into ${res.output}.`,
        data: { input: inputName, output: res.output, smelted: res.smelted },
      };
    }

    case "give": {
      const username = params.player?.trim();
      const itemName = params.target?.trim();
      if (!username || !itemName) {
        return { ok: false, summary: "give requires both 'player' and 'target' (item name)." };
      }
      await syncInventoryWithServer(bot);
      const pEnt = bot.players[username]?.entity;
      if (!pEnt) {
        return { ok: false, summary: `Player '${username}' is not visible nearby.` };
      }
      const item = bot.inventory.items().find((i) => i.name === itemName);
      if (!item) {
        return { ok: false, summary: `No '${itemName}' in inventory.` };
      }
      if (bot.entity.position.distanceTo(pEnt.position) > 3.0) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(pEnt.position.x, pEnt.position.y, pEnt.position.z, 2.3),
          { timeoutMs: 8_000, isCancelled },
        );
      }
      if (isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

      const freshPlayer = bot.players[username]?.entity;
      if (!freshPlayer || bot.entity.position.distanceTo(freshPlayer.position) > 5.0) {
        return { ok: false, summary: `Could not get close enough to ${username} to hand over ${itemName}.` };
      }

      await bot.lookAt(freshPlayer.position.offset(0, 1.3, 0), true);
      const total = countInventoryItem(bot, itemName);
      const isSingleGear =
        itemName.endsWith("_pickaxe") ||
        itemName.endsWith("_sword") ||
        itemName.endsWith("_axe") ||
        itemName.endsWith("_shovel") ||
        itemName.endsWith("_hoe") ||
        itemName.endsWith("_helmet") ||
        itemName.endsWith("_chestplate") ||
        itemName.endsWith("_leggings") ||
        itemName.endsWith("_boots") ||
        itemName === "shield";
      const requested = params.count !== undefined ? Math.round(params.count) : isSingleGear ? 1 : Math.max(1, Math.min(8, Math.ceil(total / 2)));
      const amount = Math.max(1, Math.min(total, requested));

      await bot.toss(item.type, null, amount);
      ctx.onGiftTossed?.();
      bot.setControlState("back", true);
      await sleep(360);
      bot.setControlState("back", false);
      await syncInventoryWithServer(bot);

      ctx.onCue?.(`Tossed ${amount}x ${itemName} to ${username}`);
      return {
        ok: true,
        summary: `Gave ${amount}x ${itemName} to ${username} (remaining=${countInventoryItem(bot, itemName)}).`,
        data: {
          player: username,
          item: itemName,
          given: amount,
          remaining: countInventoryItem(bot, itemName),
        },
      };
    }

    case "drop": {
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "drop requires 'target' (item name)." };
      }
      await syncInventoryWithServer(bot);
      const item = bot.inventory.items().find((i) => i.name === itemName);
      if (!item) {
        return { ok: false, summary: `No '${itemName}' in inventory to drop.` };
      }
      const total = countInventoryItem(bot, itemName);
      const amount = Math.max(1, Math.min(total, Math.round(params.count ?? total)));
      await bot.toss(item.type, null, amount);
      await syncInventoryWithServer(bot);
      return {
        ok: true,
        summary: `Dropped ${amount}x ${itemName} (remaining=${countInventoryItem(bot, itemName)}).`,
        data: { item: itemName, dropped: amount, remaining: countInventoryItem(bot, itemName) },
      };
    }

    case "equip": {
      const itemName = params.target?.trim();
      if (!itemName) {
        return { ok: false, summary: "equip requires 'target' (item name from inventory)." };
      }
      await syncInventoryWithServer(bot);
      const item = bot.inventory.items().find((i) => i.name === itemName);
      if (!item) {
        return { ok: false, summary: `No '${itemName}' in inventory to equip.` };
      }
      const validSlots = new Set(["hand", "off-hand", "head", "torso", "legs", "feet"]);
      const dest = (typeof params.slot === "string" && validSlots.has(params.slot) ? params.slot : "hand") as
        | "hand"
        | "off-hand"
        | "head"
        | "torso"
        | "legs"
        | "feet";
      await bot.equip(item, dest);
      return {
        ok: true,
        summary: `Equipped ${itemName} into ${dest}.`,
        data: { item: itemName, slot: dest },
      };
    }

    case "use": {
      const itemName = params.target?.trim() ?? bot.heldItem?.name;
      if (!itemName) {
        return { ok: false, summary: "use requires 'target' (item name) or a held item." };
      }
      await syncInventoryWithServer(bot);
      const item = bot.inventory.items().find((i) => i.name === itemName);
      if (!item) {
        return { ok: false, summary: `No '${itemName}' in inventory to use.` };
      }
      await bot.equip(item, "hand");
      if (isCancelled()) return { ok: false, summary: "use cancelled." };

      if (isEdibleItem(bot, itemName) || itemName === "milk_bucket" || itemName === "potion" || itemName === "honey_bottle") {
        await bot.consume();
        await syncInventoryWithServer(bot);
        return {
          ok: true,
          summary: `Consumed ${itemName} (hp=${Math.round(bot.health)}/20, food=${Math.round(bot.food)}/20).`,
          data: { item: itemName, health: Math.round(bot.health), food: Math.round(bot.food) },
        };
      }

      if (params.pos) {
        const targetPos = new Vec3(Math.round(params.pos.x), Math.round(params.pos.y), Math.round(params.pos.z));
        if (bot.entity.position.distanceTo(targetPos) > 4.0) {
          await navigateToGoal(bot, new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2.8), {
            timeoutMs: 6_000,
            isCancelled,
          });
        }
        const blk = bot.blockAt(targetPos);
        if (blk && blk.name !== "air") {
          await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);
          await bot.activateBlock(blk);
          await sleep(160);
          await syncInventoryWithServer(bot);
          const openWin = summarizeOpenWindow(bot);
          return {
            ok: true,
            summary: `Used ${itemName} on ${blk.name} at (${targetPos.x}, ${targetPos.y}, ${targetPos.z}).`,
            data: { item: itemName, pos: params.pos, ...(openWin ? { open_window: openWin } : {}) },
          };
        }
      }

      bot.activateItem();
      await sleep(320);
      try {
        bot.deactivateItem();
      } catch {
        // ignore
      }
      await syncInventoryWithServer(bot);
      const openWin = summarizeOpenWindow(bot);
      return {
        ok: true,
        summary: openWin
          ? `Used ${itemName} and opened window '${String(openWin["title"])}'.`
          : `Used ${itemName}.`,
        data: { item: itemName, ...(openWin ? { open_window: openWin } : {}) },
      };
    }

    case "window": {
      const mode = (params.mode ?? "inspect").toLowerCase();
      const win = bot.currentWindow;
      if (mode === "close") {
        if (!win) return { ok: true, summary: "No open window to close." };
        bot.closeWindow(win);
        await sleep(120);
        await syncInventoryWithServer(bot);
        return { ok: true, summary: "Closed active GUI window." };
      }
      if (!win) {
        return { ok: false, summary: "No server GUI / container window is currently open." };
      }
      if (mode === "inspect") {
        const snap = summarizeOpenWindow(bot)!;
        return {
          ok: true,
          summary: `Open window '${String(snap["title"])}' (${(snap["slots"] as unknown[]).length} non-empty slot(s)).`,
          data: snap,
        };
      }
      if (mode === "click") {
        const slotIdx = typeof params.slot === "number" ? Math.round(params.slot) : Number(params.slot);
        if (!Number.isFinite(slotIdx) || slotIdx < 0 || slotIdx >= win.slots.length) {
          return {
            ok: false,
            summary: `Invalid window slot '${String(params.slot)}' (valid range 0..${win.slots.length - 1}).`,
          };
        }
        const clickedRich = extractItemRichInfo(win.slots[slotIdx], mcData, 4);
        await bot.clickWindow(slotIdx, 0, 0);
        await sleep(220);
        await syncInventoryWithServer(bot);
        const updated = summarizeOpenWindow(bot);
        return {
          ok: true,
          summary: `Clicked slot ${slotIdx} (${clickedRich?.custom_name ?? clickedRich?.name ?? "empty"}).`,
          data: {
            clicked_slot: slotIdx,
            clicked_item: clickedRich,
            window_still_open: Boolean(updated),
            ...(updated ? { open_window: updated } : {}),
          },
        };
      }
      return { ok: false, summary: `Unknown window mode '${mode}' (use inspect | click | close).` };
    }
  }
}

async function executeInteract(
  bot: Bot,
  params: AtomicActionParams,
  ctx: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, memory } = ctx;
  const targetName = params.target?.trim();
  const origin = bot.entity.position;

  // 1. Explicit entity interaction by `entity_id` or matching nearby entity name.
  const entityMatch =
    params.entity_id !== undefined
      ? bot.entities[params.entity_id]
      : targetName && !params.pos
        ? Object.values(bot.entities)
            .filter(
              (e) =>
                Boolean(e) &&
                e !== bot.entity &&
                e.name === targetName &&
                e.position.distanceTo(origin) <= 22,
            )
            .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0]
        : undefined;

  if (entityMatch && !params.pos) {
    // Only prefer entity over block when no closer matching block exists (or entity_id was explicit).
    const matchingBlock =
      params.entity_id === undefined && targetName
        ? bot.findBlock({ matching: (b) => b.name === targetName, maxDistance: 16 })
        : null;
    if (!matchingBlock || entityMatch.position.distanceTo(origin) <= matchingBlock.position.distanceTo(origin)) {
      if (entityMatch.position.distanceTo(origin) > 3.0) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(entityMatch.position.x, entityMatch.position.y, entityMatch.position.z, 2.4),
          { timeoutMs: 8_000, isCancelled },
        );
      }
      if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };
      if (params.item) {
        const held = bot.inventory.items().find((i) => i.name === params.item);
        if (held) await bot.equip(held, "hand").catch(() => {});
      }
      if (isVehicleOrMount(bot, entityMatch.name ?? "")) {
        await bot.mount(entityMatch);
        return {
          ok: true,
          summary: `Mounted ${entityMatch.name} (id=${entityMatch.id}). Use dismount to exit.`,
          data: { entity_id: entityMatch.id, target: entityMatch.name, mounted: true },
        };
      }
      await bot.activateEntity(entityMatch);
      await sleep(220);
      await syncInventoryWithServer(bot);
      const openWin = summarizeOpenWindow(bot);
      return {
        ok: true,
        summary: openWin
          ? `Interacted with ${entityMatch.name} and opened '${String(openWin["title"])}'.`
          : `Interacted with ${entityMatch.name} (id=${entityMatch.id}).`,
        data: {
          entity_id: entityMatch.id,
          target: entityMatch.name,
          ...(openWin ? { open_window: openWin } : {}),
        },
      };
    }
  }

  // 2. Block interaction (exact `pos` or nearest matching interactable block).
  let targetBlock: ReturnType<Bot["blockAt"]> = null;
  if (params.pos) {
    targetBlock = bot.blockAt(new Vec3(Math.round(params.pos.x), Math.round(params.pos.y), Math.round(params.pos.z)));
  } else if (targetName) {
    const candidates = findCandidateBlocks(
      bot,
      memory,
      (b) => b.name === targetName || (targetName === "bed" && isBedBlock(b.name)) || (targetName === "chest" && isContainerBlock(b.name)),
      24,
      5,
    );
    if (candidates.length > 0) {
      targetBlock = bot.blockAt(candidates[0]!);
    }
  } else {
    const candidates = findCandidateBlocks(
      bot,
      memory,
      (b) => classifyInteractableBlock(b.name) !== null,
      16,
      5,
    );
    if (candidates.length > 0) targetBlock = bot.blockAt(candidates[0]!);
  }

  if (!targetBlock || targetBlock.name === "air") {
    return {
      ok: false,
      summary: `No interactable target '${targetName ?? "nearby"}' found${params.pos ? ` at (${params.pos.x},${params.pos.y},${params.pos.z})` : " within 24m"}.`,
    };
  }

  if (bot.entity.position.distanceTo(targetBlock.position.offset(0.5, 0.5, 0.5)) > 3.2) {
    const reached = await navigateToGoal(
      bot,
      new goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2.3),
      { timeoutMs: 8_000, isCancelled },
    );
    if (!reached && bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
      memory.markBlockUnreachable(targetBlock.position);
      return {
        ok: false,
        summary: `Could not walk within reach of ${targetBlock.name} at (${targetBlock.position.x},${targetBlock.position.y},${targetBlock.position.z}).`,
      };
    }
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "interact cancelled." };

  const fresh = bot.blockAt(targetBlock.position);
  if (!fresh) return { ok: false, summary: "Target block no longer loaded." };

  // 2a. Container (chest / barrel / trapped_chest / shulker_box) -> inspect contents & record!
  if (isContainerBlock(fresh.name) && fresh.name !== "ender_chest") {
    return executeChestTransfer(
      bot,
      {
        action: "chest",
        mode: "inspect",
        pos: { x: fresh.position.x, y: fresh.position.y, z: fresh.position.z },
      },
      ctx,
    );
  }

  // 2b. Bed -> sleep at night/thunder, set spawn in daytime!
  if (isBedBlock(fresh.name)) {
    const t = ((bot.time?.timeOfDay ?? 0) % 24_000 + 24_000) % 24_000;
    const canSleep = t >= 12_541 || bot.thunderState > 0;
    memory.setLandmark("shelter", fresh.position, "shelter", "Bed / spawn point");
    memory.setLandmark("respawn", fresh.position, "shelter", "Bed respawn point");
    if (canSleep) {
      try {
        await bot.sleep(fresh);
        return {
          ok: true,
          summary: `Slept in ${fresh.name} at (${fresh.position.x}, ${fresh.position.y}, ${fresh.position.z}).`,
          data: { block: fresh.name, slept: true, pos: fresh.position },
        };
      } catch (err) {
        // Fallback to touching bed for respawn if server disallows sleeping right now (e.g. monsters nearby).
        await bot.activateBlock(fresh).catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: true,
          summary: `Touched ${fresh.name} (could not fall asleep yet: ${msg}).`,
          data: { block: fresh.name, slept: false, note: msg },
        };
      }
    }
    await bot.activateBlock(fresh);
    return {
      ok: true,
      summary: `Touched ${fresh.name} at (${fresh.position.x}, ${fresh.position.y}, ${fresh.position.z}) to set daytime respawn point.`,
      data: { block: fresh.name, respawn_set: true, pos: fresh.position },
    };
  }

  // 2c. Door / Fence Gate / Trapdoor -> supports explicit `mode: "open" | "closed" | "toggle"`!
  if (isDoorLikeBlock(fresh.name)) {
    const propsBefore = (fresh as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {};
    const wasOpen = Boolean(propsBefore["open"]);
    const desired = (params.mode ?? "toggle").toLowerCase();
    if (desired === "open" && wasOpen) {
      return {
        ok: true,
        summary: `${fresh.name} at (${fresh.position.x},${fresh.position.y},${fresh.position.z}) is already open.`,
        data: { block: fresh.name, open: true, changed: false, pos: fresh.position },
      };
    }
    if ((desired === "closed" || desired === "close") && !wasOpen) {
      return {
        ok: true,
        summary: `${fresh.name} at (${fresh.position.x},${fresh.position.y},${fresh.position.z}) is already closed.`,
        data: { block: fresh.name, open: false, changed: false, pos: fresh.position },
      };
    }
    await bot.activateBlock(fresh);
    await sleep(160);
    const after = bot.blockAt(fresh.position);
    const propsAfter = (after as unknown as { getProperties?: () => Record<string, unknown> } | null)?.getProperties?.() ?? {};
    const nowOpen = Boolean(propsAfter["open"]);
    return {
      ok: true,
      summary: `${nowOpen ? "Opened" : "Closed"} ${fresh.name} at (${fresh.position.x}, ${fresh.position.y}, ${fresh.position.z}).`,
      data: { block: fresh.name, open: nowOpen, changed: nowOpen !== wasOpen, pos: fresh.position },
    };
  }

  // 2d. Any other interactable block (lever, button, bell, note_block, waystone, anvil, brewing stand, etc.)
  if (params.item) {
    const held = bot.inventory.items().find((i) => i.name === params.item);
    if (held) await bot.equip(held, "hand").catch(() => {});
  }
  await bot.activateBlock(fresh);
  await sleep(220);
  await syncInventoryWithServer(bot);
  const openWin = summarizeOpenWindow(bot);
  return {
    ok: true,
    summary: openWin
      ? `Interacted with ${fresh.name} at (${fresh.position.x},${fresh.position.y},${fresh.position.z}) and opened '${String(openWin["title"])}'.`
      : `Activated ${fresh.name} at (${fresh.position.x}, ${fresh.position.y}, ${fresh.position.z}).`,
    data: {
      block: fresh.name,
      pos: { x: fresh.position.x, y: fresh.position.y, z: fresh.position.z },
      ...(openWin ? { open_window: openWin } : {}),
    },
  };
}

async function executeChestTransfer(
  bot: Bot,
  params: AtomicActionParams,
  ctx: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, memory } = ctx;
  const mcData = getMcData(bot);
  const mode = (params.mode ?? "inspect").toLowerCase();
  const itemName = params.target?.trim();

  let chestBlock: ReturnType<Bot["blockAt"]> = null;
  if (params.pos) {
    chestBlock = bot.blockAt(new Vec3(Math.round(params.pos.x), Math.round(params.pos.y), Math.round(params.pos.z)));
  } else if (mode === "take" && itemName) {
    const remembered = memory.findChestWithItem(itemName, bot.entity.position, 28);
    if (remembered) chestBlock = bot.blockAt(remembered.pos);
  }
  if (!chestBlock || !isContainerBlock(chestBlock.name)) {
    const candidates = findCandidateBlocks(
      bot,
      memory,
      (b) => isContainerBlock(b.name) && b.name !== "ender_chest",
      24,
      4,
    );
    if (candidates.length > 0) chestBlock = bot.blockAt(candidates[0]!);
  }
  if (!chestBlock || !isContainerBlock(chestBlock.name)) {
    return { ok: false, summary: "No reachable chest/barrel/shulker_box found within 24m." };
  }

  if (bot.entity.position.distanceTo(chestBlock.position.offset(0.5, 0.5, 0.5)) > 3.2) {
    const reached = await navigateToGoal(
      bot,
      new goals.GoalNear(chestBlock.position.x, chestBlock.position.y, chestBlock.position.z, 2.3),
      { timeoutMs: 8_000, isCancelled },
    );
    if (!reached && bot.entity.position.distanceTo(chestBlock.position) > 4.5) {
      memory.markBlockUnreachable(chestBlock.position);
      return {
        ok: false,
        summary: `Could not reach ${chestBlock.name} at (${chestBlock.position.x},${chestBlock.position.y},${chestBlock.position.z}).`,
      };
    }
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "chest action cancelled." };

  await syncInventoryWithServer(bot);
  const container = await bot.openContainer(chestBlock);
  try {
    await sleep(180);
    let moved = 0;

    if (mode === "store") {
      if (itemName) {
        const match = bot.inventory.items().find((i) => i.name === itemName);
        if (!match) {
          throw new Error(`No '${itemName}' in inventory to deposit.`);
        }
        const total = countInventoryItem(bot, itemName);
        const want = Math.max(1, Math.min(total, Math.round(params.count ?? total)));
        await container.deposit(match.type, null, want);
        moved = want;
      } else {
        // Deposit excess stacks (> 32 of common stackable blocks) when no specific item was passed.
        for (const it of bot.inventory.items()) {
          if (it.count > 32 && !isEdibleItem(bot, it.name) && it.name !== "torch") {
            const qty = it.count - 16;
            await container.deposit(it.type, null, qty).catch(() => {});
            moved += qty;
          }
        }
      }
      await sleep(160);
    } else if (mode === "take") {
      if (!itemName) {
        throw new Error("chest mode='take' requires 'target' (item name to withdraw).");
      }
      const matches = container.containerItems().filter((i) => i.name === itemName);
      const avail = matches.reduce((acc, i) => acc + i.count, 0);
      if (avail === 0 || !matches[0]) {
        throw new Error(`Container has no '${itemName}'.`);
      }
      const want = Math.max(1, Math.min(avail, Math.round(params.count ?? Math.min(avail, 16))));
      await container.withdraw(matches[0].type, null, want);
      moved = want;
      await sleep(160);
    }

    const snapTotals: Record<string, number> = {};
    const richItems: Array<ReturnType<typeof extractItemRichInfo>> = [];
    for (const ci of container.containerItems()) {
      snapTotals[ci.name] = (snapTotals[ci.name] ?? 0) + ci.count;
      const rich = extractItemRichInfo(ci, mcData, 4);
      if (rich) richItems.push(rich);
    }
    memory.recordChestContents(chestBlock.position, snapTotals);
    const containerSlots = container.inventoryStart ?? 27;
    const emptySlots = Math.max(0, containerSlots - container.containerItems().length);

    const posObj = { x: chestBlock.position.x, y: chestBlock.position.y, z: chestBlock.position.z };
    const contentsStr =
      Object.entries(snapTotals)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "empty";

    const summary =
      mode === "store"
        ? `Deposited ${moved}x ${itemName ?? "items"} into ${chestBlock.name} at (${posObj.x},${posObj.y},${posObj.z}). Container now holds: ${contentsStr}.`
        : mode === "take"
          ? `Withdrew ${moved}x ${itemName} from ${chestBlock.name} at (${posObj.x},${posObj.y},${posObj.z}). Container now holds: ${contentsStr}.`
          : `Inspected ${chestBlock.name} at (${posObj.x},${posObj.y},${posObj.z}) (${emptySlots} empty slot(s)): ${contentsStr}.`;

    return {
      ok: true,
      summary,
      data: {
        mode,
        block: chestBlock.name,
        pos: posObj,
        moved,
        empty_slots: emptySlots,
        totals: snapTotals,
        items: richItems,
      },
    };
  } finally {
    container.close();
    await sleep(120);
    await syncInventoryWithServer(bot);
  }
}

async function executeMine(
  bot: Bot,
  params: AtomicActionParams,
  ctx: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, memory } = ctx;
  const targetName = params.target?.trim();
  const desiredCount = Math.max(1, Math.min(16, Math.round(params.count ?? 1)));
  const shouldReplant = params.replant !== false;
  const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } }).tool;

  let mined = 0;
  let lastBlockName = targetName ?? "block";

  for (let iter = 0; iter < desiredCount; iter++) {
    if (isCancelled() || !bot.entity) break;

    let targetPos: Vec3 | null = null;
    if (params.pos && iter === 0) {
      targetPos = new Vec3(Math.round(params.pos.x), Math.round(params.pos.y), Math.round(params.pos.z));
    } else if (targetName) {
      const maxDist = isLogBlock(targetName) ? 32 : 24;
      const candidates = findCandidateBlocks(
        bot,
        memory,
        (b) => b.name === targetName,
        maxDist,
        6,
        (p, blk) => !isLogBlock(blk.name) || isStandaloneTreeLog(bot, p),
      );
      targetPos = candidates[0] ?? null;
    } else {
      return { ok: false, summary: "mine requires 'target' (block name) or exact 'pos'." };
    }

    if (!targetPos) {
      break;
    }

    const initialBlock = bot.blockAt(targetPos);
    if (!initialBlock || initialBlock.name === "air" || initialBlock.name === "cave_air") {
      break;
    }
    if (!canHarvestBlockDynamic(bot, initialBlock.name)) {
      return {
        ok: false,
        summary: `Cannot harvest '${initialBlock.name}' with current tools in inventory (upgrade pickaxe/tool first).`,
      };
    }

    if (bot.entity.position.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) > 3.6) {
      const reached = await navigateToGoal(
        bot,
        new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2.4),
        { timeoutMs: 9_000, isCancelled },
      );
      if (!reached && bot.entity.position.distanceTo(targetPos) > 4.6) {
        memory.markBlockUnreachable(targetPos);
        if (params.pos) {
          return {
            ok: false,
            summary: `Could not reach ${initialBlock.name} at (${targetPos.x},${targetPos.y},${targetPos.z}).`,
          };
        }
        continue;
      }
    }
    if (isCancelled() || !bot.entity) break;

    const fresh = bot.blockAt(targetPos);
    if (!fresh || fresh.name === "air") continue;
    lastBlockName = fresh.name;

    await toolPlugin?.equipForBlock(fresh).catch(() => {});
    if (isCancelled()) break;
    await bot.dig(fresh);
    mined += 1;

    // Step gently onto the drop to collect it.
    if (!isCancelled()) {
      await navigateToGoal(bot, new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 0.9), {
        timeoutMs: 2_200,
        isCancelled,
      });
      await sleep(180);
    }

    // Replant mature crops automatically when enabled.
    if (shouldReplant && Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, lastBlockName)) {
      const seedName = CROP_REPLANT_SEED[lastBlockName];
      if (seedName) {
        await syncInventoryWithServer(bot);
        const seedItem = bot.inventory.items().find((i) => i.name === seedName);
        const soil = bot.blockAt(targetPos.offset(0, -1, 0));
        const air = bot.blockAt(targetPos);
        if (seedItem && soil && (soil.name === "farmland" || soil.name === "soul_sand") && air && air.name === "air") {
          await bot.equip(seedItem, "hand").catch(() => {});
          await bot.placeBlock(soil, new Vec3(0, 1, 0)).catch(() => {});
        }
      }
    }
  }

  if (mined > 0) {
    await syncInventoryWithServer(bot);
  }
  return {
    ok: mined > 0,
    summary:
      mined > 0
        ? `Harvested ${mined}x ${lastBlockName}.`
        : `No reachable ${targetName ?? "target block"} could be mined.`,
    data: { block: lastBlockName, mined },
  };
}

function recordPlacedLandmark(memory: WorldMemory, itemName: string, pos: Vec3): void {
  if (isBedBlock(itemName)) {
    memory.setLandmark("shelter", pos, "shelter", `Placed ${itemName}`);
  } else if (itemName === "crafting_table" || isFurnaceBlock(itemName) || isContainerBlock(itemName)) {
    memory.setLandmark(itemName, pos, "station", `Placed ${itemName}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
