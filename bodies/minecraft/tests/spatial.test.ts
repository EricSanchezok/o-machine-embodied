import { decodeBiomeColumn } from "../src/observation/decode/biomes.js";
import { expect, it } from "vitest";
import { Vec3 } from "vec3";
import { searchRegion, segmentEntry } from "../src/observation/read/spatial.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { scanRegion } from "../src/observation/read/blocks.js";
import { ObservationStore } from "../src/observation/record/store.js";
import type { Bot } from "mineflayer";
const origin = new Vec3(0, 64, 0);
it("floors negative coordinates and preserves the actual vertical extent", () => {
  const column = searchRegion(
    { shape: "column", center: { x: -0.1, y: 0, z: -16.3 } },
    origin,
    -32,
    256,
  );
  expect(column.min).toEqual(new Vec3(-1, -32, -17));
  expect(column.max).toEqual(new Vec3(0, 224, -16));
});
it("distinguishes radial, horizontal and direction-limited coverage", () => {
  expect(searchRegion({ radius: 3 }, origin).contains(origin.offset(0, 5, 0))).toBe(false);
  expect(
    searchRegion({ shape: "cylinder", height: 6, radius: 3 }, origin).contains(
      origin.offset(0, 5, 0),
    ),
  ).toBe(true);
  expect(searchRegion({ shape: "ring", inner_radius: 3 }, origin).contains(origin)).toBe(false);
  for (const shape of ["sector", "frustum"] as const) {
    const r = searchRegion({ shape, end: { x: 0, y: 64, z: -8 } }, origin);
    expect(r.contains(origin.offset(0, 0, 2))).toBe(false);
    expect(r.contains(origin.offset(0, 0, -2))).toBe(true);
  }
});
it("checks the supplied route, including a second segment and head clearance", () => {
  const r = searchRegion(
    {
      shape: "path",
      path: [
        { x: 4, y: 64, z: 0 },
        { x: 4, y: 64, z: 8 },
      ],
    },
    origin,
  );
  expect(r.contains(new Vec3(4, 65, 7))).toBe(true);
  expect(r.contains(new Vec3(0, 65, 7))).toBe(false);
  expect(
    segmentEntry(new Vec3(0, 65, 0), new Vec3(0, 65, 8), new Vec3(0, 64, 4), new Vec3(1, 64.5, 5)),
  ).toBeNull();
});

it("counts the three chests in the known half of a partially loaded box", () => {
  const store = new ObservationStore();
  const b = new Vec3(2, 65, 8),
    c = new Vec3(8, 69, 8);
  store.worldRecord.recordContainerContents(b, { apple: 7 });
  store.worldRecord.recordContainerContents(c, {});
  const chests = [b, c, new Vec3(8, 65, 12)];
  const bot = {
    entity: { position: new Vec3(8.5, 65, 8.5) },
    blockAt: (p: Vec3) =>
      p.x >= 16 ? null : { name: chests.some((q) => q.equals(p)) ? "chest" : "air" },
  } as unknown as Bot;
  const { coverage, matches } = scanRegion(
    bot,
    store,
    { shape: "box", center: { x: 0, y: 64, z: 0 }, end: { x: 32, y: 80, z: 16 } },
    true,
  );
  expect(coverage).toMatchObject({
    requested_cells: 8192,
    known_cells: 4096,
    exact_in_requested_area: null,
    requested_area_lower_bound: 3,
  });
  expect(matches.map((m) => m.known_items)).toEqual(
    expect.arrayContaining([{ apple: 7 }, {}, null]),
  );
  expect(new Set(matches.map((m) => m.ref)).size).toBe(3);
});

it("keeps the first physical obstruction when filtering ray results by name", () => {
  const store = new ObservationStore();
  const bot = {
    entity: { position: new Vec3(0.5, 65.5, 0.5) },
    blockAt: (p: Vec3) => ({
      name: p.x === 1 ? "stone" : p.x === 3 ? "chest" : "air",
      shapes: p.x === 1 || p.x === 3 ? [[0, 0, 0, 1, 1, 1]] : [],
    }),
  } as unknown as Bot;
  const all = scanRegion(bot, store, { shape: "ray", end: { x: 4, y: 65.5, z: 0.5 } });
  const chests = scanRegion(bot, store, {
    query: "chest",
    shape: "ray",
    end: { x: 4, y: 65.5, z: 0.5 },
  });
  expect(chests.matches).toHaveLength(1);
  expect(chests.coverage.first_collision).toBe(all.matches.find((b) => b.name === "stone")?.ref);
});

