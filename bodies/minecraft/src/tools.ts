/**
 * System-2 domain tool implementations (`body.invoke_tool`) for `@omachine/body-minecraft`.
 *
 * Every tool honors cooperative `ToolCancelToken`, emits liveness `emitToolProgress` updates,
 * and scrubs all outputs through `SecretRedactor`.
 */

import {
  type BodyInvokeToolCommand,
  type BodySessionHandle,
  type BodyToolResult,
  jsonPart,
  textPart,
  type ToolCancelToken,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import type { AuthMode, ProfileStore, SecretRedactor, ServerProfile } from "./auth.js";
import {
  findNearbyDrops,
  findNearestHostiles,
  LOG_BLOCK_NAMES,
  STONE_AND_ORE_NAMES,
  summarizeInventory,
} from "./perception.js";

const { Movements, goals } = pathfinderPkg;

export interface JoinServerParams {
  host?: string;
  port?: number;
  username?: string;
  auth?: AuthMode;
  version?: string;
  server_password?: string;
  profile?: string;
  save_profile?: string;
}

export interface MinecraftToolHost {
  getBot(): Bot | null;
  getServerLabel(): string | null;
  getShelterPos(): Vec3 | null;
  setShelterPos(pos: Vec3 | null): void;
  getProfiles(): ProfileStore;
  getRedactor(): SecretRedactor;
  stopTactics(): void;
  joinServer(
    params: JoinServerParams,
    onProgress: (msg: string) => Promise<void>,
  ): Promise<Record<string, unknown>>;
  leaveServer(reason?: string): Promise<string>;
}

function okResult(callId: string, summary: string, data?: Record<string, unknown>): BodyToolResult {
  const parts = [textPart(summary)];
  if (data !== undefined) {
    parts.push(jsonPart(data));
  }
  return { call_id: callId, parts, is_error: false };
}

function errResult(callId: string, message: string): BodyToolResult {
  return { call_id: callId, parts: [textPart(message)], is_error: true };
}

function requireBot(host: MinecraftToolHost): Bot {
  const bot = host.getBot();
  if (!bot || !bot.entity) {
    throw new Error(
      "Minecraft Body is currently in Lobby (not connected to any server). Call join_server first.",
    );
  }
  return bot;
}

function getPathfinder(bot: Bot) {
  return (
    bot as unknown as {
      pathfinder: {
        goto: (goal: unknown) => Promise<void>;
        stop: () => void;
        setMovements: (m: unknown) => void;
      };
    }
  ).pathfinder;
}

function getToolPlugin(bot: Bot) {
  return (
    bot as unknown as {
      tool?: { equipForBlock: (block: unknown, opts?: unknown) => Promise<void> };
    }
  ).tool;
}

async function gotoWithCancel(
  bot: Bot,
  goal: unknown,
  cancel: ToolCancelToken,
  timeoutMs = 20_000,
): Promise<void> {
  if (cancel.isCancelled) {
    throw new Error(`cancelled: ${cancel.reason ?? "aborted"}`);
  }
  const pf = getPathfinder(bot);
  const moves = new Movements(bot);
  moves.canDig = true;
  moves.allowSprinting = true;
  moves.maxDropDown = 3;
  pf.setMovements(moves);

  const onAbort = () => {
    try {
      pf.stop();
    } catch {
      // ignore
    }
  };
  cancel.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, timeoutMs);
  try {
    await pf.goto(goal);
  } finally {
    clearTimeout(timer);
    cancel.signal.removeEventListener("abort", onAbort);
  }
  if (cancel.isCancelled) {
    throw new Error(`cancelled: ${cancel.reason ?? "aborted"}`);
  }
}

