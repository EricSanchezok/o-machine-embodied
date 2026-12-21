import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BodyHandshakeSchema } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { findReachableBlocks, isDigSafe } from "../src/action/skills/primitives/blocks.js";
import {
  buildDoorAwareMovements,
  clearWaypointCenter,
  routePositions,
} from "../src/action/skills/primitives/navigation.js";
import { resolveStandableTarget } from "../src/observation/read/terrain_graph.js";
import { performAuthMeHandshake } from "../src/connection/authme.js";
import { ProfileStore } from "../src/connection/profiles.js";
import { MinecraftBodyAdapter } from "../src/interface/adapter.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { canHarvestBlockDynamic, classifyInteractableBlock } from "../src/knowledge/blocks.js";
import { isHostileMob, isVehicleOrMount } from "../src/knowledge/entities.js";
import { findBestSafeFood, getSmeltOutput } from "../src/knowledge/items.js";
import { searchAllRecipes } from "../src/knowledge/recipes.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import {
  classifySystemMessage,
  extractAvailableCommands,
} from "../src/observation/decode/commands.js";
import { extractEntityDisplayName } from "../src/observation/decode/entities.js";
import { extractItemRichInfo } from "../src/observation/decode/items.js";
import {
  extractComponentPlainText,
  extractDisconnectReason,
} from "../src/observation/decode/text.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { readBreathing } from "../src/observation/read/self.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { computeEffectiveLightLevel } from "../src/observation/read/sensors.js";
import { DynamicRecipeRegistry } from "../src/observation/record/server_recipes.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import {
  computeAtmosphereState,
  computeLookAngles,
  computeOrbitPose,
  computeThirdPersonPose,
  dampCameraPose,
  expDampAlpha,
  updateFollowCameraState,
} from "../src/observation/view/viewer.js";
import { resolveRequestedStreams, VALID_VISION_STREAMS } from "../src/observation/view/vision.js";
import { dispatchMinecraftTool } from "../src/policy/brain/tools.js";
import { CerebellumExecutor } from "../src/policy/cerebellum/executor.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { extractRecentKeywords } from "../src/projection/salience.js";
import { SecretRedactor } from "../src/shared/redaction.js";

import { createFakeBot } from "./fixtures/world.js";

