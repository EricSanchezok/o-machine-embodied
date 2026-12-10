/**
 * Live crafting/smelting planner and hardened PaperMC 1.21.4 execution primitives.
 *
 * Uses `minecraft-data` to inspect what useful items are craftable/smeltable right now
 * (zero hardcoded wood assumptions), and handles PaperMC 1.21.4 container `stateId` settling
 * plus cursor stack put-away so consecutive crafts never lose materials.
 */

import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

const { Movements, goals } = pathfinderPkg;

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

/**
 * Blocks that pathfinder should walk around / open rather than smash through while traveling.
 * Keeps movement natural around player-built cabins, doors, chests, beds, and crops.
 */
const PASSIVE_AVOID_BREAK_NAMES = [
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "crafting_table",
  "anvil",
  "enchanting_table",
  "bookshelf",
  "glass",
  "glass_pane",
  "torch",
  "wall_torch",
  "lantern",
  "farmland",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "campfire",
  "bell",
];

const CARDINAL_NEIGHBORS: Array<{ offset: Vec3; face: Vec3 }> = [
  { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
  { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
  { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
  { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
  { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
  { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
];

const USEFUL_CRAFT_PRIORITY = [
  "crafting_table",
  "stick",
  "wooden_pickaxe",
  "wooden_sword",
  "wooden_axe",
  "stone_pickaxe",
  "stone_sword",
  "stone_axe",
  "furnace",
  "torch",
  "iron_pickaxe",
  "iron_sword",
  "iron_axe",
  "shield",
  "iron_chestplate",
  "iron_helmet",
  "iron_leggings",
  "iron_boots",
  "chest",
  "bread",
  "white_bed",
  "oak_door",
  "birch_door",
  "spruce_door",
  "oak_planks",
  "birch_planks",
  "spruce_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "charcoal",
];

const SMELT_OUTPUT_MAP: Record<string, string> = {
  raw_iron: "iron_ingot",
  raw_gold: "gold_ingot",
  raw_copper: "copper_ingot",
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  mutton: "cooked_mutton",
  chicken: "cooked_chicken",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  sand: "glass",
  cobblestone: "stone",
  oak_log: "charcoal",
  birch_log: "charcoal",
  spruce_log: "charcoal",
};

const FUEL_CANDIDATES = [
  "coal",
  "charcoal",
  "oak_planks",
  "birch_planks",
  "spruce_planks",
  "dark_oak_planks",
  "jungle_planks",
  "acacia_planks",
  "stick",
];

export interface CraftCandidate {
  item: string;
  needsTable: boolean;
  haveCount: number;
}

export interface SmeltCandidate {
  input: string;
  output: string;
  haveInput: number;
}

/**
 * Configures Mineflayer `Movements` to walk naturally: opens doors instead of breaking them,
 * avoids lava/fire/crops, and refrains from digging through player-built blocks (planks, doors,
 * glass, beds, chests, stairs, slabs, fences, bricks) while pathfinding.
 */
export function buildNaturalMovements(bot: Bot, pace = "normal"): unknown {
  const moves = new Movements(bot);
  moves.canDig = true;
  moves.canOpenDoors = true;
  moves.allowSprinting = pace !== "cautious";
  moves.allowParkour = pace === "urgent";
  moves.maxDropDown = pace === "cautious" ? 2 : 3;

  const mcData = minecraftData(bot.version);
  for (const [name, block] of Object.entries(mcData.blocksByName)) {
    if (!block) continue;
    const isConstructed =
      PASSIVE_AVOID_BREAK_NAMES.includes(name) ||
      name.endsWith("_planks") ||
      name.endsWith("_door") ||
      name.endsWith("_trapdoor") ||
      name.endsWith("_fence") ||
      name.endsWith("_fence_gate") ||
      name.endsWith("_stairs") ||
      name.endsWith("_slab") ||
      name.endsWith("_bed") ||
      name.endsWith("_wool") ||
      name.endsWith("_glass") ||
      name.endsWith("_glass_pane") ||
      name.endsWith("_wall") ||
      name.endsWith("_sign") ||
      name.endsWith("_concrete") ||
      name.endsWith("_terracotta") ||
      name.includes("bricks");
    if (isConstructed) {
      moves.blocksCantBreak.add(block.id);
    }
    if (
      name === "lava" ||
      name === "fire" ||
      name === "soul_fire" ||
      name === "magma_block" ||
      name === "cactus" ||
      name === "sweet_berry_bush" ||
      name === "farmland"
    ) {
      moves.blocksToAvoid.add(block.id);
    }
  }
  return moves;
}

export function countInventoryItem(bot: Bot, itemName: string): number {
  return bot.inventory
    .items()
    .filter((i) => i.name === itemName)
    .reduce((acc, i) => acc + i.count, 0);
}

/**
 * Returns prioritized useful items that can be crafted immediately given current inventory
 * and either a nearby placed `crafting_table` or one carried in inventory.
 */
export function scanCraftableItems(bot: Bot, limit = 10): CraftCandidate[] {
  const mcData = minecraftData(bot.version);
  const tableNearby = bot.findBlock({
    matching: (b) => b.name === "crafting_table",
    maxDistance: 20,
  });
  const hasTableInInv = countInventoryItem(bot, "crafting_table") > 0;
  // Synthetic marker block lets `recipesFor` check 3x3 recipes when a table is carried or nearby.
  const canUseTable = Boolean(tableNearby || hasTableInInv);

  const results: CraftCandidate[] = [];
  for (const itemName of USEFUL_CRAFT_PRIORITY) {
    if (results.length >= limit) break;
    const def = mcData.itemsByName[itemName];
    if (!def) continue;

    const haveCount = countInventoryItem(bot, itemName);
    // Skip redundant single-use craft suggestions when we already carry plenty.
    if (itemName === "crafting_table" && (haveCount >= 1 || tableNearby)) continue;
    if (itemName === "furnace" && haveCount >= 1) continue;
    if (itemName === "shield" && haveCount >= 1) continue;
    if (itemName.endsWith("_planks") && haveCount >= 64) continue;
    if (itemName === "stick" && haveCount >= 24) continue;

    const twoByTwo = bot.recipesFor(def.id, null, 1, null);
    if (twoByTwo.length > 0) {
      results.push({ item: itemName, needsTable: false, haveCount });
      continue;
    }
    if (canUseTable) {
      const threeByThree = bot.recipesFor(
        def.id,
        null,
        1,
        tableNearby ?? ({ name: "crafting_table" } as unknown as NonNullable<ReturnType<Bot["blockAt"]>>),
      );
      if (threeByThree.length > 0) {
        results.push({ item: itemName, needsTable: true, haveCount });
      }
    }
  }
  return results;
}

export function scanSmeltableItems(bot: Bot, limit = 4): SmeltCandidate[] {
  const hasFurnace =
    countInventoryItem(bot, "furnace") > 0 ||
    Boolean(bot.findBlock({ matching: (b) => b.name === "furnace", maxDistance: 20 }));
  if (!hasFurnace) return [];

  const hasFuel = FUEL_CANDIDATES.some((f) => countInventoryItem(bot, f) > 0);
  if (!hasFuel) return [];

  const results: SmeltCandidate[] = [];
  for (const [input, output] of Object.entries(SMELT_OUTPUT_MAP)) {
    if (results.length >= limit) break;
    const haveInput = countInventoryItem(bot, input);
    if (haveInput > 0) {
      results.push({ input, output, haveInput });
    }
  }
  return results;
}

export async function placeBlockNear(
  bot: Bot,
  targetPos: Vec3,
  itemName: string,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const existing = bot.blockAt(targetPos);
  if (!existing) return false;
  if (!REPLACEABLE_BLOCKS.has(existing.name)) {
    return existing.name === itemName;
  }

  if (existing.name !== "air" && existing.name !== "cave_air" && existing.name !== "water") {
    await bot.dig(existing).catch(() => {});
  }

  let refBlock: ReturnType<Bot["blockAt"]> = null;
  let faceVec: Vec3 | null = null;
  for (const dir of CARDINAL_NEIGHBORS) {
    const neighbor = bot.blockAt(targetPos.plus(dir.offset));
    if (neighbor && !REPLACEABLE_BLOCKS.has(neighbor.name)) {
      refBlock = neighbor;
      faceVec = dir.face;
      break;
    }
  }
  if (!refBlock || !faceVec) return false;

  const pf = (
    bot as unknown as {
      pathfinder?: { goto: (g: unknown) => Promise<void>; setMovements: (m: unknown) => void };
    }
  ).pathfinder;

  const pos = bot.entity.position;
  const dist = pos.distanceTo(targetPos.offset(0.5, 0.5, 0.5));
  const overlapsSelf =
    Math.abs(pos.x - (targetPos.x + 0.5)) < 0.9 &&
    Math.abs(pos.z - (targetPos.z + 0.5)) < 0.9 &&
    pos.y >= targetPos.y - 1.8 &&
    pos.y <= targetPos.y + 1.0;

  if (pf) {
    pf.setMovements(buildNaturalMovements(bot, "normal"));
    if (overlapsSelf) {
      await raceTimeout(
        pf.goto(new goals.GoalNearXZ(targetPos.x + 2, targetPos.z + 2, 1)),
        2_500,
      ).catch(() => {});
    } else if (dist > 4.2) {
      await raceTimeout(
        pf.goto(new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 3)),
        3_200,
      ).catch(() => {});
    }
  }

  if (isCancelled()) return false;
  const item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item) return false;

  await bot.equip(item, "hand");
  try {
    await bot.placeBlock(refBlock, faceVec);
    return true;
  } catch {
    await sleep(120);
    const check = bot.blockAt(targetPos);
    return Boolean(check && !REPLACEABLE_BLOCKS.has(check.name));
  }
}

export async function craftItemOnce(
  bot: Bot,
  itemName: string,
  batches: number,
  isCancelled: () => boolean,
): Promise<{ crafted: number; total: number }> {
  const mcData = minecraftData(bot.version);
  const def = mcData.itemsByName[itemName];
  if (!def) {
    throw new Error(`Unknown item '${itemName}'`);
  }

  let tableBlock: ReturnType<Bot["blockAt"]> = null;
  let recipes = bot.recipesFor(def.id, null, 1, null);

  if (recipes.length === 0) {
    tableBlock = await ensureStationNearby(bot, "crafting_table", isCancelled);
    if (tableBlock) {
      recipes = bot.recipesFor(def.id, null, 1, tableBlock);
    }
  }
  if (recipes.length === 0) {
    throw new Error(`Recipe for '${itemName}' unavailable right now`);
  }

  const before = countInventoryItem(bot, itemName);
  let crafted = 0;
  for (let i = 0; i < batches; i++) {
    if (isCancelled()) break;
    const current = bot.recipesFor(def.id, null, 1, tableBlock);
    const recipe = current[0];
    if (!recipe) break;
    await bot.craft(recipe, 1, tableBlock ?? undefined);
    // PaperMC 1.21.4 container stateId settlement + cursor put-away prevents stack loss.
    await sleep(180);
    if (bot.inventory.selectedItem) {
      await bot
        .putSelectedItemRange(
          bot.inventory.inventoryStart,
          bot.inventory.inventoryEnd,
          bot.inventory,
          null,
        )
        .catch(() => {});
      await sleep(120);
    }
    crafted += 1;
  }

  const after = countInventoryItem(bot, itemName);
  if (crafted > 0 && after <= before) {
    throw new Error(`Craft '${itemName}' did not increase inventory (${before} -> ${after})`);
  }
  return { crafted, total: after };
}

export async function smeltItemBurst(
  bot: Bot,
  inputName: string,
  count: number,
  isCancelled: () => boolean,
): Promise<{ smelted: number; output: string }> {
  const mcData = minecraftData(bot.version);
  const inputDef = mcData.itemsByName[inputName];
  if (!inputDef) throw new Error(`Unknown smelt input '${inputName}'`);

  const fuelName = FUEL_CANDIDATES.find((f) => countInventoryItem(bot, f) > 0);
  if (!fuelName) throw new Error("No furnace fuel in inventory");
  const fuelDef = mcData.itemsByName[fuelName]!;

  const furnaceBlock = await ensureStationNearby(bot, "furnace", isCancelled);
  if (!furnaceBlock) throw new Error("No furnace available nearby or in inventory");

  const furnace = await bot.openFurnace(furnaceBlock);
  try {
    const batch = Math.min(count, countInventoryItem(bot, inputName), 4);
    await furnace.putFuel(fuelDef.id, null, Math.min(batch, 2));
    await furnace.putInput(inputDef.id, null, batch);

    let smelted = 0;
    const deadline = Date.now() + batch * 11_500 + 3_000;
    while (smelted < batch && Date.now() < deadline && !isCancelled()) {
      await sleep(1_200);
      const out = furnace.outputItem();
      if (out && out.count >= batch) {
        await furnace.takeOutput();
        smelted = out.count;
        break;
      }
    }
    if (smelted === 0 && furnace.outputItem()) {
      const out = furnace.outputItem()!;
      await furnace.takeOutput();
      smelted = out.count;
    }
    return { smelted, output: SMELT_OUTPUT_MAP[inputName] ?? "smelted_item" };
  } finally {
    furnace.close();
  }
}

async function ensureStationNearby(
  bot: Bot,
  stationName: "crafting_table" | "furnace",
  isCancelled: () => boolean,
): Promise<ReturnType<Bot["blockAt"]>> {
  let block = bot.findBlock({
    matching: (b) => b.name === stationName,
    maxDistance: 18,
  });
  const pf = (
    bot as unknown as {
      pathfinder?: { goto: (g: unknown) => Promise<void>; setMovements: (m: unknown) => void };
    }
  ).pathfinder;

  if (block) {
    if (pf && bot.entity.position.distanceTo(block.position) > 3.2) {
      pf.setMovements(buildNaturalMovements(bot, "normal"));
      await raceTimeout(
        pf.goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2)),
        8_000,
      ).catch(() => {});
    }
    return block;
  }

  if (countInventoryItem(bot, stationName) === 0 || isCancelled()) {
    return null;
  }

  const base = bot.entity.position.floored();
  const offsets = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(2, 0, 0),
    new Vec3(0, 0, 2),
  ];
  for (const off of offsets) {
    const pos = base.plus(off);
    const cur = bot.blockAt(pos);
    const below = bot.blockAt(pos.offset(0, -1, 0));
    if (
      cur &&
      REPLACEABLE_BLOCKS.has(cur.name) &&
      below &&
      !REPLACEABLE_BLOCKS.has(below.name)
    ) {
      const ok = await placeBlockNear(bot, pos, stationName, isCancelled);
      if (ok) {
        block = bot.blockAt(pos);
        if (block && block.name === stationName) return block;
      }
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