export async function dispatchMinecraftTool(
  cmd: BodyInvokeToolCommand,
  host: MinecraftToolHost,
  session: BodySessionHandle,
  cancel: ToolCancelToken,
): Promise<BodyToolResult> {
  const redactor = host.getRedactor();
  const args = cmd.args ?? {};
  const progress = async (msg: string) => {
    await session.emitToolProgress(cmd.call_id, redactor.scrub(msg));
  };

  // Suspend normal System-1 tactics while System-2 tool manipulates the avatar.
  if (cmd.tool_name !== "server_status" && cmd.tool_name !== "inspect_surroundings") {
    host.stopTactics();
  }

  try {
    switch (cmd.tool_name) {
      case "join_server": {
        const params: JoinServerParams = {
          host: typeof args["host"] === "string" ? args["host"] : undefined,
          port: typeof args["port"] === "number" ? args["port"] : undefined,
          username: typeof args["username"] === "string" ? args["username"] : undefined,
          auth:
            args["auth"] === "microsoft" || args["auth"] === "offline"
              ? args["auth"]
              : undefined,
          version: typeof args["version"] === "string" ? args["version"] : undefined,
          server_password:
            typeof args["server_password"] === "string" ? args["server_password"] : undefined,
          profile: typeof args["profile"] === "string" ? args["profile"] : undefined,
          save_profile:
            typeof args["save_profile"] === "string" ? args["save_profile"] : undefined,
        };
        if (params.server_password) {
          redactor.register(params.server_password);
        }
        const joined = await host.joinServer(params, progress);
        return okResult(
          cmd.call_id,
          redactor.scrub(`Connected to Minecraft server ${String(joined["server"] ?? "")}.`),
          joined,
        );
      }

      case "leave_server": {
        const reason = typeof args["reason"] === "string" ? args["reason"] : undefined;
        const msg = await host.leaveServer(reason);
        return okResult(cmd.call_id, msg, { connected: false, lobby: true });
      }

      case "server_status": {
        const bot = host.getBot();
        const savedProfiles = Object.keys(host.getProfiles().loadAll());
        if (!bot || !bot.entity) {
          return okResult(cmd.call_id, "Currently in Lobby (not connected to any server).", {
            connected: false,
            lobby: true,
            saved_profiles: savedProfiles,
          });
        }
        const pos = bot.entity.position;
        const inv = summarizeInventory(bot);
        const shelter = host.getShelterPos();
        const status = {
          connected: true,
          server: host.getServerLabel(),
          username: bot.username,
          version: bot.version,
          pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
          health: Math.round(bot.health ?? 20),
          food: Math.round(bot.food ?? 20),
          time_of_day: bot.time?.timeOfDay ?? 0,
          shelter_pos: shelter
            ? { x: Math.round(shelter.x), y: Math.round(shelter.y), z: Math.round(shelter.z) }
            : null,
          inventory: inv,
          saved_profiles: savedProfiles,
        };
        return okResult(
          cmd.call_id,
          `Connected to ${host.getServerLabel()} at (${status.pos.x}, ${status.pos.y}, ${status.pos.z}), hp=${status.health}/20, food=${status.food}/20.`,
          status,
        );
      }

      case "inspect_surroundings": {
        const bot = requireBot(host);
        const radius =
          typeof args["radius"] === "number" ? Math.min(48, Math.max(4, args["radius"])) : 24;
        const pos = bot.entity.position;
        const logs = bot.findBlocks({
          matching: (b) => LOG_BLOCK_NAMES.has(b.name),
          maxDistance: radius,
          count: 8,
        });
        const stone = bot.findBlocks({
          matching: (b) => STONE_AND_ORE_NAMES.has(b.name),
          maxDistance: radius,
          count: 8,
        });
        const tables = bot.findBlocks({
          matching: (b) => b.name === "crafting_table" || b.name === "furnace" || b.name === "chest",
          maxDistance: radius,
          count: 6,
        });
        const hostiles = findNearestHostiles(bot, radius);
        const players = Object.values(bot.players)
          .filter((p) => p.username !== bot.username && p.entity)
          .map((p) => ({
            username: p.username,
            distance: Number(p.entity!.position.distanceTo(pos).toFixed(1)),
          }));
        const report = {
          pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
          time_of_day: bot.time?.timeOfDay ?? 0,
          nearby_logs: logs.map((v) => ({
            name: bot.blockAt(v)?.name ?? "log",
            x: v.x,
            y: v.y,
            z: v.z,
          })),
          nearby_stone_ores: stone.map((v) => ({
            name: bot.blockAt(v)?.name ?? "stone",
            x: v.x,
            y: v.y,
            z: v.z,
          })),
          nearby_stations: tables.map((v) => ({
            name: bot.blockAt(v)?.name ?? "station",
            x: v.x,
            y: v.y,
            z: v.z,
          })),
          nearby_hostiles: hostiles.slice(0, 6).map((h) => ({
            name: h.name,
            distance: Number(h.distance.toFixed(1)),
          })),
          nearby_players: players,
          nearby_drops: findNearbyDrops(bot, radius),
          inventory: summarizeInventory(bot),
        };
        return okResult(
          cmd.call_id,
          `Scanned r=${radius}: ${logs.length} logs, ${stone.length} stone/ores, ${tables.length} stations, ${hostiles.length} hostiles.`,
          report,
        );
      }

      case "chat": {
        const bot = requireBot(host);
        const rawMsg = String(args["message"] ?? "").trim();
        if (!rawMsg) return errResult(cmd.call_id, "message must be non-empty");
        const safeMsg = redactor.scrub(rawMsg);
        bot.chat(safeMsg);
        return okResult(cmd.call_id, `Sent chat message: ${safeMsg}`);
      }

      case "goto": {
        const bot = requireBot(host);
        const x = Number(args["x"]);
        const z = Number(args["z"]);
        const y = typeof args["y"] === "number" ? args["y"] : undefined;
        const range = typeof args["range"] === "number" ? args["range"] : 1.5;
        await progress(`Navigating toward (${x}, ${y ?? "surface"}, ${z})...`);
        const goal =
          y !== undefined
            ? new goals.GoalNear(x, y, z, range)
            : new goals.GoalNearXZ(x, z, range);
        await gotoWithCancel(bot, goal, cancel, 25_000);
        const p = bot.entity.position;
        return okResult(
          cmd.call_id,
          `Arrived near (${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}).`,
          { pos: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) } },
        );
      }

      case "collect_resource": {
        const bot = requireBot(host);
        const requested = String(args["block_name"] ?? "").trim().toLowerCase();
        const count =
          typeof args["count"] === "number" ? Math.min(64, Math.max(1, args["count"])) : 4;
        const maxDist =
          typeof args["max_distance"] === "number"
            ? Math.min(64, Math.max(6, args["max_distance"]))
            : 36;

        const matcher = (name: string): boolean => {
          if (requested === "log" || requested === "wood" || requested === "tree") {
            return LOG_BLOCK_NAMES.has(name);
          }
          if (requested === "cobblestone" || requested === "stone") {
            return name === "stone" || name === "cobblestone" || name === "deepslate";
          }
          return name === requested;
        };

        let harvested = 0;
        const toolPlugin = getToolPlugin(bot);

        for (let attempt = 0; attempt < count + 4 && harvested < count; attempt++) {
          if (cancel.isCancelled) {
            return errResult(cmd.call_id, `collect_resource cancelled after ${harvested}/${count}`);
          }
          const block = bot.findBlock({
            matching: (b) => matcher(b.name),
            maxDistance: maxDist,
          });
          if (!block) {
            break;
          }
          await progress(
            `Harvesting ${block.name} (${harvested + 1}/${count}) at (${block.position.x},${block.position.y},${block.position.z})`,
          );
          try {
            await gotoWithCancel(
              bot,
              new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2),
              cancel,
              8_000,
            );
            const fresh = bot.blockAt(block.position);
            if (!fresh || !matcher(fresh.name)) continue;
            await toolPlugin?.equipForBlock(fresh).catch(() => {});
            await bot.dig(fresh);
            harvested += 1;
            // Step onto drop position to pick up item entity!
            await gotoWithCancel(
              bot,
              new goals.GoalNear(block.position.x, block.position.y, block.position.z, 0.7),
              cancel,
              3_500,
            ).catch(() => {});
            await sleep(200);
          } catch {
            // Try next candidate block if one is obstructed.
          }
        }

        const inv = summarizeInventory(bot);
        if (harvested === 0) {
          return errResult(
            cmd.call_id,
            `Could not find or harvest any '${requested}' within ${maxDist} blocks.`,
          );
        }
        return okResult(
          cmd.call_id,
          `Harvested ${harvested}/${count} '${requested}'. Current inventory updated.`,
          { requested, harvested, target: count, inventory: inv },
        );
      }

      case "craft_item": {
        const bot = requireBot(host);
        const itemName = String(args["item_name"] ?? "").trim();
        const count =
          typeof args["count"] === "number" ? Math.min(64, Math.max(1, args["count"])) : 1;
        const crafted = await craftItemSmart(bot, itemName, count, cancel, progress);
        return okResult(
          cmd.call_id,
          `Crafted ${crafted.craftedBatches} batch(es) of '${itemName}' (now hold ${crafted.totalInInventory}).`,
          { ...crafted, inventory: summarizeInventory(bot) },
        );
      }

      case "smelt_item": {
        const bot = requireBot(host);
        const inputItem = String(args["input_item"] ?? "").trim();
        const fuelItem = typeof args["fuel_item"] === "string" ? args["fuel_item"].trim() : undefined;
        const count =
          typeof args["count"] === "number" ? Math.min(32, Math.max(1, args["count"])) : 1;
        const res = await smeltItemSmart(bot, inputItem, fuelItem, count, cancel, progress);
        return okResult(cmd.call_id, res.summary, {
          ...res,
          inventory: summarizeInventory(bot),
        });
      }

      case "equip_item": {
        const bot = requireBot(host);
        const itemName = String(args["item_name"] ?? "").trim();
        const dest = (args["destination"] as "hand" | "off-hand" | "head" | "torso" | "legs" | "feet") ?? "hand";
        const item = bot.inventory.items().find((i) => i.name === itemName);
        if (!item) {
          return errResult(cmd.call_id, `Item '${itemName}' not found in inventory.`);
        }
        await bot.equip(item, dest);
        return okResult(cmd.call_id, `Equipped '${itemName}' to ${dest}.`, {
          item_name: itemName,
          destination: dest,
        });
      }

      case "manage_chest": {
        const bot = requireBot(host);
        const action = String(args["action"] ?? "list");
        const itemName = typeof args["item_name"] === "string" ? args["item_name"] : undefined;
        const count = typeof args["count"] === "number" ? args["count"] : 1;
        const chestBlock = bot.findBlock({
          matching: (b) => b.name === "chest" || b.name === "barrel",
          maxDistance: 20,
        });
        if (!chestBlock) {
          return errResult(cmd.call_id, "No chest or barrel found within 20 blocks.");
        }
        await gotoWithCancel(
          bot,
          new goals.GoalNear(chestBlock.position.x, chestBlock.position.y, chestBlock.position.z, 2),
          cancel,
          12_000,
        );
        const chest = await bot.openContainer(chestBlock);
        try {
          if (action === "list") {
            const items = chest.containerItems().map((i) => ({ name: i.name, count: i.count }));
            return okResult(cmd.call_id, `Chest contains ${items.length} item stack(s).`, { items });
          }
          if (!itemName) {
            return errResult(cmd.call_id, `item_name is required for chest action '${action}'.`);
          }
          const mcData = minecraftData(bot.version);
          const itemDef = mcData.itemsByName[itemName];
          if (!itemDef) {
            return errResult(cmd.call_id, `Unknown Minecraft item '${itemName}'.`);
          }
          if (action === "deposit") {
            await chest.deposit(itemDef.id, null, count);
            return okResult(cmd.call_id, `Deposited ${count}x ${itemName} into chest.`);
          }
          if (action === "withdraw") {
            await chest.withdraw(itemDef.id, null, count);
            return okResult(cmd.call_id, `Withdrew ${count}x ${itemName} from chest.`);
          }
          return errResult(cmd.call_id, `Unknown chest action '${action}'.`);
        } finally {
          chest.close();
        }
      }

      case "build_structure": {
        const bot = requireBot(host);
        const kind = String(args["kind"] ?? "starter_house");
        const preferredMaterial =
          typeof args["material"] === "string" ? args["material"].trim() : undefined;
        const originX = typeof args["origin_x"] === "number" ? Math.round(args["origin_x"]) : undefined;
        const originY = typeof args["origin_y"] === "number" ? Math.round(args["origin_y"]) : undefined;
        const originZ = typeof args["origin_z"] === "number" ? Math.round(args["origin_z"]) : undefined;

        const report = await buildStructureSurvival(
          bot,
          kind,
          preferredMaterial,
          originX,
          originY,
          originZ,
          host,
          cancel,
          progress,
        );
        return okResult(cmd.call_id, report.summary, report);
      }

      default:
        return errResult(cmd.call_id, `Unknown Minecraft domain tool '${cmd.tool_name}'.`);
    }
  } catch (err) {
    const msg = redactor.scrub(err instanceof Error ? err.message : String(err));
    return errResult(cmd.call_id, msg);
  }
}

