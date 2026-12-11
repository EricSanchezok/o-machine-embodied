/**
 * Pure low-level block placement, 2-block bed placement, dig hazard checks, crop harvesting,
 * and PaperMC 1.21.4 crafting/smelting execution primitives for `@omachine/body-minecraft`.
 *
 * Zero hardcoded item/recipe/house-block whitelists: all recipes, smelt mappings, fuels,
 * and interactable checks are driven dynamically by `catalog.ts`, navigation uses
 * `navigation.ts` (`canDig = false` + door-aware), and every mutating operation enforces
 * authoritative `syncInventoryWithServer` synchronization.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  classifyInteractableBlock,
  CROP_REPLANT_SEED,
  getMcData,
  getSmeltOutput,
  isFurnaceBlock,
  MATURE_CROP_MAX_AGE,
  pickBestFuelInInventory,
} from "./catalog.js";
import { syncInventoryWithServer } from "./inventory_sync.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

export const REPLACEABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dandelion",
  "poppy",
  "snow",
  "dead_bush",
  "oxeye_daisy",
  "cornflower",
  "azure_bluet",
  "water",
]);

const CARDINAL_NEIGHBORS: Array<{ offset: Vec3; face: Vec3 }> = [
  { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
  { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
  { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
  { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
  { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
  { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
];

export function countInventoryItem(bot: Bot, itemName: string): number {
  return bot.inventory
    .items()
    .filter((i) => i.name === itemName)
    .reduce((acc, i) => acc + i.count, 0);
}

/**
 * Verifies that digging `targetPos` will not release adjacent lava or drop unsupported
 * sand/gravel/water onto the companion.
 */
export function isDigSafe(bot: Bot, targetPos: Vec3): boolean {
  const above = bot.blockAt(targetPos.offset(0, 1, 0));
  if (
    above &&
    (above.name === "lava" ||
      above.name === "water" ||
      above.name === "sand" ||
      above.name === "red_sand" ||
      above.name === "gravel")
  ) {
    return false;
  }
  const sideOffsets = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(0, -1, 0),
  ];
  for (const off of sideOffsets) {
    const neighbor = bot.blockAt(targetPos.plus(off));
    if (neighbor && neighbor.name === "lava") {
      return false;
    }
  }
  return true;
}

/**
 * Places `itemName` cleanly at exact coordinate `targetPos`.
 * Sneaks automatically when placing against an interactable reference block (chest, table, door,
 * furnace, bed) so Minecraft places the block instead of opening/toggling the neighbor.
 */
export async function placeBlockNear(
  bot: Bot,
  targetPos: Vec3,
  itemName: string,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const floored = targetPos.floored();
  const existing = bot.blockAt(floored);
  if (!existing) return false;
  if (!REPLACEABLE_BLOCKS.has(existing.name)) {
    return existing.name === itemName;
  }

  if (existing.name !== "air" && existing.name !== "cave_air" && existing.name !== "void_air" && existing.name !== "water") {
    await bot.dig(existing).catch(() => {});
  }

  let refBlock: ReturnType<Bot["blockAt"]> = null;
  let faceVec: Vec3 | null = null;
  for (const dir of CARDINAL_NEIGHBORS) {
    const neighbor = bot.blockAt(floored.plus(dir.offset));
    if (neighbor && !REPLACEABLE_BLOCKS.has(neighbor.name)) {
      refBlock = neighbor;
      faceVec = dir.face;
      break;
    }
  }
  if (!refBlock || !faceVec) return false;

  const pos = bot.entity.position;
  const center = floored.offset(0.5, 0.5, 0.5);
  const dist = pos.distanceTo(center);
  const overlapsSelf =
    Math.abs(pos.x - center.x) < 0.85 &&
    Math.abs(pos.z - center.z) < 0.85 &&
    pos.y >= floored.y - 1.8 &&
    pos.y <= floored.y + 1.0;

  if (overlapsSelf) {
    // Step cleanly off the exact target block so Minecraft allows placing into it.
    const stepOffsets = [
      [1.8, 0],
      [-1.8, 0],
      [0, 1.8],
      [0, -1.8],
      [1.5, 1.5],
      [-1.5, -1.5],
    ] as const;
    for (const [ox, oz] of stepOffsets) {
      const dest = floored.offset(ox, 0, oz);
      const moved = await navigateToGoal(bot, new goals.GoalNear(dest.x, floored.y, dest.z, 0.8), {
        timeoutMs: 2_500,
        isCancelled,
      });
      if (moved) break;
    }
  } else if (dist > 4.2) {
    const verticalDelta = floored.y - pos.y;
    const moveGoal =
      verticalDelta >= -1 && verticalDelta <= 4
        ? new goals.GoalNear(floored.x, floored.y, floored.z, 3.0)
        : new goals.GoalNear(floored.x, floored.y, floored.z, 3.5);
    await navigateToGoal(bot, moveGoal, { timeoutMs: 5_000, isCancelled });
  }

  if (isCancelled() || !bot.entity) return false;
  if (bot.entity.position.distanceTo(center) > 4.8) return false;

  const item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item) return false;

  await bot.equip(item, "hand");
  const needSneak = classifyInteractableBlock(refBlock.name) !== null;
  if (needSneak) bot.setControlState("sneak", true);
  try {
    await bot.placeBlock(refBlock, faceVec);
    await syncInventoryWithServer(bot);
    return true;
  } catch {
    await sleep(140);
    await syncInventoryWithServer(bot);
    const check = bot.blockAt(floored);
    return Boolean(check && !REPLACEABLE_BLOCKS.has(check.name));
  } finally {
    if (needSneak) bot.setControlState("sneak", false);
  }
}