it("does not return the live block collision arrays to callers", () => {
  const store = new ObservationStore();
  const shapes = [[0, 0, 0, 1, 0.5, 1]];
  const bot = {
    entity: { position: origin },
    blockAt: () => ({ name: "oak_slab", shapes, getProperties: () => ({ waterlogged: true }) }),
  } as unknown as Bot;
  const { matches } = scanRegion(bot, store, { shape: "point" });
  const collision = matches[0]!.collision as number[][];
  collision[0]![4] = 1;
  expect(shapes[0]![4]).toEqual(0.5);
});

it("decodes the 1.21.4 Paper plains/desert biome update at Y=65 without changing its neighbors", async () => {
  const plains = "002800";
  const mixed = "0102280e010000000000000400";
  const packet = Buffer.from(plains.repeat(8) + mixed + plains.repeat(15), "hex");
  const ids = decodeBiomeColumn(packet, 384);
  expect(ids).toHaveLength(24 * 64);
  expect(ids[8 * 64 + 2 * 4 + 2]).toBe(14);
  expect(ids.filter((id) => id === 40)).toHaveLength(24 * 64 - 1);
  expect(() => decodeBiomeColumn(packet.subarray(0, -1), 384)).toThrow();
});

it("reads direct biome palettes with padding at word boundaries", async () => {
  const packet = Buffer.alloc(2 + 8 * 8);
  packet[0] = 7;
  packet[1] = 8;
  for (let i = 0; i < 64; i++) {
    const offset = 2 + 8 * Math.floor(i / 9);
    packet.writeBigUInt64BE(
      packet.readBigUInt64BE(offset) | (BigInt(i) << BigInt((i % 9) * 7)),
      offset,
    );
  }
  const ids = decodeBiomeColumn(packet, 16);
  expect([...ids]).toEqual(Array.from({ length: 64 }, (_, i) => i));
});

it("separates field of view from collision and missing sight evidence", () => {
  const store = new ObservationStore();
  let wall: string | null = "stone";
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    blockAt: (p: Vec3) =>
      p.z === -2
        ? wall === null
          ? null
          : { name: wall, shapes: wall === "stone" ? [[0, 0, 0, 1, 1, 1]] : [] }
        : { name: "air", shapes: [] },
  } as unknown as Bot;
  const read = () =>
    scanRegion(bot, store, { shape: "point", center: { x: 0, y: 65, z: -4 } }).matches[0]?.sight;
  expect(read()).toMatchObject({
    in_square_90deg_view: true,
    collision_blocked: true,
    first_collision: { name: "stone" },
  });
  bot.entity.yaw = Math.PI;
  expect(read()).toMatchObject({ in_square_90deg_view: false, collision_blocked: true });
  wall = "air";
  expect(read()).toMatchObject({ in_square_90deg_view: false, collision_blocked: false });
  wall = null;
  expect(read()).toMatchObject({ collision_blocked: null });
});

it("surveys terrain in inclusive spans and distinguishes air, upper limits and unobserved columns", () => {
  const bot = {
    game: { minY: -64, height: 384 },
    entity: { position: origin },
    blockAt: (p: Vec3) =>
      p.z < 0
        ? null
        : { name: p.z > 0 ? "air" : p.x === 1 ? "water" : p.y === 63 ? "grass_block" : "air" },
  } as unknown as Bot;
  const context = { bot, store: new ObservationStore() };
  const q = { kind: "terrain", radius: 1, height: 2 };
  const result = executeWorldQuery(q, context);
  expect(result.data.spans).toMatchObject([
    { z: -1, from_x: -1, to_x: 1, status: "unknown" },
    { z: 0, from_x: -1, to_x: 0, status: "observed", top_y: 63, block: "grass_block" },
    { z: 0, from_x: 1, to_x: 1, status: "at_upper_limit", top_y: 66, block: "water" },
    { z: 1, status: "empty" },
  ]);
  expect(() => executeWorldQuery({ ...q, height: 33 }, context)).toThrow(/height/);
});
