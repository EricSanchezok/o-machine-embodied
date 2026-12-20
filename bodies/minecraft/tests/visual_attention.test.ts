import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { validateHandshake, type BodySessionHandle } from "@omachine/body-sdk";
import { createFakeBot } from "./fixtures/world.js";
import { BodyCamera } from "../src/interface/camera.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { VisualAttention } from "../src/interface/visual_attention.js";
import {
  inspectRay,
  inspectTarget,
  screenPoint,
  sharedGaze,
  vector,
  viewRay,
} from "../src/observation/read/visual_geometry.js";
import { visualQuery } from "../src/observation/read/vision_query.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { VisualMemory, type EyeView } from "../src/observation/record/visual_memory.js";
import { bedSampler } from "../src/observation/view/scene_beds.js";
import { mapTexture, surfaceSampler } from "../src/observation/view/scene_surfaces.js";
import type { ViewerHandle } from "../src/observation/view/viewer.js";
import type { MinecraftToolHost } from "../src/policy/brain/tool_helpers.js";
import { handleVisualQuery } from "../src/policy/brain/tool_vision.js";

const position = new Vec3(0.5, 64, 0.5);
function sample() {
  const eye: EyeView = {
    eyePos: position.offset(0, 1.62, 0),
    yaw: 0,
    pitch: 0,
    verticalFov: 75,
    aspect: 16 / 9,
    region: [0, 0, 1, 1],
    capturedAtMs: Date.now(),
  };
  return {
    eye,
    jpeg: Buffer.from("photo"),
    width: 960,
    height: 540,
    world: 1,
    connection: 1,
    revision: 4,
    coverage: {},
  };
}

it("round trips points across the actual crop, yaw wrap, steep pitch and aspect ratios", () => {
  const { eye } = sample();
  for (const yaw of [-4, 0, 1.8, Math.PI])
    for (const pitch of [0, 1.5, -1.55]) {
      Object.assign(eye, { yaw, pitch, region: [0.02, 0.25, 0.7, 0.91] });
      for (const [u, v] of [
        [0.5, 0.5],
        [0.07, 0.27],
        [0.78, 0.94],
      ]) {
        const delta = viewRay(eye, u, v).scaled(8);
        const screen = screenPoint(eye, vector(eye.eyePos).plus(delta));
        expect(screen?.[0]).toBeCloseTo(u);
        expect(screen?.[1]).toBeCloseTo(v);
        expect(screenPoint(eye, vector(eye.eyePos).minus(delta))).toBeNull();
      }
    }
});

it("separates collision evidence, occlusion, unknown ground, alternatives and an entity before a wall", () => {
  const bot = createFakeBot({ pos: position }),
    store = new ObservationStore();
  const { eye } = sample();
  const target = new Vec3(0.5, 65.62, -6);
  bot.__setBlock(0, 65, -3, "stone");
  const wall = inspectRay(bot, store, eye, [0.5, 0.5]);
  expect(wall.name).toBe("stone");
  expect(wall.distance).toBeCloseTo(2.5);
  expect(inspectTarget(bot, eye, target)).toMatchObject({ status: "obstructed" });
  expect(inspectTarget(bot, eye, target).possible_standing_points?.length).toBeGreaterThan(0);
  bot.entities[8] = {
    id: 8,
    name: "sheep",
    position: new Vec3(0.5, 64, -1),
    height: 1.8,
    width: 0.8,
  } as never;
  expect(inspectRay(bot, store, eye, [0.5, 0.5])).toMatchObject({ entity_id: 8 });
  expect(inspectTarget(bot, eye, new Vec3(100, 3, 4)).status).toBe("outside_sample");
  bot.blockAt = () => null;
  expect(inspectRay(bot, store, eye, [0.5, 0.5]).status).toBe("unloaded");
});

it("projects another visible gaze without turning or inferring their intention", () => {
  const bot = createFakeBot({ pos: position }),
    store = new ObservationStore();
  const { eye } = sample();
  bot.players.Other = {
    entity: { id: 7, position: new Vec3(0.5, 64, -3), height: 1.8, yaw: 0, pitch: 0 },
  } as never;
  bot.__setBlock(0, 65, -6, "oak_planks");
  const result = sharedGaze(bot, store, eye, "Other");
  expect(result.candidates?.[0]?.in_picture?.[0]).toBeCloseTo(0.5);
  bot.__setBlock(0, 65, -1, "stone");
  expect(sharedGaze(bot, store, eye, "Other").status).toBe("outside_sight");
  expect(bot.entity.yaw).toBe(0);
});

