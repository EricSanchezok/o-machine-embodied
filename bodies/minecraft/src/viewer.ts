/**
 * Zero-native-canvas live 3D WebGL `prismarine-viewer` HTTP + Socket.IO + SSE server
 * featuring a 60 FPS browser-side cinema camera gimbal (eliminating prismarine-viewer's
 * overlapping TWEEN jitter and third-person head-whip), instant zero-lag virtual camera
 * overrides for on-demand multi-angle VLM vision, and dynamic Minecraft sky/weather
 * WebGL atmosphere without patching `node_modules`.
 */

import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { Bot } from "mineflayer";

const require = createRequire(import.meta.url);

export type ViewerCameraMode = "first_person" | "overview" | "third_person" | "orbit_overview";

export interface VirtualCameraPose {
  /** Desired world-space camera eye position (viewer subtracts 1.6 internally for Three.js). */
  eyePos: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  /** Whether to render the companion's own player avatar mesh (false in first-person). */
  showSelf: boolean;
}

export interface OrbitCenter {
  x: number;
  y: number;
  z: number;
}

export interface CameraModeOptions {
  orbitCenter?: OrbitCenter | null;
  orbitRadius?: number;
  orbitHeight?: number;
  orbitOmega?: number;
  orbitStartAngle?: number;
  /** Optional explicit scenic azimuth (radians, Mineflayer yaw) for rock-steady Cinema Follow Cam. */
  followYaw?: number;
  /** Optional custom follow-cam boom distance in meters (default 4.6). */
  followDistance?: number;
  /** Optional custom follow-cam elevation in meters (default 2.6). */
  followHeight?: number;
}

export interface FollowCameraState {
  azimuthYaw: number;
  anchorPos: { x: number; y: number; z: number };
  boomFraction: number;
  pinnedYaw: boolean;
  distance: number;
  height: number;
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
  /** Switches a live viewer client's camera mode (e.g. first_person / third_person / orbit_overview). */
  setClientMode(
    clientId: string | null,
    mode: ViewerCameraMode,
    orbitCenterOrOptions?: OrbitCenter | CameraModeOptions | null,
  ): number;
  /** Returns current sky/weather atmosphere state derived from the live Minecraft world. */
  getAtmosphere(): AtmosphereState;
  /** Returns true if a client with `clientId` is currently connected via Socket.IO. */
  hasClient(clientId: string): boolean;
  close(): void;
}

