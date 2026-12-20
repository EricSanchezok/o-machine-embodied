/**
 * Observation View (`observation/view/vision.ts`) — Zero-idle-CPU multi-angle headless WebGL
 * vision capturer for `@omachine/body-minecraft`.
 *
 * Responsibility: Lazily capture `pov_first_person`, `pov_overview`, and `pov_surround` JPEGs
 * against the local `prismarine-viewer` server when requested by `body.sense(include_media=true)`,
 * using real pose-aware `eyeHeight(bot)` and clean CDP timeout recovery.
 * Non-responsibility: Does NOT run background gameplay loops or emit protocol messages.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import WebSocket from "ws";

import { CaptureQueue } from "./capture_queue.js";
import { equipment } from "./appearance.js";
import { delay } from "../../shared/timing.js";
import type { EyeView } from "../record/visual_memory.js";
import { eyeHeight } from "../read/self.js";
import { getCompassDirectionFromDelta } from "../../shared/coords.js";
import {
  computeThirdPersonPose,
  type ViewerHandle,
  type VirtualCameraPose,
} from "./viewer.js";

export type MinecraftVisionStreamId = "pov_first_person" | "pov_overview" | "pov_surround";

export const VALID_VISION_STREAMS: readonly MinecraftVisionStreamId[] = [
  "pov_first_person",
  "pov_overview",
  "pov_surround",
];

export interface ViewOptions {
  /** Supplied by the observation store. Never merge different world observations. */
  observation?: string;
  requireHorizon?: boolean;
  perspective?: "eyes"|"self";
  resolution?: "glance" | "normal" | "detail";
  /** Normalized screen rectangle, origin at upper left. */
  region?: [number, number, number, number];
}

export interface CapturedVisionFrame {
  eye?: EyeView;
  timing?: { queue_ms: number; browser_ms: number; ready_ms: number; horizon_ms: number; jpeg_ms: number };
  streamId: MinecraftVisionStreamId;
  jpeg: Buffer;
  width: number;
  height: number;
}

export interface VisionCapturerOptions {
  chromeBin?: string;
  idleShutdownMs?: number;
  width?: number;
  height?: number;
  logger?: (msg: string) => void;
}

const DEFAULT_CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

/**
 * Pure stream selector protecting vision token budget:
 * - Empty `requested` defaults strictly to `["pov_first_person"]` (1 single frame).
 * - Explicit requests filter strictly to canonical `VALID_VISION_STREAMS`.
 */
export function resolveRequestedStreams(
  requested: readonly string[],
): MinecraftVisionStreamId[] {
  if (requested.length === 0) {
    return ["pov_first_person"];
  }
  const out: MinecraftVisionStreamId[] = [];
  for (const raw of requested) {
    if (
      (raw === "pov_first_person" || raw === "pov_overview" || raw === "pov_surround") &&
      !out.includes(raw)
    ) {
      out.push(raw);
    }
  }
  return out;
}

