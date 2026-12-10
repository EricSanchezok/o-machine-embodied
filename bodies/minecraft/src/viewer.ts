/**
 * Zero-native-canvas live 3D WebGL `prismarine-viewer` HTTP + Socket.IO server
 * supporting per-client camera modes (`first_person`, `overview`, `third_person`),
 * instant in-process virtual camera overrides for on-demand multi-angle VLM vision,
 * and dynamic Minecraft sky/weather WebGL atmosphere without patching `node_modules`.
 */

import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { Bot } from "mineflayer";

const require = createRequire(import.meta.url);

export type ViewerCameraMode = "first_person" | "overview" | "third_person";

export interface VirtualCameraPose {
  /** Desired world-space camera eye position (viewer subtracts 1.6 internally for Three.js). */
  eyePos: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  /** Whether to render the companion's own player avatar mesh (false in first-person). */
  showSelf: boolean;
}

export interface AtmosphereState {
  timePhase: "dawn" | "day" | "sunset" | "night";
  weather: "clear" | "rain" | "thunder";
  /** Normalized RGB [0..1] replacing prismarine-viewer's hardcoded lightblue sky. */
  skyRgb: [number, number, number];
  /** Subtle CSS filter applied to the WebGL canvas for twilight/night/storm realism. */
  canvasFilter: string;
  label: string;
}

export interface ViewerHandle {
  readonly port: number;
  readonly url: string;
  /** Instantly aims (or releases when `null`) a dedicated client socket's virtual camera. */
  setClientCamera(clientId: string, pose: VirtualCameraPose | null): boolean;
  /** Returns current sky/weather atmosphere state derived from the live Minecraft world. */
  getAtmosphere(): AtmosphereState;
  /** Returns true if a client with `clientId` is currently connected via Socket.IO. */
  hasClient(clientId: string): boolean;
  close(): void;
}

/**
 * Pure deterministic Minecraft time-of-day & weather -> WebGL sky color + mood mapping.
 */
export function computeAtmosphereState(
  timeOfDay: number,
  weather: "clear" | "rain" | "thunder",
): AtmosphereState {
  const t = ((timeOfDay % 24_000) + 24_000) % 24_000;
  const timePhase: AtmosphereState["timePhase"] =
    t >= 23_000 || t < 1_000
      ? "dawn"
      : t < 11_800
        ? "day"
        : t < 13_500
          ? "sunset"
          : "night";

  if (weather === "thunder") {
    return {
      timePhase,
      weather,
      skyRgb: timePhase === "night" ? [0.05, 0.07, 0.13] : [0.28, 0.33, 0.40],
      canvasFilter: timePhase === "night" ? "brightness(0.58) contrast(1.08)" : "brightness(0.78) saturate(0.85)",
      label: `Thunderstorm (${timePhase})`,
    };
  }
  if (weather === "rain") {
    return {
      timePhase,
      weather,
      skyRgb: timePhase === "night" ? [0.06, 0.09, 0.16] : [0.44, 0.52, 0.60],
      canvasFilter: timePhase === "night" ? "brightness(0.62) contrast(1.05)" : "brightness(0.86) saturate(0.88)",
      label: `Rain (${timePhase})`,
    };
  }

  switch (timePhase) {
    case "dawn":
      return {
        timePhase,
        weather,
        skyRgb: [0.95, 0.68, 0.52],
        canvasFilter: "brightness(0.95) saturate(1.08) sepia(0.08)",
        label: "Dawn",
      };
    case "day":
      return {
        timePhase,
        weather,
        skyRgb: [0.53, 0.78, 0.98],
        canvasFilter: "none",
        label: "Day",
      };
    case "sunset":
      return {
        timePhase,
        weather,
        skyRgb: [0.92, 0.47, 0.28],
        canvasFilter: "brightness(0.92) saturate(1.14) sepia(0.14)",
        label: "Golden Sunset",
      };
    case "night":
      return {
        timePhase,
        weather,
        skyRgb: [0.04, 0.06, 0.14],
        canvasFilter: "brightness(0.62) contrast(1.08) saturate(0.92)",
        label: "Night",
      };
  }
}

