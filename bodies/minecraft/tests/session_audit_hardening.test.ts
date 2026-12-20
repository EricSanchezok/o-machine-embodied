/**
 * Regression suite for the 5 production bugs uncovered during the 50-minute live Emily audit:
 *  1. Java 1.21.4 DataComponent-safe container transfers (Shift-Click + empty-slot partial + rollback detection)
 *  2. Post-login / post-AuthMe `/om-bubble` grace window
 *  3. Walkable standing floor blocks (`*_carpet`, `*_stairs`, `*_slab`, etc.) in `move_to`
 *  4. Workstation `openStationWindow` sneak-clear & stray-window close + `useAnvil` hand-slot & retry hardening
 *  5. Live `SkinsRestorer` / Mojang 3D player skin cache & strict `textures.minecraft.net` SSRF guard
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { transferContainerItems } from "../src/action/skills/logistics/containers.js";
import { transferContainerSlotsSafe } from "../src/action/skills/logistics/transfer.js";
import { useAnvil } from "../src/action/skills/stations/anvil.js";
import {
  openStationWindow,
  STATION_WINDOW_TYPE_IDS,
} from "../src/action/skills/stations/window_protocol.js";
import { executeAtomicAction } from "../src/action/space.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { ThoughtBubbleController } from "../src/interface/thought_bubble.js";
import { isWalkableStandingFootBlock } from "../src/knowledge/blocks.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import type { ObservationStore } from "../src/observation/record/store.js";
import {
  computeSkinVersion,
  extractSkinUrlFromProperties,
  isPngBuffer,
  normalizeTrustedSkinUrl,
  PlayerSkinCache,
} from "../src/observation/view/player_skins.js";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0x40,
]);

function makeBase64Textures(url: string, model?: "slim" | "classic"): string {
  const payload = {
    textures: {
      SKIN: {
        url,
        ...(model ? { metadata: { model } } : {}),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("1. Java 1.21.4 DataComponent-safe container transfers", () => {
  function makeLiveChestRig(options: {
    chestSlots: Record<number, { name: string; type: number; count: number; components?: unknown[] }>;
    playerSlots: Record<number, { name: string; type: number; count: number; components?: unknown[] }>;
    rollbackOnClick?: boolean;
  }) {
    const client = new EventEmitter();
    const clicks: Array<{ slot: number; mouseButton: number; mode: number }> = [];
    const legacyDeposit = vi.fn();
    const legacyWithdraw = vi.fn();

    const slots: Array<{ name: string; type: number; count: number; slot?: number; components?: unknown[] } | null> =
      new Array(63).fill(null);
    for (const [idx, item] of Object.entries(options.chestSlots)) {
      slots[Number(idx)] = { ...item, slot: Number(idx) };
    }
    for (const [idx, item] of Object.entries(options.playerSlots)) {
      slots[Number(idx)] = { ...item, slot: Number(idx) };
    }

    let cursor: { name: string; type: number; count: number; components?: unknown[] } | null = null;

    const openWindow = {
      id: 7,
      inventoryStart: 27,
      inventoryEnd: 63,
      slots,
      containerItems: () => slots.slice(0, 27).filter(Boolean),
      deposit: legacyDeposit,
      withdraw: legacyWithdraw,
      close: () => {
        bot.currentWindow = null;
      },
    };

    const bot = {
      version: "1.21.4",
      _client: client,
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      currentWindow: openWindow as unknown,
      inventory: {
        slots: new Array(46).fill(null),
        items: () => slots.slice(27, 63).filter(Boolean),
      },
      blockAt: (pos: Vec3) => {
        if (pos.x === 1 && pos.y === 64 && pos.z === 0) {
          return {
            name: "chest",
            position: new Vec3(1, 64, 0),
            boundingBox: "block",
            getProperties: () => ({ type: "single", facing: "west" }),
          };
        }
        return { name: "air", position: pos, boundingBox: "empty", getProperties: () => ({}) };
      },
      openContainer: vi.fn(async () => {
        bot.currentWindow = openWindow;
        return openWindow;
      }),
      clickWindow: vi.fn(async (slot: number, mouseButton: number, mode: number) => {
        clicks.push({ slot, mouseButton, mode });
        if (options.rollbackOnClick) {
          // Simulate Paper 1.21.4 bouncing the item straight back to player inventory on server sync.
          setTimeout(() => {
            client.emit("set_slot", { windowId: openWindow.id, slot, item: slots[slot] });
          }, 15);
          return;
        }
        if (mode === 1 && mouseButton === 0) {
          // Server-authoritative Shift-Click into first empty destination slot (respecting 1.21.4 components!).
          const src = slots[slot];
          if (src) {
            const dstLo = slot >= 27 ? 0 : 27;
            const dstHi = slot >= 27 ? 27 : 63;
            for (let i = dstLo; i < dstHi; i++) {
              if (!slots[i]) {
                slots[i] = { ...src, slot: i };
                slots[slot] = null;
                break;
              }
            }
          }
        } else if (mode === 0 && mouseButton === 0) {
          const prev = slots[slot];
          slots[slot] = cursor ? { ...cursor, slot } : null;
          cursor = prev ? { ...prev } : null;
        } else if (mode === 0 && mouseButton === 1 && cursor && cursor.count > 0) {
          const dest = slots[slot];
          if (!dest) {
            slots[slot] = { ...cursor, count: 1, slot };
          } else {
            dest.count += 1;
          }
          cursor.count -= 1;
          if (cursor.count <= 0) cursor = null;
        }
        setTimeout(() => {
          client.emit("set_slot", { windowId: openWindow.id, slot });
        }, 10);
      }),
    } as unknown as Bot;

    return { bot, openWindow, slots, clicks, legacyDeposit, legacyWithdraw };
  }

  it("uses server-authoritative Shift-Click for whole stacks so 1.21.4 ominous_bottle lands in an empty chest slot", async () => {
    const rig = makeLiveChestRig({
      chestSlots: {
        0: { name: "ominous_bottle", type: 910, count: 1, components: [{ type: "ominous_bottle_amplifier", data: 0 }] },
      },
      playerSlots: {
        27: { name: "ominous_bottle", type: 910, count: 4, components: [{ type: "ominous_bottle_amplifier", data: 3 }] },
      },
    });

    await transferContainerSlotsSafe(
      rig.bot,
      rig.openWindow as never,
      "deposit",
      "ominous_bottle",
      910,
      4,
      () => false,
    );

    expect(rig.legacyDeposit).not.toHaveBeenCalled();
    expect(rig.clicks).toEqual([{ slot: 27, mouseButton: 0, mode: 1 }]);
    expect(rig.slots[27]).toBeNull();
    expect(rig.slots[1]?.name).toBe("ominous_bottle");
    expect(rig.slots[1]?.count).toBe(4);
  });

  it("places partial stacks strictly into an empty chest slot instead of merging onto an occupied slot", async () => {
    const rig = makeLiveChestRig({
      chestSlots: {
        0: { name: "ominous_bottle", type: 910, count: 1, components: [{ type: "ominous_bottle_amplifier", data: 0 }] },
      },
      playerSlots: {
        30: { name: "ominous_bottle", type: 910, count: 5, components: [{ type: "ominous_bottle_amplifier", data: 2 }] },
      },
    });

    await transferContainerSlotsSafe(
      rig.bot,
      rig.openWindow as never,
      "deposit",
      "ominous_bottle",
      910,
      2,
      () => false,
    );

    expect(rig.legacyDeposit).not.toHaveBeenCalled();
    // Should place 2 into empty slot 1 (never touching occupied slot 0) and keep 3 in slot 30.
    expect(rig.slots[0]?.count).toBe(1);
    expect(rig.slots[1]?.count).toBe(2);
    expect(rig.slots[30]?.count).toBe(3);
  });

  it("reports ok=false truthfully when Paper bounces a deposit back instead of faking optimistic success", async () => {
    const rig = makeLiveChestRig({
      chestSlots: {},
      playerSlots: {
        27: { name: "ominous_bottle", type: 910, count: 4 },
      },
      rollbackOnClick: true,
    });
    const outcome = await transferContainerItems(rig.bot, {
      mode: "store",
      target: "ominous_bottle",
      count: 4,
      pos: { x: 1, y: 64, z: 0 },
      worldRecord: new WorldRecord(),
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.summary.toLowerCase()).toContain("unconfirmed");
  });
});

describe("2. Post-login / post-AuthMe /om-bubble grace window", () => {
  it("defers /om-bubble for postAuthGraceMs after markConnected() and auto-flushes cleanly afterward", () => {
    vi.useFakeTimers();
    let now = 10_000;
    let authInProgress = true;
    const sent: string[] = [];

    const bot = {
      entity: { position: { x: 0, y: 64, z: 0 } },
      chat: (msg: string) => sent.push(msg),
    } as unknown as Bot;
    const store = {
      getAvailableCommands: () => ({ commands: ["om-bubble set <stage> <text>"], totalCount: 1 }),
    } as unknown as ObservationStore;

    const ctrl = new ThoughtBubbleController({
      getBot: () => bot,
      getStore: () => store,
      isAuthInProgress: () => authInProgress,
      nowMs: () => now,
      postAuthGraceMs: 3_500,
      minEmitIntervalMs: 400,
      keepaliveMs: 0,
      thinkingRotateMs: 0,
    });

    // Spawn + AuthMe running: must emit nothing!
    ctrl.markConnected();
    ctrl.onBrainActivity({ phase: "thinking", turn_id: 1, timestamp_ms: now });
    expect(sent).toEqual([]);

    // AuthMe finishes 1s later and arms fresh post-auth grace.
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    authInProgress = false;
    ctrl.markConnected();
    ctrl.onBrainActivity({
      phase: "tool_running",
      turn_id: 1,
      tool_name: "query",
      tool_hint: "inventory",
      timestamp_ms: now,
    });
    expect(sent).toEqual([]);

    // 2s into grace window: still quiet (avoids AuthMe fast-command kick!).
    now += 2_000;
    vi.advanceTimersByTime(2_000);
    expect(sent).toEqual([]);

    // After full 3.5s grace window elapses: flushes the latest bubble automatically!
    now += 2_000;
    vi.advanceTimersByTime(2_000);
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("/om-bubble set observe 整理行囊");
    ctrl.reset();
  });
});

describe("3. Walkable standing foot blocks in move_to", () => {
  it("classifies carpets, stairs, slabs, snow, pressure plates, and dirt_path as walkable, and rejects solid blocks", () => {
    for (const walkable of [
      "yellow_carpet",
      "moss_carpet",
      "pale_moss_carpet",
      "polished_andesite_stairs",
      "oak_slab",
      "snow",
      "stone_pressure_plate",
      "farmland",
      "dirt_path",
      "soul_sand",
    ]) {
      expect(isWalkableStandingFootBlock(walkable), walkable).toBe(true);
    }
    for (const solid of ["barrel", "chest", "deepslate_bricks", "stone", "anvil", "oak_planks"]) {
      expect(isWalkableStandingFootBlock(solid), solid).toBe(false);
    }
  });

  it("allows move_to to stand cleanly on yellow_carpet and still reports genuine barrel obstacles", async () => {
    const registry = getMinecraftRegistry({ version: "1.21.4" } as Bot);
    const blocks = (await import("prismarine-block")).default("1.21.4");
    const makeMoveBot = (targetBlockName: string, startPos: Vec3) =>
      ({
        version: "1.21.4",
        registry,
        entity: {
          position: startPos,
          yaw: 0,
          pitch: 0,
          onGround: true,
        },
        blockAt: (pos: Vec3) => {
          const x = Math.floor(pos.x);
          const y = Math.floor(pos.y);
          const z = Math.floor(pos.z);
          if (x === 10 && y === 64 && z === 20) {
            const block = blocks.fromProperties(targetBlockName, {}, 0);
            block.position = new Vec3(x, y, z);
            return block;
          }
          if (y === 63) {
            return { name: "oak_planks", boundingBox: "block", position: new Vec3(x, y, z) };
          }
          return { name: "air", boundingBox: "empty", position: new Vec3(x, y, z) };
        },
        pathfinder: {
          setMovements: vi.fn(),
          setGoal: vi.fn(),
          stop: vi.fn(),
          goto: vi.fn(async () => {
            throw new Error("NoPath");
          }),
        },
        setControlState: vi.fn(),
        clearControlStates: vi.fn(),
      }) as unknown as Bot;

    const makeCtx = () => ({
      worldRecord: new WorldRecord(),
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });

    const onCarpet = await executeAtomicAction(
      makeMoveBot("yellow_carpet", new Vec3(10.5, 64.0625, 20.5)),
      { action: "move_to", pos: { x: 10, y: 64, z: 20 } },
      makeCtx(),
    );
    expect(onCarpet.ok).toBe(true);
    expect(onCarpet.summary).not.toContain("occupied by yellow_carpet");

    const aboveCarpet = await executeAtomicAction(
      makeMoveBot("yellow_carpet", new Vec3(10.5, 64.35, 20.5)),
      { action: "move_to", pos: { x: 10, y: 64, z: 20 } },
      makeCtx(),
    );
    expect(aboveCarpet.ok).toBe(false);
    expect(aboveCarpet.summary).toContain("stable footing");

    // Stopped short of a carpet: never falsely blame yellow_carpet as an obstacle.
    const shortOfCarpet = await executeAtomicAction(
      makeMoveBot("yellow_carpet", new Vec3(7.5, 64, 20.5)),
      { action: "move_to", pos: { x: 10, y: 64, z: 20 } },
      makeCtx(),
    );
    expect(shortOfCarpet.ok).toBe(false);
    expect(shortOfCarpet.summary).not.toContain("occupied by yellow_carpet");

    // Stopped short of a real solid barrel: accurately reports occupied by barrel.
    const onBarrel = await executeAtomicAction(
      makeMoveBot("barrel", new Vec3(7.5, 64, 20.5)),
      { action: "move_to", pos: { x: 10, y: 64, z: 20 } },
      makeCtx(),
    );
    expect(onBarrel.ok).toBe(false);
    expect(onBarrel.summary).toContain("occupied by barrel");
  });
});

describe("4. Workstation window protocol & anvil hardening", () => {
  it("clears sneak before triggering and immediately closes stray non-matching open_window packets", async () => {
    const client = new EventEmitter();
    const written: Array<{ name: string; params: unknown }> = [];
    (client as unknown as { write: (n: string, p: unknown) => void }).write = (name, params) => {
      written.push({ name, params });
    };

    const controlCalls: Array<[string, boolean]> = [];
    const bot = {
      version: "1.21.4",
      _client: client,
      controlState: { sneak: true },
      setControlState: (k: string, v: boolean) => {
        controlCalls.push([k, v]);
        (bot.controlState as Record<string, boolean>)[k] = v;
      },
      currentWindow: null,
    } as unknown as Bot;

    const session = await openStationWindow(
      bot,
      async () => {
        // Server accidentally opens an adjacent chest (type 2), then the real anvil (type 8)!
        client.emit("open_window", { windowId: 11, inventoryType: 2 });
        setTimeout(() => {
          client.emit("open_window", { windowId: 12, inventoryType: STATION_WINDOW_TYPE_IDS.anvil });
          client.emit("window_items", { windowId: 12, stateId: 1, items: new Array(39).fill(null) });
        }, 25);
      },
      {
        expectedTypes: [STATION_WINDOW_TYPE_IDS.anvil],
        timeoutMs: 800,
      },
    );

    expect(controlCalls).toContainEqual(["sneak", false]);
    expect(written).toContainEqual({ name: "close_window", params: { windowId: 11 } });
    expect(session).not.toBeNull();
    expect(session?.windowId).toBe(12);
    session?.dispose();
  });

  it("switches away from placeable blocks in hand and retries anvil open cleanly on transient miss", async () => {
    const client = new EventEmitter();
    (client as unknown as { write: () => void }).write = vi.fn();

    let quickBarSlot = 0;
    const hotbarSlots = new Array(46).fill(null);
    hotbarSlots[36] = { name: "cobblestone", type: 4, count: 16 };
    hotbarSlots[37] = null; // empty slot 1

    let activateAttempts = 0;
    const anvilPos = new Vec3(2, 64, 0);
    const bot = {
      version: "1.21.4",
      _client: client,
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      experience: { level: 10 },
      controlState: { sneak: true },
      get heldItem() {
        return hotbarSlots[36 + quickBarSlot];
      },
      setQuickBarSlot: vi.fn((idx: number) => {
        quickBarSlot = idx;
      }),
      setControlState: vi.fn(),
      lookAt: vi.fn(async () => {}),
      inventory: {
        slots: hotbarSlots,
        items: () => [hotbarSlots[36]],
      },
      blockAt: (pos: Vec3) => {
        if (Math.floor(pos.x) === 2 && Math.floor(pos.y) === 64 && Math.floor(pos.z) === 0) {
          return { name: "chipped_anvil", position: anvilPos, boundingBox: "block" };
        }
        return { name: "air", position: pos, boundingBox: "empty" };
      },
      activateBlock: vi.fn(async () => {
        activateAttempts += 1;
        if (activateAttempts === 1) {
          // Simulate 1st WAN click missing by immediately emitting close or no window until timeout?
          // Better: throw transient click miss on 1st attempt, open cleanly on 2nd attempt!
          throw new Error("transient click miss");
        }
        setTimeout(() => {
          client.emit("open_window", { windowId: 21, inventoryType: STATION_WINDOW_TYPE_IDS.anvil });
          client.emit("window_items", { windowId: 21, stateId: 1, items: new Array(39).fill(null) });
        }, 15);
      }),
      currentWindow: null,
    } as unknown as Bot;

    const outcome = await useAnvil(bot, {
      mode: "preview",
      pos: { x: 2, y: 64, z: 0 },
      leftItem: "iron_sword",
      isCancelled: () => false,
    });

    // Switched off cobblestone (slot 0 -> empty slot 1) AND retried onto attempt 2 (opening the anvil window cleanly!).
    expect(quickBarSlot).toBe(1);
    expect(activateAttempts).toBe(2);
    expect(outcome.summary).toContain("No matching left item 'iron_sword'");
  });
});

describe("5. Live SkinsRestorer / Mojang 3D player skin cache & SSRF guard", () => {
  it("normalizes textures.minecraft.net URLs to https and blocks all untrusted/private/SSRF hosts", () => {
    const httpUrl = "http://textures.minecraft.net/texture/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d";
    expect(normalizeTrustedSkinUrl(httpUrl)).toBe(
      "https://textures.minecraft.net/texture/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
    );

    for (const bad of [
      "http://127.0.0.1/texture/abcdef1234567890",
      "http://169.254.169.254/latest/meta-data/",
      "https://textures.minecraft.net.evil.com/texture/abcdef1234567890",
      "https://textures.minecraft.net:8443/texture/abcdef1234567890",
      "https://user:pass@textures.minecraft.net/texture/abcdef1234567890",
      "file:///etc/passwd",
      "https://textures.minecraft.net/not-a-texture",
    ]) {
      expect(normalizeTrustedSkinUrl(bad), bad).toBeNull();
    }
  });

  it("extracts Base64 SkinsRestorer textures from player_info packets, validates PNGs, and caches by URL", async () => {
    const skinUrl1 = "http://textures.minecraft.net/texture/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const skinUrl2 = "https://textures.minecraft.net/texture/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const props = [{ name: "textures", value: makeBase64Textures(skinUrl1, "slim") }];
    const extracted = extractSkinUrlFromProperties(props);
    expect(extracted).toEqual({
      url: "https://textures.minecraft.net/texture/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      model: "slim",
      ver: computeSkinVersion("https://textures.minecraft.net/texture/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    });
    expect(isPngBuffer(VALID_PNG_BYTES)).toBe(true);
    expect(isPngBuffer(Buffer.from("<html>not a png</html>"))).toBe(false);

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("aaaa")) {
        return new Response(VALID_PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": String(VALID_PNG_BYTES.byteLength) },
        });
      }
      return new Response("not a png", { status: 200, headers: { "content-type": "text/html" } });
    });

    const cache = new PlayerSkinCache({ fetcher: fetchMock });
    const fakeBot = { players: {} } as unknown as Bot;

    // Live SkinsRestorer player_info update for Eric
    cache.handlePlayerInfoPacket(
      {
        data: [
          {
            uuid: "00000000-0000-0000-0000-000000000001",
            player: {
              name: "Eric",
              properties: [{ name: "textures", value: makeBase64Textures(skinUrl1, "classic") }],
            },
          },
        ],
      },
      fakeBot,
    );

    const ver1 = cache.getSkinVersion(fakeBot, "Eric");
    expect(ver1).toBe(computeSkinVersion("https://textures.minecraft.net/texture/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));

    const png1 = await cache.getSkinPng(fakeBot, "Eric");
    expect(png1?.png.equals(VALID_PNG_BYTES)).toBe(true);
    // Second call hits RAM cache with zero extra network fetch.
    const png2 = await cache.getSkinPng(fakeBot, "Eric");
    expect(png2?.png.equals(VALID_PNG_BYTES)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Invalid non-PNG response from a new URL is safely rejected (returns null, never cached).
    cache.handlePlayerInfoPacket(
      {
        data: [
          {
            uuid: "00000000-0000-0000-0000-000000000001",
            player: {
              name: "Eric",
              properties: [{ name: "textures", value: makeBase64Textures(skinUrl2, "classic") }],
            },
          },
        ],
      },
      fakeBot,
    );
    const badPng = await cache.getSkinPng(fakeBot, "Eric");
    expect(badPng).toBeNull();
    expect(cache.getCachedCount()).toBe(1);
  });
});