/**
 * Places a complete 2-block Minecraft bed (`*_bed`) on flat adjacent ground with 2-block
 * horizontal clearance, facing along the open head direction.
 */
export async function placeBedSafely(
  bot: Bot,
  isCancelled: () => boolean,
  preferredBedName?: string,
): Promise<Vec3 | null> {
  if (!bot.entity || isCancelled()) return null;
  const bedItem = preferredBedName
    ? bot.inventory.items().find((i) => i.name === preferredBedName)
    : bot.inventory.items().find((i) => i.name.endsWith("_bed"));
  if (!bedItem) return null;

  const base = bot.entity.position.floored();
  const dirs: Array<{ dx: number; dz: number; yaw: number }> = [
    { dx: 0, dz: -1, yaw: 0 },
    { dx: 1, dz: 0, yaw: -Math.PI / 2 },
    { dx: 0, dz: 1, yaw: Math.PI },
    { dx: -1, dz: 0, yaw: Math.PI / 2 },
  ];

  for (let r = 1; r <= 4; r++) {
    for (let ox = -r; ox <= r; ox++) {
      for (let oz = -r; oz <= r; oz++) {
        if (Math.abs(ox) !== r && Math.abs(oz) !== r) continue;
        for (const dy of [0, 1, -1]) {
          const foot = base.offset(ox, dy, oz);
          const footCur = bot.blockAt(foot);
          const footBelow = bot.blockAt(foot.offset(0, -1, 0));
          if (
            !footCur ||
            !REPLACEABLE_BLOCKS.has(footCur.name) ||
            !footBelow ||
            REPLACEABLE_BLOCKS.has(footBelow.name) ||
            footBelow.name === "water" ||
            footBelow.name === "lava" ||
            footBelow.name === "farmland"
          ) {
            continue;
          }
          for (const dir of dirs) {
            const head = foot.offset(dir.dx, 0, dir.dz);
            const headCur = bot.blockAt(head);
            const headBelow = bot.blockAt(head.offset(0, -1, 0));
            if (
              !headCur ||
              !REPLACEABLE_BLOCKS.has(headCur.name) ||
              !headBelow ||
              REPLACEABLE_BLOCKS.has(headBelow.name) ||
              headBelow.name === "water" ||
              headBelow.name === "lava" ||
              headBelow.name === "farmland"
            ) {
              continue;
            }
            const botPos = bot.entity.position.floored();
            if (
              (foot.x === botPos.x && foot.z === botPos.z) ||
              (head.x === botPos.x && head.z === botPos.z)
            ) {
              continue;
            }

            if (bot.entity.position.distanceTo(foot.offset(0.5, 0, 0.5)) > 3.4) {
              await navigateToGoal(bot, new goals.GoalNear(foot.x, foot.y, foot.z, 2.4), {
                timeoutMs: 4_000,
                isCancelled,
              });
            }
            if (isCancelled()) return null;

            for (const cell of [foot, head]) {
              const b = bot.blockAt(cell);
              if (b && b.name !== "air" && b.name !== "cave_air" && b.name !== "void_air") {
                await bot.dig(b).catch(() => {});
              }
            }

            await bot.equip(bedItem, "hand");
            await bot.look(dir.yaw, -0.35, true);
            await sleep(100);
            const floorRef = bot.blockAt(foot.offset(0, -1, 0));
            if (!floorRef) continue;
            try {
              await bot.placeBlock(floorRef, new Vec3(0, 1, 0));
            } catch {
              // Paper may reject packet ACK slightly after server places block
            }
            await sleep(160);
            await syncInventoryWithServer(bot);
            const placed = bot.blockAt(foot);
            if (placed && placed.name.endsWith("_bed")) {
              return foot;
            }
          }
        }
      }
    }
  }
  return null;
}

