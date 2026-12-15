import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { readLight, sampleAvatarBlockLight } from "../src/observation/read/sensors.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { computeAtmosphereState } from "../src/observation/view/viewer.js";
import {
  applyParsedLightLinearLE,
  installJava1214LightProtocolCompat,
  parseLightMaskBigInt,
  readLightMaskBit,
} from "../src/shared/light_compat.js";

const require = createRequire(import.meta.url);
const registry1214 = require("prismarine-registry")("1.21.4");
const createChunkClass = require("prismarine-chunk");

function encodeLinearNibbleSection(valueAt: (x: number, y: number, z: number) => number): Buffer {
  const buf = Buffer.alloc(2048, 0);
  for (let y = 0; y < 16; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const idx = (y << 8) | (z << 4) | x;
        const val = valueAt(x, y, z) & 0x0f;
        const byteIdx = idx >> 1;
        if ((idx & 1) === 0) {
          buf[byteIdx] = (buf[byteIdx]! & 0xf0) | val;
        } else {
          buf[byteIdx] = (buf[byteIdx]! & 0x0f) | (val << 4);
        }
      }
    }
  }
  return buf;
}

describe("Java 1.21.4 linear light protocol compat, partial-block sampling, and viewer illumination", () => {
  it("reproduces prismarine-chunk's upstream X-mirroring bug and fixes every (x,y,z) nibble via applyParsedLightLinearLE", () => {
    const ChunkColumn = createChunkClass(registry1214);
    const sectionIndex = 9; // world y = 64..79 (minY=-64 -> (-64 + 8*16 = 64), +1 below-minY offset = 9)
    const blockSection = encodeLinearNibbleSection((x, y, z) => (x + y * 3 + z * 5) % 16);
    const skySection = encodeLinearNibbleSection((x, _y, z) => (x === 1 && z === 2 ? 15 : x === 14 ? 0 : 7));

    // Legacy [hi, lo] tuple mask format
    const maskTuples: [number, number][] = [[0, 1 << sectionIndex]];
    const emptyMask: [number, number][] = [[0, 0]];

    // Verify stock prismarine-chunk indeed corrupts X coordinates (x=0 gets mirrored to x=14).
    const brokenCol = new ChunkColumn({ minY: -64, worldHeight: 384 });
    const beaconSection = encodeLinearNibbleSection((x, y, z) => (x === 0 && y === 0 && z === 0 ? 15 : 0));
    brokenCol.loadParsedLight([], [beaconSection], emptyMask, maskTuples, emptyMask, emptyMask);
    expect(brokenCol.getBlockLight(new Vec3(0, 64, 0))).toBe(0);
    expect(brokenCol.getBlockLight(new Vec3(14, 64, 0))).toBe(15);

    // Now verify our linear LE decoder restores 100% exact values across all 4096 cells AND BigInt masks.
    const fixedCol = new ChunkColumn({ minY: -64, worldHeight: 384 });
    applyParsedLightLinearLE(
      fixedCol,
      [skySection],
      [blockSection],
      [1n << BigInt(sectionIndex)],
      maskTuples,
      [0n],
      emptyMask,
    );

    for (let y = 0; y < 16; y++) {
      for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
          const pos = new Vec3(x, 64 + y, z);
          expect(fixedCol.getBlockLight(pos)).toBe((x + y * 3 + z * 5) % 16);
          const expectedSky = x === 1 && z === 2 ? 15 : x === 14 ? 0 : 7;
          expect(fixedCol.getSkyLight(pos)).toBe(expectedSky);
        }
      }
    }
  });

  it("patches ChunkColumn.prototype on first map_chunk/update_light and replays chunk #1 with zero double-work afterwards", () => {
    const ChunkColumn = createChunkClass(registry1214);
    const client = new EventEmitter();
    const columns = new Map<string, InstanceType<typeof ChunkColumn>>();

    // Simulate Mineflayer's blocks.js listener running BEFORE our compat plugin.
    const handlePacket = (x: number, z: number, packet: Record<string, unknown>) => {
      const key = `${x},${z}`;
      let col = columns.get(key);
      if (!col) {
        col = new ChunkColumn({ minY: -64, worldHeight: 384 });
        columns.set(key, col);
      }
      col.loadParsedLight(
        packet.skyLight,
        packet.blockLight,
        packet.skyLightMask,
        packet.blockLightMask,
        packet.emptySkyLightMask,
        packet.emptyBlockLightMask,
      );
    };
    client.on("map_chunk", (p) => handlePacket(p.x, p.z, p));
    client.on("update_light", (p) => handlePacket(p.chunkX, p.chunkZ, p));

    const bot = {
      _client: client,
      world: {
        getColumn: (x: number, z: number) => columns.get(`${x},${z}`) ?? null,
      },
    } as unknown as Bot;
    installJava1214LightProtocolCompat(bot);

    const sectionIndex = 9; // y = 64..79
    const mask = [[0, 1 << sectionIndex]];
    const empty = [[0, 0]];
    const torchAtX0 = encodeLinearNibbleSection((x, y, z) => (x === 0 && y === 0 && z === 0 ? 14 : 0));

    // Chunk #1 arrives via map_chunk: patched & replayed immediately!
    client.emit("map_chunk", {
      x: -153,
      z: -160,
      skyLight: [],
      blockLight: [torchAtX0],
      skyLightMask: empty,
      blockLightMask: mask,
      emptySkyLightMask: empty,
      emptyBlockLightMask: empty,
    });
    const col1 = columns.get("-153,-160")!;
    expect(col1.getBlockLight(new Vec3(0, 64, 0))).toBe(14);
    expect(col1.getBlockLight(new Vec3(14, 64, 0))).toBe(0);

    // Live torch placed at x=1, y=64, z=3 arrives via update_light: prototype is already patched!
    const torchAtX1 = encodeLinearNibbleSection((x, y, z) => (x === 1 && y === 0 && z === 3 ? 15 : 0));
    client.emit("update_light", {
      chunkX: -153,
      chunkZ: -160,
      skyLight: [],
      blockLight: [torchAtX1],
      skyLightMask: empty,
      blockLightMask: mask,
      emptySkyLightMask: empty,
      emptyBlockLightMask: empty,
    });
    expect(col1.getBlockLight(new Vec3(1, 64, 3))).toBe(15);
    expect(col1.getBlockLight(new Vec3(15, 64, 3))).toBe(0);
  });

  it("parses both [hi, lo] tuple arrays and BigInt[] light masks accurately across 64-bit boundaries", () => {
    const big = parseLightMaskBigInt([0x0000_0001_0000_0004n, 1n << 3n]);
    expect(readLightMaskBit(big, 2)).toBe(1);
    expect(readLightMaskBit(big, 32)).toBe(1);
    expect(readLightMaskBit(big, 67)).toBe(1);
    expect(readLightMaskBit(big, 66)).toBe(0);

    const tuples = parseLightMaskBigInt([
      [1, 4],
      [0, 8],
    ]);
    expect(tuples).toBe(big);
  });

  it("samples eye-level light when standing inside non-air partial blocks like oak_stairs and suppresses false daytime darkness hazards", () => {
    const store = new ObservationStore();
    const minY = -64;
    const section = Math.floor((82 - minY) / 16) + 1;
    const mask = (1n << BigInt(section)) | (1n << BigInt(section + 1));
    store.columns.set("-150,-159", { blockLight: mask, skyLight: mask });

    const stairPos = new Vec3(-2392, 82, -2539);
    const headPos = new Vec3(-2392, 83, -2539);
    const blocks = new Map<string, { name: string; light: number; skyLight: number; boundingBox: string; position: Vec3 }>([
      [
        `${stairPos.x},${stairPos.y},${stairPos.z}`,
        { name: "oak_stairs", light: 0, skyLight: 0, boundingBox: "block", position: stairPos },
      ],
      [
        `${headPos.x},${headPos.y},${headPos.z}`,
        { name: "air", light: 13, skyLight: 0, boundingBox: "empty", position: headPos },
      ],
    ]);

    const bot = {
      username: "Emily",
      registry: registry1214,
      game: { dimension: "overworld", minY },
      time: { timeOfDay: 18_000 },
      isRaining: false,
      thunderState: 0,
      health: 20,
      food: 20,
      foodSaturation: 5,
      experience: { level: 0, progress: 0 },
      quickBarSlot: 0,
      controlState: {},
      entities: {},
      players: {},
      inventory: { slots: Array(46).fill(null), items: () => [] },
      entity: {
        id: 1,
        username: "Emily",
        position: new Vec3(-2391.3, 82.5, -2538.2),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        onGround: true,
        metadata: [],
        effects: {},
      },
      blockAt: (p: Vec3) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      findBlock: () => null,
      findBlocks: () => [],
    } as unknown as Bot;

    const stairLight = readLight(bot, store, new Vec3(-2391.3, 82.5, -2538.2), blocks.get(`${stairPos.x},${stairPos.y},${stairPos.z}`)!);
    expect(stairLight.light).toBe(13);
    expect(sampleAvatarBlockLight(bot)).toBe(13);

    const snapshot = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "shanghai",
      store,
    });
    expect(snapshot.connected).toBe(true);
    if (snapshot.connected) {
      expect(snapshot.lightLevel).toBe(13);
      expect(snapshot.hazards).not.toContain("dark_area_needs_torch");
    }
  });

  it("lifts night viewer canvas brightness when standing in lantern/torch-lit areas", () => {
    const darkNight = computeAtmosphereState(18_000, "clear", 2);
    const midLitNight = computeAtmosphereState(18_000, "clear", 9);
    const brightLitNight = computeAtmosphereState(18_000, "clear", 13);
    expect(darkNight.canvasFilter).toContain("brightness(0.62)");
    expect(midLitNight.canvasFilter).toContain("brightness(0.80)");
    expect(brightLitNight.canvasFilter).toContain("brightness(0.94)");
  });
});
