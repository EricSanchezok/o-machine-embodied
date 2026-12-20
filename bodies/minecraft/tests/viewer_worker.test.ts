import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import { Vec3 } from "vec3";
import { expect, it } from "vitest";
import { encodeViewerWorker } from "../src/observation/view/viewer_worker.js";

const require = createRequire(import.meta.url);

it("preserves visible surfaces and ordered receipts in real worker chunks", async () => {
  const version = "1.21.4";
  const Chunk = require("prismarine-chunk")(version);
  const data = require("minecraft-data")(version);
  const states = require("prismarine-viewer/public/blocksStates/1.21.4.json");
  const chunk = new Chunk();
  const levels = [-64, 0, 304];
  for (const y of levels)
    chunk.setBlockStateId(
      new Vec3(3, y + 4, 5),
      data.blocksByName[y < 0 ? "stone" : "oak_stairs"].defaultState,
    );
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-viewer-"));
  let worker: Worker | undefined;
  try {
    const entry = path.join(dir, "worker.cjs");
    const source = gunzipSync(await encodeViewerWorker(version));
    const original = await stat(require.resolve("prismarine-viewer/public/worker.js"));
    expect(source.length).toBeLessThan(original.size / 2);
    await writeFile(entry, source);
    worker = new Worker(entry);
    // Loading a new registry exercises the Java editions retained in the shipped worker.
    for (const supported of require("prismarine-viewer/viewer/lib/version").supportedVersions) {
      expect(require("minecraft-data")(supported).blocksByName.air.defaultState).toBe(0);
      worker.postMessage({ type: "version", version: supported });
    }
    worker.postMessage({ type: "version", version });
    const names = [
      "oak_stairs",
      "stone",
      "chest",
      "trapped_chest",
      "ender_chest",
      "white_shulker_box",
      "decorated_pot",
      "skeleton_skull",
      "red_bed",
      "oak_wall_hanging_sign",
      "barrier",
      "air",
      "dark_oak_planks",
      "iron_block",
    ];
    worker.postMessage({
      type: "blockStates",
      json: Object.fromEntries(names.map((name) => [name, states[name]])),
    });
    worker.postMessage({ type: "chunk", x: 0, z: 0, chunk: chunk.toJson() });
    const geometry = new Map<string, number>();
    let vertices = new Float32Array();
    const receipts: number[] = [];
    worker.on("message", (event) => {
      if (event.type === "geometry") {
        geometry.set(event.key, event.geometry.positions.length);
        if (event.key === "16,0,0") vertices = event.geometry.positions;
      }
      if (event.type === "sectionFinished" && event.key === "16,0,0")
        receipts.push(event.processedSequence);
    });
    const render = (meshSequence: number) =>
      new Promise<number | undefined>((resolve, reject) => {
        const target = worker!;
        const finished = (event: { type: string; key: string; processedSequence: number }) => {
          if (
            event.type !== "sectionFinished" ||
            event.key !== "16,0,0" ||
            event.processedSequence !== meshSequence
          )
            return;
          target.off("message", finished);
          target.off("error", reject);
          resolve(geometry.get(event.key));
        };
        target.once("error", reject);
        target.on("message", finished);
        target.postMessage({ type: "dirty", x: 16, y: 0, z: 0, meshSequence });
      });
    for (const y of levels) worker.postMessage({ type: "dirty", x: 0, y, z: 0 });
    // An adjacent column is dirtied before it exists. Its eventual nonempty
    // mesh can coalesce later requests, but never the empty reply already sent.
    worker.postMessage({ type: "dirty", x: 16, y: 0, z: 0, meshSequence: 1 });
    worker.postMessage({ type: "chunk", x: 16, z: 0, chunk: chunk.toJson() });
    expect(await render(2)).toBeGreaterThan(0);
    expect(receipts).toEqual([1, 2]);
    // Air still replaces old geometry. A later write can make it solid again.
    worker.postMessage({ type: "chunk", x: 16, z: 0, chunk: new Chunk().toJson() });
    expect(await render(3)).toBe(0);
    worker.postMessage({
      type: "blockUpdate",
      pos: { x: 18, y: 2, z: 2 },
      stateId: data.blocksByName.stone.defaultState,
    });
    expect(await render(4)).toBeGreaterThan(0);
    let sequence = 4;
    const renderBlock = (name: string, state = data.blocksByName[name].defaultState) => {
      const section = new Chunk();
      section.setBlockStateId(new Vec3(2, 3, 2), state);
      worker!.postMessage({ type: "chunk", x: 16, z: 0, chunk: section.toJson() });
      return render(++sequence);
    };
    for (const name of [
      "chest",
      "trapped_chest",
      "ender_chest",
      "white_shulker_box",
      "decorated_pot",
      "skeleton_skull",
    ])
      expect(await renderBlock(name), name).toBeGreaterThan(0);
    // The clasp belongs on the exposed front of either single boxes or a
    // pair. At a join it straddles the shared edge, never the center of each half.
    const Block = require("prismarine-block")(version);
    for (const [facing, axis, front] of [
      ["north", 2, 0],
      ["south", 2, 1],
      ["west", 0, 0],
      ["east", 0, 1],
    ] as const) {
      for (const type of ["single", "left", "right"]) {
        const box = Block.fromProperties("chest", { type, facing, waterlogged: false }, 0);
        await renderBlock("chest", box.stateId);
        const across = 2 - axis;
        const edge = box.shapes[0][across] === 0 ? 0 : box.shapes[0][across + 3] === 1 ? 1 : 0.5;
        const points: number[] = [];
        for (let i = 0; i < vertices.length; i += 3)
          if (vertices[i + axis]! + 6 === front) points.push(vertices[i + across]! + 6);
        expect(points).toContain(Math.max(0, edge - 1 / 16));
        expect(points).toContain(Math.min(1, edge + 1 / 16));
      }
    }
    // No invented opaque blocks for invisible cells or dedicated scene surfaces.
    for (const name of ["red_bed", "oak_wall_hanging_sign", "barrier", "air"])
      expect(await renderBlock(name), name).toBe(0);
    for (const y of levels) expect(geometry.get("0," + y + ",0")).toBeGreaterThan(0);
  } finally {
    await worker?.terminate();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