interface CinemaTelemetryFrame {
  mode: ViewerCameraMode | "override";
  instant: boolean;
  eyePos: { x: number; y: number; z: number };
  lookAt?: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  orbit?: {
    center: OrbitCenter;
    radius: number;
    height: number;
    omega: number;
    startAngle: number;
    elapsedSec: number;
  };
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
 * Computes a gentle slow-orbit elevated drone pose circling `center` at angular velocity
 * `angularRadPerSec` (default ~0.10 rad/s ≈ 5.7°/s) for cinematic building/camp shots.
 */
export function computeOrbitPose(
  center: { x: number; y: number; z: number },
  elapsedSec: number,
  radius = 12.5,
  height = 8.0,
  angularRadPerSec = 0.10,
  startAngle = 0.65,
): VirtualCameraPose {
  const angle = startAngle + elapsedSec * angularRadPerSec;
  const eyePos = {
    x: center.x + Math.cos(angle) * radius,
    y: center.y + height,
    z: center.z + Math.sin(angle) * radius,
  };
  const target = { x: center.x, y: center.y + 1.5, z: center.z };
  const angles = computeLookAngles(eyePos, target);
  return {
    eyePos,
    yaw: angles.yaw,
    pitch: angles.pitch,
    showSelf: true,
  };
}

/**
 * Shortest-angle linear interpolation for smooth damped camera yaw transitions.
 */
export function lerpAngle(from: number, to: number, alpha: number): number {
  let diff = (to - from) % (2 * Math.PI);
  if (diff > Math.PI) diff -= 2 * Math.PI;
  if (diff < -Math.PI) diff += 2 * Math.PI;
  return from + diff * alpha;
}

/**
 * Frame-rate-independent exponential smoothing factor for time step `dtSec` and time constant `tauSec`.
 */
export function expDampAlpha(dtSec: number, tauSec: number): number {
  if (tauSec <= 0 || dtSec <= 0) return 1;
  return 1 - Math.exp(-dtSec / tauSec);
}

/**
 * Low-pass damps a camera pose toward `target` (fixed alpha or dt-normalized when `dtSec` is given).
 */
export function dampCameraPose(
  prev: VirtualCameraPose | null,
  target: VirtualCameraPose,
  alpha = 0.28,
): VirtualCameraPose {
  if (!prev) return target;
  return {
    eyePos: {
      x: prev.eyePos.x + (target.eyePos.x - prev.eyePos.x) * alpha,
      y: prev.eyePos.y + (target.eyePos.y - prev.eyePos.y) * alpha,
      z: prev.eyePos.z + (target.eyePos.z - prev.eyePos.z) * alpha,
    },
    yaw: lerpAngle(prev.yaw, target.yaw, alpha),
    pitch: prev.pitch + (target.pitch - prev.pitch) * alpha,
    showSelf: target.showSelf,
  };
}

/**
 * Updates decoupled Cinema Follow Cam state so rapid 180° Mineflayer head-snaps (`bot.entity.yaw`)
 * NEVER whip the third-person camera sideways. Only sustained displacement (> 4.5 m) gently drifts
 * the camera azimuth behind the travel direction unless `pinnedYaw` is set.
 */
export function updateFollowCameraState(
  state: FollowCameraState,
  botPos: { x: number; y: number; z: number },
  rawBoomFraction: number,
  dtSec: number,
): FollowCameraState {
  let azimuthYaw = state.azimuthYaw;
  let anchorPos = state.anchorPos;

  if (!state.pinnedYaw) {
    const dx = botPos.x - anchorPos.x;
    const dz = botPos.z - anchorPos.z;
    const moved = Math.hypot(dx, dz);
    if (moved > 4.5) {
      const travelYaw = Math.atan2(-dx, -dz);
      azimuthYaw = lerpAngle(azimuthYaw, travelYaw, expDampAlpha(dtSec, 3.2));
      // Slide anchor softly behind the companion so continuous walking stays aligned.
      const shift = expDampAlpha(dtSec, 1.5);
      anchorPos = {
        x: anchorPos.x + dx * shift,
        y: botPos.y,
        z: anchorPos.z + dz * shift,
      };
    }
  }

  // Pull boom in smoothly if an obstacle appears; expand back gently to eliminate zoom bounce.
  const boomTau = rawBoomFraction < state.boomFraction ? 0.14 : 0.65;
  const boomFraction =
    state.boomFraction + (rawBoomFraction - state.boomFraction) * expDampAlpha(dtSec, boomTau);

  return {
    ...state,
    azimuthYaw,
    anchorPos,
    boomFraction,
  };
}

/**
 * Computes an elevated diagonal overview or cinema third-person virtual camera pose.
 * When `overrideAzimuthYaw` is supplied (e.g. from `FollowCameraState`), camera orientation
 * is decoupled from Mineflayer's rapid head-snaps for silky rock-steady follow framing.
 */
export function computeThirdPersonPose(
  bot: Bot,
  mode: "overview" | "third_person",
  overrideAzimuthYaw?: number,
  distanceOverride?: number,
  heightOverride?: number,
): VirtualCameraPose & { rawBoomFraction: number; lookAt: { x: number; y: number; z: number } } {
  const pos = bot.entity.position;
  const target = { x: pos.x, y: pos.y + 1.25, z: pos.z };
  const yaw = overrideAzimuthYaw ?? bot.entity.yaw;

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
    const dist = distanceOverride ?? 9.5;
    desiredDx = -fx * dist + rx * (dist * 0.52);
    desiredDy = heightOverride ?? 9.5;
    desiredDz = -fz * dist + rz * (dist * 0.52);
  } else {
    const dist = distanceOverride ?? 4.8;
    desiredDx = -fx * dist + rx * 0.65;
    desiredDy = heightOverride ?? 2.6;
    desiredDz = -fz * dist + rz * 0.65;
  }