describe("@omachine/body-minecraft v0.5", () => {
  it("produces a 100% om-body/0-beta compliant handshake with domain tools (including query & act) and 3 vision streams", () => {
    const hs = buildHandshake("minecraft");
    expect(() => BodyHandshakeSchema.parse(hs)).not.toThrow();
    expect(hs.domain_tools).toHaveLength(12);
    expect(hs.domain_tools.map((t) => t.name)).toEqual([
      "join_server",
      "leave_server",
      "server_status",
      "command",
      "update_project",
      "chat",
      "query",
      "act",
      "pin_waypoint",
      "design_blueprint",
      "materials",
      "inspect_blueprint",
    ]);
    expect(hs.media_streams.map((m) => m.stream_id)).toEqual([
      "pov_first_person",
      "pov_overview",
      "pov_surround",
    ]);
    expect(hs.max_rate_hz).toBe(5);
    expect(hs.skills.some((s) => s.name === "minecraft-ops")).toBe(true);
    expect(hs.requires).toEqual([{ interface: "workspace@1.0", operations: ["exec"] }]);

    const directTools = hs.domain_tools.filter((t) => (t.surface ?? "direct") === "direct");
    const cliOnlyTools = hs.domain_tools.filter((t) => t.surface === "cli_only");
    expect(directTools.map((t) => t.name)).toEqual(["chat", "query", "act"]);
    expect(cliOnlyTools.map((t) => t.name)).toEqual([
      "join_server",
      "leave_server",
      "server_status",
      "command",
      "update_project",
      "pin_waypoint",
      "design_blueprint",
      "materials",
      "inspect_blueprint",
    ]);
    const allSchemaBytes = Buffer.byteLength(JSON.stringify(hs.domain_tools), "utf8");
    const directSchemaBytes = Buffer.byteLength(JSON.stringify(directTools), "utf8");
    expect(directSchemaBytes).toBeLessThan(allSchemaBytes * 0.55);
    const actTool = directTools.find((t) => t.name === "act");
    expect(actTool!.description.length).toBeLessThan(650);
  });

  it("drives foods, hostiles, vehicles, harvestability, 803+ recipes, smelting, and 1.21.4 item/entity metadata dynamically without whitelists", () => {
    const mcData = getMinecraftRegistry(null);
    const bot = createFakeBot({
      invItems: [
        { name: "iron_pickaxe", count: 1, type: mcData.itemsByName["iron_pickaxe"]!.id },
        { name: "rotten_flesh", count: 8, type: mcData.itemsByName["rotten_flesh"]!.id },
        { name: "pumpkin_pie", count: 2, type: mcData.itemsByName["pumpkin_pie"]!.id },
        { name: "cookie", count: 5, type: mcData.itemsByName["cookie"]!.id },
      ],
    });

    // Safe food selector ranks pumpkin_pie > cookie and skips rotten_flesh dynamically from 41 foods.
    expect(findBestSafeFood(bot)).toBe("pumpkin_pie");

    // Dynamic entity taxonomy covers 1.21.4 & all-dimension hostiles + vehicles cleanly.
    expect(isHostileMob(bot, "breeze")).toBe(true);
    expect(isHostileMob(bot, "warden")).toBe(true);
    expect(isHostileMob(bot, "blaze")).toBe(true);
    expect(isHostileMob(bot, "skeleton_horse")).toBe(false);
    expect(isHostileMob(bot, "cow")).toBe(false);
    expect(isVehicleOrMount(bot, "pale_oak_boat")).toBe(true);
    expect(isVehicleOrMount(bot, "minecart")).toBe(true);
    expect(isVehicleOrMount(bot, "chest_minecart")).toBe(false);
    expect(isVehicleOrMount(bot, "hopper_minecart")).toBe(false);
    expect(isVehicleOrMount(bot, "horse")).toBe(true);

    // Dynamic harvestability via minecraft-data harvestTools (iron pickaxe harvests diamond_ore, not obsidian).
    expect(canHarvestBlockDynamic(bot, "diamond_ore")).toBe(true);
    expect(canHarvestBlockDynamic(bot, "sand")).toBe(true);
    expect(canHarvestBlockDynamic(bot, "obsidian")).toBe(false);
    expect(canHarvestBlockDynamic(bot, "bedrock")).toBe(false);

    // Dynamic smelting includes acacia_log -> charcoal & glazed terracotta!
    expect(getSmeltOutput("acacia_log")).toBe("charcoal");
    expect(getSmeltOutput("cherry_log")).toBe("charcoal");
    expect(getSmeltOutput("red_terracotta")).toBe("red_glazed_terracotta");
    expect(getSmeltOutput("raw_copper")).toBe("copper_ingot");

    // Interactable classification handles real vanilla interactables while rejecting fake noise/plugin hardcodes.
    expect(classifyInteractableBlock("acacia_door")).toBe("door");
    expect(classifyInteractableBlock("barrel")).toBe("container");
    expect(classifyInteractableBlock("hopper")).toBe("container");
    expect(classifyInteractableBlock("red_bed")).toBe("bed");
    expect(classifyInteractableBlock("lever")).toBe("switch");
    expect(classifyInteractableBlock("farmland")).toBeNull();
    expect(classifyInteractableBlock("flower_pot")).toBeNull();
    expect(classifyInteractableBlock("tnt")).toBeNull();
    expect(classifyInteractableBlock("waystone")).toBeNull();

    // Full 803+ recipe catalog finds non-whitelisted items + merges server-pushed custom recipes!
    const serverRecipes = new DynamicRecipeRegistry();
    serverRecipes.ingestPacket(
      "declare_recipes",
      {
        recipes: [
          {
            name: "brewery:golden_rum",
            type: "crafting",
            result: { id: "minecraft:potion", count: 1 },
            ingredients: [{ id: "minecraft:sugar_cane" }, { id: "minecraft:gold_nugget" }],
          },
        ],
      },
      mcData,
    );
    const doorSearch = searchAllRecipes(bot, serverRecipes.list(), { query: "acacia_door" });
    expect(doorSearch.results.some((r) => r.item === "acacia_door")).toBe(true);
    const ladderSearch = searchAllRecipes(bot, serverRecipes.list(), { query: "ladder" });
    expect(ladderSearch.results.some((r) => r.item === "ladder")).toBe(true);
    const serverSearch = searchAllRecipes(bot, serverRecipes.list(), { query: "brewery" });
    expect(serverSearch.results.some((r) => r.source === "server" && r.item === "potion")).toBe(
      true,
    );

    // 1.21.4 item components: custom_name, lore, and custom/vanilla enchantments!
    const customItem = {
      name: "diamond_sword",
      count: 1,
      slot: 36,
      maxDurability: 1561,
      durabilityUsed: 156,
      componentMap: new Map<string, { type: string; data: unknown }>([
        ["custom_name", { type: "custom_name", data: '{"text":"§6Excalibur"}' }],
        ["lore", { type: "lore", data: ['{"text":"§7Forged in AuraSkills"}'] }],
        [
          "enchantments",
          {
            type: "enchantments",
            data: { levels: { "minecraft:sharpness": 5, "excellentenchants:vampire": 2 } },
          },
        ],
      ]),
    };
    const rich = extractItemRichInfo(customItem, mcData);
    expect(rich?.custom_name).toBe("Excalibur");
    expect(rich?.lore).toEqual(["Forged in AuraSkills"]);
    expect(rich?.enchants).toEqual([
      { name: "sharpness", level: 5 },
      { name: "excellentenchants:vampire", level: 2 },
    ]);
    expect(rich?.durability_pct).toBe(90);
    expect(rich).toMatchObject({ durability_max: 1561, durability_remaining: 1405 });
    expect(rich?.is_custom).toBe(true);

    // Entity custom display name / hologram extraction
    expect(
      extractEntityDisplayName({
        name: "zombie",
        metadata: [0, 300, '{"text":"§cLv.12 Zombie"}'],
      }),
    ).toBe("Lv.12 Zombie");
  });

  it("uses effective durability and keeps the last usable point distinct from a broken tool", () => {
    const gear = (used: number, max = 250) =>
      extractItemRichInfo(
        {
          name: "diamond_sword",
          count: 1,
          maxDurability: 1561,
          durabilityUsed: 0,
          components: [
            { type: "max_damage", data: max },
            { type: "damage", data: used },
          ],
        },
        getMinecraftRegistry(null),
      );
    expect(gear(249)).toMatchObject({
      durability_max: 250,
      durability_remaining: 1,
      durability_pct: 0.4,
    });
    expect(gear(1)).toMatchObject({ durability_remaining: 249, durability_pct: 99.6 });
    expect(gear(250)).toMatchObject({ durability_remaining: 0, durability_pct: 0 });
    expect(gear(0)).toMatchObject({ durability_remaining: 250, durability_pct: 100 });
    expect(gear(0, 0)).not.toHaveProperty("durability_max");
    expect(extractItemRichInfo({ name: "paper", count: 1 })).not.toHaveProperty(
      "durability_remaining",
    );
  });

  it("handles open & closed wooden doors cleanly in DoorAwareMovements with global canDig=false and fixes door waypoint height", () => {
    const bot = createFakeBot() as Bot & {
      __setBlock: (
        x: number,
        y: number,
        z: number,
        name: string,
        light?: number,
        metadata?: number,
        properties?: Record<string, unknown>,
        shapes?: number[][],
      ) => void;
    };
    bot.__setBlock(2, 64, 0, "acacia_door", 15, 0, { open: true, half: "lower" }, [
      [0, 0, 0, 0.1875, 1, 1],
    ]);
    bot.__setBlock(3, 64, 0, "acacia_door", 15, 0, { open: false, half: "lower" }, [
      [0, 0, 0.8125, 1, 1, 1],
    ]);
    bot.__setBlock(4, 64, 0, "iron_door", 15, 0, { open: false, half: "lower" }, [
      [0, 0, 0.8125, 1, 1, 1],
    ]);

    const intentional = buildDoorAwareMovements(bot, "normal", {
      allowOpenClosedDoors: true,
    }) as unknown as {
      canDig: boolean;
      canOpenDoors: boolean;
      getBlock: (
        p: Vec3,
        dx: number,
        dy: number,
        dz: number,
      ) => { safe: boolean; physical: boolean };
    };
    expect(intentional.canDig).toBe(false);
    expect(intentional.canOpenDoors).toBe(false);

    // Open wooden door -> walkable
    expect(intentional.getBlock(new Vec3(0, 64, 0), 2, 0, 0).safe).toBe(true);
    // Closed wooden door -> passable when intentional movement permits
    expect(intentional.getBlock(new Vec3(0, 64, 0), 3, 0, 0).safe).toBe(true);
    // Closed iron door -> NEVER assumed hand-openable
    expect(intentional.getBlock(new Vec3(0, 64, 0), 4, 0, 0).safe).toBe(false);

    // When allowOpenClosedDoors=false (e.g. reflex/flee): open door still walkable, closed door stays solid!
    const cautious = buildDoorAwareMovements(bot, "urgent", {
      allowOpenClosedDoors: false,
    }) as unknown as {
      getBlock: (p: Vec3, dx: number, dy: number, dz: number) => { safe: boolean };
    };
    expect(cautious.getBlock(new Vec3(0, 64, 0), 2, 0, 0).safe).toBe(true);
    expect(cautious.getBlock(new Vec3(0, 64, 0), 3, 0, 0).safe).toBe(false);

    // Door waypoint normalizer fixes postProcessPath's +1 Y lift and shifts away from the 0.1875 leaf.
    expect(clearWaypointCenter([[0, 0, 0, 0.1875, 1, 1]])).toEqual([0.58, 0.5]);
    const pts = routePositions(bot, [{ x: 2, y: 65, z: 0 }]);
    expect(pts[0]!.y).toBe(64);
    expect(pts[0]!.x).toBeCloseTo(2.58, 2);
  });

  it("handles AuthMe synchronous earlyMessages match without timer TDZ crash", async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeBot = {
      on: (ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn),
      off: (ev: string) => listeners.delete(ev),
      chat: () => {},
    } as unknown as Bot;

    const res = await performAuthMeHandshake(fakeBot, "TestPass123", new SecretRedactor(), 2_000, [
      "Welcome back! You are already logged in.",
    ]);
    expect(res.authenticated).toBe(true);
    expect(res.actionTaken).toBe("already_logged_in");
  });

  it("coordinates Brain act lock vs System-1 Jev without fighting while allowing System-0 reflex preemption", async () => {
    const arbiter = new BodyArbiter();
    const cerebellum = new CerebellumExecutor(arbiter);
    const bot = createFakeBot();
    let resolveBrain: (() => void) | null = null;
    let brainCancelledFlag = false;

    const brainPromise = arbiter.runBrainAction(bot, "place:cobblestone", async (isCancelled) => {
      await new Promise<void>((resolve) => {
        resolveBrain = resolve;
      });
      brainCancelledFlag = isCancelled();
      return "done";
    });

    expect(arbiter.isBrainActionActive()).toBe(true);

    // Concurrent Jev option must be cleanly deferred instead of killing Brain's active step.
    const status = cerebellum.executeOption(
      bot,
      { id: "hold_position", operation: { kind: "hold" }, urgent: false },
      {},
      1,
      {
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        matches: () => true,
        onActionFinished: () => {},
        onCue: () => {},
      },
    );
    expect(status).toBe("deferred");

    // System-0 reflex MUST still preempt immediately!
    let reflexRan = false;
    arbiter.startReflex(bot, "surface_air", () => {
      reflexRan = true;
      return () => {};
    });
    expect(reflexRan).toBe(true);
    resolveBrain?.();
    await expect(brainPromise).rejects.toThrow("interrupted");
    expect(brainCancelledFlag).toBe(true);
  });

  it("selects only advertised views, once each, in request order", () => {
    const advertised = buildHandshake().media_streams.map((stream) => stream.stream_id);
    expect(VALID_VISION_STREAMS).toEqual(advertised);
    const requested = [...advertised].reverse();
    expect(resolveRequestedStreams([...requested, "unknown", ...advertised])).toEqual(requested);
    expect(resolveRequestedStreams([])).toEqual(["pov_first_person"]);
    expect(resolveRequestedStreams(["pov_rgb"])).toEqual([]);
    expect(resolveRequestedStreams(["pov_overview", "pov_surround", "invalid_cam"])).toEqual([
      "pov_overview",
      "pov_surround",
    ]);
  });

  it("maps the Minecraft sky to time and weather", () => {
    const day = computeAtmosphereState(6_000, "clear");
    const sunset = computeAtmosphereState(12_400, "clear");
    const night = computeAtmosphereState(18_000, "clear");
    const storm = computeAtmosphereState(6_000, "thunder");
    expect(day.timePhase).toBe("day");
    expect(sunset.timePhase).toBe("sunset");
    expect(sunset.skyRgb[0]).toBeGreaterThan(sunset.skyRgb[2]);
    expect(night.timePhase).toBe("night");
    expect(night.skyRgb[0]).toBeLessThan(0.15);
    expect(storm.label).toContain("Thunderstorm");

    const look = computeLookAngles({ x: 0, y: 10, z: 10 }, { x: 0, y: 0, z: 0 });
    expect(Math.abs(look.yaw)).toBeLessThan(0.01);
    expect(look.pitch).toBeLessThan(-0.7);

    const orbit0 = computeOrbitPose({ x: 10, y: 70, z: 10 }, 0);
    const orbit5 = computeOrbitPose({ x: 10, y: 70, z: 10 }, 5);
    expect(orbit0.showSelf).toBe(true);
    expect(orbit5.eyePos.x).not.toBeCloseTo(orbit0.eyePos.x, 1);
    const damped = dampCameraPose(orbit0, orbit5, 0.25);
    expect(damped.eyePos.x).toBeGreaterThan(Math.min(orbit0.eyePos.x, orbit5.eyePos.x));
    expect(damped.eyePos.x).toBeLessThan(Math.max(orbit0.eyePos.x, orbit5.eyePos.x));
  });

  it("emits empty options[] in Lobby state so oms-ext-embodied skips Cerebellum safely", () => {
    const frame = projectPerceptionFrame({
      controlRevision: 0,
      snapshot: readWorldSnapshot({
        sequence: 1,
        bot: null,
        serverLabel: null,
        store: new ObservationStore(),
      }),
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    expect(frame.options).toEqual([]);
    expect((frame.state as Record<string, unknown>)["lobby"]).toBe(true);
  });

  it("redacts registered AuthMe passwords and persists local profiles with 0600 permissions", () => {
    const redactor = new SecretRedactor();
    redactor.register("SuperSecretPass99");
    expect(redactor.scrub("Executed /login SuperSecretPass99 ok")).toBe(
      "Executed /login [REDACTED] ok",
    );

    const dir = mkdtempSync(path.join(tmpdir(), "om-mc-test-"));
    try {
      const filePath = path.join(dir, "profiles.json");
      const store = new ProfileStore(filePath);
      store.save("home", {
        host: "127.0.0.1",
        port: 25565,
        username: "OMachineBot",
        auth: "offline",
        server_password: "SuperSecretPass99",
      });
      const mode = statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(store.get("home")?.host).toBe("127.0.0.1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds distinct instances, movement controls and recipe choices beyond the old menu cap", () => {
    const ericPos = new Vec3(4, 64, 0);
    const zombiePos = new Vec3(6, 64, 0);
    const mcData = getMinecraftRegistry(null);
    const fakeBot = createFakeBot({
      timeOfDay: 12_400,
      light: 5,
      invItems: [
        { name: "stone_pickaxe", count: 1, type: mcData.itemsByName["stone_pickaxe"]!.id },
        { name: "cooked_beef", count: 1, type: mcData.itemsByName["cooked_beef"]!.id },
        { name: "torch", count: 8, type: mcData.itemsByName["torch"]!.id },
        { name: "acacia_log", count: 11, type: mcData.itemsByName["acacia_log"]!.id },
        { name: "white_bed", count: 1, type: mcData.itemsByName["white_bed"]!.id },
        { name: "bow", count: 1, type: mcData.itemsByName["bow"]!.id },
        { name: "arrow", count: 12, type: mcData.itemsByName["arrow"]!.id },
      ],
      players: {
        Eric: {
          username: "Eric",
          entity: {
            id: 2,
            position: ericPos,
            yaw: Math.PI / 2,
            pitch: 0.05,
            heldItem: { name: "iron_sword" },
          },
        },
      },
      entities: {},
    }) as Bot & {
      __setBlock: (
        x: number,
        y: number,
        z: number,
        name: string,
        light?: number,
        metadata?: number,
        properties?: Record<string, unknown>,
      ) => void;
    };

    fakeBot.__setBlock(0, 64, 0, "air", 5);
    fakeBot.__setBlock(0, 64, -5, "birch_log", 5);
    fakeBot.__setBlock(-2, 64, 2, "wheat", 15, 7);
    fakeBot.__setBlock(-4, 63, 0, "water", 15);
    fakeBot.__setBlock(2, 64, 2, "poppy", 15);
    fakeBot.__setBlock(3, 64, 3, "chest", 15);
    fakeBot.__setBlock(2, 64, 0, "acacia_door", 15, 0, { open: false });

    const worldRecord = new WorldRecord();
    worldRecord.setLandmark("cave_base", new Vec3(30, 64, 30), "waypoint", "Iron cave");
    worldRecord.recordContainerContents(new Vec3(3, 64, 3), { cooked_beef: 12, iron_pickaxe: 1 });

    const blueprints = new BlueprintBuilder();
    blueprints.registerBlueprint(fakeBot, {
      name: "tower",
      shapes: [{ shape: "shell", from: [0, 1, 0], to: [4, 5, 4], block: "oak_planks" }],
      originX: 8,
      originY: 63,
      originZ: 8,
    });

    const store = new ObservationStore({ worldRecord });
    store.columns.set("0,0", { revision: 1, blockLight: 512n, skyLight: 512n, biomes: true });
    store.eventLog.push("<Eric> give me acacia_log please!", true);
    store.setActionBar("10/20 HP | 22/22 Mana", Date.now());
    fakeBot.__setBlock(4, 64, 3, "chest", 15);
    const frame = projectPerceptionFrame({
      assignment: { intent: "Explore", directive_revision: 1, params: {}, rules: [] },
      controlRevision: 0,
      snapshot: readWorldSnapshot({
        sequence: 7,
        bot: fakeBot,
        serverLabel: "127.0.0.1:25565",
        store,
      }),
      blueprintProgress: blueprints.evaluateProgress(fakeBot, store),
      activeExecution: null,
      redactor: new SecretRedactor(),
    });

    const optionIds = frame.options.map((o) => o.id);
    expect(new Set(optionIds).size).toBe(optionIds.length);
    expect(optionIds).not.toContain("warehouse:deposit_sorted");
    expect(optionIds).toContain("follow:Eric");
    expect(frame.projection?.decision_axes.find((axis) => axis.name === "gaze")?.choices).toHaveProperty(
      "with_Eric",
    );
    expect(optionIds).not.toContain("give:Eric:acacia_log");
    expect(optionIds).toContain("inspect:3,64,3");
    expect(optionIds).toContain("inspect:4,64,3");
    expect(optionIds).toContain("interact:acacia_door:2,64,0");
    expect(optionIds).toContain("mine:wheat:-2,64,2");
    expect(optionIds).not.toContain("take:3,64,3:iron_pickaxe");
    expect(optionIds).not.toContain("take:4,64,3:iron_pickaxe");
    expect(optionIds.some((id) => id.startsWith("craft:"))).toBe(true);
    expect(optionIds).not.toContain("dig_to_stone");
    // Ensure ALL legacy bloated macro IDs are gone!
    expect(optionIds).not.toContain("place_torch");
    expect(optionIds).not.toContain("place_station:bed");
    expect(optionIds).not.toContain("sleep:bed");
    expect(optionIds).not.toContain("set_spawn:bed");
    expect(optionIds).not.toContain("store_surplus_chest");

    // Under active close hostile pressure, menu focuses sharply on combat, evasion, doors & allies.
    (fakeBot.entities as Record<number, unknown>)[3] = {
      id: 3,
      name: "zombie",
      position: zombiePos,
    };
    const combatFrame = projectPerceptionFrame({
      assignment: { intent: "Explore", directive_revision: 2, params: {}, rules: [] },
      controlRevision: 0,
      snapshot: readWorldSnapshot({
        sequence: 8,
        bot: fakeBot,
        serverLabel: "127.0.0.1:25565",
        store,
      }),
      blueprintProgress: blueprints.evaluateProgress(fakeBot, store),
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    const combatIds = combatFrame.options.map((o) => o.id);
    expect(combatIds).toContain("melee:3");
    expect(combatIds).toContain("reposition");
    expect(combatIds).toContain("retreat");
    expect(combatIds).toContain("interact:acacia_door:2,64,0");
    expect(combatIds).toContain("follow:Eric");
    // ADR 0028: Unbiased S1 menu keeps everyday options alongside factual combat choices (no activeCombatFocus hide switch).
    expect(combatIds.some((id) => id.startsWith("explore:"))).toBe(true);
    expect(combatIds).toContain("mine:wheat:-2,64,2");

    const state = frame.state as Record<string, unknown>;
    // 2Hz Cerebellum frame omits oscillating action_bar (preserving steady-state coasting) while
    // keeping structural boss_bars/scoreboard; full action_bar lives in Brain observe & query(hud).
    expect(frame.summary_text).not.toContain("10/20 HP | 22/22 Mana");
    expect((state["hud"] as Record<string, unknown>)["action_bar"]).toBeUndefined();
    expect((state["hud"] as { boss_bars: unknown[] }).boss_bars).toEqual([]);
  });

  it("supports lossless query() across blocks, containers, inventory, commands, and HUD", async () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (
        x: number,
        y: number,
        z: number,
        name: string,
        light?: number,
        metadata?: number,
        properties?: Record<string, unknown>,
      ) => void;
    };
    fakeBot.__setBlock(2, 64, 0, "acacia_door", 15, 0, { open: false, facing: "north" });
    fakeBot.__setBlock(3, 64, 1, "chest", 15);
    const worldRecord = new WorldRecord();
    worldRecord.recordContainerContents(new Vec3(3, 64, 1), { cobblestone: 64, acacia_log: 16 });

    const queryStore = new ObservationStore({ worldRecord });
    queryStore.setAvailableCommands(["help", "sit", "tpa <player>", "tpahere <player>"], 4);
    queryStore.setActionBar("Mana 22/22", Date.now());
    const qCtx = {
      bot: fakeBot,
      store: queryStore,
    };

    const blocksRes = await executeWorldQuery({ kind: "blocks", interactable_only: true }, qCtx);
    const blocks = blocksRes.data["blocks"] as Array<{
      name: string;
      properties?: { open?: boolean };
    }>;
    expect(blocks.some((b) => b.name === "acacia_door" && b.properties?.open === false)).toBe(true);
    expect(blocks.some((b) => b.name === "chest")).toBe(true);

    const containersRes = await executeWorldQuery({ kind: "containers" }, qCtx);
    const containers = containersRes.data["containers"] as Array<{
      name: string;
      known_items: Record<string, number>;
    }>;
    expect(containers[0]?.known_items?.["cobblestone"]).toBe(64);

    const cmdRes = await executeWorldQuery({ kind: "commands", query: "tpa" }, qCtx);
    expect(cmdRes.data["commands"]).toEqual(["tpa <player>", "tpahere <player>"]);

    const hudRes = await executeWorldQuery({ kind: "hud" }, qCtx);
    expect(hudRes.data["action_bar"]).toBe("Mana 22/22");
  });

  it("refuses unsafe underground digging near lava or underneath falling sand/gravel", () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string) => void;
    };
    fakeBot.__setBlock(5, 62, 5, "stone");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(true);

    fakeBot.__setBlock(5, 63, 5, "gravel");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(false);

    fakeBot.__setBlock(5, 63, 5, "stone");
    fakeBot.__setBlock(6, 62, 5, "lava");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(false);
  });

  it("finds reachable log candidates with custom postFilter and decodes deeply nested 1.21.4 NBT chat components", () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void;
    };

    fakeBot.__setBlock(4, 64, 2, "oak_log");
    fakeBot.__setBlock(-6, 64, -6, "birch_log");

    // Regression: findReachableBlocks must handle Mineflayer's `b.position === null` pre-filter
    // and honor caller-supplied postFilter predicates cleanly!
    const unreachable = new UnreachableBlocks();
    const logCandidates = findReachableBlocks(
      fakeBot,
      unreachable,
      (b) => b.name === "oak_log" || b.name === "birch_log",
      24,
      6,
      (p) => p.x < 0,
    );
    expect(logCandidates).toHaveLength(1);
    expect(logCandidates[0]).toEqual(new Vec3(-6, 64, -6));

    // Regression: deeply nested 1.21.4 NBT compound chat components (depth > 8) decode cleanly
    // and blank decorative panes return "" instead of leaking raw JSON!
    const nestedNbt = {
      type: "compound",
      value: {
        extra: {
          type: "list",
          value: {
            type: "compound",
            value: [
              {
                italic: { type: "byte", value: 0 },
                extra: {
                  type: "list",
                  value: {
                    type: "compound",
                    value: [{ text: { type: "string", value: "☠ Emily ⌛ 00:45:30" } }],
                  },
                },
              },
            ],
          },
        },
      },
    };
    expect(extractComponentPlainText(nestedNbt)).toBe("☠ Emily ⌛ 00:45:30");
    expect(
      extractComponentPlainText({
        type: "compound",
        value: { text: { type: "string", value: "   " } },
      }),
    ).toBe("");

    const blueprints = new BlueprintBuilder();
    const bp = blueprints.registerBlueprint(fakeBot, {
      name: "facade",
      originX: 6,
      originY: 63,
      originZ: 0,
      shapes: [{ shape: "shell", from: [0, 0, 0], to: [42, 12, 35], block: "stone" }],
    });
    expect(bp.origin).toEqual(new Vec3(6, 63, 0));
    expect(bp.voxels).toHaveLength(43 * 13 * 36 - 41 * 11 * 34);
  });

  it("keeps a permitted ascent local on transport loss, but never through a hold", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    adapter.control.connect(adapter.buildHandshake());
    const arbiter = adapter.getArbiter();
    const bot = { entity: { position: new Vec3(0, 64, 0) } } as unknown as Bot;
    arbiter.startReflex(bot, "surface_air", () => () => {});
    adapter.control.disconnect();
    await adapter.onDisconnected("transport lost");
    expect(arbiter.isReflexActive()).toBe(true);
    adapter.control.setLocalInterlock(true);
    await adapter.onDisconnected("local hold");
    expect(arbiter.isReflexActive()).toBe(false);
  });

  it("scopes OptionHistory recent_outcomes to directive_revision + TTL and tracks unreachable blocks", () => {
    const history = new OptionHistory();
    const t0 = 1_000_000;
    history.recordOutcome("interact:white_bed:2,64,0", true, "Set respawn", 3, t0);
    history.recordOutcome("mine:stone", true, "Harvested", 4, t0 + 1_000);

    // Only rev 4 appears when filtering by rev 4, and expires cleanly after 35s TTL.
    expect(history.getRecentOutcomes(6, 4, 35_000, t0 + 5_000).map((o) => o.optionId)).toEqual([
      "mine:stone",
    ]);
    expect(history.getRecentOutcomes(6, 4, 35_000, t0 + 40_000)).toEqual([]);

    // Failure tabu & unreachable blocks
    history.recordOutcome("mine:diamond_ore", false, "unreachable", 4, t0);
    expect(history.isTabu("mine:diamond_ore", t0)).toBe(false);
    history.recordOutcome("mine:diamond_ore", false, "unreachable again", 4, t0 + 100);
    expect(history.isTabu("mine:diamond_ore", t0 + 200)).toBe(true);
    history.beginAssignment();
    expect(history.isTabu("mine:diamond_ore", t0 + 200)).toBe(false);

    const unreachable = new UnreachableBlocks();
    unreachable.mark(new Vec3(10, 64, 10), 10_000, t0);
    expect(unreachable.isUnreachable(new Vec3(10, 64, 10), t0 + 5_000)).toBe(true);
    expect(unreachable.isUnreachable(new Vec3(10, 64, 10), t0 + 12_000)).toBe(false);
  });

  it("coalesces incoming player chat bursts and prunes player chat cues when Brain replies via chat()", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    adapter.getRedactor().register("TopSecret123");
    const fakeBot = createFakeBot() as Bot & { chat: (m: string) => void };
    fakeBot.chat = () => {};
    (adapter.getSession() as unknown as { bot: Bot; serverLabel: string }).bot = fakeBot;
    (adapter.getSession() as unknown as { serverLabel: string }).serverLabel = "127.0.0.1:25565";

    const emittedEvents: Array<Record<string, unknown>> = [];
    (adapter as unknown as { activeSession: unknown }).activeSession = {
      emitEvent: async (ev: Record<string, unknown>) => {
        emittedEvents.push(ev);
      },
      emitPerception: async () => {},
    };

    adapter.handleIncomingPlayerChat("Eric", "Please login /login TopSecret123", "chat");
    adapter.handleIncomingPlayerChat("Eric", "跟着我走", "chat");
    adapter.handleIncomingPlayerChat("Eric", "有怪帮我打！", "chat");

    await new Promise((r) => setTimeout(r, 1_400));

    expect(emittedEvents).toHaveLength(1);
    const ev = emittedEvents[0]!;
    expect(ev.event_kind).toBe("dialogue");
    expect(JSON.stringify(ev.lines)).toContain("跟着我走");
    expect(JSON.stringify(ev)).not.toContain("TopSecret123");

    // Replying via chat() clears answered player chat cues so Cerebellum doesn't re-escalate.
    const fakeSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      typeof dispatchMinecraftTool
    >[2];
    const noCancel = { isCancelled: false } as Parameters<typeof dispatchMinecraftTool>[3];
    await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "reply1",
        tool_name: "chat",
        args: { message: "好的这就来！" },
      },
      adapter,
      fakeSession,
      noCancel,
    );
    const sense = await adapter.onSense({ request_id: "s1", include_media: false, stream_ids: [] });
    expect(sense.perception.cues.some((c) => c.text.includes("跟着我走"))).toBe(false);
  });

  it("extracts >100 deduplicated server commands without 80-cap truncation", () => {
    const nodes: Array<{
      flags: Record<string, number>;
      children: number[];
      extraNodeData?: { name: string };
    }> = [{ flags: { command_node_type: 0 }, children: [] }];
    for (let i = 0; i < 125; i++) {
      const idx = nodes.length;
      nodes[0]!.children.push(idx);
      nodes.push({
        flags: { command_node_type: 1, has_command: 1 },
        children: [],
        extraNodeData: { name: `cmd_${String(i).padStart(3, "0")}` },
      });
    }
    const res = extractAvailableCommands({ rootIndex: 0, nodes });
    expect(res.totalCount).toBe(125);
    expect(res.commands).toHaveLength(125);
    expect(res.commands[124]).toBe("cmd_124");
  });

  it("routes private whispers on an isolated whisper dialogue channel without leaking into eventLog or server notices", async () => {
    vi.useFakeTimers();
    const emitEvent = vi.fn();
    const reporter = new BodyReporter({
      getBot: () => null,
      getActiveSession: () => ({ emitEvent }),
      getActiveOptionId: () => null,
      log: vi.fn(),
    });
    const store = new ObservationStore();
    const chatIngest = new ChatIngest(store, new SecretRedactor(), {
      isAuthHandshakeInProgress: () => false,
      onPlayerMessage: (line) => reporter.queuePlayerChat(line),
      onSystemNotice: ({ kind, text }) => reporter.queueSystemNotice(kind, text),
    });
    try {
      const notice = "Eric has requested to teleport to you. Type /tpaccept to accept.";
      chatIngest.handleIncomingPlayerChat(null, "Eric", "等我一下", "whisper");
      chatIngest.handleIncomingSystemMessage(null, notice);
      await vi.advanceTimersByTimeAsync(3000);
      const events = emitEvent.mock.calls.map(([event]) => event);
      expect(store.eventLog.list().map((e) => e.text).join("\n")).not.toContain("等我一下");
      expect(events).toHaveLength(2);
      expect(events).toContainEqual(
        expect.objectContaining({
          event_kind: "dialogue",
          pending: false,
          lines: [
            expect.objectContaining({
              channel: "whisper",
              peer: "Eric",
              speaker: "Eric",
              text: "等我一下",
              relevant: true,
            }),
          ],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          code: "server_notice",
          summary: `Server system notice: ${notice}`,
        }),
      );

      const blocked = "In order to chat you must be authenticated!";
      chatIngest.handleIncomingSystemMessage(null, blocked);
      await vi.advanceTimersByTimeAsync(800);
      expect(emitEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: "server_notice",
          summary: `Server system notice: ${blocked}`,
        }),
      );

      await vi.advanceTimersByTimeAsync(7999);
      chatIngest.handleIncomingSystemMessage(null, blocked);
      await vi.advanceTimersByTimeAsync(800);
      expect(emitEvent).toHaveBeenCalledTimes(3);
      chatIngest.handleIncomingSystemMessage(null, blocked);
      await vi.advanceTimersByTimeAsync(800);
      expect(emitEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: "server_notice",
        }),
      );
    } finally {
      reporter.clearPendingTimers();
      vi.useRealTimers();
    }
  });

  it("classifies server system notices cleanly and extracts 1.21.4 NBT/JSON kick reasons", () => {
    expect(classifySystemMessage("<Eric> hello there", "Emily")).toBeNull();
    expect(classifySystemMessage("[Not Secure] <Eric> hi", "Emily")).toBeNull();
    expect(
      classifySystemMessage("§cIn order to chat you must be authenticated!", "Emily")?.kind,
    ).toBe("auth_or_blocked");
    expect(
      classifySystemMessage(
        "Eric has requested to teleport to you. Type /tpaccept to accept.",
        "Emily",
      )?.kind,
    ).toBe("action_request");
    expect(classifySystemMessage("Respawn point set", "Emily")?.kind).toBe("respawn_set");
    expect(extractDisconnectReason('{"text":"§4Kicked for inactivity"}')).toBe(
      "Kicked for inactivity",
    );
  });

  it("fixes 1.21.4 false dry-land low_oxygen, sunlit light=0, compass diversity, and unified daytime bed interact", () => {
    const dryGlitchBot = createFakeBot({
      timeOfDay: 6_000,
      players: {
        OMachineBot: { username: "OMachineBot" },
        FarFriend: { username: "FarFriend" },
      },
    }) as Bot & {
      oxygenLevel: number;
      __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void;
    };
    dryGlitchBot.oxygenLevel = 4;
    const origBlockAt = dryGlitchBot.blockAt;
    dryGlitchBot.blockAt = (p: Vec3) => {
      const b = origBlockAt(p);
      if (Math.floor(p.x) === 0 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
        return { ...b, light: 0, skyLight: 15 } as ReturnType<Bot["blockAt"]>;
      }
      return b;
    };
    dryGlitchBot.__setBlock(2, 64, 0, "white_bed", 0);

    expect(readBreathing(dryGlitchBot, new Vec3(0, 64, 0))).toMatchObject({
      oxygen: null,
      isSubmerged: false,
    });
    expect(
      computeEffectiveLightLevel({ light: 0, skyLight: 15 }, 6_000, "clear", "overworld"),
    ).toBe(15);
    expect(
      computeEffectiveLightLevel({ light: 0, skyLight: 15 }, 18_000, "clear", "overworld"),
    ).toBe(0);

    const worldRecord = new WorldRecord();
    const store = new ObservationStore({ worldRecord });
    const frame = projectPerceptionFrame({
      controlRevision: 0,
      snapshot: readWorldSnapshot({
        sequence: 10,
        bot: dryGlitchBot,
        serverLabel: "127.0.0.1:25565",
        store,
      }),
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    const optIds = frame.options.map((o) => o.id);
    expect(optIds).toContain("interact:white_bed:2,64,0");

    worldRecord.setLandmark("respawn", new Vec3(2, 64, 0), "shelter", "Confirmed respawn point");
    const afterRespawn = projectPerceptionFrame({
      controlRevision: 0,
      snapshot: readWorldSnapshot({
        sequence: 11,
        bot: dryGlitchBot,
        serverLabel: "127.0.0.1:25565",
        store,
      }),
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    expect(afterRespawn.options.map((o) => o.id)).not.toContain("interact:white_bed:2,64,0");

    // Keyword extraction strips English stop-words (`one`, `and`, `air`) and retains CJK tokens.
    const keywords = extractRecentKeywords(
      [
        {
          timestampMs: Date.now(),
          text: "Eric: bring one iron sword and 橡木木板 please",
          isPlayerChat: true,
        },
      ],
      Date.now(),
    );
    expect(keywords).toContain("iron");
    expect(keywords).toContain("sword");
    expect(keywords).toContain("橡木木板");
    expect(keywords).not.toContain("one");
    expect(keywords).not.toContain("and");
  });

  it("captures live action_bar into HUD without alert spam while alerting on auth blocks", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    const fakeBot = createFakeBot({ pos: new Vec3(-616, 153, -1645) });
    (adapter.getSession() as unknown as { bot: Bot }).bot = fakeBot;

    const emittedEvents: Array<Record<string, unknown>> = [];
    (adapter as unknown as { activeSession: unknown }).activeSession = {
      emitEvent: async (ev: Record<string, unknown>) => {
        emittedEvents.push(ev);
      },
      emitPerception: async () => {},
    };

    adapter.handleIncomingSystemMessage("§c10/20 ♥  §b22/22 Mana", "game_info");
    expect(adapter.getObservationStore().getLastActionBar()?.text).toBe("10/20 ♥ 22/22 Mana");

    adapter.handleIncomingSystemMessage("Respawn point set", "system");
    expect(adapter.getObservationStore().worldRecord.getLandmark("respawn")?.pos).toEqual(
      new Vec3(-616, 153, -1645),
    );
    adapter.handleIncomingSystemMessage("In order to chat you must be authenticated!", "system");

    await new Promise((r) => setTimeout(r, 950));
    expect(emittedEvents).toHaveLength(1);
    expect(String(emittedEvents[0]?.["code"])).toBe("server_notice");
  });

  it("decouples cinema follow-cam azimuth from rapid bot head-whip and computes chunk-safe travel relays", () => {
    const fakeBot = createFakeBot({ pos: new Vec3(0, 64, 0) }) as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string) => void;
    };
    fakeBot.__setBlock(0, 66, 2, "birch_leaves");
    expect(computeThirdPersonPose(fakeBot, "third_person", 0).rawBoomFraction).toBe(1.0);

    let follow = {
      azimuthYaw: -Math.PI / 2,
      anchorPos: { x: 0, y: 64, z: 0 },
      boomFraction: 1.0,
      pinnedYaw: false,
      distance: 4.8,
      height: 2.6,
    };
    follow = updateFollowCameraState(follow, { x: 1.5, y: 64, z: 1.0 }, 1.0, 0.05);
    expect(follow.azimuthYaw).toBeCloseTo(-Math.PI / 2, 6);

    const a1 = expDampAlpha(0.05, 0.2);
    const a2 = expDampAlpha(0.1, 0.2);
    expect(1 - (1 - a1) * (1 - a1)).toBeCloseTo(a2, 6);

    const unloadedBot = createFakeBot({ pos: new Vec3(64, 90, -446) });
    (unloadedBot as unknown as { blockAt: () => null }).blockAt = () => null;
    const resolved = resolveStandableTarget(
      unloadedBot,
      new Vec3(64, 90, -446),
      new Vec3(-616, 153, -1644),
      { maxFrontierBlocks: 56 },
    );
    expect(resolved.isFrontier).toBe(true);
    expect(resolved.targetLoaded).toBe(false);
    expect(resolved.pos.distanceTo(new Vec3(64, 90, -446))).toBeGreaterThan(20);
    expect(resolved.pos.distanceTo(new Vec3(64, 90, -446))).toBeLessThanOrEqual(57);
  });

  it("loads design_blueprint geometry from command.blobs without mutating args and rejects conflicts or extra keys", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    const fakeBot = createFakeBot({ pos: new Vec3(0, 64, 0) });
    (adapter.getSession() as unknown as { bot: Bot }).bot = fakeBot;
    const fakeSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      typeof dispatchMinecraftTool
    >[2];
    const noCancel = { isCancelled: false } as Parameters<typeof dispatchMinecraftTool>[3];

    const geometryJson = JSON.stringify({
      shapes: [{ shape: "box", from: [0, 0, 0], to: [1, 1, 1], block: "oak_planks" }],
    });
    const blobId = "blob_bp_01";
    const blobBytes = Buffer.from(geometryJson, "utf8");
    const args = { name: "hut", origin: { x: 4, y: 64, z: 4 }, blueprint_blob: blobId };
    const okResp = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-ok",
        tool_name: "design_blueprint",
        args,
        blobs: {
          [blobId]: {
            blob_id: blobId,
            mime: "application/json",
            size_bytes: blobBytes.length,
            data_base64: blobBytes.toString("base64"),
          },
        },
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    const ok = okResp.result;
    const textPart = (result: typeof ok): string =>
      (result.parts ?? [])
        .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
        .map((p) => p.text)
        .join("\n");

    expect(ok.is_error).toBe(false);
    expect(textPart(ok)).toContain("Saved hut, revision 1. 8 cells");
    const previewPart = (ok.parts ?? []).find((p) => p.kind === "media");
    expect(previewPart).toBeDefined();
    expect(previewPart && previewPart.kind === "media" ? previewPart.frame.data_base64 : "x").toBeUndefined();
    expect(okResp.attachments?.length).toBeGreaterThanOrEqual(1);
    expect(args.blueprint_blob).toBe(blobId);

    const { result: conflict } = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-conflict",
        tool_name: "design_blueprint",
        args: {
          name: "hut2",
          origin: { x: 4, y: 64, z: 4 },
          blueprint_blob: blobId,
          shapes: [{ shape: "box", from: [0, 0, 0], to: [0, 0, 0], block: "stone" }],
        },
        blobs: {
          [blobId]: {
            blob_id: blobId,
            mime: "application/json",
            size_bytes: blobBytes.length,
            data_base64: blobBytes.toString("base64"),
          },
        },
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(conflict.is_error).toBe(true);
    expect(textPart(conflict)).toContain("either one attachment or inline geometry");

    const badPayload = Buffer.from(JSON.stringify({ shapes: [], unexpected: true }), "utf8");
    const { result: extraKey } = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-extra",
        tool_name: "design_blueprint",
        args: { name: "hut3", origin: { x: 4, y: 64, z: 4 }, blueprint_blob: "blob_bad" },
        blobs: {
          blob_bad: {
            blob_id: "blob_bad",
            mime: "application/json",
            size_bytes: badPayload.length,
            data_base64: badPayload.toString("base64"),
          },
        },
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(extraKey.is_error).toBe(true);
    expect(textPart(extraKey)).toContain("only shapes, layers, voxels, mode, and material");
  });

  it("resets directive_revision on transport disconnect so fresh OMS restarts starting at rev 1 are accepted", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    await adapter.onProjectionContext({
      directive_revision: 11,
      intent: "Old session directive",
      rules: [],
      params: {},
    });
    await adapter.onDisconnected("ws closed: code=1005");
    await adapter.onProjectionContext({
      directive_revision: 1,
      intent: "Fresh restarted OMS directive",
      rules: [],
      params: { partner: "Eric" },
    });
    const active = (adapter as unknown as { assignment?: { directive_revision: number; intent: string } })
      .assignment;
    expect(active?.directive_revision).toBe(1);
    expect(active?.intent).toBe("Fresh restarted OMS directive");
  });
});