/**
 * Computes Three.js `(yaw, pitch)` looking from `eyePos` toward `targetPos`.
 */
export function computeLookAngles(
  eyePos: { x: number; y: number; z: number },
  targetPos: { x: number; y: number; z: number },
): { yaw: number; pitch: number } {
  const dx = targetPos.x - eyePos.x;
  const dy = targetPos.y - eyePos.y;
  const dz = targetPos.z - eyePos.z;
  const horiz = Math.hypot(dx, dz) || 0.0001;
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.atan2(dy, horiz),
  };
}

/**
 * Computes an elevated diagonal overview or over-shoulder third-person virtual camera pose
 * while shortening the boom distance if solid blocks would obstruct the lens (e.g. indoors).
 */
export function computeThirdPersonPose(
  bot: Bot,
  mode: "overview" | "third_person",
): VirtualCameraPose {
  const pos = bot.entity.position;
  const target = { x: pos.x, y: pos.y + 1.25, z: pos.z };
  const yaw = bot.entity.yaw;

  // Forward horizontal unit vector in Mineflayer / Three.js: (-sin(yaw), -cos(yaw))
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  // Right horizontal unit vector: (cos(yaw), -sin(yaw))
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);

  let desiredDx: number;
  let desiredDy: number;
  let desiredDz: number;

  if (mode === "overview") {
    // Diagonal drone view slightly behind & right of avatar, elevated high for clear context.
    desiredDx = -fx * 9.5 + rx * 5.0;
    desiredDy = 9.5;
    desiredDz = -fz * 9.5 + rz * 5.0;
  } else {
    // Classic Minecraft F5 over-shoulder third-person view.
    desiredDx = -fx * 4.4 + rx * 0.6;
    desiredDy = 2.4;
    desiredDz = -fz * 4.4 + rz * 0.6;
  }

  // Pull camera closer if a solid ceiling or wall is in the way (prevents clipping inside blocks).
  let safeFraction = 1.0;
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const frac = i / steps;
    const probe = pos.offset(desiredDx * frac, 1.4 + desiredDy * frac, desiredDz * frac).floored();
    const blk = bot.blockAt(probe);
    if (blk && blk.boundingBox === "block") {
      safeFraction = Math.max(0.28, (i - 1) / steps);
      break;
    }
  }

  const eyePos = {
    x: pos.x + desiredDx * safeFraction,
    y: pos.y + 1.4 + desiredDy * safeFraction,
    z: pos.z + desiredDz * safeFraction,
  };
  const angles = computeLookAngles(eyePos, target);
  return {
    eyePos,
    yaw: angles.yaw,
    pitch: angles.pitch,
    showSelf: true,
  };
}