  // Continuous obstruction probe (20 fine steps) ignoring leaves so tree canopies never cause lens bounce.
  let safeFraction = 1.0;
  const steps = 20;
  for (let i = 1; i <= steps; i++) {
    const frac = i / steps;
    const probe = pos.offset(desiredDx * frac, 1.4 + desiredDy * frac, desiredDz * frac).floored();
    const blk = bot.blockAt(probe);
    if (
      blk &&
      blk.boundingBox === "block" &&
      !blk.name.endsWith("_leaves") &&
      blk.name !== "glass" &&
      !blk.name.endsWith("_glass")
    ) {
      safeFraction = Math.max(0.32, (i - 1) / steps);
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
    lookAt: target,
    yaw: angles.yaw,
    pitch: angles.pitch,
    showSelf: true,
    rawBoomFraction: safeFraction,
  };
}

function isOrbitCenterOnly(
  v: OrbitCenter | CameraModeOptions | null | undefined,
): v is OrbitCenter {
  return Boolean(v && typeof (v as OrbitCenter).x === "number" && typeof (v as OrbitCenter).z === "number");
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
      // Ensure every browser tab carries a unique clientId so SSE cinema stream & Socket.IO match 1:1.
      (function ensureClientId() {
        var params = new URLSearchParams(window.location.search || '');
        if (!params.get('clientId')) {
          params.set('clientId', 'tab_' + Math.random().toString(36).slice(2, 10));
          var next = window.location.pathname + '?' + params.toString();
          try { window.history.replaceState(null, '', next); } catch (e) {}
        }
        window.__omClientId = params.get('clientId');
      })();

      // Hook WebGL clearColor/clear before prismarine-viewer boots so hardcoded 'lightblue' sky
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

      // 60 FPS Cinema Camera Gimbal: intercepts THREE.WebGLRenderer.prototype.render right before
      // GPU rasterization, replacing prismarine-viewer's colliding 50ms TWEENs with dt-invariant
      // exponential damping and mathematically jitter-free 60 FPS parametric drone orbits.
      (function installCinemaGimbal() {
        var gimbal = {
          frame: null,
          rxPerfMs: 0,
          lastRenderMs: 0,
          hasState: false,
          curEye: { x: 0, y: 0, z: 0 },
          curLook: { x: 0, y: 0, z: 0 },
          curYaw: 0,
          curPitch: 0,
          lastMode: null,
          modeBlendRemaining: 0
        };
        window.__omGimbal = gimbal;

        function lerpAngleJs(from, to, alpha) {
          var diff = (to - from) % (2 * Math.PI);
          if (diff > Math.PI) diff -= 2 * Math.PI;
          if (diff < -Math.PI) diff += 2 * Math.PI;
          return from + diff * alpha;
        }

        function expK(dt, tau) {
          if (tau <= 0 || dt <= 0) return 1;
          return 1 - Math.exp(-dt / tau);
        }

        function lookAngles(eye, target) {
          var dx = target.x - eye.x;
          var dy = target.y - eye.y;
          var dz = target.z - eye.z;
          var horiz = Math.hypot(dx, dz) || 0.0001;
          return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, horiz) };
        }

        function applyGimbal(camera) {
          var f = gimbal.frame;
          if (!f || !camera) return;
          var now = performance.now();
          var dt = gimbal.lastRenderMs > 0 ? Math.min(0.1, Math.max(0.001, (now - gimbal.lastRenderMs) / 1000)) : 0.016;
          gimbal.lastRenderMs = now;

          // Instant snap for headless VLM snapshots (vision_cdp) or first frame.
          if (f.instant || !gimbal.hasState) {
            gimbal.curEye = { x: f.eyePos.x, y: f.eyePos.y, z: f.eyePos.z };
            if (f.lookAt) {
              gimbal.curLook = { x: f.lookAt.x, y: f.lookAt.y, z: f.lookAt.z };
            } else {
              gimbal.curLook = {
                x: f.eyePos.x - Math.sin(f.yaw) * 4,
                y: f.eyePos.y + Math.sin(f.pitch) * 4,
                z: f.eyePos.z - Math.cos(f.yaw) * 4
              };
            }
            gimbal.curYaw = f.yaw;
            gimbal.curPitch = f.pitch;
            gimbal.hasState = true;
            gimbal.lastMode = f.mode;
            gimbal.modeBlendRemaining = 0;
            camera.position.set(gimbal.curEye.x, gimbal.curEye.y, gimbal.curEye.z);
            camera.rotation.set(gimbal.curPitch, gimbal.curYaw, 0, 'ZYX');
            camera.matrixWorldNeedsUpdate = true;
            return;
          }

          if (gimbal.lastMode && gimbal.lastMode !== f.mode) {
            gimbal.modeBlendRemaining = 0.75;
            gimbal.lastMode = f.mode;
          }
          if (gimbal.modeBlendRemaining > 0) {
            gimbal.modeBlendRemaining = Math.max(0, gimbal.modeBlendRemaining - dt);
          }

          if (f.mode === 'orbit_overview' && f.orbit) {
            // Exact 60 FPS continuous parametric circular orbit!
            var sinceRx = (now - gimbal.rxPerfMs) / 1000;
            var angle = f.orbit.startAngle + (f.orbit.elapsedSec + sinceRx) * f.orbit.omega;
            var desiredEye = {
              x: f.orbit.center.x + Math.cos(angle) * f.orbit.radius,
              y: f.orbit.center.y + f.orbit.height,
              z: f.orbit.center.z + Math.sin(angle) * f.orbit.radius
            };
            var desiredLook = {
              x: f.orbit.center.x,
              y: f.orbit.center.y + 1.5,
              z: f.orbit.center.z
            };
            var kOrbit = gimbal.modeBlendRemaining > 0 ? expK(dt, 0.24) : expK(dt, 0.05);
            gimbal.curEye.x += (desiredEye.x - gimbal.curEye.x) * kOrbit;
            gimbal.curEye.y += (desiredEye.y - gimbal.curEye.y) * kOrbit;
            gimbal.curEye.z += (desiredEye.z - gimbal.curEye.z) * kOrbit;
            gimbal.curLook.x += (desiredLook.x - gimbal.curLook.x) * kOrbit;
            gimbal.curLook.y += (desiredLook.y - gimbal.curLook.y) * kOrbit;
            gimbal.curLook.z += (desiredLook.z - gimbal.curLook.z) * kOrbit;
            var ang = lookAngles(gimbal.curEye, gimbal.curLook);
            gimbal.curYaw = ang.yaw;
            gimbal.curPitch = ang.pitch;
          } else if (f.mode === 'third_person' || f.mode === 'overview') {
            var kPos = expK(dt, 0.22);
            var kLook = expK(dt, 0.14);
            gimbal.curEye.x += (f.eyePos.x - gimbal.curEye.x) * kPos;
            gimbal.curEye.y += (f.eyePos.y - gimbal.curEye.y) * kPos;
            gimbal.curEye.z += (f.eyePos.z - gimbal.curEye.z) * kPos;
            if (f.lookAt) {
              gimbal.curLook.x += (f.lookAt.x - gimbal.curLook.x) * kLook;
              gimbal.curLook.y += (f.lookAt.y - gimbal.curLook.y) * kLook;
              gimbal.curLook.z += (f.lookAt.z - gimbal.curLook.z) * kLook;
              var ang3 = lookAngles(gimbal.curEye, gimbal.curLook);
              gimbal.curYaw = ang3.yaw;
              gimbal.curPitch = ang3.pitch;
            }
          } else {
            // Silky human-like first-person eye & look-pan damping at 60 FPS.
            var kFpPos = expK(dt, 0.055);
            var kFpRot = expK(dt, 0.095);
            gimbal.curEye.x += (f.eyePos.x - gimbal.curEye.x) * kFpPos;
            gimbal.curEye.y += (f.eyePos.y - gimbal.curEye.y) * kFpPos;
            gimbal.curEye.z += (f.eyePos.z - gimbal.curEye.z) * kFpPos;
            gimbal.curYaw = lerpAngleJs(gimbal.curYaw, f.yaw, kFpRot);
            gimbal.curPitch += (f.pitch - gimbal.curPitch) * kFpRot;
            gimbal.curLook = {
              x: gimbal.curEye.x - Math.sin(gimbal.curYaw) * 4,
              y: gimbal.curEye.y + Math.sin(gimbal.curPitch) * 4,
              z: gimbal.curEye.z - Math.cos(gimbal.curYaw) * 4
            };
          }

          camera.position.set(gimbal.curEye.x, gimbal.curEye.y, gimbal.curEye.z);
          camera.rotation.set(gimbal.curPitch, gimbal.curYaw, 0, 'ZYX');
          camera.matrixWorldNeedsUpdate = true;
        }

        var threeVal;
        Object.defineProperty(window, 'THREE', {
          configurable: true,
          enumerable: true,
          get: function() { return threeVal; },
          set: function(v) {
            threeVal = v;
            try {
              if (v && v.Object3D && v.Object3D.prototype && !v.Object3D.prototype.__omCinemaPatched) {
                var origUpdate = v.Object3D.prototype.updateMatrixWorld;
                v.Object3D.prototype.updateMatrixWorld = function() {
                  if (this && this.isPerspectiveCamera && !this.__omInGimbal) {
                    this.__omInGimbal = true;
                    try { applyGimbal(this); } finally { this.__omInGimbal = false; }
                  }
                  return origUpdate.apply(this, arguments);
                };
                v.Object3D.prototype.__omCinemaPatched = true;
              }
            } catch (e) {}
          }
        });

        function connectCameraStream() {
          var cid = encodeURIComponent(window.__omClientId || 'default');
          var es = new EventSource('/api/camera-stream?clientId=' + cid);
          es.onmessage = function(ev) {
            try {
              gimbal.frame = JSON.parse(ev.data);
              gimbal.rxPerfMs = performance.now();
            } catch (e) {}
          };
          es.onerror = function() {
            try { es.close(); } catch (e) {}
            setTimeout(connectCameraStream, 1000);
          };
        }
        window.addEventListener('DOMContentLoaded', connectCameraStream);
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
    post(path: string, handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): void;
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
    orbitCenter: OrbitCenter | null;
    orbitRadius: number;
    orbitHeight: number;
    orbitOmega: number;
    orbitStartAngle: number;
    orbitStartedMs: number;
    followState: FollowCameraState | null;
    lastTickMs: number;
    selfAvatarVisible: boolean;
    emitCurrentPose: (instantSnap?: boolean) => void;
  }

