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
      worker.postMessage({ type: "version", version: supported });
    }
    worker.postMessage({ type: "version", version });
    worker.postMessage({ type: "blockStates", json: { oak_stairs: states.oak_stairs, stone: states.stone } });
    worker.postMessage({ type: "chunk", x: 0, z: 0, chunk: chunk.toJson() });
    const geometry = new Map<string, number>();
    const done = new Promise<void>((resolve, reject) => {
      worker!.once("error", reject);
      worker!.on("message", (event) => {
        if (event.type === "geometry") geometry.set(event.key, event.geometry.positions.length);
        if (event.type === "sectionFinished" && event.key === "0,304,0") resolve();
      });
    });
    for (const y of levels) worker.postMessage({ type: "dirty", x: 0, y, z: 0 });
    await done;
    for (const y of levels) expect(geometry.get("0," + y + ",0")).toBeGreaterThan(0);
  } finally {
    await worker?.terminate();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