async function ensureCraftingTableNearby(
  bot: Bot,
  cancel: ToolCancelToken,
  progress: (msg: string) => Promise<void>,
) {
  let table = bot.findBlock({
    matching: (b) => b.name === "crafting_table",
    maxDistance: 16,
  });
  if (table) {
    await gotoWithCancel(
      bot,
      new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2),
      cancel,
      10_000,
    );
    return table;
  }

  const tableItem = bot.inventory.items().find((i) => i.name === "crafting_table");
  if (!tableItem) {
    return null;
  }

  await progress("Placing crafting_table from inventory...");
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
    const targetPos = base.plus(off);
    const placed = await tryPlaceBlockAt(bot, targetPos, "crafting_table", cancel);
    if (placed) {
      table = bot.blockAt(targetPos);
      if (table && table.name === "crafting_table") {
        return table;
      }
    }
  }
  return null;
}

async function craftItemSmart(
  bot: Bot,
  itemName: string,
  count: number,
  cancel: ToolCancelToken,
  progress: (msg: string) => Promise<void>,
): Promise<{ item_name: string; craftedBatches: number; totalInInventory: number }> {
  const mcData = minecraftData(bot.version);
  const itemDef = mcData.itemsByName[itemName];
  if (!itemDef) {
    throw new Error(`Unknown Minecraft item '${itemName}' for version ${bot.version}`);
  }

  // First try 2x2 inventory recipes without requiring a crafting table.
  let recipes = bot.recipesFor(itemDef.id, null, 1, null);
  let tableBlock: ReturnType<Bot["blockAt"]> = null;

  if (recipes.length === 0) {
    tableBlock = await ensureCraftingTableNearby(bot, cancel, progress);
    if (tableBlock) {
      recipes = bot.recipesFor(itemDef.id, null, 1, tableBlock);
    }
  }

  if (recipes.length === 0) {
    const inv = summarizeInventory(bot);
    throw new Error(
      `No craftable recipe available right now for '${itemName}' (need ingredients or a crafting_table). Inventory: ${JSON.stringify(inv)}`,
    );
  }

  let craftedBatches = 0;
  for (let i = 0; i < count; i++) {
    if (cancel.isCancelled) break;
    const currentRecipes = bot.recipesFor(itemDef.id, null, 1, tableBlock);
    const recipe = currentRecipes[0];
    if (!recipe) break;
    await bot.craft(recipe, 1, tableBlock ?? undefined);
    // Allow PaperMC 1.21.4 container stateId & inventory updates to settle between
    // consecutive crafts so remaining cursor stacks are never desynced or dropped.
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
    craftedBatches += 1;
    if (craftedBatches % 4 === 0) {
      await progress(`Crafted ${craftedBatches}/${count} batch(es) of '${itemName}'...`);
    }
  }

  const totalInInventory = bot.inventory
    .items()
    .filter((i) => i.name === itemName)
    .reduce((acc, i) => acc + i.count, 0);

  return { item_name: itemName, craftedBatches, totalInInventory };
}

