import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BodyEvent } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { flushLookForServerRaycast, normalizeAngle } from "../src/action/kinematics.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import {
  getEntityAimPoint,
  interactWithWorldTarget,
} from "../src/action/skills/logistics/interaction.js";
import { intersectRayBlockFace } from "../src/action/skills/primitives/block_face.js";
import { giveItemToPlayer } from "../src/action/skills/logistics/give.js";
import { dropInventoryItem } from "../src/action/skills/logistics/inventory_ops.js";
import { placeBlockAtPositionDetailed } from "../src/action/skills/primitives/blocks.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { selectPlacementFace } from "../src/knowledge/placement.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { classifySystemMessage } from "../src/observation/decode/commands.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { getEntityInteractionRange } from "../src/shared/mineflayer_ext.js";
import { SecretRedactor } from "../src/shared/redaction.js";

function makeTestBot(options: {
  pos?: Vec3;
  yaw?: number;
  pitch?: number;
  blockReach?: number;
  entityReach?: number;
  blockNameAt?: (x: number, y: number, z: number) => string;
  entities?: Record<number, Record<string, unknown>>;
  slots?: Array<Record<string, unknown> | null>;
  players?: Record<string, { username: string; entity?: Record<string, unknown> }>;
}) {
  const registry = getMinecraftRegistry(null);
  const client = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn> };
  const writtenPackets: Array<{ name: string; params: Record<string, unknown> }> = [];
  client.write = vi.fn((name: string, params: Record<string, unknown>) => {
    writtenPackets.push({ name, params });
  });

  const slots: Array<Record<string, unknown> | null> =
    options.slots ?? new Array(46).fill(null);
  const lookHistory: Array<{ yaw: number; pitch: number; force?: boolean; tick: number }> = [];
  let tickNum = 0;

  const emitter = new EventEmitter();
  const controlState: Record<string, boolean> = { sneak: false, jump: false };
  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry,
    _client: client,
    controlState,
    physics: { gravity: 0 },
    entity: {
      id: 1,
      position: (options.pos ?? new Vec3(0.5, 78, 0.5)).clone(),
      velocity: new Vec3(0, 0, 0),
      yaw: options.yaw ?? 0,
      pitch: options.pitch ?? 0,
      eyeHeight: 1.62,
      onGround: true,
      attributes: {
        ...(options.blockReach !== undefined
          ? { "player.block_interaction_range": { value: options.blockReach, modifiers: [] } }
          : {}),
        ...(options.entityReach !== undefined
          ? { "player.entity_interaction_range": { value: options.entityReach, modifiers: [] } }
          : {}),
      },
    },
    entities: { ...(options.entities ?? {}) },
    players: options.players ?? {},
    heldItem: slots[36] ?? null,
    currentWindow: null,
    inventory: {
      slots,
      selectedItem: null,
      items: () =>
        slots
          .slice(9, 46)
          .filter((s): s is Record<string, unknown> => Boolean(s && Number(s["count"] ?? 0) > 0)),
    },
    supportFeature: (feature: string) => feature === "blockPlaceHasInsideBlock",
    setControlState: vi.fn((control: string, state: boolean) => {
      controlState[control] = state;
    }),
    look: vi.fn(async (yaw: number, pitch: number, force?: boolean) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
      lookHistory.push({ yaw, pitch, force, tick: tickNum });
    }),
    lookAt: vi.fn(async () => {}),
    swingArm: vi.fn(),
    activateBlock: vi.fn(async () => {}),
    activateEntity: vi.fn(async () => {}),
    activateItem: vi.fn(),
    deactivateItem: vi.fn(),
    attack: vi.fn(),
    equip: vi.fn(async (item: Record<string, unknown>) => {
      bot.heldItem = item;
    }),
    clickWindow: vi.fn(async (slot: number, button: number, mode: number) => {
      if (mode === 4) {
        const it = slots[slot];
        if (!it) return;
        const count = Number(it["count"] ?? 0);
        if (button === 1 || count <= 1) {
          slots[slot] = null;
        } else {
          it["count"] = count - 1;
        }
      }
    }),
    placeBlock: vi.fn(async () => {
      throw new Error("bot.placeBlock must not be used when raw client.write is available");
    }),
    blockAt: vi.fn((pos: Vec3) => {
      const fx = Math.floor(pos.x);
      const fy = Math.floor(pos.y);
      const fz = Math.floor(pos.z);
      const name = options.blockNameAt ? options.blockNameAt(fx, fy, fz) : "air";
      const isAir = name === "air";
      return {
        name,
        position: new Vec3(fx, fy, fz),
        boundingBox: isAir ? "empty" : "block",
        shapes: isAir ? [] : [[0, 0, 0, 1, 1, 1]],
        stateId: isAir ? 0 : 42,
        getProperties: () => ({}),
      };
    }),
  }) as unknown as Bot;

  const tickTimer = setInterval(() => {
    tickNum++;
    emitter.emit("physicsTick");
  }, 10);

  return {
    bot,
    writtenPackets,
    lookHistory,
    cleanup: () => clearInterval(tickTimer),
  };
}