/**
 * Places ANY carried placeable item cleanly on nearby flat ground (or full 2-block bed).
 */
export async function placeItemNearby(
  bot: Bot,
  itemName: string,
  isCancelled: () => boolean,
): Promise<Vec3 | null> {
  if (!bot.entity || countInventoryItem(bot, itemName) === 0 || isCancelled()) {
    return null;
  }
  if (itemName.endsWith("_bed")) {
    return placeBedSafely(bot, isCancelled, itemName);
  }
  const base = bot.entity.position.floored();
  const isTorch = itemName === "torch" || itemName === "soul_torch" || itemName === "redstone_torch";
  const radii = isTorch ? [0, 1, 2] : [1, 2, 3, 4];

  for (const r of radii) {
    for (let ox = -r; ox <= r; ox++) {
      for (let oz = -r; oz <= r; oz++) {
        if (Math.abs(ox) !== r && Math.abs(oz) !== r) continue;
        for (const dy of [0, 1, -1]) {
          if (isCancelled()) return null;
          const pos = base.offset(ox, dy, oz);
          const cur = bot.blockAt(pos);
          const below = bot.blockAt(pos.offset(0, -1, 0));
          if (
            !cur ||
            !REPLACEABLE_BLOCKS.has(cur.name) ||
            !below ||
            REPLACEABLE_BLOCKS.has(below.name) ||
            below.name === "water" ||
            below.name === "lava" ||
            below.name === "farmland"
          ) {
            continue;
          }
          const ok = await placeBlockNear(bot, pos, itemName, isCancelled);
          if (ok) {
            return pos;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Harvests up to `maxCrops` mature crops (`wheat`, `carrots`, `potatoes`, `beetroots`,
 * `nether_wart`) and immediately replants the matching seeds without trampling farmland.
 */
export async function harvestAndReplantCrops(
  bot: Bot,
  maxCrops: number,
  isCancelled: () => boolean,
): Promise<{ harvested: number; replanted: number }> {
  if (!bot.entity) return { harvested: 0, replanted: 0 };

  const candidates = bot.findBlocks({
    matching: (b) => Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, b.name),
    maxDistance: 18,
    count: 24,
  });

  const mature: Array<{ pos: Vec3; name: string }> = [];
  for (const p of candidates) {
    const b = bot.blockAt(p);
    if (!b) continue;
    const maxAge = MATURE_CROP_MAX_AGE[b.name];
    if (maxAge !== undefined && (b.metadata ?? 0) >= maxAge) {
      mature.push({ pos: p.clone(), name: b.name });
    }
  }
  mature.sort(
    (a, b) => a.pos.distanceTo(bot.entity.position) - b.pos.distanceTo(bot.entity.position),
  );

  let harvested = 0;
  let replanted = 0;
  for (const crop of mature.slice(0, maxCrops)) {
    if (isCancelled()) break;
    if (bot.entity.position.distanceTo(crop.pos) > 3.0) {
      await navigateToGoal(bot, new goals.GoalNear(crop.pos.x, crop.pos.y, crop.pos.z, 2.2), {
        pace: "cautious",
        timeoutMs: 5_000,
        isCancelled,
      });
    }
    if (isCancelled()) break;

    const fresh = bot.blockAt(crop.pos);
    if (!fresh || fresh.name !== crop.name) continue;
    await bot.dig(fresh).catch(() => {});
    harvested += 1;
    await sleep(220);

    const seedName = CROP_REPLANT_SEED[crop.name];
    if (seedName) {
      let seedItem = bot.inventory.items().find((i) => i.name === seedName);
      if (!seedItem) {
        await navigateToGoal(bot, new goals.GoalNear(crop.pos.x, crop.pos.y, crop.pos.z, 0.9), {
          pace: "cautious",
          timeoutMs: 2_000,
          isCancelled,
        });
        await sleep(180);
        await syncInventoryWithServer(bot);
        seedItem = bot.inventory.items().find((i) => i.name === seedName);
      }
      const farmland = bot.blockAt(crop.pos.offset(0, -1, 0));
      const nowAir = bot.blockAt(crop.pos);
      if (
        seedItem &&
        farmland &&
        (farmland.name === "farmland" || farmland.name === "soul_sand") &&
        nowAir &&
        (nowAir.name === "air" || nowAir.name === "cave_air")
      ) {
        await bot.equip(seedItem, "hand").catch(() => {});
        try {
          await bot.placeBlock(farmland, new Vec3(0, 1, 0));
          replanted += 1;
        } catch {
          // ignore if tile blocked
        }
      }
    }
  }

  if (harvested > 0) {
    await syncInventoryWithServer(bot);
  }
  return { harvested, replanted };
}

/**
 * Crafts ANY valid Minecraft recipe (`batches` iterations) using 2x2 inventory or a nearby /
 * carried `crafting_table`, with PaperMC 1.21.4 cursor put-away and authoritative resync.
 */
export async function craftItemOnce(
  bot: Bot,
  itemName: string,
  batches: number,
  isCancelled: () => boolean,
): Promise<{ crafted: number; delta: number; total: number }> {
  const mcData = getMcData(bot);
  const def = mcData.itemsByName[itemName];
  if (!def) {
    throw new Error(`Unknown item '${itemName}'`);
  }

  await syncInventoryWithServer(bot);
  let tableBlock: ReturnType<Bot["blockAt"]> = null;
  let recipes = bot.recipesFor(def.id, null, 1, null);

  if (recipes.length === 0) {
    tableBlock = await ensureStationNearby(bot, "crafting_table", isCancelled);
    if (tableBlock) {
      recipes = bot.recipesFor(def.id, null, 1, tableBlock);
    }
  }
  if (recipes.length === 0) {
    throw new Error(
      `No craftable recipe for '${itemName}' with current inventory${tableBlock ? " (even with crafting_table)" : " (check ingredients or place a crafting_table)"}.`,
    );
  }

  const before = countInventoryItem(bot, itemName);
  let crafted = 0;
  for (let i = 0; i < Math.max(1, batches); i++) {
    if (isCancelled()) break;
    const current = bot.recipesFor(def.id, null, 1, tableBlock);
    const recipe = current[0];
    if (!recipe) break;
    await bot.craft(recipe, 1, tableBlock ?? undefined);
    await sleep(160);
    if (bot.inventory.selectedItem) {
      await bot
        .putSelectedItemRange(
          bot.inventory.inventoryStart,
          bot.inventory.inventoryEnd,
          bot.inventory,
          null,
        )
        .catch(() => {});
      await sleep(100);
    }
    crafted += 1;
  }

  // Always force Paper 1.21.4 authoritative sync after 3x3 or when local slot cache lags!
  let after = countInventoryItem(bot, itemName);
  if (tableBlock || after <= before) {
    await syncInventoryWithServer(bot);
    after = countInventoryItem(bot, itemName);
  }
  if (crafted > 0 && after <= before) {
    throw new Error(`Craft '${itemName}' did not increase inventory (${before} -> ${after})`);
  }
  return { crafted, delta: Math.max(0, after - before), total: after };
}

/**
 * Smelts/cooks ANY smeltable item in a nearby `furnace`, `blast_furnace`, or `smoker`
 * (or places a carried furnace), using dynamic fuel selection and authoritative resync.
 */
export async function smeltItemBurst(
  bot: Bot,
  inputName: string,
  count: number,
  isCancelled: () => boolean,
  preferredFuel?: string,
): Promise<{ smelted: number; output: string }> {
  const mcData = getMcData(bot);
  const inputDef = mcData.itemsByName[inputName];
  if (!inputDef) throw new Error(`Unknown smelt input '${inputName}'`);

  const expectedOutput = getSmeltOutput(inputName);
  if (!expectedOutput) {
    throw new Error(`'${inputName}' is not a known smeltable/cookable input.`);
  }

  await syncInventoryWithServer(bot);
  const fuelName = pickBestFuelInInventory(bot, preferredFuel);
  if (!fuelName) throw new Error("No valid furnace fuel in inventory");
  const fuelDef = mcData.itemsByName[fuelName];
  if (!fuelDef) throw new Error(`Unknown fuel item '${fuelName}'`);

  const furnaceBlock = await ensureFurnaceNearby(bot, isCancelled);
  if (!furnaceBlock) throw new Error("No furnace/blast_furnace/smoker available nearby or in inventory");

  const furnace = await bot.openFurnace(furnaceBlock);
  try {
    await sleep(220);
    const batch = Math.min(Math.max(1, count), countInventoryItem(bot, inputName), 8);
    if (batch <= 0) {
      throw new Error(`No '${inputName}' available in inventory for smelting`);
    }

    // Reuse existing fuel already burning or sitting in the furnace fuel slot instead of
    // throwing `destination full` when trying to stack a different fuel type on top of it!
    const existingFuel = furnace.fuelItem();
    const hasActiveBurn = typeof furnace.fuel === "number" && furnace.fuel > 0;
    const fuelCount = Math.min(Math.max(1, Math.ceil(batch / 4)), countInventoryItem(bot, fuelName));
    if (!existingFuel && !hasActiveBurn) {
      await furnace.putFuel(fuelDef.id, null, fuelCount);
      await sleep(180);
    } else if (existingFuel && existingFuel.type === fuelDef.id && existingFuel.count < fuelCount) {
      await furnace.putFuel(fuelDef.id, null, fuelCount - existingFuel.count).catch(() => {});
      await sleep(160);
    }

    // If a different item is already occupying the input or output slot, clear it cleanly first.
    const existingInput = furnace.inputItem();
    if (existingInput && existingInput.type !== inputDef.id) {
      await furnace.takeInput();
      await sleep(160);
    }
    const existingOutput = furnace.outputItem();
    if (existingOutput && existingOutput.name !== expectedOutput) {
      await furnace.takeOutput();
      await sleep(160);
    }

    const beforeOut = furnace.outputItem()?.name === expectedOutput ? (furnace.outputItem()?.count ?? 0) : 0;
    await furnace.putInput(inputDef.id, null, batch);

    let smelted = 0;
    const deadline = Date.now() + batch * 11_500 + 3_500;
    while (smelted < batch && Date.now() < deadline && !isCancelled()) {
      await sleep(1_100);
      const out = furnace.outputItem();
      if (out && out.count >= beforeOut + batch) {
        await furnace.takeOutput();
        smelted = out.count - beforeOut;
        break;
      }
    }
    if (smelted === 0 && furnace.outputItem()) {
      const out = furnace.outputItem()!;
      if (out.count > beforeOut) {
        await furnace.takeOutput();
        smelted = out.count - beforeOut;
      }
    }
    return { smelted, output: expectedOutput };
  } finally {
    furnace.close();
    await sleep(120);
    await syncInventoryWithServer(bot);
  }
}

async function ensureStationNearby(
  bot: Bot,
  stationName: "crafting_table" | "furnace",
  isCancelled: () => boolean,
): Promise<ReturnType<Bot["blockAt"]>> {
  const block = bot.findBlock({
    matching: (b) => b.name === stationName,
    maxDistance: 20,
  });
  if (block) {
    if (bot.entity.position.distanceTo(block.position) > 3.5) {
      await navigateToGoal(bot, new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2.2), {
        timeoutMs: 8_000,
        isCancelled,
      });
    }
    return block;
  }
  if (countInventoryItem(bot, stationName) === 0 || isCancelled()) {
    return null;
  }
  const placedPos = await placeItemNearby(bot, stationName, isCancelled);
  return placedPos ? bot.blockAt(placedPos) : null;
}

async function ensureFurnaceNearby(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<ReturnType<Bot["blockAt"]>> {
  const existing = bot.findBlock({
    matching: (b) => isFurnaceBlock(b.name),
    maxDistance: 20,
  });
  if (existing) {
    if (bot.entity.position.distanceTo(existing.position) > 3.5) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(existing.position.x, existing.position.y, existing.position.z, 2.2),
        { timeoutMs: 8_000, isCancelled },
      );
    }
    return existing;
  }
  for (const name of ["furnace", "smoker", "blast_furnace"] as const) {
    if (countInventoryItem(bot, name) > 0 && !isCancelled()) {
      const placedPos = await placeItemNearby(bot, name, isCancelled);
      if (placedPos) return bot.blockAt(placedPos);
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