async function smeltItemSmart(
  bot: Bot,
  inputItem: string,
  fuelItem: string | undefined,
  count: number,
  cancel: ToolCancelToken,
  progress: (msg: string) => Promise<void>,
): Promise<{ summary: string; smelted: number }> {
  const mcData = minecraftData(bot.version);
  const inputDef = mcData.itemsByName[inputItem];
  if (!inputDef) throw new Error(`Unknown input item '${inputItem}'`);

  const fuelCandidates = fuelItem
    ? [fuelItem]
    : ["coal", "charcoal", "oak_planks", "birch_planks", "spruce_planks", "oak_log", "stick"];
  const chosenFuelName = fuelCandidates.find((f) =>
    bot.inventory.items().some((i) => i.name === f),
  );
  if (!chosenFuelName) {
    throw new Error(`No fuel available in inventory (checked ${fuelCandidates.join(", ")})`);
  }
  const fuelDef = mcData.itemsByName[chosenFuelName]!;

  let furnaceBlock = bot.findBlock({
    matching: (b) => b.name === "furnace",
    maxDistance: 16,
  });
  if (!furnaceBlock) {
    const hasFurnace = bot.inventory.items().some((i) => i.name === "furnace");
    if (!hasFurnace) {
      throw new Error("No furnace placed nearby or in inventory (craft a furnace first).");
    }
    const placePos = bot.entity.position.floored().offset(1, 0, 0);
    await tryPlaceBlockAt(bot, placePos, "furnace", cancel);
    furnaceBlock = bot.blockAt(placePos);
  }
  if (!furnaceBlock || furnaceBlock.name !== "furnace") {
    throw new Error("Failed to locate or place furnace.");
  }

  await gotoWithCancel(
    bot,
    new goals.GoalNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2),
    cancel,
    10_000,
  );

  const furnace = await bot.openFurnace(furnaceBlock);
  try {
    await furnace.putFuel(fuelDef.id, null, Math.min(count, 4));
    await furnace.putInput(inputDef.id, null, count);
    await progress(`Smelting ${count}x ${inputItem} using ${chosenFuelName}...`);
    let smelted = 0;
    const deadline = Date.now() + count * 12_000 + 5_000;
    while (smelted < count && Date.now() < deadline && !cancel.isCancelled) {
      await sleep(1_500);
      const out = furnace.outputItem();
      if (out && out.count >= count) {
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
    return {
      summary: `Smelted ${smelted}/${count} ${inputItem} in furnace.`,
      smelted,
    };
  } finally {
    furnace.close();
  }
}

const REPLACEABLE_BLOCKS = new Set([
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
  { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) }, // support underneath (preferred)
  { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
  { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
  { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
  { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
  { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
];

async function tryPlaceBlockAt(
  bot: Bot,
  targetPos: Vec3,
  itemName: string,
  cancel: ToolCancelToken,
): Promise<boolean> {
  if (cancel.isCancelled) return false;
  const existing = bot.blockAt(targetPos);
  if (!existing) return false;
  if (!REPLACEABLE_BLOCKS.has(existing.name)) {
    return existing.name === itemName;
  }

  // Clear tall grass / flowers occupying the target cell first.
  if (existing.name !== "air" && existing.name !== "cave_air" && existing.name !== "water") {
    await bot.dig(existing).catch(() => {});
  }

  // Find a solid adjacent reference block to place against.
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

  // Keep the bot within reach (<= 4.2m) and NOT overlapping the target block's bounding box!
  const pos = bot.entity.position;
  const dist = pos.distanceTo(targetPos.offset(0.5, 0.5, 0.5));
  const overlapsSelf =
    Math.abs(pos.x - (targetPos.x + 0.5)) < 0.9 &&
    Math.abs(pos.z - (targetPos.z + 0.5)) < 0.9 &&
    pos.y >= targetPos.y - 1.8 &&
    pos.y <= targetPos.y + 1.0;

  if (overlapsSelf) {
    const stepOut = new Vec3(targetPos.x + 2, targetPos.y, targetPos.z + 2);
    await gotoWithCancel(bot, new goals.GoalNearXZ(stepOut.x, stepOut.z, 1), cancel, 3_000).catch(
      () => {},
    );
  } else if (dist > 4.2) {
    await gotoWithCancel(
      bot,
      new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 3),
      cancel,
      3_500,
    ).catch(() => {});
  }

  const item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item) return false;

  await bot.equip(item, "hand");
  try {
    await bot.placeBlock(refBlock, faceVec);
    return true;
  } catch {
    // PaperMC sometimes triggers a minor blockUpdate timeout even when placement succeeded.
    await sleep(120);
    const check = bot.blockAt(targetPos);
    return Boolean(check && !REPLACEABLE_BLOCKS.has(check.name));
  }
}

const LOG_TO_PLANKS: Record<string, string> = {
  oak_log: "oak_planks",
  birch_log: "birch_planks",
  spruce_log: "spruce_planks",
  jungle_log: "jungle_planks",
  acacia_log: "acacia_planks",
  dark_oak_log: "dark_oak_planks",
  mangrove_log: "mangrove_planks",
  cherry_log: "cherry_planks",
};

function pickBuildingBlockName(bot: Bot, preferred?: string): string | null {
  const inv = bot.inventory.items();
  if (preferred && inv.some((i) => i.name === preferred)) {
    return preferred;
  }
  const priority = [
    "oak_planks",
    "birch_planks",
    "spruce_planks",
    "dark_oak_planks",
    "acacia_planks",
    "jungle_planks",
    "cobblestone",
    "stone_bricks",
    "dirt",
    "stone",
  ];
  for (const name of priority) {
    if (inv.some((i) => i.name === name)) {
      return name;
    }
  }
  return null;
}

async function autoConvertLogsToPlanks(
  bot: Bot,
  minPlanks: number,
  cancel: ToolCancelToken,
  progress: (msg: string) => Promise<void>,
): Promise<void> {
  const countPlanks = () =>
    bot.inventory
      .items()
      .filter((i) => i.name.endsWith("_planks") || i.name === "cobblestone")
      .reduce((acc, i) => acc + i.count, 0);

  if (countPlanks() >= minPlanks) return;

  for (const [logName, plankName] of Object.entries(LOG_TO_PLANKS)) {
    if (countPlanks() >= minPlanks || cancel.isCancelled) break;
    const logCount = bot.inventory
      .items()
      .filter((i) => i.name === logName)
      .reduce((acc, i) => acc + i.count, 0);
    if (logCount > 0) {
      const neededBatches = Math.min(logCount, Math.ceil((minPlanks - countPlanks()) / 4));
      await progress(`Converting ${neededBatches}x ${logName} into ${plankName}...`);
      await craftItemSmart(bot, plankName, neededBatches, cancel, progress).catch(() => {});
    }
  }
}

async function buildStructureSurvival(
  bot: Bot,
  kind: string,
  preferredMaterial: string | undefined,
  originX: number | undefined,
  originY: number | undefined,
  originZ: number | undefined,
  host: MinecraftToolHost,
  cancel: ToolCancelToken,
  progress: (msg: string) => Promise<void>,
): Promise<Record<string, unknown> & { summary: string }> {
  // Ensure we have planks converted from logs if inventory holds logs!
  await autoConvertLogsToPlanks(bot, kind === "starter_house" ? 64 : 24, cancel, progress);

  const initialMat = pickBuildingBlockName(bot, preferredMaterial);
  if (!initialMat) {
    throw new Error(
      "No building blocks (planks/cobblestone/dirt) in inventory. Gather wood or cobblestone first.",
    );
  }

  // Pick a clean footprint centered 3 blocks in front of the bot if origin not specified.
  const basePos = bot.entity.position.floored();
  const cx = originX ?? basePos.x + 3;
  const cz = originZ ?? basePos.z;
  let groundY = originY ?? basePos.y - 1;
  // Probe downward/upward slightly at (cx, cz) to find solid terrain surface.
  if (originY === undefined) {
    for (let dy = 2; dy >= -3; dy--) {
      const b = bot.blockAt(new Vec3(cx, basePos.y + dy, cz));
      const above = bot.blockAt(new Vec3(cx, basePos.y + dy + 1, cz));
      if (b && !REPLACEABLE_BLOCKS.has(b.name) && above && REPLACEABLE_BLOCKS.has(above.name)) {
        groundY = basePos.y + dy;
        break;
      }
    }
  }

  const plan: Vec3[] = [];

  if (kind === "crafting_station") {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        plan.push(new Vec3(cx + dx, groundY, cz + dz));
      }
    }
  } else if (kind === "watchtower") {
    for (let dy = 1; dy <= 5; dy++) {
      for (const [dx, dz] of [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ] as const) {
        plan.push(new Vec3(cx + dx, groundY + dy, cz + dz));
      }
    }
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        plan.push(new Vec3(cx + dx, groundY + 6, cz + dz));
      }
    }
  } else if (kind === "shelter_box") {
    // Compact 3x3 interior (5x5 outer) 3-block-tall emergency bunker
    for (let dy = 1; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const isEdge = Math.abs(dx) === 2 || Math.abs(dz) === 2;
          const isDoor = dx === 0 && dz === -2;
          if (isEdge && !isDoor) {
            plan.push(new Vec3(cx + dx, groundY + dy, cz + dz));
          }
        }
      }
    }
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        plan.push(new Vec3(cx + dx, groundY + 3, cz + dz));
      }
    }
  } else {
    // Flagship `starter_house`: 5x5 footprint, solid floor patching, 3-high walls with
    // front 1x2 doorway + 2 side windows, and full 5x5 roof!
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const floorBlock = bot.blockAt(new Vec3(cx + dx, groundY, cz + dz));
        if (floorBlock && REPLACEABLE_BLOCKS.has(floorBlock.name)) {
          plan.push(new Vec3(cx + dx, groundY, cz + dz));
        }
      }
    }
    for (let dy = 1; dy <= 3; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const isEdge = Math.abs(dx) === 2 || Math.abs(dz) === 2;
          if (!isEdge) continue;
          const isDoor = dx === 0 && dz === -2 && (dy === 1 || dy === 2);
          const isWindow = (Math.abs(dx) === 2 && dz === 0 && dy === 2) || (dx === 0 && dz === 2 && dy === 2);
          if (!isDoor && !isWindow) {
            plan.push(new Vec3(cx + dx, groundY + dy, cz + dz));
          }
        }
      }
    }
    // Roof (layer dy = 4)
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        plan.push(new Vec3(cx + dx, groundY + 4, cz + dz));
      }
    }
  }

  let placedCount = 0;
  let skippedExisting = 0;
  let failedCount = 0;
  const placedCoords: Array<{ x: number; y: number; z: number; block: string }> = [];

  await progress(`Building ${kind} centered at (${cx}, ${groundY + 1}, ${cz}) (${plan.length} planned blocks)...`);

  const buildDeadlineMs = Date.now() + 45_000;
  // Two passes allow roof/upper blocks to connect once adjacent supports exist.
  const remaining: Vec3[] = [];
  for (let i = 0; i < plan.length; i++) {
    if (cancel.isCancelled || Date.now() > buildDeadlineMs) break;
    const target = plan[i]!;
    const mat = pickBuildingBlockName(bot, preferredMaterial);
    if (!mat) break;

    const pre = bot.blockAt(target);
    if (pre && !REPLACEABLE_BLOCKS.has(pre.name)) {
      skippedExisting += 1;
      continue;
    }

    const ok = await tryPlaceBlockAt(bot, target, mat, cancel);
    if (ok) {
      placedCount += 1;
      placedCoords.push({ x: target.x, y: target.y, z: target.z, block: mat });
      if (placedCount % 6 === 0) {
        await progress(`Building ${kind}: placed ${placedCount}/${plan.length} blocks...`);
      }
    } else {
      remaining.push(target);
    }
  }

  for (const target of remaining) {
    if (cancel.isCancelled || Date.now() > buildDeadlineMs) break;
    const mat = pickBuildingBlockName(bot, preferredMaterial);
    if (!mat) break;
    const ok = await tryPlaceBlockAt(bot, target, mat, cancel);
    if (ok) {
      placedCount += 1;
      placedCoords.push({ x: target.x, y: target.y, z: target.z, block: mat });
    } else {
      failedCount += 1;
    }
  }

  // Place interior crafting_table, torch, and optional door if held in inventory!
  const extrasPlaced: string[] = [];
  if (kind === "starter_house" || kind === "shelter_box" || kind === "crafting_station") {
    if (bot.inventory.items().some((i) => i.name === "crafting_table")) {
      const ok = await tryPlaceBlockAt(
        bot,
        new Vec3(cx - 1, groundY + 1, cz + 1),
        "crafting_table",
        cancel,
      );
      if (ok) extrasPlaced.push("crafting_table");
    }
    if (bot.inventory.items().some((i) => i.name === "torch")) {
      const ok = await tryPlaceBlockAt(bot, new Vec3(cx + 1, groundY + 1, cz + 1), "torch", cancel);
      if (ok) extrasPlaced.push("torch");
    }
    const doorItem = bot.inventory.items().find((i) => i.name.endsWith("_door"));
    if (doorItem && kind === "starter_house") {
      const ok = await tryPlaceBlockAt(
        bot,
        new Vec3(cx, groundY + 1, cz - 2),
        doorItem.name,
        cancel,
      );
      if (ok) extrasPlaced.push(doorItem.name);
    }
  }

  const shelterCenter = new Vec3(cx, groundY + 1, cz);
  if (placedCount >= 10) {
    host.setShelterPos(shelterCenter);
  }

  return {
    summary: `Built ${kind} at (${cx}, ${groundY + 1}, ${cz}): placed ${placedCount} blocks (${skippedExisting} pre-existing, ${failedCount} unreachable)${extrasPlaced.length > 0 ? `, interior: ${extrasPlaced.join(", ")}` : ""}.`,
    kind,
    origin: { x: cx, y: groundY + 1, z: cz },
    blocks_placed: placedCount,
    blocks_planned: plan.length,
    blocks_failed: failedCount,
    extras_placed: extrasPlaced,
    shelter_pos: host.getShelterPos()
      ? {
          x: Math.round(host.getShelterPos()!.x),
          y: Math.round(host.getShelterPos()!.y),
          z: Math.round(host.getShelterPos()!.z),
        }
      : null,
    sample_blocks: placedCoords.slice(0, 8),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
