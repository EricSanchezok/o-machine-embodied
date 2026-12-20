import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { expect, it } from "vitest";
import type { BodySessionHandle } from "@omachine/body-sdk";
import { horizonScript } from "../src/observation/view/horizon_mesh.js";
import { VisualAttention } from "../src/interface/visual_attention.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { startPrismarineViewer } from "../src/observation/view/viewer.js";
import { MinecraftVisionCapturer } from "../src/observation/view/vision.js";
import { createFakeBot } from "./fixtures/world.js";

const require = createRequire(import.meta.url);
const chrome = process.env.OMACHINE_MINECRAFT_TEST_CHROME === "1";

function colors(jpeg: Buffer) {
  const pixels = execFileSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-vf",
      "format=rgb24,scale=2:1:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { input: jpeg },
  );
  expect(pixels).toHaveLength(6);
  return [0, 3].map((i) => {
    const rgb = Array.from(pixels.subarray(i, i + 3));
    expect(Math.max(...rgb) - Math.min(...rgb)).toBeGreaterThan(25);
    return ["red", "green", "blue"][rgb.indexOf(Math.max(...rgb))];
  });
}

// Exercise Chromium, the shipped workers, actual JPEG decoding and both modes
// of the S1 publisher. No live player, provider or network service is needed.
it.runIf(chrome).each([
  ["26.1", -24],
  ["1.21.4", 270],
] as const)(
  "draws the correct side of a real %s column at Y=%i",
  async (version, y) => {
    const registry = require("minecraft-data")(version);
    const Column = require("prismarine-chunk")(version);
    const column = new Column();
    const position = new Vec3(8.5, y, 8.5);
    const bot = Object.assign(new EventEmitter(), createFakeBot({ pos: position, timeOfDay: 6000 }), {
      registry,
      version,
    });
    // A view must leave the event loop free for gameplay. Scanning every
    // coordinate through Mineflayer materializes blocks even for empty columns.
    let fullScans = 0;
    bot.world.getColumn = (x: number, z: number) => (x || z ? null : column);
    bot.findBlocks = () => {
      fullScans++;
      return [];
    };
    bot.world.getColumnAt = async (p) => (p.x || p.z ? null : column);
    bot.blockAt = (p) => {
      const b = column.getBlock(p.floored());
      b.position = p.floored();
      return b;
    };
    for (let x = 0; x < 16; x++)
      for (let yy = y - 5; yy < y + 8; yy++) {
        for (const z of [3, 13]) {
          const name = z === 13 ? "lime_wool" : x < 8 ? "blue_wool" : "red_wool";
          column.setBlockStateId(new Vec3(x, yy, z), registry.blocksByName[name].defaultState);
        }
      }
    const viewer = await startPrismarineViewer(bot, 0, "first_person", 2);
    const camera = new MinecraftVisionCapturer();
    const streams = ["pov_first_person"];
    try {
      // A short first request must release the caller, yet keep the same cold
      // browser warming. Restarting it here causes infinite retries on slow hosts.
      const started = performance.now();
      const epoch = camera["epoch"];
      expect(await camera.captureStreams(bot, viewer, streams, undefined, 50)).toEqual([]);
      expect(camera["epoch"]).toBe(epoch);
      const [[a], [same]] = await Promise.all([
        camera.captureStreams(bot, viewer, streams, undefined, 18000),
        camera.captureStreams(bot, viewer, streams, undefined, 18000),
      ]);
      expect(same).toBe(a);
      expect(fullScans).toBe(0);
      expect(camera["epoch"]).toBe(epoch);
      expect(a?.eye?.coverage).toMatchObject({ near_columns: 1, distant: "missing" });
      const cold = performance.now() - started;
      // Instrument the real scene so the test catches a busy animation loop,
      // including one that keeps drawing an identical picture.
      const evaluate = async (expression: string) =>
        (
          await camera["cdp"]!.send<{ result: { value: number } }>("Runtime.evaluate", {
            expression,
            returnByValue: true,
          })
        ).result.value;
      await evaluate(`(() => {
        const scene = window.__omScene, update = scene.updateMatrixWorld;
        window.idleFrames = 0;
        scene.updateMatrixWorld = function(...args) {
          window.idleFrames++;
          return update.apply(this,args);
        };
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await evaluate("window.idleFrames")).toBe(0);
      expect(colors(a!.jpeg)).toEqual(["blue", "red"]);
      // A pending compositor frame can still contain only the sky. Recycle the
      // WebGL drawing buffer between the requested draw and the next paint.
      await evaluate(`(() => {
        const scene = window.__omScene, update = scene.updateMatrixWorld;
        const canvas = document.querySelector('canvas');
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        scene.updateMatrixWorld = function(...args) {
          queueMicrotask(() => gl.clear(gl.COLOR_BUFFER_BIT));
          return update.apply(this,args);
        };
        window.restoreScene = () => { scene.updateMatrixWorld = update; };
      })()`);
      const [beforePaint] = await camera.captureStreams(bot, viewer, streams, undefined, 4000);
      await evaluate("window.restoreScene()");
      expect(colors(beforePaint!.jpeg)).toEqual(["blue", "red"]);
      // A legitimately featureless sky is still evidence. Observe a narrow
      // upward crop, then alternate spectator views without changing the eyes.
      bot.entity.pitch = Math.PI / 2;
      const [sky] = await camera.captureStreams(bot, viewer, streams, undefined, 4000, {
        region: [0.45, 0.45, 0.55, 0.55],
      });
      expect(colors(sky!.jpeg)).toEqual(["blue", "blue"]);
      bot.entity.pitch = 0;
      const views = ["pov_overview", "pov_surround"];
      const observer = await camera.captureStreams(bot, viewer, views, undefined, 5500);
      expect(observer.map((frame) => frame.streamId)).toEqual(views);
      for (const frame of observer) {
        expect(frame.eye).toBeUndefined();
        expect(frame.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      }
      expect(bot.entity.pitch).toBe(0);
      // Place an opaque elevated surface behind the wall. Its presence must
      // neither replace a loaded column nor paint over the wall in front.
      const cells = Buffer.alloc(32 * 32 * 5);
      for (let i = 0; i < cells.length; i += 5) {
        cells.writeUInt16BE(12, i);
        cells.writeUIntBE(0x00ff00, i + 2, 3);
      }
      const land = { x: 0, z: -1, step: 2, bytes: cells.toString("base64") };
      expect(
        await evaluate(`(() => {
        ${horizonScript}
        const scene=window.__omScene;
        const chunk=new Set(["0,0"]);
        const tile=${JSON.stringify(land)};
        const frame={horizon:{floor:${y - 9},add:[tile],remove:[],farthest:32}};
        paintHorizon(frame,scene,chunk,window.__omSkyRgb);
        const mesh=[...batches.values()][0].mesh;
        window.clearTestTerrain=()=>paintHorizon({},scene,chunk);
        return Number(mesh.parent===scene && mesh.geometry.index.count>0);
      })()`),
      ).toBe(1);
      const [near] = await camera.captureStreams(bot, viewer, streams, undefined, 4000);
      expect(colors(near!.jpeg)).toEqual(["blue", "red"]);
      await evaluate("window.clearTestTerrain()");
      // Feed the real renderer identical retained tiles in two directions. A loaded
      // tile hidden by a wool wall must not satisfy a distant-view request.
      await evaluate(`(() => {
        const capture=window.__omCapture;
        window.__omCapture=(id,shot)=>{
          const frame=window.__omRequested;
          if(frame?.captureId===id) {
            const north=${JSON.stringify(land)};
            const west={...north,x:-1,z:0};
            frame.horizon={add:[north,west],remove:[],floor:${y - 13},farthest:64};
          }
          return capture(id,shot);
        };
        window.removeHorizonFixture=()=>window.__omCapture=capture;
      })()`);
      const distant = () =>
        camera.captureStreams(bot, viewer, streams, undefined, 4000, {
          requireHorizon: true,
          region: [0.35, 0.25, 0.65, 0.85],
        });
      const [hidden] = await distant();
      expect(hidden?.eye?.terrain).toMatchObject({ sections: 2, visible: false });
      bot.entity.yaw = Math.PI / 2;
      const [visible] = await distant();
      expect(visible?.eye?.terrain).toMatchObject({ sections: 2, visible: true });
      expect(visible?.eye?.coverage?.distant).toBe("approximate");
      bot.entity.yaw = 0;
      await evaluate("window.removeHorizonFixture()");
      const [crop] = await camera.captureStreams(bot, viewer, streams, undefined, 4000, {
        resolution: "detail",
        region: [0.55, 0.25, 0.8, 0.75],
      });
      expect([crop?.width, crop?.height]).toEqual([480, 540]);
      expect(colors(crop!.jpeg)).toEqual(["red", "red"]);
      expect(await evaluate("window.idleFrames")).toBeGreaterThan(0);
      bot.entity.yaw = Math.PI;
      const store = new ObservationStore();
      const session = { negotiatedStreams: streams } as BodySessionHandle;
      const times = [];
      for (const enabled of [false, true]) {
        const attention = new VisualAttention(enabled);
        let sequence = 0;
        const tick = () =>
          attention.update(
            {
              position,
              viewAngles: { yaw: Math.PI, pitch: 0 },
              lightLevel: 14,
              weather: "clear",
              timePhase: "day",
              biome: "plains",
              players: [],
              nowMs: Date.now(),
              steadyViewMs: 900,
              sequence: ++sequence,
            },
            bot,
            store,
            camera,
            viewer,
            session,
            false,
          );
        const start = performance.now();
        expect(tick()).toEqual([]);
        const publish = performance.now() - start;
        let attachments = [];
        const deadline = Date.now() + (enabled ? 1800 : 300);
        while (Date.now() < deadline && !attachments.length) {
          await new Promise((resolve) => setTimeout(resolve, 35));
          attachments = tick();
        }
        times.push({
          enabled,
          publish_ms: Math.round(publish * 10) / 10,
          media_ms: attachments.length ? Math.round(performance.now() - start) : null,
          bytes: attachments[0]?.payload.length ?? 0,
        });
        expect(attachments.length).toBe(Number(enabled));
        if (enabled) {
          expect(attachments[0]?.width).toBe(512);
          expect(colors(attachments[0]!.payload)).toEqual(["green", "green"]);
        }
      }
      // A real block-entity model can have an empty static mesh. It must
      // still occlude the green wall, and stop occluding it on removal.
      const obstacle = new Vec3(8, y + 1, 10);
      const setObstacle = async (name: string) => {
        const old = bot.blockAt(obstacle);
        column.setBlockStateId(obstacle, registry.blocksByName[name].defaultState);
        bot.emit("blockUpdate", old, bot.blockAt(obstacle));
        await new Promise((resolve) => setTimeout(resolve, 100));
        const [center] = await camera.captureStreams(bot, viewer, streams, undefined, 4000, {
          region: [0.47, 0.5, 0.53, 0.56],
        });
        return colors(center!.jpeg);
      };
      expect(await setObstacle("blue_shulker_box")).toEqual(["blue", "blue"]);
      expect(await setObstacle("chest")).toEqual(["red", "red"]);
      expect(await setObstacle("air")).toEqual(["green", "green"]);
      const self = () =>
        camera.captureStreams(bot, viewer, streams, undefined, 4000, { perspective: "self" });
      viewer.ownSkin = async () => null;
      const [unknown] = await self();
      expect(unknown?.eye?.appearance?.skin).toBe("unavailable");
      const raw = Buffer.alloc(64 * 64 * 4);
      for (let y = 8; y < 16; y++)
        for (let x = 8; x < 16; x++) {
          raw.writeUInt32BE(0xff0000ff, (64 * y + x) * 4);
          raw.writeUInt32BE(0x0000ffff, (64 * y + x + 16) * 4);
        }
      const png = execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-f",
          "rawvideo",
          "-s",
          "64x64",
          "-pix_fmt",
          "rgba",
          "-i",
          "pipe:0",
          "-frames:v",
          "1",
          "-c:v",
          "png",
          "-f",
          "image2pipe",
          "pipe:1",
        ],
        { input: raw },
      );
      viewer.ownSkin = async () => ({ png, ver: "fixture", model: "slim" });
      Object.assign(bot.inventory, {
        slots: Object.assign(Array(46).fill(null), { 5: { name: "iron_helmet" } }),
      });
      const [portrait] = await self();
      expect(portrait?.eye?.appearance).toMatchObject({ skin: "slim", equipment: { head: "iron_helmet" } });
      expect(portrait?.eye?.terrain).toBeUndefined();
      expect([portrait?.width, portrait?.height]).toEqual([960, 600]);
      const heads = execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-i",
          "pipe:0",
          "-vf",
          "crop=640:88:0:64,format=rgb24,scale=2:1:flags=area",
          "-frames:v",
          "1",
          "-pix_fmt",
          "rgb24",
          "-f",
          "rawvideo",
          "pipe:1",
        ],
        { input: portrait!.jpeg },
      );
      expect(heads[0]! - heads[2]!).toBeGreaterThan(50);
      expect(heads[5]! - heads[3]!).toBeGreaterThan(50);
      expect(bot.entity.yaw).toBe(Math.PI);
      const original = bot.entity.position;
      bot.entity.position = original.offset(128, 0, 0);
      expect(await camera.captureStreams(bot, viewer, streams, undefined, 250)).toEqual([]);
      bot.entity.position = original;
      expect((await camera.captureStreams(bot, viewer, streams, undefined, 8500))[0]?.eye).toBeDefined();
      // The viewer invalidates a missing neighbour before its column arrives.
      // Hold the subsequent real mesh request across several capture polls.
      // The earlier empty acknowledgement must never unlock the new wall.
      const east = new Column();
      for (let z = 0; z < 16; z++)
        for (let yy = y - 3; yy <= y + 1; yy++)
          east.setBlockStateId(new Vec3(2, yy, z), registry.blocksByName.lime_wool.defaultState);
      await evaluate(`(() => {
        const native = Object.getPrototypeOf(Worker.prototype), send = native.postMessage;
        const capture = window.__omCapture;
        const section = ${Math.floor(y / 16) * 16};
        let loaded = false, release, polls = 0;
        native.postMessage = function(data, ...args) {
          if (data.type === 'chunk' && data.x === 16 && data.z === 0) {
            this.postMessage({type:'dirty', x:16, y:section, z:0, value:true});
            loaded = true;
          }
          if (loaded && data.type === 'dirty' && data.x === 16 && data.z === 0 && data.y === section) {
            window.refreshSection = () => this.postMessage({type:'dirty', x:0, y:section, z:0, value:true});
            release = () => send.call(this, data, ...args);
            return;
          }
          return send.call(this, data, ...args);
        };
        window.__omCapture = (...args) => {
          if (!release) return false;
          if (++polls === 6) {
            native.postMessage = send;
            window.__omCapture = capture;
            release();
          }
          return capture(...args);
        };
      })()`);
      const readColumn = bot.world.getColumnAt.bind(bot.world);
      bot.world.getColumnAt = async (pos) => (pos.x === 16 && pos.z === 0 ? east : readColumn(pos));
      bot.emit("chunkColumnLoad", new Vec3(16, 0, 0));
      bot.entity.yaw = -Math.PI / 2;
      const [across] = await camera.captureStreams(bot, viewer, streams, undefined, 4000, {
        region: [0.46, 0.51, 0.54, 0.6],
      });
      expect(across?.eye?.coverage?.near_columns).toBe(2);
      expect(colors(across!.jpeg)).toEqual(["green", "green"]);
      // Each camera poll races a fresh invalidation of the same nearby surface.
      await evaluate(`(() => {
        const capture = window.__omCapture;
        window.__omCapture = (...args) => {
          window.refreshSection();
          return capture(...args);
        };
      })()`);
      const [busy] = await camera.captureStreams(bot, viewer, streams, undefined, 4000, {
        region: [0.46, 0.51, 0.54, 0.6],
      });
      expect(busy?.eye?.coverage?.near_columns).toBe(2);
      expect(colors(busy!.jpeg)).toEqual(["green", "green"]);
      console.log(JSON.stringify({ version, y, cold_ms: Math.round(cold), s1: times }));
    } finally {
      camera.close();
      viewer.close();
    }
  },
  30000,
);
