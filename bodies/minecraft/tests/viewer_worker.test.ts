import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  chunk.setBlockStateId(new Vec3(3, 4, 5), data.blocksByName.oak_stairs.defaultState);
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-viewer-"));
  let worker: Worker | undefined;
  try {
    const entry = path.join(dir, "worker.cjs");
    await writeFile(entry, gunzipSync(await encodeViewerWorker()));
    worker = new Worker(entry);
    worker.postMessage({ type: "version", version });
    worker.postMessage({ type: "blockStates", json: { oak_stairs: states.oak_stairs } });
    worker.postMessage({ type: "chunk", x: 0, z: 0, chunk: chunk.toJson() });
    worker.postMessage({ type: "dirty", x: 0, y: 0, z: 0 });
    const [event] = await once(worker, "message", { signal: AbortSignal.timeout(8000) });
    expect(event.type).toBe("geometry");
    expect(event.geometry.positions.length).toBeGreaterThan(0);
  } finally {
    await worker?.terminate();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