  const getAtmosphere = (): AtmosphereState => {
    const timeOfDay = bot.time?.timeOfDay ?? 6_000;
    const weather: AtmosphereState["weather"] =
      bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear";
    return computeAtmosphereState(timeOfDay, weather);
  };

  const clients = new Map<string, ClientEntry>();
  const sseStreams = new Map<string, Set<http.ServerResponse>>();

  const pushSseFrame = (clientId: string, frame: CinemaTelemetryFrame): void => {
    const targets = sseStreams.get(clientId);
    if (!targets || targets.size === 0) return;
    const payload = `data: ${JSON.stringify(frame)}\n\n`;
    for (const res of targets) {
      try {
        res.write(payload);
      } catch {
        targets.delete(res);
      }
    }
  };

  const initFollowState = (opts?: CameraModeOptions): FollowCameraState => {
    const p = bot.entity?.position ?? { x: 0, y: 64, z: 0 };
    const pinned = typeof opts?.followYaw === "number";
    return {
      azimuthYaw: pinned ? opts!.followYaw! : (bot.entity?.yaw ?? 0),
      anchorPos: { x: p.x, y: p.y, z: p.z },
      boomFraction: 1.0,
      pinnedYaw: pinned,
      distance: opts?.followDistance ?? 4.8,
      height: opts?.followHeight ?? 2.6,
    };
  };

