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

it("renders solid stair geometry in an otherwise empty real viewer chunk", async () => {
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
    const source = gunzipSync(await encodeViewerWorker());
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
    worker.postMessage({ type: "blockStates", json: { oak_stairs: states.oak_stairs, stone: states.stone } });
    worker.postMessage({ type: "chunk", x: 0, z: 0, chunk: chunk.toJson() });
    const geometry = new Map<string, number>();
    const receipts: number[] = [];
    worker.on("message", (event) => {
      if (event.type === "geometry") geometry.set(event.key, event.geometry.positions.length);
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
    for (const y of levels) expect(geometry.get("0," + y + ",0")).toBeGreaterThan(0);
  } finally {
    await worker?.terminate();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
