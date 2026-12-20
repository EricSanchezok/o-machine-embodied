import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { executeAtomicAction } from "../src/action/space.js";
import { captureEntityTarget } from "../src/action/target.js";
import { shootHostileBurst } from "../src/action/skills/combat/ranged.js";
import { recoverCorpse } from "../src/action/skills/logistics/recovery.js";
import {
  isShieldBlockableProjectile,
  SHIELD_BLOCKABLE_PROJECTILE_NAMES,
} from "../src/knowledge/entities.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import {
  evaluateTacticalPositions,
  hostilesToTacticalThreats,
} from "../src/observation/read/tactical_terrain.js";
import {
  findIncomingProjectiles,
  findNearbyPlayers,
  findNearestHostiles,
  findUnblockableHazardPoints,
} from "../src/observation/read/threats.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView, projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { projectImminentImpactBraceInput } from "../src/projection/reflex.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

function createArenaBot(options: {
  startPos: Vec3;
  floorY?: number;
  overrides?: Map<string, string>;
  health?: number;
  food?: number;
  saturation?: number;
  armor?: Array<{ name: string; slot: number }>;
  offhand?: { name: string; count: number } | null;
  inventory?: Array<{ name: string; count: number; slot?: number }>;
  entities?: Record<string, unknown>;
  players?: Record<string, unknown>;
  effects?: Record<number, { id: number; amplifier: number; duration: number }>;
}): Bot {
  const floorY = options.floorY ?? 100;
  const overrides = options.overrides ?? new Map<string, string>();
  const EMPTY = new Set(["air", "cave_air", "void_air", "water", "lava", "torch", "fire"]);
  const mcData = getMinecraftRegistry(null);

  const bot = createFakeBot({
    invItems: (options.inventory ?? [{ name: "iron_sword", count: 1 }]).map((item, idx) => ({
      name: item.name,
      count: item.count,
      type: mcData.itemsByName[item.name]?.id ?? 700 + idx,
      slot: item.slot ?? 36 + idx,
    })),
  });
  bot.entity.position = options.startPos.clone();
  bot.health = options.health ?? 20;
  bot.food = options.food ?? 20;
  bot.foodSaturation = options.saturation ?? 5;
  const controlState: Record<string, boolean> = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  (bot as unknown as { controlState: Record<string, boolean> }).controlState = controlState;
  (bot as unknown as { setControlState: (s: string, v: boolean) => void }).setControlState = (
    state: string,
    value: boolean,
  ) => {
    controlState[state] = value;
  };
  if (typeof bot.activateItem !== "function") {
    (bot as unknown as { activateItem: () => void }).activateItem = () => {};
  }
  if (typeof bot.deactivateItem !== "function") {
    (bot as unknown as { deactivateItem: () => void }).deactivateItem = () => {};
  }
  if (typeof bot.attack !== "function") {
    (bot as unknown as { attack: () => void }).attack = () => {};
  }
  if (typeof bot.equip !== "function") {
    (bot as unknown as { equip: (item: unknown, dest?: string) => Promise<void> }).equip = async (
      item: unknown,
      dest?: string,
    ) => {
      if (!dest || dest === "hand") {
        (bot as unknown as { heldItem: unknown }).heldItem = item;
      }
    };
  }
  if (options.armor) {
    for (const piece of options.armor) {
      (bot.inventory.slots as Record<number, unknown>)[piece.slot] = {
        name: piece.name,
        count: 1,
        type: mcData.itemsByName[piece.name]?.id ?? 900 + piece.slot,
        slot: piece.slot,
      };
    }
  }
  if (options.offhand) {
    (bot.inventory.slots as Record<number, unknown>)[45] = {
      name: options.offhand.name,
      count: options.offhand.count,
      type: mcData.itemsByName[options.offhand.name]?.id ?? 999,
      slot: 45,
    };
  }
  if (options.entities) {
    (bot as unknown as { entities: Record<string, unknown> }).entities = {
      [String(bot.entity.id)]: bot.entity,
      ...options.entities,
    };
  }
  if (options.players) {
    (bot as unknown as { players: Record<string, unknown> }).players = {
      [bot.username]: { username: bot.username, entity: bot.entity },
      ...options.players,
    };
  }
  if (options.effects) {
    (bot.entity as unknown as { effects: Record<number, unknown> }).effects = options.effects;
  }

  const blockNameAt = (x: number, y: number, z: number): string => {
    const explicit = overrides.get(`${x},${y},${z}`);
    if (explicit !== undefined) return explicit;
    return y < floorY ? "stone" : "air";
  };

  (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (pos: Vec3) => {
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const name = blockNameAt(x, y, z);
    const isEmpty = EMPTY.has(name);
    let openSky = isEmpty;
    if (openSky) {
      for (let yy = y + 1; yy <= floorY + 18; yy++) {
        if (!EMPTY.has(blockNameAt(x, yy, z))) {
          openSky = false;
          break;
        }
      }
    }
    return {
      name,
      type: mcData.blocksByName[name]?.id ?? (isEmpty ? 0 : 1),
      boundingBox: isEmpty ? "empty" : "block",
      shapes: isEmpty ? [] : [[0, 0, 0, 1, 1, 1]],
      position: new Vec3(x, y, z),
      skyLight: openSky ? 15 : 0,
      light: openSky ? 15 : 4,
      getProperties: () => ({}),
    };
  };

  return bot;
}

describe("Orthogonal combat primitives, strict survival boundaries, and field bug closures (ADR 0032)", () => {
  it("1. enforces allowed:['follow','shoot'] without leaking melee/aid_heal/recover_corpse and never swaps shootHostileBurst to melee", async () => {
    const eric = { id: 50, username: "Eric", type: "player", position: new Vec3(2, 100, 0), isValid: true };
    const witch1 = {
      id: 101,
      name: "witch",
      type: "mob",
      position: new Vec3(10, 100, 0),
      velocity: new Vec3(0, 0, 0),
      height: 1.95,
      isValid: true,
    };
    const witch2 = {
      id: 102,
      name: "witch",
      type: "mob",
      position: new Vec3(11, 100, 2),
      velocity: new Vec3(0, 0, 0),
      height: 1.95,
      isValid: true,
    };
    const blockedWall = new Map<string, string>();
    for (let y = 100; y <= 104; y++) {
      for (let z = -3; z <= 3; z++) {
        blockedWall.set(`5,${y},${z}`, "stone_bricks");
      }
    }

    const botOpen = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      inventory: [
        { name: "bow", count: 1 },
        { name: "arrow", count: 20 },
        { name: "iron_sword", count: 1 },
        { name: "golden_apple", count: 2 },
      ],
      entities: { "50": eric, "101": witch1, "102": witch2 },
      players: { Eric: { username: "Eric", entity: eric } },
    });
    const store = new ObservationStore();
    store.lastDeath = {
      pos: new Vec3(0, 100, 2),
      dimension: "overworld",
      at: Date.now() - 10_000,
      inventory: { iron_chestplate: 1 },
      recovered: false,
    };
    store.combat.recordCompanionAttack({
      playerUsername: "Eric",
      attackerEntityId: 101,
      attackerName: "witch",
      atMs: Date.now(),
      playerPos: eric.position,
    });

    const snap = readWorldSnapshot({ sequence: 1, bot: botOpen, serverLabel: "smp", store });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snap, null);
    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Stay beside Eric and cover with bow only",
      rules: [],
      params: { partner: "Eric", allowed: ["follow", "shoot"] },
    });

    expect(menu.actions.has("follow:Eric")).toBe(true);
    expect(menu.actions.has("shoot:101")).toBe(true);
    expect(menu.actions.has("shoot:102")).toBe(true);
    expect(menu.actions.has("reposition")).toBe(true);
    expect(menu.actions.has("retreat")).toBe(true);
    // Strict allowed enforcement: ZERO melee, aid_heal, or recover_corpse leaks!
    expect(menu.actions.has("melee:101")).toBe(false);
    expect(menu.actions.has("melee:102")).toBe(false);
    expect(menu.actions.has("aid_heal:Eric")).toBe(false);
    expect(menu.actions.has("recover_corpse")).toBe(false);

    // Obstructed witch behind a wall: shootHostileBurst NEVER equips iron_sword or falls back to melee!
    const botBlocked = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      overrides: blockedWall,
      inventory: [
        { name: "bow", count: 1 },
        { name: "arrow", count: 20 },
        { name: "iron_sword", count: 1 },
      ],
      entities: { "101": witch1, "102": witch2 },
    });
    const equippedNames: string[] = [];
    const origEquip = botBlocked.equip.bind(botBlocked);
    botBlocked.equip = vi.fn(async (item, dest) => {
      if (item && typeof item === "object" && "name" in item) {
        equippedNames.push(String((item as { name: string }).name));
      }
      return origEquip(item, dest);
    });
    const attackSpy = vi.spyOn(botBlocked, "attack");

    const blockedShot = await shootHostileBurst(botBlocked, {
      target: captureEntityTarget(botBlocked, botBlocked.entities[101]!, store),
      mobName: "witch",
      store,
      isCancelled: () => false,
    });
    expect(blockedShot.ok).toBe(false);
    expect(equippedNames).not.toContain("iron_sword");
    expect(attackSpy).not.toHaveBeenCalled();
  });

  it("2. moves laterally to dodge incoming witch splash potions while drawing bow and completes the shot cleanly", async () => {
    const witch = {
      id: 201,
      name: "witch",
      type: "mob",
      position: new Vec3(11, 100, 0),
      velocity: new Vec3(0, 0, 0),
      height: 1.95,
      isValid: true,
    };
    const inboundPotion = {
      id: 202,
      name: "potion",
      type: "other",
      position: new Vec3(5, 101.2, 0),
      velocity: new Vec3(-0.7, 0.05, 0),
      isValid: true,
    };
    const bot = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      offhand: { name: "shield", count: 1 },
      inventory: [
        { name: "bow", count: 1 },
        { name: "arrow", count: 16 },
      ],
      entities: { "201": witch, "202": inboundPotion },
    });
    const controlHistory: Array<{ state: string; value: boolean }> = [];
    const origSetControl = bot.setControlState.bind(bot);
    bot.setControlState = vi.fn((state, value) => {
      controlHistory.push({ state, value });
      origSetControl(state, value);
    });
    let activated = 0;
    let deactivated = 0;
    bot.activateItem = vi.fn(() => {
      activated++;
    });
    bot.deactivateItem = vi.fn(() => {
      deactivated++;
    });
    const onArrowShot = vi.fn();

    const store = new ObservationStore();
    const result = await shootHostileBurst(bot, {
      target: captureEntityTarget(bot, bot.entities[201]!, store),
      mobName: "witch",
      store,
      isCancelled: () => false,
      callbacks: { onArrowShot },
    });

    expect(result.ok).toBe(true);
    expect(result.weapon).toBe("bow");
    expect(activated).toBe(1);
    expect(deactivated).toBe(1);
    expect(onArrowShot).toHaveBeenCalledTimes(1);
    // Actively moved (strafed/stepped back) while drawing instead of freezing or aborting to shield-brace a potion!
    const movedDuringDraw = controlHistory.some(
      (c) => (c.state === "left" || c.state === "right" || c.state === "back") && c.value === true,
    );
    expect(movedDuringDraw).toBe(true);
  });

  it("3. prevents recover_corpse from hijacking allowed:['travel','hold'] or unrelated distant destinations", () => {
    const bot = createArenaBot({
      startPos: new Vec3(-2400, 91, -2700),
      inventory: [{ name: "bread", count: 4 }],
    });
    const store = new ObservationStore();
    store.lastDeath = {
      pos: new Vec3(-2391, 91, -2710),
      dimension: "overworld",
      at: Date.now() - 20_000,
      inventory: { iron_chestplate: 1, iron_sword: 1, bow: 1 },
      recovered: false,
    };
    const snap = readWorldSnapshot({ sequence: 1, bot, serverLabel: "smp", store });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snap, null);

    // Case A: rev98/rev99 exact scenario — allowed: ["travel", "hold"] + distant base destination.
    const travelRestricted = buildDecisionMenu(view, {
      directive_revision: 99,
      intent: "Return to base storage",
      rules: [],
      params: {
        destination: { x: -2436, y: 76, z: -2537 },
        allowed: ["travel", "hold"],
        until: { distance: 12 },
      },
    });
    expect(travelRestricted.actions.has("recover_corpse")).toBe(false);

    // Case B: unrestricted allowed, but explicit destination is >16m away from lastDeath.pos.
    const unrelatedDest = buildDecisionMenu(view, {
      directive_revision: 100,
      intent: "Walk back to base",
      rules: [],
      params: { destination: { x: -2436, y: 76, z: -2537 } },
    });
    expect(unrelatedDest.actions.has("recover_corpse")).toBe(false);

    // Case C: explicit corpse recovery directive (destination near grave + recover_corpse allowed).
    const deliberateCorpseRun = buildDecisionMenu(view, {
      directive_revision: 101,
      intent: "Recover grave items",
      rules: [],
      params: {
        destination: { x: -2391, y: 91, z: -2710 },
        allowed: ["travel", "recover_corpse"],
      },
    });
    expect(deliberateCorpseRun.actions.has("recover_corpse")).toBe(true);
  });

  it("4. marks recoverCorpse recovered=true when grave is empty and inventory is satisfied/full despite residual mob drops", async () => {
    const deathPos = new Vec3(0, 100, 0);
    // Fill all 36 main slots (9..44) with recovered gear + filler so inventory is full,
    // while unrelated mob drops (spider_eye/string) lie 4m away.
    const fullInventory = Array.from({ length: 36 }, (_, idx) => ({
      name: idx === 0 ? "iron_sword" : idx === 1 ? "bread" : "cobblestone",
      count: 64,
      slot: 9 + idx,
    }));
    const bot = createArenaBot({
      startPos: deathPos,
      inventory: fullInventory,
      entities: {
        "301": {
          id: 301,
          name: "item",
          type: "object",
          position: new Vec3(3.5, 100, 0),
          metadata: [{ itemId: 1, itemCount: 1 }],
          isValid: true,
        },
      },
    });
    const store = new ObservationStore();
    store.lastDeath = {
      pos: deathPos,
      dimension: "overworld",
      at: Date.now() - 15_000,
      inventory: { iron_sword: 1, bread: 8 },
      recovered: false,
    };
    store.worldRecord.setLandmark("last_death", deathPos, "death");

    const res = await recoverCorpse(bot, {
      store,
      pos: deathPos,
      isCancelled: () => false,
    });

    expect(res.ok).toBe(true);
    expect((res.data as Record<string, unknown>)?.recovered).toBe(true);
    expect(store.lastDeath?.recovered).toBe(true);
  });

  it("5. excludes witch splash potions and magic AoE from S0 shield brace while keeping arrow/trident brace active", () => {
    expect(SHIELD_BLOCKABLE_PROJECTILE_NAMES.has("arrow")).toBe(true);
    expect(SHIELD_BLOCKABLE_PROJECTILE_NAMES.has("trident")).toBe(true);
    expect(isShieldBlockableProjectile("potion")).toBe(false);
    expect(isShieldBlockableProjectile("dragon_fireball")).toBe(false);
    expect(isShieldBlockableProjectile("wither_skull")).toBe(false);

    const store = new ObservationStore();
    const botWithPotion = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      offhand: { name: "shield", count: 1 },
      entities: {
        "401": {
          id: 401,
          name: "potion",
          type: "other",
          position: new Vec3(4.5, 101.2, 0),
          velocity: new Vec3(-0.9, 0.04, 0),
          isValid: true,
        },
        "402": {
          id: 402,
          name: "dragon_fireball",
          type: "other",
          position: new Vec3(5.0, 101.2, 0),
          velocity: new Vec3(-1.0, 0.0, 0),
          isValid: true,
        },
        "403": {
          id: 403,
          name: "area_effect_cloud",
          type: "other",
          position: new Vec3(2.0, 100, 0),
          isValid: true,
        },
      },
    });
    expect(projectImminentImpactBraceInput(botWithPotion, store).triggered).toBe(false);
    const hazardPoints = findUnblockableHazardPoints(botWithPotion, findIncomingProjectiles(botWithPotion, store));
    expect(hazardPoints.length).toBeGreaterThanOrEqual(2);

    const botWithArrow = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      offhand: { name: "shield", count: 1 },
      entities: {
        "404": {
          id: 404,
          name: "arrow",
          type: "other",
          position: new Vec3(5.5, 101.2, 0),
          velocity: new Vec3(-1.8, 0.04, 0),
          isValid: true,
        },
      },
    });
    const arrowBrace = projectImminentImpactBraceInput(botWithArrow, store);
    expect(arrowBrace.triggered).toBe(true);
    expect(arrowBrace.reason).toBe("incoming_projectile");
  });

  it("6. prefers outdoor open-sky exit cells over enclosed interior rooms when evaluating retreat", () => {
    const overrides = new Map<string, string>();
    // Enclosed room x=-4..4, z=-4..4 with solid roof at y=104 and walls on N/W/S,
    // plus open doorway on East wall at x=4, z=0 leading to open-sky courtyard x=5..16.
    for (let x = -4; x <= 4; x++) {
      for (let z = -4; z <= 4; z++) {
        overrides.set(`${x},104,${z}`, "oak_planks");
        if (x === -4 || z === -4 || z === 4 || (x === 4 && Math.abs(z) > 1)) {
          for (let y = 100; y <= 103; y++) {
            overrides.set(`${x},${y},${z}`, "stone_bricks");
          }
        }
      }
    }
    const witch = {
      id: 501,
      name: "witch",
      type: "mob",
      position: new Vec3(-2, 100, 0),
      height: 1.95,
      isValid: true,
    };
    const bot = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      overrides,
      entities: { "501": witch },
    });
    const hostiles = findNearestHostiles(bot, 18);
    const candidates = evaluateTacticalPositions(
      bot,
      bot.entity.position,
      hostilesToTacticalThreats(hostiles),
      {
        goalMode: "retreat",
        maxRadius: 14,
        desiredDistance: 16,
      },
    );

    expect(candidates.length).toBeGreaterThan(0);
    const best = candidates[0]!;
    // Best retreat position escapes outside the enclosed room (x >= 5) into open sky!
    expect(best.pos.x).toBeGreaterThanOrEqual(5);
    expect(best.overhead).toBe("open_sky");
  });

  it("7. clears sprint and waits for WAN non-hotbar slot swap before use, and offers honey_bottle when poisoned", async () => {
    const mcData = getMinecraftRegistry(null);
    const bot = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      health: 12,
      food: 10,
      saturation: 0,
      inventory: [
        { name: "iron_sword", count: 1, slot: 36 },
        { name: "bread", count: 5, slot: 13 }, // Non-hotbar slot 13!
        { name: "honey_bottle", count: 2, slot: 37 },
      ],
      effects: {
        19: { id: 19, amplifier: 0, duration: 240 }, // Poison
      },
    });
    const breadItem = bot.inventory.items().find((i) => i.name === "bread")!;
    const swordItem = bot.inventory.items().find((i) => i.name === "iron_sword")!;
    bot.heldItem = swordItem;
    bot.setControlState("sprint", true);
    let sprintCleared = false;
    const origSetControl = bot.setControlState.bind(bot);
    bot.setControlState = vi.fn((state, value) => {
      if (state === "sprint" && value === false) sprintCleared = true;
      origSetControl(state, value);
    });
    // Simulate 80ms WAN slot swap delay before bot.heldItem flips from iron_sword -> bread.
    bot.equip = vi.fn(async (item) => {
      if (item && typeof item === "object" && "name" in item && (item as { name: string }).name === "bread") {
        setTimeout(() => {
          bot.heldItem = breadItem;
        }, 80);
      }
    });
    let activatedHeldName: string | null = null;
    bot.activateItem = vi.fn(() => {
      activatedHeldName = bot.heldItem?.name ?? null;
      bot.food = 15;
      breadItem.count = 4;
    });
    // Ensure mcData lookup for poison effect works via standard snapshot projection.
    const snap = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "smp",
      store: new ObservationStore(),
    });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snap, null);
    view.activeEffects = [{ name: "poison", amplifier: 0, duration_s: 12 }];
    const menu = buildDecisionMenu(view);
    expect(menu.actions.has("consume:honey_bottle")).toBe(true);
    expect(menu.actions.get("consume:honey_bottle")?.urgent).toBe(true);
    expect(mcData).toBeDefined();

    const consumeRes = await executeAtomicAction(bot, { action: "consume", target: "bread" }, { isCancelled: () => false });
    expect(consumeRes.ok).toBe(true);
    expect(sprintCleared).toBe(true);
    expect(activatedHeldName).toBe("bread");
  });

  it("8. reports vertical dy, magic_splash, armor=none, and effects in perception/menu and ignores basement creepers for upstairs teammates", () => {
    const overrides = new Map<string, string>();
    // Solid floor at y=99 separating ground floor (y=100) from basement (y=95).
    for (let x = -8; x <= 8; x++) {
      for (let z = -8; z <= 8; z++) {
        overrides.set(`${x},99,${z}`, "stone_bricks");
        for (let y = 95; y <= 98; y++) overrides.set(`${x},${y},${z}`, "air");
        overrides.set(`${x},94,${z}`, "stone");
      }
    }
    const eric = { id: 601, username: "Eric", type: "player", position: new Vec3(2, 100, 0), isValid: true };
    const upstairsWitch = {
      id: 602,
      name: "witch",
      type: "mob",
      position: new Vec3(8, 106, 0),
      height: 1.95,
      isValid: true,
    };
    const basementCreeper = {
      id: 603,
      name: "creeper",
      type: "mob",
      position: new Vec3(2, 95, 0),
      height: 1.7,
      isValid: true,
    };
    const bot = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      overrides,
      inventory: [
        { name: "bow", count: 1 },
        { name: "arrow", count: 12 },
        { name: "iron_sword", count: 1 },
      ],
      entities: { "601": eric, "602": upstairsWitch, "603": basementCreeper },
      players: { Eric: { username: "Eric", entity: eric } },
      effects: {
        19: { id: 19, amplifier: 0, duration: 200 },
      },
    });
    const store = new ObservationStore();
    const hostiles = findNearestHostiles(bot, 18, store);
    const witchInfo = hostiles.find((h) => h.id === 602)!;
    expect(witchInfo.height_diff).toBe(6);
    expect(witchInfo.magic_splash).toBe(true);

    // Basement creeper (dy=-5 through solid stone floor) MUST NOT pollute Eric's nearby_threats!
    const players = findNearbyPlayers(bot, store, hostiles, 18);
    const ericSummary = players.find((p) => p.username === "Eric")!;
    expect(ericSummary.nearby_threats.some((t) => t.startsWith("creeper@"))).toBe(false);

    const snap = readWorldSnapshot({ sequence: 2, bot, serverLabel: "smp", store });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const frame = projectPerceptionFrame({
      snapshot: snap,
      controlRevision: 1,
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    const threats = (frame.state as Record<string, unknown>).threats as Array<Record<string, unknown>>;
    const projectedWitch = threats.find((t) => t.id === 602)!;
    expect(projectedWitch.dy).toBe(6);
    expect(projectedWitch.magic_splash).toBe(true);
    expect(frame.summary_text).toContain("+6m upstairs");
    expect(frame.summary_text).toContain("armor=none");

    const shootOpt = frame.options.find((o) => o.id === "shoot:602");
    expect(shootOpt).toBeDefined();
    expect(shootOpt!.label).toContain("+6m upstairs");
    expect(shootOpt!.label).toContain("magic potions bypass shield");
  });
});