  const setClientMode = (
    targetClientId: string | null,
    nextMode: ViewerCameraMode,
    orbitCenterOrOptions?: OrbitCenter | CameraModeOptions | null,
  ): number => {
    const opts: CameraModeOptions = isOrbitCenterOnly(orbitCenterOrOptions)
      ? { orbitCenter: orbitCenterOrOptions }
      : (orbitCenterOrOptions ?? {});
    let updated = 0;
    for (const entry of clients.values()) {
      // Never disturb VisionCapturer's dedicated `vision_cdp` socket unless explicitly targeted.
      if (targetClientId === null && entry.clientId === "vision_cdp") continue;
      if (targetClientId !== null && entry.clientId !== targetClientId) continue;
      entry.mode = nextMode;
      entry.orbitCenter = opts.orbitCenter ?? null;
      if (typeof opts.orbitRadius === "number") entry.orbitRadius = opts.orbitRadius;
      if (typeof opts.orbitHeight === "number") entry.orbitHeight = opts.orbitHeight;
      if (typeof opts.orbitOmega === "number") entry.orbitOmega = opts.orbitOmega;
      if (typeof opts.orbitStartAngle === "number") entry.orbitStartAngle = opts.orbitStartAngle;
      if (nextMode === "orbit_overview") {
        entry.orbitStartedMs = Date.now();
      }
      if (nextMode === "third_person" || nextMode === "overview") {
        entry.followState = initFollowState(opts);
      } else {
        entry.followState = null;
      }
      entry.emitCurrentPose(false);
      updated += 1;
    }
    return updated;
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
  app.get("/api/camera-stream", (req, res) => {
    const parsed = new URL(req.url ?? "/api/camera-stream", "http://127.0.0.1");
    const cid = parsed.searchParams.get("clientId")?.trim() || "default";
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    let set = sseStreams.get(cid);
    if (!set) {
      set = new Set();
      sseStreams.set(cid, set);
    }
    set.add(res);
    const existing = clients.get(cid);
    if (existing) {
      existing.emitCurrentPose(true);
    }
    req.on("close", () => {
      set?.delete(res);
      if (set && set.size === 0) sseStreams.delete(cid);
    });
  });
  app.post("/api/camera-mode", (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          clientId?: string;
          mode?: string;
          orbitCenter?: OrbitCenter | null;
          orbitRadius?: number;
          orbitHeight?: number;
          orbitOmega?: number;
          orbitStartAngle?: number;
          followYaw?: number;
          followDistance?: number;
          followHeight?: number;
        };
        const m = body.mode;
        if (
          m !== "first_person" &&
          m !== "third_person" &&
          m !== "overview" &&
          m !== "orbit_overview"
        ) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "invalid mode" }));
          return;
        }
        const count = setClientMode(body.clientId ?? null, m, {
          orbitCenter: body.orbitCenter ?? null,
          orbitRadius: body.orbitRadius,
          orbitHeight: body.orbitHeight,
          orbitOmega: body.orbitOmega,
          orbitStartAngle: body.orbitStartAngle,
          followYaw: body.followYaw,
          followDistance: body.followDistance,
          followHeight: body.followHeight,
        });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, mode: m, updated: count }));
      } catch {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "invalid json" }));
      }
    });
  });

  setupRoutes(app, "");

  const server = http.createServer(app);
  const io = socketio(server, { path: "/socket.io" });

  io.on("connection", (socket) => {
    if (!bot.entity) {
      socket.disconnect(true);
      return;
    }

    let mode: ViewerCameraMode = resolvedDefaultMode;
    let clientId = socket.id;
    const referer = socket.handshake?.headers?.["referer"];
    if (referer) {
      try {
        const parsed = new URL(referer);
        const cam = parsed.searchParams.get("camera");
        if (
          cam === "first_person" ||
          cam === "overview" ||
          cam === "third_person" ||
          cam === "orbit_overview"
        ) {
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
      orbitCenter: null,
      orbitRadius: 12.5,
      orbitHeight: 8.0,
      orbitOmega: 0.10,
      orbitStartAngle: 0.65,
      orbitStartedMs: Date.now(),
      followState: mode === "third_person" || mode === "overview" ? initFollowState() : null,
      lastTickMs: Date.now(),
      selfAvatarVisible: false,
      emitCurrentPose: () => {},
    };

    // Emit one initial Socket.IO `position` frame so prismarine-viewer disposes OrbitControls once.
    // Subsequent camera poses stream exclusively over SSE into our 60 FPS gimbal (zero TWEEN collisions!).
    socket.emit("position", {
      pos: bot.entity.position,
      yaw: bot.entity.yaw,
      pitch: bot.entity.pitch,
      addMesh: false,
    });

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

    const emitPosition = (instantSnap = false) => {
      if (!bot.entity) return;
      const now = Date.now();
      const dtSec = Math.min(0.25, Math.max(0.01, (now - entry.lastTickMs) / 1000));
      entry.lastTickMs = now;

      if (entry.override) {
        syncSelfAvatar(entry.override.showSelf);
        const frame: CinemaTelemetryFrame = {
          mode: "override",
          instant: true,
          eyePos: entry.override.eyePos,
          yaw: entry.override.yaw,
          pitch: entry.override.pitch,
        };
        pushSseFrame(entry.clientId, frame);
        // Fallback for clients without SSE open yet.
        socket.emit("position", {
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

      const pos = bot.entity.position;
      if (entry.mode === "first_person") {
        syncSelfAvatar(false);
        const eyePos = { x: pos.x, y: pos.y + 1.62, z: pos.z };
        pushSseFrame(entry.clientId, {
          mode: "first_person",
          instant: instantSnap || entry.clientId === "vision_cdp",
          eyePos,
          yaw: bot.entity.yaw,
          pitch: bot.entity.pitch,
        });
      } else if (entry.mode === "orbit_overview") {
        const center = entry.orbitCenter ?? { x: pos.x, y: pos.y, z: pos.z };
        const elapsedSec = (now - entry.orbitStartedMs) / 1000;
        const pose = computeOrbitPose(
          center,
          elapsedSec,
          entry.orbitRadius,
          entry.orbitHeight,
          entry.orbitOmega,
          entry.orbitStartAngle,
        );
        syncSelfAvatar(true);
        pushSseFrame(entry.clientId, {
          mode: "orbit_overview",
          instant: instantSnap,
          eyePos: pose.eyePos,
          lookAt: { x: center.x, y: center.y + 1.5, z: center.z },
          yaw: pose.yaw,
          pitch: pose.pitch,
          orbit: {
            center,
            radius: entry.orbitRadius,
            height: entry.orbitHeight,
            omega: entry.orbitOmega,
            startAngle: entry.orbitStartAngle,
            elapsedSec,
          },
        });
      } else {
        if (!entry.followState) {
          entry.followState = initFollowState();
        }
        const raw = computeThirdPersonPose(
          bot,
          entry.mode,
          entry.followState.azimuthYaw,
          entry.mode === "third_person" ? entry.followState.distance : undefined,
          entry.mode === "third_person" ? entry.followState.height : undefined,
        );
        entry.followState = updateFollowCameraState(
          entry.followState,
          pos,
          raw.rawBoomFraction,
          dtSec,
        );
        // Re-evaluate eyePos with smoothly damped boomFraction (zero zoom bounce!).
        const fx = -Math.sin(entry.followState.azimuthYaw);
        const fz = -Math.cos(entry.followState.azimuthYaw);
        const rx = Math.cos(entry.followState.azimuthYaw);
        const rz = -Math.sin(entry.followState.azimuthYaw);
        const dist = entry.mode === "overview" ? 9.5 : entry.followState.distance;
        const height = entry.mode === "overview" ? 9.5 : entry.followState.height;
        const side = entry.mode === "overview" ? dist * 0.52 : 0.65;
        const frac = entry.followState.boomFraction;
        const smoothEye = {
          x: pos.x + (-fx * dist + rx * side) * frac,
          y: pos.y + 1.4 + height * frac,
          z: pos.z + (-fz * dist + rz * side) * frac,
        };
        const smoothAngles = computeLookAngles(smoothEye, raw.lookAt);
        syncSelfAvatar(true);
        pushSseFrame(entry.clientId, {
          mode: entry.mode,
          instant: instantSnap || entry.clientId === "vision_cdp",
          eyePos: smoothEye,
          lookAt: raw.lookAt,
          yaw: smoothAngles.yaw,
          pitch: smoothAngles.pitch,
        });
      }
      worldView.updatePosition(bot.entity.position);
    };

    entry.emitCurrentPose = emitPosition;
    clients.set(clientId, entry);

    emitPosition(true);
    // Single steady 20 Hz timer (50 ms) feeding the 60 FPS browser gimbal — zero dual-trigger fighting!
    const pollTimer = setInterval(() => emitPosition(false), 50);
    worldView.listenToBot(bot);

    socket.on("disconnect", () => {
      clearInterval(pollTimer);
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
      entry.emitCurrentPose(true);
      return true;
    },
    setClientMode,
    getAtmosphere,
    hasClient(clientId: string): boolean {
      return clients.has(clientId);
    },
    close() {
      for (const set of sseStreams.values()) {
        for (const res of set) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      }
      sseStreams.clear();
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
