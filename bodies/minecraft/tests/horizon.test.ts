import { EventEmitter } from "node:events";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "mineflayer";
import { it, expect, vi } from "vitest";
import { Horizon } from "../src/observation/view/horizon.js";
import { channel, init, position, parse, plan, request } from "../src/observation/view/horizon_protocol.js";
import { decodeTerrain } from "../src/observation/view/horizon_terrain.js";
import { visualQuery } from "../src/observation/read/vision_query.js";

const dimension = "minecraft:overworld";
const level = Buffer.from(
  "000f000200136d696e6563726166743a6f766572776f726c6400000005776f726c64000001a28e04b92f",
  "hex",
);
const config = init(dimension)[1]!;
const focus = { x: 32, z: 32, yaw: 0 };
function number(n: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(n);
  return bytes;
}
// Synthetic XZ with a 64 KiB dictionary. Column zero is water, base 70,
// thickness 9. The other 4095 columns are empty. No world data is embedded.
function section(mode: "complete" | "flushed" | "cut" = "flushed") {
  const cells = Buffer.from(
    "/Td6WFoAAATm1rRGAgAhAQgAAADYDyMT4CAHAC1dAAAAUgeEUk1do5kjrq3uoaDnkaqyTKAQe5MQph/rMqZFNzavm0ZLqSZHlfR/AAAAAADnuyVUiV6Y3AABSYhAAAAAFyyA8bHEZ/sCAAAAAARZWg==",
    "base64",
  );
  const palette = Buffer.from(
    "/Td6WFoAAATm1rRGAgAhAQgAAADYDyMT4AAzADBdAABn/qADQsuR/vawjJlrUArSJL24PAx8QYXlwdO+xTRyykf3WAZhxoJT6h0G2M41wwAD1Lor+g9WIwABTDSXQf5dH7bzfQEAAAAABFla",
    "base64",
  );
  const field = (b: Buffer, size: number) => {
    const value = mode === "complete" ? b : b.subarray(0, size);
    return Buffer.concat([number(value.length), value]);
  };
  const header = Buffer.alloc(12);
  header[7] = 6;
  const tail = Buffer.alloc(20);
  tail.set([1, 3, 1, 0]);
  tail.writeBigInt64BE(1700000000000n, 12);
  return Buffer.concat([
    header,
    field(cells, mode === "cut" ? 75 : 76),
    Buffer.alloc(24),
    field(palette, 79),
    tail,
  ]);
}
it("verifies XZ payload boundaries even when the server omits the footer", async () => {
  const complete = await decodeTerrain(section("complete"));
  expect(complete.readUInt16BE()).toBe(79);
  expect(complete.readUIntBE(2, 3)).toBe(0x3975b9);
  expect(complete.subarray(5).some(Boolean)).toBe(false);
  expect((await decodeTerrain(section())).equals(complete)).toBe(true);
  await expect(decodeTerrain(section("cut"))).rejects.toThrow();
  const corrupt = section();
  corrupt.writeUInt32BE(2000000, 12);
  await expect(decodeTerrain(corrupt)).rejects.toThrow();
});
it("bounds work by server limits and looks along the actual heading", () => {
  const tile = { x: -123, z: -456 };
  expect(position(request(1, "world", tile).subarray(15))).toEqual(tile);
  const c = parse(config);
  if (c?.type !== "config") throw Error("config expected");
  const south = plan({ ...focus, yaw: Math.PI }, c);
  expect(south.some((t) => t.z > 24)).toBe(true);
  expect(south.some((t) => t.z < -4)).toBe(false);
  expect(plan(focus, { ...c, radius: 2 })).toHaveLength(1);
  expect(parse(Buffer.from([0, 14]))?.type).toBe("unsupported");
  expect(() => parse(Buffer.from("000f000a000000000000000101", "hex"))).toThrow();
});
function listen(directory?: string, offered = true) {
  const writes: Buffer[] = [];
  const client = Object.assign(new EventEmitter(), {
    write: (_: string, p: { channel: string; data: Buffer }) => {
      if (p.channel === channel) writes.push(p.data);
    },
  });
  const bot = { _client: client, game: { minY: -64 }, entity: { position: focus, yaw: 0 } } as unknown as Bot;
  const horizon = new Horizon(bot, { directory, dimension, offered });
  const receive = (data: Buffer) => client.emit("custom_payload", { channel, data });
  function handshake(world = level) {
    const limit = Buffer.from(config);
    limit.writeInt32BE(2, 5);
    receive(limit);
    receive(world);
    return writes;
  }
  return { horizon, receive, handshake, client };
}
it("does not request terrain without an offer and stops on incompatibility", () => {
  const { horizon, handshake, receive, client } = listen(undefined, false);
  expect(handshake()).toHaveLength(0);
  client.emit("custom_payload", { channel: "minecraft:register", data: Buffer.from(channel + "\0") });
  receive(Buffer.from([0, 12]));
  expect(horizon.frame(focus)).toBeUndefined();
  expect(client.listenerCount("custom_payload")).toBe(0);
});
it("reassembles fragmented terrain, sends only changes and revalidates per world", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrain-"));
  const sessions: Horizon[] = [];
  try {
    const a = listen(dir);
    sessions.push(a.horizon);
    const initial = a.handshake();
    await vi.waitFor(() => expect(initial).toHaveLength(3));
    const data = section();
    const part = (b: Buffer, first: number) =>
      Buffer.concat([number(0xf000a), number(9), number(b.length), b, Buffer.from([first])]);
    a.receive(part(data.subarray(0, 72), 1));
    a.receive(part(data.subarray(72), 0));
    a.receive(Buffer.concat([number(0xf0008), number(1), Buffer.from([1]), number(9), number(0)]));
    await vi.waitFor(() => expect(a.horizon.stats.decoded).toBe(1), { timeout: 5000 });
    expect(a.horizon.frame(focus)?.add).toHaveLength(1);
    expect(a.horizon.frame(focus)?.add).toHaveLength(0);
    a.horizon.resetClient();
    expect(a.horizon.frame(focus)?.add).toHaveLength(1);
    expect(a.horizon.frame({ ...focus, x: 2048 })?.remove).toEqual(["0,0"]);
    await vi.waitFor(async () =>
      expect((await readdir(dir, { recursive: true })).some((k) => k.endsWith("0,0"))).toBe(true),
    );
    a.horizon.close();
    const b = listen(dir);
    sessions.push(b.horizon);
    const writes = b.handshake();
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2]?.readBigInt64BE(24)).toBe(1700000000000n);
    expect(b.horizon.frame(focus)?.count).toBe(0);
    b.receive(Buffer.concat([number(0xf0008), number(1), Buffer.from([0])]));
    expect(b.horizon.frame(focus)?.count).toBe(1);
    expect(b.horizon.stats.hits).toBe(1);
    const c = listen(dir);
    sessions.push(c.horizon);
    const next = Buffer.from(level);
    next.write("other", next.indexOf("world", 26));
    const fresh = c.handshake(next);
    await vi.waitFor(() => expect(fresh).toHaveLength(3));
    expect(fresh[2]?.at(23)).toBe(0);
  } finally {
    for (const h of sessions) h.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it("keeps self inspection independent of current scene geometry", () => {
  const q = { kind: "vision", perspective: "self" };
  expect(visualQuery.safeParse(q).success).toBe(true);
  for (const extra of [
    { pixel: [0.5, 0.5] },
    { region: [0, 0, 1, 1] },
    { shared_with: "Other" },
    { subject: { x: 0, y: 1, z: 2 } },
  ])
    expect(visualQuery.safeParse({ ...q, ...extra }).success).toBe(false);
});