describe("using a consumable under pressure", () => {
  function encounter() {
    const bot = createArenaBot({
      startPos: new Vec3(0.5, 100, 0.5),
      inventory: [{ name: "bread", count: 3, slot: 36 }],
      food: 12,
      health: 10,
      entities: {
        "28": {
          id: 28, name: "husk", type: "mob", uuid: "husk-28", isValid: true,
          position: new Vec3(2.5, 100, 0.5), velocity: new Vec3(0, 0, 0),
        },
      },
    });
    const item = bot.inventory.items()[0]!;
    bot.inventory.slots[36] = item;
    Object.assign(bot, { heldItem: item, equip: vi.fn(async () => {}) });
    const controls = vi.spyOn(bot, "setControlState");
    const submitted = vi.fn();
    const activate = vi.fn(() => { setTimeout(() => { item.count--; }, 100); });
    Object.assign(bot, { activateItem: activate });
    return { bot, item, activate, controls, submitted };
  }

  it.each([
    { action: "consume", target: "bread" },
    { action: "use", target: "bread" },
    { action: "use", slot: 36 },
    { action: "use" },
  ] as const)("keeps movement separate from $action with selector $target $slot", async operation => {
    const { bot, activate, controls, submitted } = encounter();
    const result = await executeAtomicAction(bot, operation, {
      isCancelled: () => false, onSubmitted: submitted, store: new ObservationStore(),
    });
    expect(controls.mock.calls.filter(([, value]) => value)).toEqual([]);
    expect(submitted).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    expect(result.ok).toBe(true);
  });

  it("shows the hand commitment and offers movement separately", () => {
    const { bot } = encounter();
    const snapshot = readWorldSnapshot({ bot, sequence: 1, store: new ObservationStore(), serverLabel: "test" });
    if (!snapshot.connected) throw Error("missing snapshot");
    const menu = buildDecisionMenu(buildProjectedWorldView(snapshot, null));
    expect(menu.options.find(o => o.id === "eat:bread")?.label).toMatch(/in place/i);
    expect(menu.actions.has("reposition")).toBe(true);
  });

  it("stops the optional step at the first adjacent cell during a delayed use", async () => {
    const { bot, activate, item, controls } = encounter();
    activate.mockImplementation(() => {
      setTimeout(() => { bot.entity.position.x -= 1; }, 60);
      setTimeout(() => { item.count--; }, 245);
    });
    const used = await executeAtomicAction(
      bot, { action: "consume", target: "bread", mode: "evade" }, { isCancelled: () => false },
    );
    const enabled = controls.mock.calls.filter(([, value]) => value);
    expect(enabled.length).toBeGreaterThan(0);
    expect(enabled.some(([key]) => key === "sprint")).toBe(false);
    expect(activate).toHaveBeenCalledOnce();
    expect(used.data).toMatchObject({ remaining: 2, moved_m: 1 });
    for (const [key] of enabled) {
      const last = controls.mock.calls.filter(([name]) => name === key).at(-1);
      expect(last).toEqual([key, false]);
    }
  });

  it("does not offer mobile eating without exposure or when movement is restricted", () => {
    const { bot } = encounter();
    const options = (allowed?: string[]) => {
      const snapshot = readWorldSnapshot({ bot, sequence: 1, store: new ObservationStore(), serverLabel: "test" });
      if (!snapshot.connected) throw Error("missing snapshot");
      const menu = buildDecisionMenu(buildProjectedWorldView(snapshot, null), {
        directive_revision: 7, created_at_ms: Date.now(), intent: "Wait", rules: [], params: { allowed },
      });
      return [...menu.actions.keys()].filter(id => id.startsWith("eat:"));
    };
    expect(options()).toEqual(["eat:bread", "eat:bread:evade"]);
    expect(options(["hold"])).toEqual(["eat:bread"]);
    delete bot.entities[28];
    expect(options()).toEqual(["eat:bread"]);
  });

  it("keeps an interrupted activation uncertain when only the food meter rises", async () => {
    const { bot, activate, submitted } = encounter();
    activate.mockImplementation(() => { bot.food = 20; });
    const result = await executeAtomicAction(
      bot, { action: "consume", target: "bread" }, { isCancelled: () => bot.food === 20, onSubmitted: submitted },
    );
    expect(submitted).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
  });

  it("cannot confirm a meal by moving it or losing a different stack", async () => {
    for (const shift of [true, false]) {
      const { bot, item, activate } = encounter();
      const other = { ...item, slot: 40 };
      Object.assign(bot.inventory, { items: () => [item, other] });
      let interrupted = false;
      activate.mockImplementation(() => {
        if (shift) {
          item.count--;
          other.count++;
        } else {
          other.count--;
        }
        interrupted = true;
      });
      const result = await executeAtomicAction(
        bot, { action: "consume", target: "bread" }, { isCancelled: () => interrupted },
      );
      expect(result.ok).toBe(false);
      expect(activate).toHaveBeenCalledOnce();
    }
  });

  it("never credits a replacement life for a pending meal", async () => {
    const { bot, item, activate } = encounter();
    activate.mockImplementation(() => {
      Object.assign(bot, { entity: { ...bot.entity }, food: 20 });
      item.count--;
    });
    const used = await executeAtomicAction(
      bot, { action: "consume", target: item.name }, { isCancelled: () => false },
    );
    expect(used.ok).toBe(false);
    expect(activate).toHaveBeenCalledOnce();
  });

  it.each(["use", "consume"] as const)("asks for a slot before %s by name across different variants", async action => {
    const { bot, item, activate, submitted } = encounter();
    Object.assign(item, { name: "potion", components: [{ type: "potion_contents", data: "harming" }] });
    const other = { ...item, slot: 37, components: [{ type: "potion_contents", data: "healing" }] };
    Object.assign(bot.inventory, { items: () => [item, other] });
    bot.inventory.slots[37] = other;
    const outcome = await executeAtomicAction(bot, { action, target: "potion" }, {
      isCancelled: () => false, onSubmitted: submitted,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.summary).toMatch(/slot/);
    expect(bot.equip).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
  });

  it("selects a known treatment among lookalikes and rejects a changed effect before equipping", async () => {
    const { bot, item, activate, submitted } = encounter();
    const potion = (potionId: string, slot: number, customEffects: unknown[] = []) => ({
      ...item, name: "potion", slot, count: 1,
      components: [{ type: "potion_contents", data: { potionId, customEffects } }],
    });
    const stacks = [
      potion("harming", 36), potion("unknown", 37), potion("healing", 38, [{}]), potion("strong_healing", 39),
    ];
    Object.assign(bot.inventory, { items: () => stacks });
    for (const stack of stacks) Object.assign(bot.inventory.slots, { [stack.slot]: stack });
    const snapshot = readWorldSnapshot({ bot, sequence: 1, store: new ObservationStore(), serverLabel: "test" });
    if (!snapshot.connected) throw Error("missing snapshot");
    const menu = buildDecisionMenu(buildProjectedWorldView(snapshot, null));
    expect(snapshot.remedies).toEqual([{ slot: 39, potion: "strong_healing" }]);
    const choice = menu.actions.get("consume:potion:strong_healing")?.operation;
    if (choice?.kind !== "act") throw Error("no remedy");
    expect(choice.params).toMatchObject({ slot: 39, properties: { potion: "strong_healing" } });
    Object.assign(stacks[3]!, potion("poison", 39));
    const result = await executeAtomicAction(bot, choice.params, {
      autonomous: true, isCancelled: () => false, onSubmitted: submitted,
    });
    expect(result.ok).toBe(false);
    expect(bot.equip).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
  });

  it("refuses a non-consumable before using or equipping it", async () => {
    const { bot, activate, item, submitted } = encounter();
    Object.assign(item, { name: "fire_charge" });
    const result = await executeAtomicAction(bot, { action: "consume", target: item.name }, {
      isCancelled: () => false, onSubmitted: submitted,
    });
    expect(result.ok).toBe(false);
    expect(bot.equip).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
  });

  it("checks the selected components after equip even when the item name is unchanged", async () => {
    const { bot, item, activate, submitted } = encounter();
    Object.assign(item, { name: "potion", components: [{ type: "potion_contents", data: "first" }] });
    bot.equip = vi.fn(async () => {
      Object.assign(bot, { heldItem: { ...item, components: [{ type: "potion_contents", data: "second" }] } });
    });
    const result = await executeAtomicAction(bot, { action: "use", slot: 36 }, {
      isCancelled: () => false, onSubmitted: submitted,
    });
    expect(result.ok).toBe(false);
    expect(submitted).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
});

describe("melee equipment and live swing authority", () => {
  function encounter(...items: Array<[string, number]>) {
    const target = {
      id: 27,
      name: "husk",
      type: "mob",
      isValid: true,
      uuid: "husk-27",
      position: new Vec3(2, 100, 0),
      velocity: new Vec3(0, 0, 0),
    };
    const bot = createArenaBot({
      startPos: new Vec3(0, 100, 0),
      inventory: items.map(([name]) => ({ name, count: 1 })),
      entities: { "27": target },
    });
    const registry = getMinecraftRegistry(bot);
    for (const [index, item] of bot.inventory.items().entries()) {
      const maxDurability = registry.itemsByName[item.name]!.maxDurability!;
      Object.assign(item, { maxDurability, durabilityUsed: maxDurability - items[index]![1] });
    }
    const store = new ObservationStore();
    const swing = vi.fn(() => {
      target.isValid = false;
    });
    bot.attack = swing;
    const strike = (held_item?: string) =>
      executeAtomicAction(
        bot,
        {
          action: "melee",
          entity_id: target.id,
          held_item,
        },
        { store, isCancelled: () => false },
      );
    const choices = (allowed = ["melee"]) => {
      const snap = readWorldSnapshot({ bot, serverLabel: "test", store, sequence: 1 });
      if (!snap.connected) throw Error("Missing world");
      return buildDecisionMenu(buildProjectedWorldView(snap, null), {
        directive_revision: 1,
        intent: "Protect yourself",
        params: { allowed },
        created_at_ms: Date.now(),
        rules: [],
      });
    };
    return { bot, swing, target, strike, choices, store };
  }

  it("reports the last point of durability and stops the burst when the hand changes", async () => {
    const { bot, strike, choices, swing, target, store } = encounter(
      ["iron_sword", 1],
      ["iron_pickaxe", 83],
    );
    expect(choices().options.find((o) => o.id === "melee:27")?.label).toContain("1 durability");
    expect(choices().actions.has("melee:27:iron_pickaxe")).toBe(true);
    swing.mockImplementation(() => {
      Object.assign(bot, { heldItem: null });
      if (swing.mock.calls.length > 1) target.isValid = false;
    });
    const action = await strike();
    expect(swing).toHaveBeenCalledTimes(1);
    expect(action.data).toMatchObject({ weapon_changed: true, swings: 1 });
    expect(action.summary).toContain("iron_sword");
    const interruption = store.combat.recentMeleeInterruption(Date.now());
    expect(interruption).toMatchObject({
      target_ref: store.entityRef(target.id, target.uuid),
      weapon: "iron_sword",
      held_item: null,
    });
    expect(store.combat.recentMeleeInterruption(Date.now() + 31_000)).toBeUndefined();
    store.combat.clearConnection();
    expect(store.combat.recentMeleeInterruption(Date.now())).toBeUndefined();
  });

  it("uses a serviceable weapon ahead of the final swing of a stronger one", async () => {
    const { bot, strike, choices } = encounter(["iron_sword", 1], ["stone_sword", 48]);
    expect(choices().options.find((o) => o.id === "melee:27")?.label).toContain("stone_sword");
    await strike();
    expect(bot.heldItem?.name).toBe("stone_sword");
  });

  it.each(["iron_pickaxe", "stone_shovel"])(
    "offers %s with a wear cost only under attack authority",
    async (name) => {
      const { choices, swing, strike } = encounter([name, 70]);
      const option = "melee:27:" + name;
      expect(choices(["shoot"]).actions.has(option)).toBe(false);
      expect(choices().actions.get(option)).toMatchObject({
        operation: { kind: "act", params: { action: "melee", held_item: name, entity_id: 27 } },
      });
      const options = choices().options;
      expect(options.find((o) => o.id === "melee:27")?.label).toContain("low damage");
      expect(options.find((o) => o.id === option)?.label).toMatch(/slower.*tool wear/);
      await strike(name);
      expect(swing).toHaveBeenCalledOnce();
    },
  );

  it("offers the same target-specific enchanted weapon that actually strikes", async () => {
    const { bot, target, strike, choices } = encounter(["iron_sword", 50], ["stone_sword", 60]);
    Object.assign(bot.inventory.items()[1]!, { enchants: [{ name: "smite", lvl: 5 }] });
    target.name = "spider";
    const label = () => choices().options.find((option) => option.id === "melee:27")?.label;
    expect(label()).toContain("iron_sword");
    target.name = "husk";
    expect(label()).toContain("stone_sword");
    await strike();
    expect(bot.heldItem?.name).toBe("stone_sword");
  });

  it("withdraws an aimed strike when the selected hand is replaced", async () => {
    const { bot, strike, swing } = encounter(["iron_sword", 25], ["iron_pickaxe", 60]);
    bot.look = vi.fn(async () => {
      Object.assign(bot, { heldItem: bot.inventory.items()[1] });
    });
    const outcome = await strike();
    expect(bot.look).toHaveBeenCalled();
    expect(swing).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      effect: "not_submitted",
      data: { weapon_changed: true, weapon: "iron_sword", held_item: "iron_pickaxe" },
    });
  });

  it("cannot submit a swing after cancellation during aim", async () => {
    const { bot, target, swing, store } = encounter(["iron_sword", 25]);
    let cancelled = false;
    bot.look = vi.fn(async () => {
      cancelled = true;
    });
    await executeAtomicAction(
      bot,
      { action: "melee", entity_id: target.id },
      {
        store,
        isCancelled: () => cancelled,
      },
    );
    expect(cancelled).toBe(true);
    expect(swing).not.toHaveBeenCalled();
  });

  it("checks the current stack after wear even if the hotbar slot and name match", async () => {
    const { bot, strike, swing } = encounter(["diamond_pickaxe", 15]);
    swing.mockImplementation(() => {
      const item = bot.heldItem!;
      Object.assign(item, { durabilityUsed: item.durabilityUsed + 2 });
    });
    const outcome = await strike("diamond_pickaxe");
    expect(swing).toHaveBeenCalledOnce();
    expect(outcome.data).toMatchObject({ weapon_changed: true, held_item: "diamond_pickaxe" });
  });

  it("does not spend a held tool through the unarmed action", async () => {
    const { bot, strike, swing } = encounter(["iron_pickaxe", 40]);
    bot.setQuickBarSlot = vi.fn(() => {
      Object.assign(bot, { heldItem: null });
    });
    await strike();
    expect(bot.heldItem).toBeNull();
    expect(swing).toHaveBeenCalledOnce();
  });

  it("refuses an unarmed swing with a full hotbar of damageable items without dropping any", async () => {
    const { bot, strike, swing } = encounter(["iron_pickaxe", 40]);
    bot.inventory.slots.fill(bot.heldItem, 36, 45);
    bot.unequip = vi.fn();
    expect(await strike()).toMatchObject({ effect: "not_submitted" });
    expect(swing).not.toHaveBeenCalled();
    expect(bot.unequip).not.toHaveBeenCalled();
  });

  it("refuses a fragile or missing choice without substituting the other tool", async () => {
    const { choices, strike, swing } = encounter(["diamond_pickaxe", 8], ["iron_shovel", 30]);
    expect(choices().actions.has("melee:27:diamond_pickaxe")).toBe(false);
    for (const name of ["diamond_pickaxe", "wooden_pickaxe"]) {
      expect(await strike(name)).toMatchObject({ ok: false, effect: "not_submitted" });
    }
    expect(swing).not.toHaveBeenCalled();
  });
});