it("rejects malformed crops, unrelated fields, historical readings and unsafe paths", () => {
  const id = "v_" + "3".repeat(32);
  for (const item of [
    { region: [0, 0, 1, 0] },
    { pixel: [0, -1] },
    { pixel: [1] },
    { view_id: "../private" },
    { view_id: id, pixel: [1, 0] },
    { view_id: id, compare_to: id },
    { view_id: id, subject: { x: 1, y: 2, z: 3 } },
    { yaw: 1 },
  ])
    expect(visualQuery.safeParse({ kind: "vision", ...item }).success).toBe(false);
});

it("bounds recent views and applies explicit save, isolation and deletion without publication", async () => {
  const path = await mkdtemp(join(tmpdir(), "album-"));
  try {
    const views = new VisualMemory();
    const old = sample();
    old.eye.capturedAtMs -= 123000;
    expect(await views.find(views.record(old).id)).toBeUndefined();
    const saved = views.record(sample());
    await views.keep(path, saved.id);
    expect((await stat(join(path, saved.id))).mode & 0o777).toBe(0o600);
    for (let i = 0; i < 6; i++) views.record(sample());
    expect(await views.find(saved.id)).toBeUndefined();
    views.reset();
    expect(await views.find(saved.id, join(path, "other"))).toBeUndefined();
    expect((await new VisualMemory().find(saved.id, path))?.jpeg).toEqual(saved.jpeg);
    await views.forget(path, saved.id);
    expect(await views.find(saved.id, path)).toBeUndefined();
    await expect(views.keep(path, "../x")).rejects.toThrow();
    for (let i = 0; i < 23; i++) await views.keep(path, views.record(sample()).id);
    const last = await Promise.allSettled([1, 2].map(() => views.keep(path, views.record(sample()).id)));
    expect(last.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
    expect(await readdir(path)).toHaveLength(24);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

function setup() {
  const bot = createFakeBot({ pos: position }),
    store = new ObservationStore();
  const captureStreams = vi.fn(async () => [sample()]);
  const host = {
    getBot: () => bot,
    getObservationStore: () => store,
    project: {},
    getViewer: () => ({}),
    isVisionReady: () => true,
    visionCapturer: { captureStreams },
  } as unknown as MinecraftToolHost;
  const cancel = { isCancelled: false, signal: new AbortController().signal, reason: undefined };
  const query = (args = {}) =>
    handleVisualQuery(
      { call_id: "test", tool_name: "query", args: { kind: "vision", ...args } },
      host,
      cancel,
    );
  return { bot, store, captureStreams, host, cancel, query };
}

it("returns distinct media references in order, without recapturing a recall", async () => {
  const { query, captureStreams, bot } = setup();
  const a = await query({ region: [0.1, 0.2, 0.5, 0.9] });
  const id = a.result.parts[1].value.views[0].view_id;
  expect(captureStreams.mock.calls[0].at(-1)).toMatchObject({ resolution: "detail" });
  const newer = sample();
  newer.jpeg = Buffer.from("later");
  newer.eye.yaw = 1.5 * Math.PI;
  captureStreams.mockResolvedValueOnce([newer]);
  const b = await query({ compare_to: id, pixel: [0.5, 0.5] });
  expect(b.result.parts[1].value.views[1].relative_to_first).toMatchObject({
    right_degrees: 90,
    up_degrees: 0,
    eye_displacement_blocks: 0,
  });
  const media = b.result.parts.slice(2);
  expect(media.map((p) => p.frame.frame_id)).toEqual(b.attachments?.map((a) => a.frameId));
  expect(b.attachments?.map((a) => a.payload.toString())).toEqual(["photo", "later"]);
  expect((await query({ view_id: id })).result.parts[1].value.views[0].historical).toBe(true);
  expect(captureStreams).toHaveBeenCalledTimes(2);
  expect(bot.entity.position).toEqual(position);
});

it("requires pixel evidence for an explicit distant view and accepts near-only pictures by default", async () => {
  const { query, captureStreams } = setup();
  await expect(query({ require_horizon: true })).rejects.toThrow("No distant terrain");
  const hidden = sample();
  const terrain = { sections: 1, outer_section_blocks: 64, detail: "approximate" };
  hidden.eye.terrain = { ...terrain, visible: false };
  captureStreams.mockResolvedValueOnce([hidden]);
  await expect(query({ require_horizon: true })).rejects.toThrow("No distant terrain");
  const shown = sample();
  shown.eye.terrain = { ...terrain, visible: true };
  captureStreams.mockResolvedValueOnce([shown]);
  expect((await query({ require_horizon: true })).attachments).toHaveLength(1);
  expect((await query()).attachments).toHaveLength(1);
});

it("drops a delayed picture on a world switch or cancellation, never substituting prior media", async () => {
  const { query, store, cancel, captureStreams } = setup();
  captureStreams.mockResolvedValueOnce([]);
  await expect(query()).rejects.toThrow("No picture");
  const pending = query();
  store.resetWorld();
  await expect(pending).rejects.toThrow("interrupted");
  const fresh = query();
  cancel.isCancelled = true;
  await expect(fresh).rejects.toThrow("interrupted");
});

it("keeps auxiliary streams under operator control even for explicit requests", async () => {
  const camera = new BodyCamera({ povCaptureFn: async () => Buffer.from("test") }, () => {});
  const store = new ObservationStore(),
    bot = createFakeBot();
  const sense = (stream_ids: string[]) =>
    camera.sense({ include_media: true, stream_ids }, () => bot, store, 1);
  expect((await sense(["pov_overview"])).attachments).toEqual([]);
  expect((await sense([])).attachments[0]?.streamId).toBe("pov_first_person");
  for (const enabled of [true, false]) {
    const handshake = buildHandshake("minecraft", enabled, false);
    expect(validateHandshake(handshake)).toEqual([]);
    expect(handshake.media_streams.length).toBe(Number(enabled));
    const tool = handshake.domain_tools.find((t) => t.name === "query")!;
    expect(JSON.stringify(tool.params_schema).includes('"vision"')).toBe(enabled);
  }
});

it("delivers bounded changes with no implicit rendering and discards a preempted S1 picture", async () => {
  const { bot, store, captureStreams, host } = setup();
  const session = { negotiatedStreams: ["pov_first_person"] } as BodySessionHandle;
  const s = {
    position,
    viewAngles: { yaw: 0, pitch: 0 },
    timePhase: "day" as const,
    weather: "clear" as const,
    lightLevel: 14,
    biome: "plain",
    players: [],
    nowMs: Date.now(),
    steadyViewMs: 600,
    sequence: 1,
  };
  const step = (a: VisualAttention, stop = false) =>
    a.update(s, bot, store, host.visionCapturer!, {} as ViewerHandle, session, stop);
  const defaults = new VisualAttention();
  expect(step(defaults)).toEqual([]);
  s.nowMs += 900;
  s.lightLevel = 3;
  step(defaults);
  expect(defaults.recent(s.nowMs)?.changed).toContain("lighting");
  expect(captureStreams).not.toHaveBeenCalled();
  const active = new VisualAttention(true);
  expect(step(active)).toEqual([]);
  step(active, true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(step(active)).toEqual([]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(step(active)).toHaveLength(1);
  expect(step(active)).toEqual([]);
  s.nowMs += 9000;
  expect(active.recent(s.nowMs)).toBeUndefined();
  expect(captureStreams).toHaveBeenCalledTimes(2);
});

it("retains transparent unknown map cells and projects only visible text from signs", () => {
  const bytes = Buffer.from(mapTexture([null, 0, 18]), "base64");
  expect([...bytes.slice(0, 12)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 255]);
  const bot = createFakeBot({ pos: position });
  const pos = new Vec3(0, 65, -4);
  bot.findBlocks = () => [pos];
  bot.blockAt = () =>
    ({
      name: "oak_wall_sign",
      signText: "HI",
      hidden: "do not share",
      getProperties: () => ({ facing: "south" }),
    }) as never;
  const surfaces = surfaceSampler(bot)();
  expect(surfaces).toHaveLength(1);
  expect(surfaces[0]?.lines).toContain("HI");
  expect(JSON.stringify(surfaces)).not.toContain("do not share");
});

it("samples both halves of a sleeping place once and refreshes changed furniture on demand", () => {
  const bot = createFakeBot({ pos: position });
  const foot = new Vec3(0, 64, 0);
  const head = new Vec3(-1, 64, 0);
  let visible = true;
  bot.isSleeping = true;
  bot.findBlocks = vi.fn(() => (visible ? [foot, head] : []));
  bot.blockAt = (pos) =>
    ({
      name: "red_bed",
      position: pos,
      getProperties: () => ({ facing: "west", part: pos.x === 0 ? "foot" : "head" }),
    }) as never;
  const sample = bedSampler(bot);
  const room = sample();
  expect(room.beds).toHaveLength(1);
  expect(room.beds[0]).toMatchObject({ key: "-1,64,0", pos: room.bedPos, yaw: room.bedYaw });
  expect(room.bedYaw).toBeCloseTo(Math.PI / 2);
  expect(bot.findBlocks).toHaveBeenCalledTimes(1);
  bot.isSleeping = false;
  visible = false;
  expect(sample(true)).toEqual({ beds: [], bedPos: null, bedYaw: 0 });
});
