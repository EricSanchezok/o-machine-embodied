import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { expect, it } from "vitest";
import type { BodySessionHandle } from "@omachine/body-sdk";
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
      const started = performance.now();
      const [a] = await camera.captureStreams(bot, viewer, streams, undefined, 18000);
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
      console.log(JSON.stringify({ version, y, cold_ms: Math.round(cold), s1: times }));
    } finally {
      camera.close();
      viewer.close();
    }
  },
  30000,
);