describe("Raycast flush, hanging entity placement/interaction, turn wakeup & slot-exact give/drop", () => {
  it("flushes Paper PlayerMoveEvent with 0.00deg prevYaw & toYaw across all quadrants and repeated identical targets", async () => {
    const ctx = makeTestBot({ pos: new Vec3(0.5, 100, 0.5), yaw: 0, pitch: 0 });
    const wrapDeg = (d: number) => {
      const m = ((d % 360) + 360) % 360;
      return m >= 180 ? m - 360 : m;
    };
    // Exact Paper 1.21.4 ServerGamePacketListenerImpl.handleMovePlayer state machine:
    // PlayerMoveEvent fires BEFORE absMoveTo(wrapDegrees(yRot)), so plugins calling
    // player.getTargetBlock() inside PlayerMoveEvent read prevYaw/prevPitch!
    let serverLastYaw = 0;
    let serverLastPitch = 0;
    let serverPlayerYaw = 0;
    let serverPlayerPitch = 0;
    const moveEvents: Array<{
      seenPlayerYaw: number;
      seenPlayerPitch: number;
      toYaw: number;
      toPitch: number;
    }> = [];
    const origWrite = ctx.bot._client.write.bind(ctx.bot._client);
    ctx.bot._client.write = vi.fn((name: string, params: Record<string, unknown>) => {
      origWrite(name, params);
      if (name === "look" || name === "position" || name === "position_look") {
        const hasRot = name === "look" || name === "position_look";
        const toYaw = hasRot ? Number(params["yaw"]) : serverPlayerYaw;
        const toPitch = hasRot ? Number(params["pitch"]) : serverPlayerPitch;
        const deltaAngle =
          Math.abs(serverLastYaw - toYaw) + Math.abs(serverLastPitch - toPitch);
        if (deltaAngle > 10) {
          serverLastYaw = toYaw;
          serverLastPitch = toPitch;
          moveEvents.push({
            seenPlayerYaw: serverPlayerYaw,
            seenPlayerPitch: serverPlayerPitch,
            toYaw,
            toPitch,
          });
        }
        if (hasRot) {
          serverPlayerYaw = Math.fround(wrapDeg(toYaw));
          serverPlayerPitch = Math.fround(toPitch);
        }
      }
    });

    try {
      // Test both negative wrappedYaw (E5-like north-east) and positive wrappedYaw (south-west),
      // plus repeating the exact same target back-to-back!
      const targets = [
        new Vec3(2.0, 93.5, -7.0), // wrappedYaw < 0 (-168° / 191°)
        new Vec3(2.0, 93.5, -7.0), // identical repeated target!
        new Vec3(-5.5, 91.5, 5.5), // wrappedYaw > 0 (+45°)
        new Vec3(-5.5, 91.5, 5.5), // identical repeated target!
      ];
      for (const target of targets) {
        moveEvents.length = 0;
        const res = await flushLookForServerRaycast(ctx.bot, target);
        const expectedYaw = Math.fround(wrapDeg(180 - (res.yaw * 180) / Math.PI));
        const expectedPitch = Math.fround(-(res.pitch * 180) / Math.PI);
        expect(moveEvents.length).toBeGreaterThanOrEqual(1);
        const lastEv = moveEvents[moveEvents.length - 1]!;
        expect(Math.abs(lastEv.seenPlayerYaw - expectedYaw)).toBeLessThan(1e-3);
        expect(Math.abs(lastEv.seenPlayerPitch - expectedPitch)).toBeLessThan(1e-3);
        expect(Math.abs(lastEv.toYaw - expectedYaw)).toBeLessThan(1e-3);
        expect(Math.abs(serverPlayerYaw - expectedYaw)).toBeLessThan(1e-3);
        expect(Math.abs(normalizeAngle(ctx.bot.entity.yaw - res.yaw))).toBeLessThan(1e-6);
      }
    } finally {
      ctx.cleanup();
    }
  });

  it("emits exact side-face Java 1.21.4 block_place on raycast_right instead of top-face activateBlock", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "item_frame", count: 2, slot: 36 };
    const ctx = makeTestBot({
      pos: new Vec3(-243.5, 78, 329.5),
      blockReach: 4.5,
      slots,
      blockNameAt: (x, y, z) => (x === -246 && y === 79 && z === 329 ? "oak_planks" : "air"),
    });
    // Simulate Paper spawning the hanging item_frame when exact east (+X, direction=5) face is clicked.
    const rawWrite = ctx.bot._client.write.bind(ctx.bot._client);
    ctx.bot._client.write = vi.fn((name: string, params: Record<string, unknown>) => {
      rawWrite(name, params);
      if (name === "block_place" && params["direction"] === 5) {
        (ctx.bot.entities as Record<number, unknown>)[777] = {
          id: 777,
          name: "item_frame",
          position: new Vec3(-244.97, 79.5, 329.5),
        };
      }
    });
    try {
      const hit = intersectRayBlockFace(
        new Vec3(-243.5, 79.62, 329.5),
        new Vec3(-1, -0.06, 0).normalize(),
        { position: new Vec3(-246, 79, 329), shapes: [[0, 0, 0, 1, 1, 1]] },
      );
      expect(hit.direction).toBe(5);
      expect(hit.faceName).toBe("east");
      expect(hit.cursor.x).toBeCloseTo(1, 3);

      const res = await interactWithWorldTarget(ctx.bot, {
        pos: { x: -246, y: 79, z: 329 },
        mode: "raycast_right",
        item: "item_frame",
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(res.ok).toBe(true);
      expect(ctx.bot.activateBlock).not.toHaveBeenCalled();
      const placePkt = ctx.writtenPackets.find((p) => p.name === "block_place");
      expect(placePkt).toBeDefined();
      expect(placePkt!.params["direction"]).toBe(5);
      expect(placePkt!.params["insideBlock"]).toBe(false);
      expect(placePkt!.params["worldBorderHit"]).toBe(false);
      expect(res.data?.["placed_entity_id"]).toBe(777);
    } finally {
      ctx.cleanup();
    }
  });

  it("aims hanging entities at geometric center, checks entity_interaction_range, and sends direct use_entity", async () => {
    const framePos = new Vec3(-244.97, 79.5, 329.5);
    expect(getEntityAimPoint({ name: "item_frame", position: framePos, height: 0.75 }).y).toBeCloseTo(
      79.5,
      5,
    );
    expect(getEntityAimPoint({ name: "villager", position: new Vec3(0, 78, 0), height: 1.95 }).y).toBeCloseTo(
      78.975,
      3,
    );

    // 1. Out-of-reach entity raycast fails clearly instead of clicking wall behind.
    const farCtx = makeTestBot({
      pos: new Vec3(-239.5, 78, 329.5),
      entityReach: 3.0,
      entities: {
        501: { id: 501, name: "item_frame", position: framePos.clone(), height: 0.75 },
      },
    });
    try {
      expect(getEntityInteractionRange(farCtx.bot)).toBe(3.0);
      const farRes = await interactWithWorldTarget(farCtx.bot, {
        entityId: 501,
        mode: "raycast_right",
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(farRes.ok).toBe(false);
      expect(farRes.summary).toContain("entity_interaction_range");
      expect(farCtx.writtenPackets).toHaveLength(0);
    } finally {
      farCtx.cleanup();
    }

    // 2. Within-reach raycast_right(entity_id) with slot equips exact map and sends use_entity(mouse=0).
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[43] = { name: "filled_map", count: 1, slot: 43, customName: '{"text":"emily_star"}' };
    const nearCtx = makeTestBot({
      pos: new Vec3(-243.5, 78, 329.5),
      entityReach: 3.0,
      slots,
      entities: {
        501: { id: 501, name: "item_frame", position: framePos.clone(), height: 0.75, metadata: [] },
      },
    });
    try {
      const nearRes = await interactWithWorldTarget(nearCtx.bot, {
        entityId: 501,
        mode: "raycast_right",
        slot: 43,
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(nearRes.ok).toBe(false);
      expect(nearRes.summary).toMatch(/transfer unconfirmed/);
      const map = slots[43];
      vi.mocked(nearCtx.bot._client.write).mockImplementation((name) => {
        if (name === "use_entity") {
          nearCtx.bot.entities[501]!.metadata[8] = map;
          (nearCtx.bot as any).heldItem = null;
          slots[43] = null;
        }
      });
      const confirmed = await interactWithWorldTarget(nearCtx.bot, {
        entityId: 501,
        mode: "raycast_right",
        slot: 43,
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(confirmed.ok).toBe(true);
      expect(confirmed.data?.displayed_item).toMatchObject({ name: "filled_map" });
      expect(nearCtx.bot.activateEntity).not.toHaveBeenCalled();
      const usePkt = nearCtx.writtenPackets.find((p) => p.name === "use_entity");
      expect(usePkt).toBeDefined();
      expect(usePkt!.params["target"]).toBe(501);
      expect(usePkt!.params["mouse"]).toBe(0);
    } finally {
      nearCtx.cleanup();
    }
  });

  it("places item_frame on walls (preferring wall over floor), enforces wall-only painting, and verifies spawned entity", async () => {
    // Placement face selection rules
    const bothWallAndFloor = (dx: number, dy: number, dz: number) =>
      (dx === -1 && dy === 0 && dz === 0) || (dx === 0 && dy === -1 && dz === 0);
    expect(selectPlacementFace("item_frame", {}, bothWallAndFloor)).toEqual({
      offset: [-1, 0, 0],
      face: [1, 0, 0],
    });
    expect(selectPlacementFace("item_frame", { facing: "up" }, bothWallAndFloor)).toEqual({
      offset: [0, -1, 0],
      face: [0, 1, 0],
    });
    // Painting rejects floor-only sites
    const floorOnly = (dx: number, dy: number, dz: number) => dx === 0 && dy === -1 && dz === 0;
    expect(selectPlacementFace("painting", {}, floorOnly)).toBeNull();
    expect(selectPlacementFace("painting", {}, bothWallAndFloor)).toEqual({
      offset: [-1, 0, 0],
      face: [1, 0, 0],
    });

    // Live placement flow for item_frame on wall block (-246, 79, 329) from air cell (-245, 79, 329)
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "item_frame", count: 3, slot: 36 };
    const ctx = makeTestBot({
      pos: new Vec3(-243.5, 78, 329.5),
      slots,
      blockNameAt: (x, y, z) => {
        if (x === -246 && y === 79 && z === 329) return "oak_planks";
        if (y <= 78) return "stone";
        return "air";
      },
    });
    const rawWrite = ctx.bot._client.write.bind(ctx.bot._client);
    ctx.bot._client.write = vi.fn((name: string, params: Record<string, unknown>) => {
      rawWrite(name, params);
      if (name === "block_place") {
        (ctx.bot.entities as Record<number, unknown>)[888] = {
          id: 888,
          name: "item_frame",
          position: new Vec3(-244.97, 79.5, 329.5),
        };
        slots[36]!["count"] = 2;
      }
    });
    try {
      const placed = await placeBlockAtPositionDetailed(
        ctx.bot,
        new Vec3(-245, 79, 329),
        "item_frame",
        () => false,
      );
      expect(placed.ok).toBe(true);
      if (placed.ok) {
        expect(placed.entity?.id).toBe(888);
        expect(placed.entity?.facing).toBe("east");
        expect(placed.entity?.wall_pos).toEqual({ x: -246, y: 79, z: 329 });
      }
      const pkt = ctx.writtenPackets.find((p) => p.name === "block_place");
      expect(pkt?.params["location"]).toEqual({ x: -246, y: 79, z: 329 });
      expect(pkt?.params["direction"]).toBe(5);
    } finally {
      ctx.cleanup();
    }
  });

  it("wakes up on bot turn & match lifecycle paired with opponent move, ignores opponent turns, and sets cooldown_secs=1", async () => {
    expect(classifySystemMessage("➤ It's Emily Turn.", "Emily")?.kind).toBe("turn_or_match_event");
    expect(classifySystemMessage("➤ It's Eric Turn.", "Emily")?.kind).toBe("generic_system");
    expect(classifySystemMessage("➤ Eric moved Rook to [D,1].", "Emily")?.kind).toBe(
      "generic_system",
    );
    expect(classifySystemMessage("Checkmate! Eric won the game!", "Emily")?.kind).toBe(
      "turn_or_match_event",
    );
    expect(classifySystemMessage("轮到你落子了", "Emily")?.kind).toBe("turn_or_match_event");

    const store = new ObservationStore();
    const emitted: BodyEvent[] = [];
    const reporter = new BodyReporter({
      getBot: () => null,
      getActiveSession: () => ({
        emitEvent: async (ev) => {
          emitted.push(ev);
        },
      }),
      getActiveOptionId: () => null,
      log: () => {},
    });
    const chat = new ChatIngest(store, new SecretRedactor(), {
      onSystemNotice: ({ kind, text }) => reporter.queueSystemNotice(kind, text),
    });
    const ctx = makeTestBot({});
    const detach = chat.attach(ctx.bot);
    try {
      // Opponent turn should NOT wake Emily.
      ctx.bot.emit("messagestr", "➤ Emily moved Pawn to [E,5].", "system");
      ctx.bot.emit("messagestr", "➤ It's Eric Turn.", "system");
      await new Promise((r) => setTimeout(r, 420));
      expect(emitted).toHaveLength(0);

      // Opponent move followed by Emily's turn wakes Emily once with BOTH lines paired.
      ctx.bot.emit("messagestr", "➤ Eric moved Rook to [D,1].", "system");
      ctx.bot.emit("messagestr", "➤ It's Emily Turn.", "system");
      await new Promise((r) => setTimeout(r, 450));
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        event_kind: "alert",
        code: "interactive_turn",
        urgency: "high",
        halt_cerebellum: false,
        cooldown_secs: 1,
      });
      if (emitted[0]!.event_kind === "alert") {
        expect(emitted[0]!.summary).toContain("Eric moved Rook to [D,1]");
        expect(emitted[0]!.summary).toContain("It's Emily Turn");
      }

      // Low health danger MUST still omit cooldown_secs so OMS global 15s throttle stays intact.
      reporter.reportLowHealth(6, 20, "zombie nearby");
      const hpAlert = emitted[emitted.length - 1]!;
      expect(hpAlert.event_kind).toBe("alert");
      if (hpAlert.event_kind === "alert") {
        expect(hpAlert.code).toBe("low_health_danger");
        expect(hpAlert.cooldown_secs).toBeUndefined();
      }
    } finally {
      reporter.clearPendingTimers();
      detach();
      ctx.cleanup();
    }
  });

  it("drops and gives strictly from explicit slot without touching identical-ID items in other slots", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[19] = { name: "filled_map", count: 1, slot: 19, customName: '{"text":"Pillager Map"}' };
    slots[43] = { name: "filled_map", count: 1, slot: 43, customName: '{"text":"emily_star_test"}' };
    const ctx = makeTestBot({
      pos: new Vec3(0.5, 78, 0.5),
      blockNameAt: (_x, y) => y === 77 ? "stone" : "air",
      slots,
      players: {
        Eric: {
          username: "Eric",
          entity: { id: 99, username: "Eric", position: new Vec3(2.0, 78, 0.5) },
        },
      },
    });
    const store = new ObservationStore();
    try {
      // Mismatched target + slot must reject safely without tossing.
      const badRes = await dropInventoryItem(ctx.bot, {
        slot: 43,
        target: "diamond",
        store,
        isCancelled: () => false,
      });
      expect(badRes.ok).toBe(false);
      expect(slots[43]).not.toBeNull();
      expect(slots[19]).not.toBeNull();

      const ambiguous = await giveItemToPlayer(ctx.bot, {
        player: "Eric",
        target: "filled_map",
        store,
        isCancelled: () => false,
      });
      expect(ambiguous.ok).toBe(false);
      expect(ambiguous.summary).toContain("19, 43");
      const gift = slots[43];
      // Exact slot give without target tosses ONLY slot 43, leaving slot 19 untouched.
      const giveRes = await giveItemToPlayer(ctx.bot, {
        player: "Eric",
        slot: 43,
        store,
        isCancelled: () => false,
        onGiftTossed: () => {
          setTimeout(() => {
            const drop = { id: 500, position: ctx.bot.entity.position, getDroppedItem: () => gift };
            ctx.bot.emit("itemDrop", drop);
            ctx.bot.emit("playerCollect", { id: 99, username: "Eric" }, drop);
          }, 40);
        },
      });
      expect(giveRes.ok).toBe(true);
      expect(giveRes.deliveryStatus).toBe("confirmed_received");
      expect(slots[43]).toBeNull();
      expect(slots[19]?.["name"]).toBe("filled_map");
      expect(giveRes.data?.["slot"]).toBe(43);
      expect(giveRes.data?.["remaining"]).toBe(1);

      // Exact slot drop on slot 19 now drops slot 19 cleanly.
      const dropRes = await dropInventoryItem(ctx.bot, {
        slot: 19,
        store,
        isCancelled: () => false,
      });
      expect(dropRes.ok).toBe(true);
      expect(slots[19]).toBeNull();
      expect(dropRes.data?.["slot"]).toBe(19);
      expect(dropRes.data?.["remaining"]).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it("idempotently patches MineChess select_piece_max_distance to 35 via apply-configs.py", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "om-minechess-cfg-"));
    try {
      const minechessDir = path.join(tmpDir, "plugins", "MineChess");
      mkdirSync(minechessDir, { recursive: true });
      const cfgPath = path.join(minechessDir, "config.yml");
      writeFileSync(
        cfgPath,
        [
          "update_notify: true",
          "select_piece_max_distance: 15",
          "commands_whitelist:",
          '  - "/chess"',
          "",
        ].join("\n"),
        "utf8",
      );
      const scriptPath = path.resolve(
        process.cwd(),
        "docker/companion-smp/scripts/apply-configs.py",
      );
      const out1 = execFileSync("python3", [scriptPath, "--data-dir", tmpDir], {
        encoding: "utf8",
      });
      expect(out1).toContain("select_piece_max_distance=35");
      const patched = readFileSync(cfgPath, "utf8");
      expect(patched).toContain("select_piece_max_distance: 35");
      expect(patched).toContain('"/om-bubble"');
      expect(patched).toContain('"/msg"');
      expect(patched).toContain("update_notify: false");

      // Second run is a clean idempotent no-op.
      const out2 = execFileSync("python3", [scriptPath, "--data-dir", tmpDir], {
        encoding: "utf8",
      });
      expect(out2).toContain("already tuned");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