export function detectChromeBinary(explicit?: string): string | null {
  const envBin = process.env["OMACHINE_MC_CHROME_BIN"]?.trim();
  const candidates = [explicit?.trim(), envBin, ...DEFAULT_CHROME_CANDIDATES].filter(
    (c): c is string => Boolean(c),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function compassLabelForYaw(yaw: number): string {
  return getCompassDirectionFromDelta(-Math.sin(yaw), -Math.cos(yaw));
}

class MinimalCdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  private rejectAllPending(error: Error): void {
    for (const p of this.pending.values()) {
      p.reject(error);
    }
    this.pending.clear();
  }

  async connect(wsUrl: string): Promise<void> {
    const ws = new WebSocket(wsUrl, { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 3500 });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.off("error", onOpenError);
        resolve();
      };
      const onOpenError = (err: Error) => {
        ws.off("open", onOpen);
        reject(err);
      };
      ws.once("open", onOpen);
      ws.once("error", onOpenError);
    });
    ws.on("error", (err: Error) => {
      this.rejectAllPending(new Error(`CDP websocket error: ${err.message}`));
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
          else entry.resolve(msg.result);
        }
      } catch {
        // ignore malformed message
      }
    });
    ws.on("close", () => {
      this.rejectAllPending(new Error("CDP connection closed"));
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 12_000,
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP websocket is not open"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.close();
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.rejectAllPending(new Error("CDP client closed"));
    if (ws) {
      try {
        ws.terminate();
      } catch {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }
  }
}

export class MinecraftVisionCapturer {
  private readonly chromeBin: string | null;
  private readonly idleShutdownMs: number;
  private readonly width: number;
  private readonly height: number;
  private readonly log: (msg: string) => void;
  private readonly clientId = "vision_cdp";

  private chrome: ChildProcess | null = null;
  private cdp: MinimalCdpClient | null = null;
  private userDataDir: string | null = null;
  private activeViewerUrl: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly captures = new CaptureQueue<CapturedVisionFrame>();
  private warming?: ViewerHandle;
  private warnedNoChrome = false;
  private captureId = 0;
  private epoch = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private recentStderr: string[] = [];

  constructor(options: VisionCapturerOptions = {}) {
    this.chromeBin = detectChromeBinary(options.chromeBin);
    this.idleShutdownMs = options.idleShutdownMs ?? 300_000;
    this.width = options.width ?? 960;
    this.height = options.height ?? 540;
    this.log = options.logger ?? ((m) => console.error(`[om-mc-vision] ${m}`));
  }

  isAvailable(): boolean {
    return this.chromeBin !== null;
  }

  /**
   * Browser startup owns its own bounded queue slot. A short-lived observation
   * can time out while loading without restarting the same renderer forever.
   */
  warmUp(viewer: ViewerHandle): void {
    if (!this.chromeBin || this.warming === viewer ||
        (this.activeViewerUrl === viewer.url && viewer.hasClient(this.clientId))) return;
    this.warming = viewer;
    const epoch = this.epoch;
    void this.captures.schedule("warm:" + viewer.url, 16_000, async (deadline) => {
      if (epoch !== this.epoch) return [];
      try {
        await this.ensureBrowserReady(viewer);
        // Socket.IO connects before workers have decoded the world. The first
        // geometry is only a startup signal. Each draw still verifies its own pose,
        // texture and local sections. Bound the wait even in an empty dimension.
        const browser = this.cdp;
        const end = Math.min(deadline - 500, performance.now() + 5_000);
        while (browser && browser === this.cdp && performance.now() < end) {
          const reply = await browser.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
            expression: "window.__omMeshReady === true",
            returnByValue: true,
          });
          if (reply.result?.value) break;
          await delay(100);
        }
        if (epoch === this.epoch) this.bumpIdleTimer();
      } catch (error) {
        if (epoch === this.epoch) {
          this.log("Camera warm-up failed: " + String(error));
          this.stopBrowser();
        }
      }
      return [];
    }, active => this.timeOut(active, "Camera warm-up timed out.")).finally(() => {
      if (epoch === this.epoch && this.warming === viewer) this.warming = undefined;
    });
  }

  /**
   * Captures one or more requested visual streams serially on the dedicated virtual camera socket,
   * bounded cleanly to `maxCaptureMs` (default 7,500 ms). If a CDP call hangs past the budget,
   * the hung browser session is aborted and recreated on the next request instead of wedging.
   */
  async captureStreams(
    bot: Bot,
    viewer: ViewerHandle,
    requestedStreamIds: readonly string[],
    biomeLabel?: string,
    maxCaptureMs = 7_500,
    options: ViewOptions = {},
  ): Promise<CapturedVisionFrame[]> {
    const streams = resolveRequestedStreams(requestedStreamIds);
    if (streams.length === 0) return [];
    if (!this.chromeBin) {
      if (!this.warnedNoChrome) {
        this.warnedNoChrome = true;
        this.log(
          "Chrome/Chromium binary not found; built-in vision capture skipped (set OMACHINE_MC_CHROME_BIN to enable).",
        );
      }
      return [];
    }

    const requestAt = performance.now();
    const epoch = this.epoch;
    const entity = bot.entity;
    if (!entity) return [];
    if (maxCaptureMs <= 0) return [];
    this.warmUp(viewer);
    const key = JSON.stringify([epoch,viewer.url,streams,maxCaptureMs,options,biomeLabel,
      entity.id,entity.position.x,entity.position.y,entity.position.z,entity.yaw,entity.pitch]);
    return this.captures.schedule(key, maxCaptureMs, async (deadline, started) => {
      const expired = () => epoch !== this.epoch || performance.now() >= deadline || entity !== bot.entity;
      if (expired()) return [];
      const browserStart = performance.now();
      try {
        await this.ensureBrowserReady(viewer);
        if (epoch !== this.epoch) return [];
        this.bumpIdleTimer();
        if (expired()) return [];
        started();
        const ready = performance.now();
        const queue_ms = Math.round(browserStart - requestAt);
        const browser_ms = Math.round(ready - browserStart);
        const atm = viewer.getAtmosphere();
        await this.cdp?.send(
          "Runtime.evaluate",
          {
            expression: `window.__omApplyAtmosphere && window.__omApplyAtmosphere(${JSON.stringify(atm)});`,
          },
          Math.max(1_500, maxCaptureMs),
        );

        const frames: CapturedVisionFrame[] = [];
        for (const streamId of streams) {
          if (expired()) return [];
          if (streamId === "pov_first_person") {
            const frame = await this.captureEye(bot, viewer, options, deadline);
            if (frame?.timing) Object.assign(frame.timing,{queue_ms,browser_ms});
            if (frame) frames.push(frame);
            continue;
          }
          await this.resize(this.width, this.height);
          if (expired()) return [];
          const jpeg = await this.captureSingleStream(
            bot,
            viewer,
            streamId,
            atm.label,
            biomeLabel,
            Math.max(1_500, maxCaptureMs),
          );
          if (jpeg && jpeg.byteLength > 0) {
            frames.push({
              streamId,
              jpeg,
              width: this.width,
              height: this.height,
            });
          }
        }
        return expired() ? [] : frames;
      } catch (error) {
        if (epoch === this.epoch) {
          this.log("Vision capture failed: " + String(error));
          this.stopBrowser();
        }
        return [];
      } finally {
        if (epoch === this.epoch) viewer.setClientCamera(this.clientId,null);
      }
    }, active => this.timeOut(active, "No frame within " + maxCaptureMs + "ms."));
  }

  private timeOut(active: boolean, message: string) {
    if (active) this.close();
    this.log(message);
  }

  close(): void {
    this.epoch++;
    this.captures.close();
    this.warming = undefined;
    this.stopBrowser();
  }

  private stopBrowser() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.cdp?.close();
    this.cdp = null;
    this.activeViewerUrl = null;
    this.viewportWidth = this.viewportHeight = 0;

    const proc = this.chrome;
    const dirToRemove = this.userDataDir;
    this.chrome = null;
    this.userDataDir = null;

    const cleanupDir = () => {
      if (!dirToRemove) return;
      try {
        rmSync(dirToRemove, { recursive: true, force: true });
      } catch {
        // ignore cleanup race
      }
    };

    if (proc) {
      let cleaned = false;
      const finishCleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(killTimer);
        cleanupDir();
      };
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
        finishCleanup();
      }, 1_500);
      killTimer.unref?.();

      proc.once("exit", finishCleanup);
      proc.once("close", finishCleanup);
      try {
        proc.kill("SIGTERM");
      } catch {
        finishCleanup();
      }
    } else {
      cleanupDir();
    }
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.log(`idle for ${Math.round(this.idleShutdownMs / 1000)}s; closing headless vision browser.`);
      this.close();
    }, this.idleShutdownMs);
  }

  private async ensureBrowserReady(viewer: ViewerHandle): Promise<void> {
    if (
      this.cdp &&
      this.chrome &&
      this.chrome.exitCode === null &&
      this.activeViewerUrl === viewer.url &&
      viewer.hasClient(this.clientId)
    ) {
      return;
    }
    this.stopBrowser();
    const epoch = this.epoch;
    const cdpPort = await allocateFreePort();
    if (epoch !== this.epoch) throw Error("Camera session ended");
    const userDataDir = path.join(os.tmpdir(), `om-mc-vision-${process.pid}-${Date.now()}`);
    this.userDataDir = userDataDir;
    const targetUrl = `${viewer.url}/?camera=first_person&clientId=${encodeURIComponent(this.clientId)}`;

    const chromeArgs = [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--disable-dev-shm-usage",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      ...(process.platform === "linux" ? ["--enable-unsafe-swiftshader"] : []),
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      `--window-size=${this.width},${this.height}`,
      "--hide-scrollbars",
      targetUrl,
    ];

    this.recentStderr = [];
    this.chrome = spawn(this.chromeBin!, chromeArgs, { stdio: ["ignore", "ignore", "pipe"] });
    this.chrome.on("error", (err) => this.log("Chromium could not start: " + err.message));
    this.chrome.stderr?.on("data", (chunk: Buffer) => {
      const lines = chunk
        .toString("utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        this.recentStderr.push(line.slice(0, 200));
        if (this.recentStderr.length > 20) this.recentStderr.shift();
      }
    });

    const jsonListUrl = `http://127.0.0.1:${cdpPort}/json/list`;
    const cdpReady = await waitForHttpJson(jsonListUrl, 12_000, () => this.epoch === epoch);
    if (epoch !== this.epoch) throw Error("Camera session ended");
    if (!cdpReady) {
      throw new Error("headless Chrome CDP endpoint did not become reachable");
    }

    const targets = (await (
      await fetch(jsonListUrl, { signal: AbortSignal.timeout(2500) })
    ).json()) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("no headless Chrome page target found");
    }

    if (epoch !== this.epoch) throw Error("Camera session ended");
    const cdp = new MinimalCdpClient();
    await cdp.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: this.width,
      height: this.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (epoch !== this.epoch) {
      cdp.close();
      throw Error("Camera session ended");
    }
    this.cdp = cdp;
    this.activeViewerUrl = viewer.url;

    const deadline = Date.now() + 8_000;
    while (epoch === this.epoch && Date.now() < deadline && !viewer.hasClient(this.clientId)) {
      await delay(100);
    }
    if (epoch !== this.epoch) throw Error("Camera session ended");
    this.viewportWidth = this.width;
    this.viewportHeight = this.height;
    if (!viewer.hasClient(this.clientId)) throw Error("Camera not connected yet");
  }

  private async resize(width: number, height: number) {
    if (width === this.viewportWidth && height === this.viewportHeight) return;
    const browser = this.cdp;
    if (!browser) throw Error("Camera session ended");
    await browser.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (this.cdp !== browser) throw Error("Camera session ended");
    this.viewportWidth = width;
    this.viewportHeight = height;
  }

  private async aim(
    viewer: ViewerHandle,
    pose: VirtualCameraPose,
    deadline = performance.now() + 8500,
    verifyRegion?: ViewOptions["region"],
  ) {
    const captureId = ++this.captureId;
    const browser = this.cdp;
    if (!browser) return;
    let submitted = false;
    while (this.cdp === browser && performance.now() < deadline) {
      const result = await browser.send<{
        result?: { value?: boolean | { aspect: number; verticalFov: number; terrain?: EyeView["terrain"]; horizonMs?: number; columns?: number } };
      }>(
        "Runtime.evaluate",
        {
          expression: submitted ? `window.__omReady?.(${captureId},${JSON.stringify(verifyRegion)})` : "window.__omStreamReady",
          returnByValue: true,
        },
        4500,
      );
      const value = result.result?.value;
      if (value && typeof value === "object") return value;
      if (!submitted && value) {
        submitted = viewer.setClientCamera(this.clientId, { ...pose, captureId });
        if (!submitted) return;
      }
      await delay(submitted ? 25 : 50);
    }
  }

  private async captureEye(
    bot: Bot,
    viewer: ViewerHandle,
    options: ViewOptions,
    deadline: number,
  ): Promise<CapturedVisionFrame | undefined> {
    const browser = this.cdp;
    if (!browser) return;
    if (options.perspective === "self") {
      const skin = await viewer.ownSkin?.().catch(() => null);
      if (browser !== this.cdp || !bot.entity || performance.now() >= deadline) return;
      const gear = equipment(bot);
      const capturedAtMs = Date.now();
      const { position, yaw, pitch } = bot.entity;
      const params = [skin?.png.toString("base64"), skin?.model === "slim", gear];
      const result = await this.cdp.send<{ result?: { value?: { jpeg: string; available: boolean } } }>(
        "Runtime.evaluate",
        {
          expression: `window.__omPortrait(...${JSON.stringify(params)})`,
          awaitPromise: true,
          returnByValue: true,
        },
        4000,
      );
      const portrait = result.result?.value;
      if (!portrait?.jpeg) return;
      return {
        streamId: "pov_first_person",
        jpeg: Buffer.from(portrait.jpeg, "base64"),
        width: 960,
        height: 600,
        eye: {
          eyePos: { x: position.x, y: position.y + eyeHeight(bot), z: position.z },
          yaw,
          pitch,
          capturedAtMs,
          aspect: 1.6,
          verticalFov: 0,
          region: [0, 0, 1, 1],
          appearance: { skin: portrait.available && skin ? skin.model : "unavailable", equipment: gear },
        },
      };
    }
    const { resolution = "normal", region = [0, 0, 1, 1] } = options;
    const [w, h] =
      resolution === "detail"
        ? [1920, 1080]
        : resolution === "glance"
          ? [512, 288]
          : [this.width, this.height];
    await this.resize(w, h);
    if (browser !== this.cdp || performance.now() >= deadline) return;
    const { position: p, yaw, pitch } = bot.entity;
    const eyePos = { x: p.x, y: p.y + eyeHeight(bot), z: p.z };
    const capturedAtMs = Date.now();
    const renderStart = performance.now();
    const camera = await this.aim(viewer, { eyePos, yaw, pitch, showSelf: false }, deadline,
      options.requireHorizon ? region : undefined);
    if (!camera || browser !== this.cdp || performance.now() >= deadline) return;
    const jpegStart = performance.now();
    const [x, y, right, bottom] = region;
    const left = Math.floor(w * x),
      top = Math.floor(h * y);
    const width = Math.ceil(w * right) - left,
      height = Math.ceil(h * bottom) - top;
    const { data } = await this.cdp.send<{ data?: string }>("Page.captureScreenshot", {
      format: "jpeg",
      quality: resolution === "detail" ? 92 : 84,
      clip: { x: left, y: top, width, height, scale: 1 },
    });
    if (!data) return;
    return {
      streamId: "pov_first_person",
      jpeg: Buffer.from(data, "base64"),
      timing: {queue_ms:0,browser_ms:0, ready_ms:Math.round(jpegStart-renderStart),
        horizon_ms: camera.horizonMs ?? 0, jpeg_ms: Math.round(performance.now() - jpegStart)},
      width,
      height,
      eye: {
        eyePos,
        yaw,
        pitch,
        capturedAtMs,
        coverage: { near_columns: camera.columns, distant: camera.terrain?.visible ? "approximate" :
            camera.terrain?.sections && camera.terrain.visible === undefined ? "unverified" : "missing" },
        ...(camera.terrain ? { terrain: camera.terrain } : {}),
        aspect: camera.aspect,
        verticalFov: camera.verticalFov,
        region: [left / w, top / h, (left + width) / w, (top + height) / h],
      },
    };
  }

  private async captureSingleStream(
    bot: Bot,
    viewer: ViewerHandle,
    streamId: MinecraftVisionStreamId,
    atmosphereLabel: string,
    biomeLabel?: string,
    timeoutMs = 7_500,
  ): Promise<Buffer | null> {
    const currentEyeHeight = eyeHeight(bot);
    const browser = this.cdp;
    if (!browser) return null;

    if (streamId === "pov_overview") {
      const pose = computeThirdPersonPose(bot, "overview");
      if (!(await this.aim(viewer, pose)) || this.cdp !== browser) return null;
      return this.snapJpeg(84, timeoutMs);
    }

    const pos = bot.entity.position;
    const baseYaw = bot.entity.yaw;
    const eyePos = { x: pos.x, y: pos.y + currentEyeHeight, z: pos.z };
    const quadrants: Array<{ label: string; yaw: number }> = [
      { label: `FRONT (${compassLabelForYaw(baseYaw)})`, yaw: baseYaw },
      { label: `RIGHT (${compassLabelForYaw(baseYaw - Math.PI / 2)})`, yaw: baseYaw - Math.PI / 2 },
      { label: `BACK (${compassLabelForYaw(baseYaw + Math.PI)})`, yaw: baseYaw + Math.PI },
      { label: `LEFT (${compassLabelForYaw(baseYaw + Math.PI / 2)})`, yaw: baseYaw + Math.PI / 2 },
    ];

    const panelsB64: Array<{ label: string; b64: string }> = [];
    for (const q of quadrants) {
      const pose: VirtualCameraPose = {
        eyePos,
        yaw: q.yaw,
        pitch: -0.08,
        showSelf: false,
      };
      if (this.cdp !== browser || !(await this.aim(viewer, pose)) || this.cdp !== browser) return null;
      const b64 = await this.snapBase64(76, timeoutMs);
      if (b64) {
        panelsB64.push({ label: q.label, b64 });
      }
    }
    if (this.cdp !== browser || panelsB64.length !== quadrants.length) return null;

    const banner = biomeLabel
      ? `360° Surround · ${atmosphereLabel} · ${biomeLabel}`
      : `360° Surround · ${atmosphereLabel}`;
    const mosaicExpr = `
      (async () => {
        const panels = ${JSON.stringify(panelsB64)};
        const W = ${this.width}, H = ${this.height};
        const hw = W / 2, hh = H / 2;
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, W, H);
        const coords = [[0, 0], [hw, 0], [0, hh], [hw, hh]];
        for (let i = 0; i < panels.length && i < 4; i++) {
          const img = new Image();
          img.src = 'data:image/jpeg;base64,' + panels[i].b64;
          await new Promise((r) => { img.onload = r; img.onerror = r; });
          const [x, y] = coords[i];
          ctx.drawImage(img, x, y, hw, hh);
          ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
          ctx.fillRect(x + 8, y + 8, 128, 24);
          ctx.fillStyle = '#f8fafc';
          ctx.font = 'bold 13px -apple-system, sans-serif';
          ctx.fillText(panels[i].label, x + 14, y + 24);
        }
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.65)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(hw, 0); ctx.lineTo(hw, H);
        ctx.moveTo(0, hh); ctx.lineTo(W, hh);
        ctx.stroke();
        const title = ${JSON.stringify(banner)};
        ctx.font = 'bold 13px -apple-system, sans-serif';
        const tw = ctx.measureText(title).width + 22;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.80)';
        ctx.fillRect((W - tw) / 2, H - 30, tw, 24);
        ctx.fillStyle = '#38bdf8';
        ctx.fillText(title, (W - tw) / 2 + 11, H - 14);
        return canvas.toDataURL('image/jpeg', 0.85).split(',')[1] || '';
      })()
    `;
    const evalRes = await this.cdp!.send<{ result?: { value?: string } }>(
      "Runtime.evaluate",
      {
        expression: mosaicExpr,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );
    const outB64 = evalRes.result?.value;
    return outB64 ? Buffer.from(outB64, "base64") : null;
  }

  private async snapBase64(quality: number, timeoutMs = 7_500): Promise<string | null> {
    if (!this.cdp) return null;
    const res = await this.cdp.send<{ data?: string }>(
      "Page.captureScreenshot",
      {
        format: "jpeg",
        quality,
      },
      timeoutMs,
    );
    return res.data ?? null;
  }

  private async snapJpeg(quality: number, timeoutMs = 7_500): Promise<Buffer | null> {
    const b64 = await this.snapBase64(quality, timeoutMs);
    return b64 ? Buffer.from(b64, "base64") : null;
  }
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpJson(url: string, timeoutMs: number, live: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (live() && Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      // retry
    }
    await delay(200);
  }
  return false;
}