function buildCustomIndexHtml(): string {
  return `<!DOCTYPE html>
<html>
  <head>
    <title>O-Machine Minecraft 3D Viewer</title>
    <style type="text/css">
      html { overflow: hidden; }
      html, body { height: 100%; margin: 0; padding: 0; background: #0b1020; }
      canvas { height: 100%; width: 100%; font-size: 0; margin: 0; padding: 0; transition: filter 0.35s ease; }
    </style>
    <script type="text/javascript">
      // Hook WebGL clearColor before prismarine-viewer boots so hardcoded 'lightblue' sky
      // reflects true Minecraft dawn / day / sunset / night / storm atmosphere.
      window.__omSkyRgb = [0.53, 0.78, 0.98];
      window.__omApplyAtmosphere = function(state) {
        if (!state) return;
        if (Array.isArray(state.skyRgb) && state.skyRgb.length === 3) {
          window.__omSkyRgb = state.skyRgb;
        }
        var c = document.querySelector('canvas');
        if (c && typeof state.canvasFilter === 'string') {
          c.style.filter = state.canvasFilter;
        }
      };
      (function patchWebGlSky() {
        function wrap(proto) {
          if (!proto || !proto.clear || !proto.clearColor || proto.__omPatched) return;
          var origClearColor = proto.clearColor;
          var origClear = proto.clear;
          proto.clearColor = function(r, g, b, a) {
            var s = window.__omSkyRgb;
            if (s && s.length === 3) {
              return origClearColor.call(this, s[0], s[1], s[2], a);
            }
            return origClearColor.call(this, r, g, b, a);
          };
          proto.clear = function(mask) {
            var s = window.__omSkyRgb;
            if (s && s.length === 3 && (mask & this.COLOR_BUFFER_BIT)) {
              origClearColor.call(this, s[0], s[1], s[2], 1.0);
            }
            return origClear.call(this, mask);
          };
          proto.__omPatched = true;
        }
        if (typeof WebGLRenderingContext !== 'undefined') wrap(WebGLRenderingContext.prototype);
        if (typeof WebGL2RenderingContext !== 'undefined') wrap(WebGL2RenderingContext.prototype);
      })();
      // Forward URL query params (?camera=...&clientId=...) into prismarine-viewer's Socket.IO handshake.
      (function forwardQueryToSocketIo() {
        var qs = window.location.search || '';
        if (!qs) return;
        var origFetch = window.fetch;
        if (origFetch) {
          window.fetch = function(input, init) {
            return origFetch.call(this, input, init);
          };
        }
        window.__omViewerQuery = qs;
      })();
      function pollAtmosphere() {
        fetch('/api/atmosphere.json')
          .then(function(r) { return r.ok ? r.json() : null; })
          .then(function(d) { if (d) window.__omApplyAtmosphere(d); })
          .catch(function() {});
      }
      setInterval(pollAtmosphere, 1500);
      window.addEventListener('load', function() { setTimeout(pollAtmosphere, 250); });
    </script>
  </head>
  <body>
    <script type="text/javascript" src="index.js"></script>
  </body>
</html>`;
}

export async function startPrismarineViewer(
  bot: Bot,
  port: number,
  defaultCamera: ViewerCameraMode | boolean = "first_person",
  viewDistance = 6,
): Promise<ViewerHandle> {
  const resolvedDefaultMode: ViewerCameraMode =
    typeof defaultCamera === "boolean"
      ? defaultCamera
        ? "first_person"
        : "overview"
      : defaultCamera;

  const express = require("express") as () => {
    (req: http.IncomingMessage, res: http.ServerResponse): void;
    get(path: string, handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): void;
  };
  const socketio = require("socket.io") as (
    server: http.Server,
    opts?: Record<string, unknown>,
  ) => {
    on(event: string, cb: (socket: SocketLike) => void): void;
    close(): void;
  };
  const { WorldView } = require("prismarine-viewer/viewer/lib/worldView") as {
    WorldView: new (
      world: unknown,
      viewDistance: number,
      position: unknown,
      emitter: unknown,
    ) => {
      init(pos: unknown): Promise<void>;
      updatePosition(pos: unknown): void;
      listenToBot(b: Bot): void;
      removeListenersFromBot(b: Bot): void;
    };
  };
  const { setupRoutes } = require("prismarine-viewer/lib/common") as {
    setupRoutes: (app: unknown, prefix: string) => void;
  };

  interface SocketLike {
    id: string;
    handshake?: { headers?: Record<string, string | undefined>; query?: Record<string, string | undefined> };
    emit(event: string, data: unknown): void;
    on(event: string, cb: () => void): void;
    disconnect(close?: boolean): void;
  }

  interface ClientEntry {
    socket: SocketLike;
    clientId: string;
    mode: ViewerCameraMode;
    override: VirtualCameraPose | null;
    selfAvatarVisible: boolean;
    emitCurrentPose: () => void;
  }

  const getAtmosphere = (): AtmosphereState => {
    const timeOfDay = bot.time?.timeOfDay ?? 6_000;
    const weather: AtmosphereState["weather"] =
      bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear";
    return computeAtmosphereState(timeOfDay, weather);
  };

  const app = express();
  const customHtml = buildCustomIndexHtml();

  app.get("/", (_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(customHtml);
  });
  app.get("/index.html", (_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(customHtml);
  });
  app.get("/api/atmosphere.json", (_req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(getAtmosphere()));
  });

  setupRoutes(app, "");

  const server = http.createServer(app);
  const io = socketio(server, { path: "/socket.io" });
  const clients = new Map<string, ClientEntry>();

  io.on("connection", (socket) => {
    if (!bot.entity) {
      socket.disconnect(true);
      return;
    }

    // Parse optional ?camera=first_person|overview|third_person&clientId=... from Referer URL.
    let mode: ViewerCameraMode = resolvedDefaultMode;
    let clientId = socket.id;
    const referer = socket.handshake?.headers?.["referer"];
    if (referer) {
      try {
        const parsed = new URL(referer);
        const cam = parsed.searchParams.get("camera");
        if (cam === "first_person" || cam === "overview" || cam === "third_person") {
          mode = cam;
        }
        const cid = parsed.searchParams.get("clientId")?.trim();
        if (cid) clientId = cid;
      } catch {
        // ignore invalid referer
      }
    }

    socket.emit("version", bot.version);
    const worldView = new WorldView(bot.world, viewDistance, bot.entity.position, socket);
    void worldView.init(bot.entity.position);

    const entry: ClientEntry = {
      socket,
      clientId,
      mode,
      override: null,
      selfAvatarVisible: false,
      emitCurrentPose: () => {},
    };

    const syncSelfAvatar = (showSelf: boolean) => {
      if (!bot.entity) return;
      if (showSelf) {
        socket.emit("entity", {
          id: "om_self_avatar",
          name: "player",
          pos: bot.entity.position,
          width: 0.6,
          height: 1.8,
          username: bot.username,
          yaw: bot.entity.yaw,
          pitch: bot.entity.pitch,
        });
        entry.selfAvatarVisible = true;
      } else if (entry.selfAvatarVisible) {
        socket.emit("entity", { id: "om_self_avatar", delete: true });
        entry.selfAvatarVisible = false;
      }
    };

    const emitPosition = () => {
      if (!bot.entity) return;
      if (entry.override) {
        syncSelfAvatar(entry.override.showSelf);
        socket.emit("position", {
          // prismarine-viewer adds playerHeight (1.6) inside setFirstPersonCamera.
          pos: {
            x: entry.override.eyePos.x,
            y: entry.override.eyePos.y - 1.6,
            z: entry.override.eyePos.z,
          },
          yaw: entry.override.yaw,
          pitch: entry.override.pitch,
          addMesh: false,
        });
        worldView.updatePosition(bot.entity.position);
        return;
      }

      if (entry.mode === "first_person") {
        syncSelfAvatar(false);
        socket.emit("position", {
          pos: bot.entity.position,
          yaw: bot.entity.yaw,
          pitch: bot.entity.pitch,
          addMesh: false,
        });
      } else {
        const pose = computeThirdPersonPose(bot, entry.mode);
        syncSelfAvatar(pose.showSelf);
        socket.emit("position", {
          pos: {
            x: pose.eyePos.x,
            y: pose.eyePos.y - 1.6,
            z: pose.eyePos.z,
          },
          yaw: pose.yaw,
          pitch: pose.pitch,
          addMesh: false,
        });
      }
      worldView.updatePosition(bot.entity.position);
    };

    entry.emitCurrentPose = emitPosition;
    clients.set(clientId, entry);

    emitPosition();
    const pollTimer = setInterval(emitPosition, 200);
    bot.on("move", emitPosition);
    worldView.listenToBot(bot);

    socket.on("disconnect", () => {
      clearInterval(pollTimer);
      bot.removeListener("move", emitPosition);
      worldView.removeListenersFromBot(bot);
      if (clients.get(clientId)?.socket === socket) {
        clients.delete(clientId);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;

  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    setClientCamera(clientId: string, pose: VirtualCameraPose | null): boolean {
      const entry = clients.get(clientId);
      if (!entry) return false;
      entry.override = pose;
      entry.emitCurrentPose();
      return true;
    },
    getAtmosphere,
    hasClient(clientId: string): boolean {
      return clients.has(clientId);
    },
    close() {
      for (const entry of clients.values()) {
        try {
          entry.socket.disconnect(true);
        } catch {
          // ignore
        }
      }
      clients.clear();
      try {
        io.close();
      } catch {
        // ignore
      }
      try {
        server.close();
      } catch {
        // ignore
      }
    },
  };
}
