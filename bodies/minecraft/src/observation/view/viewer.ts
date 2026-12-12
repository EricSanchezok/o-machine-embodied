/**
 * Observation View (`observation/view/viewer.ts`) — Optional zero-native-canvas live 3D WebGL
 * `prismarine-viewer` HTTP + Socket.IO + SSE server featuring a 60 FPS browser-side cinema camera
 * gimbal, instant virtual camera overrides for on-demand multi-angle VLM vision, and dynamic
 * Minecraft sky/weather WebGL atmosphere without patching `node_modules`.
 *
 * Responsibility: Render live 3D visual streams of the observed Mineflayer world.
 * Non-responsibility: Does NOT control avatar gameplay actions, modify world records, or own
 * session transport lifecycle.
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
  /** Triggers a visible 60 FPS melee sword slash arc + hit-flash FX in the 3D WebGL viewer. */
  notifyCombatSwing(targetPos?: { x: number; y: number; z: number }): void;
  /** Triggers a visible 60 FPS parabolic flying arrow + impact FX in the 3D WebGL viewer. */
  notifyArrowShot(
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ): void;
  /** Returns current sky/weather atmosphere state derived from the live Minecraft world. */
  getAtmosphere(): AtmosphereState;
  /** Returns true if a client with `clientId` is currently connected via Socket.IO. */
  hasClient(clientId: string): boolean;
  close(): void;
}

export interface SceneMobFx {
  id: number;
  name: string;
  pos: { x: number; y: number; z: number };
  yaw: number;
}

export interface ScenePlayerTagFx {
  username: string;
  pos: { x: number; y: number; z: number };
}

export interface SceneBedFx {
  key: string;
  pos: { x: number; y: number; z: number };
  yaw: number;
  colorHex: number;
}

export interface SelfAvatarFxState {
  visible: boolean;
  pos: { x: number; y: number; z: number };
  yaw: number;
  heldItem: string | null;
  offhandItem: string | null;
  isSleeping: boolean;
  bedPos: { x: number; y: number; z: number } | null;
  bedYaw: number;
  swingSeq: number;
  swingTarget: { x: number; y: number; z: number } | null;
  shotSeq: number;
  shotFrom: { x: number; y: number; z: number } | null;
  shotTo: { x: number; y: number; z: number } | null;
  mobs: SceneMobFx[];
  players: ScenePlayerTagFx[];
  beds: SceneBedFx[];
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
  selfFx?: SelfAvatarFxState;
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

        var fx = {
          root: null,
          gearRig: null,
          rightHandPivot: null,
          weaponMeshes: {},
          shieldMesh: null,
          slashRing: null,
          hitFlash: null,
          hitPos: null,
          arrowGroup: null,
          arrowStreak: null,
          sleepRig: null,
          sleepTorso: null,
          zzzSprites: [],
          mobGroup: null,
          mobPool: {},
          tagGroup: null,
          tagPool: {},
          bedGroup: null,
          bedPool: {},
          lastFxMs: 0,
          hasPos: false,
          curPos: { x: 0, y: 0, z: 0 },
          curYaw: 0,
          lastSwingSeq: 0,
          swingTimer: 0,
          slashTimer: 0,
          hitTimer: 0,
          lastShotSeq: 0,
          arrowFlight: null
        };
        window.__omFx = fx;

        function makeBox(T, w, h, d, color, extra) {
          var matOpts = Object.assign({ color: color }, extra || {});
          return new T.Mesh(new T.BoxGeometry(w, h, d), new T.MeshBasicMaterial(matOpts));
        }

        function makeNametagSprite(T, username) {
          var c = document.createElement('canvas');
          c.width = 256;
          c.height = 52;
          var ctx = c.getContext('2d');
          ctx.clearRect(0, 0, 256, 52);
          ctx.font = '600 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
          var tw = Math.min(228, Math.max(76, ctx.measureText(username).width + 26));
          var rx = (256 - tw) / 2;
          ctx.fillStyle = 'rgba(10, 14, 24, 0.56)';
          ctx.beginPath();
          var r = 8;
          ctx.moveTo(rx + r, 6);
          ctx.lineTo(rx + tw - r, 6);
          ctx.quadraticCurveTo(rx + tw, 6, rx + tw, 6 + r);
          ctx.lineTo(rx + tw, 46 - r);
          ctx.quadraticCurveTo(rx + tw, 46, rx + tw - r, 46);
          ctx.lineTo(rx + r, 46);
          ctx.quadraticCurveTo(rx, 46, rx, 46 - r);
          ctx.lineTo(rx, 6 + r);
          ctx.quadraticCurveTo(rx, 6, rx + r, 6);
          ctx.closePath();
          ctx.fill();
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(username, 128, 27);
          var tex = new T.CanvasTexture(c);
          var mat = new T.SpriteMaterial({
            map: tex,
            transparent: true,
            depthWrite: false,
            alphaTest: 0.01
          });
          var sp = new T.Sprite(mat);
          sp.__omOwned = true;
          sp.scale.set(1.52, 0.31, 1);
          return sp;
        }

        function makeZombieFaceMat(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#567d46';
          ctx.fillRect(0, 0, 64, 64);
          // Subtle Minecraft zombie pixel texture noise
          ctx.fillStyle = '#476939';
          ctx.fillRect(0, 0, 64, 10);
          ctx.fillRect(8, 12, 8, 8);
          ctx.fillRect(48, 16, 8, 8);
          ctx.fillStyle = '#648f52';
          ctx.fillRect(16, 8, 16, 8);
          ctx.fillRect(40, 48, 16, 8);
          // Iconic hollow dark square Zombie eyes
          ctx.fillStyle = '#141f11';
          ctx.fillRect(8, 28, 16, 10);
          ctx.fillRect(40, 28, 16, 10);
          // Nose & dark zombie frown
          ctx.fillStyle = '#3c5930';
          ctx.fillRect(26, 36, 12, 8);
          ctx.fillStyle = '#25381e';
          ctx.fillRect(20, 48, 24, 8);
          var faceTex = new T.CanvasTexture(c);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var greenMat = new T.MeshBasicMaterial({ color: 0x4f753f });
          var darkGreenMat = new T.MeshBasicMaterial({ color: 0x426334 });
          var faceMat = new T.MeshBasicMaterial({ map: faceTex });
          // -Z (index 5) is forward!
          return [greenMat, greenMat, darkGreenMat, darkGreenMat, greenMat, faceMat];
        }

        function makeCreeperFaceMat(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#4ea844';
          ctx.fillRect(0, 0, 64, 64);
          // Classic Minecraft speckled Creeper camouflage pixels
          var shades = ['#3e8e35', '#68be5e', '#8bd480', '#387e30'];
          for (var py = 0; py < 8; py++) {
            for (var px = 0; px < 8; px++) {
              if ((px * 7 + py * 13) % 3 === 0) {
                ctx.fillStyle = shades[(px + py * 3) % shades.length];
                ctx.fillRect(px * 8, py * 8, 8, 8);
              }
            }
          }
          // Iconic black Creeper face (2 square eyes + nose + sad frowning mouth)
          ctx.fillStyle = '#0d140c';
          ctx.fillRect(8, 16, 16, 16);
          ctx.fillRect(40, 16, 16, 16);
          ctx.fillRect(24, 32, 16, 12);
          ctx.fillRect(16, 40, 32, 12);
          ctx.fillRect(16, 48, 8, 12);
          ctx.fillRect(40, 48, 8, 12);
          var faceTex = new T.CanvasTexture(c);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var sideMat = new T.MeshBasicMaterial({ color: 0x4ea844 });
          var topMat = new T.MeshBasicMaterial({ color: 0x5cb852 });
          var faceMat = new T.MeshBasicMaterial({ map: faceTex });
          return [sideMat, sideMat, topMat, sideMat, sideMat, faceMat];
        }

        function buildCustomMob(T, kind) {
          var g = new T.Group();
          var tintTargets = [];
          function reg(mesh) {
            if (Array.isArray(mesh.material)) {
              mesh.material.forEach(function(m) { tintTargets.push({ mat: m, base: m.color.getHex() }); });
            } else if (mesh.material && mesh.material.color) {
              tintTargets.push({ mat: mesh.material, base: mesh.material.color.getHex() });
            }
            return mesh;
          }

          var legs = [];
          var arms = [];
          if (kind === 'creeper') {
            var cHead = reg(new T.Mesh(new T.BoxGeometry(0.50, 0.50, 0.50), makeCreeperFaceMat(T)));
            cHead.position.set(0, 1.44, 0);
            var cBody = reg(makeBox(T, 0.46, 0.76, 0.28, 0x4aa140));
            cBody.position.set(0, 0.82, 0);
            var legOffsets = [[-0.13, -0.22], [0.13, -0.22], [-0.13, 0.22], [0.13, 0.22]];
            for (var li = 0; li < 4; li++) {
              var pivot = new T.Group();
              pivot.position.set(legOffsets[li][0], 0.44, legOffsets[li][1]);
              var lMesh = reg(makeBox(T, 0.22, 0.44, 0.22, li % 2 === 0 ? 0x3e8c35 : 0x4ca642));
              lMesh.position.set(0, -0.22, 0);
              pivot.add(lMesh);
              g.add(pivot);
              legs.push(pivot);
            }
            g.add(cHead, cBody);
          } else if (kind === 'skeleton' || kind === 'stray') {
            var skHead = reg(makeBox(T, 0.48, 0.48, 0.48, 0xd8d8d0));
            skHead.position.set(0, 1.66, 0);
            var skBody = reg(makeBox(T, 0.44, 0.70, 0.22, 0xc8c8be));
            skBody.position.set(0, 1.07, 0);
            var skLegL = new T.Group();
            skLegL.position.set(-0.12, 0.72, 0);
            var skLegLM = reg(makeBox(T, 0.14, 0.72, 0.14, 0xd2d2c8));
            skLegLM.position.set(0, -0.36, 0);
            skLegL.add(skLegLM);
            var skLegR = new T.Group();
            skLegR.position.set(0.12, 0.72, 0);
            var skLegRM = reg(makeBox(T, 0.14, 0.72, 0.14, 0xd2d2c8));
            skLegRM.position.set(0, -0.36, 0);
            skLegR.add(skLegRM);
            legs.push(skLegL, skLegR);
            g.add(skHead, skBody, skLegL, skLegR);
          } else {
            // Upright pixel-faithful Minecraft Zombie (head + torn teal shirt + outstretched zombie arms + indigo legs!)
            var zHead = reg(new T.Mesh(new T.BoxGeometry(0.50, 0.50, 0.50), makeZombieFaceMat(T)));
            zHead.position.set(0, 1.66, 0);
            var zBody = reg(makeBox(T, 0.50, 0.72, 0.26, 0x118d99));
            zBody.position.set(0, 1.06, 0);
            // Two outstretched horizontal zombie arms reaching forward along -Z!
            for (var ai = -1; ai <= 1; ai += 2) {
              var aPivot = new T.Group();
              aPivot.position.set(ai * 0.36, 1.32, 0);
              var sleeve = reg(makeBox(T, 0.22, 0.22, 0.28, 0x118d99));
              sleeve.position.set(0, 0, -0.10);
              var forearm = reg(makeBox(T, 0.22, 0.22, 0.44, 0x527a42));
              forearm.position.set(0, 0, -0.44);
              aPivot.add(sleeve, forearm);
              g.add(aPivot);
              arms.push(aPivot);
            }
            for (var zi = -1; zi <= 1; zi += 2) {
              var lPivot = new T.Group();
              lPivot.position.set(zi * 0.13, 0.72, 0);
              var pant = reg(makeBox(T, 0.23, 0.60, 0.24, 0x3b409e));
              pant.position.set(0, -0.30, 0);
              var shoe = reg(makeBox(T, 0.23, 0.12, 0.24, 0x4b5563));
              shoe.position.set(0, -0.66, 0);
              lPivot.add(pant, shoe);
              g.add(lPivot);
              legs.push(lPivot);
            }
            g.add(zHead, zBody);
          }
          g.__omTintTargets = tintTargets;
          g.__omLegs = legs;
          g.__omArms = arms;
          g.__omKind = kind;
          return g;
        }

        function buildVoxelBed(T, blanketHex) {
          var g = new T.Group();
          // 4 Oak Wood Legs
          var legPos = [[-0.39, -0.39], [0.39, -0.39], [-0.39, 1.39], [0.39, 1.39]];
          for (var i = 0; i < 4; i++) {
            var leg = makeBox(T, 0.18, 0.22, 0.18, 0x855c33);
            leg.position.set(legPos[i][0], 0.11, legPos[i][1]);
            g.add(leg);
          }
          // Oak Wood Bed Frame
          var frame = makeBox(T, 0.98, 0.14, 1.98, 0x9e6f3f);
          frame.position.set(0, 0.25, 0.50);
          // Cozy Mattress & Blanket (top sits cleanly at y = 0.57, exact match for horizontal sleeping Steve!)
          var mattress = makeBox(T, 0.98, 0.25, 1.98, blanketHex || 0xf3f5f8);
          mattress.position.set(0, 0.445, 0.50);
          // Lower quilt fold accent for crisp depth under night lighting
          var quilt = makeBox(T, 0.99, 0.05, 1.30, 0xe2e8f0);
          quilt.position.set(0, 0.555, 0.80);
          // Fluffy White Pillow at head end (-Z)
          var pillow = makeBox(T, 0.84, 0.08, 0.44, 0xffffff);
          pillow.position.set(0, 0.585, -0.18);
          g.add(frame, mattress, quilt, pillow);
          return g;
        }

        function makeSleepingSteveHeadMat(T) {
          var faceCanvas = document.createElement('canvas');
          faceCanvas.width = 64;
          faceCanvas.height = 64;
          var ctx = faceCanvas.getContext('2d');
          ctx.fillStyle = '#c89270';
          ctx.fillRect(0, 0, 64, 64);
          // Brown hair fringe at top of forehead
          ctx.fillStyle = '#4a2e1b';
          ctx.fillRect(0, 0, 64, 16);
          ctx.fillRect(0, 16, 8, 8);
          ctx.fillRect(56, 16, 8, 8);
          // Peacefully closed dark eyelids
          ctx.fillStyle = '#3b2416';
          ctx.fillRect(10, 30, 16, 4);
          ctx.fillRect(38, 30, 16, 4);
          // Nose & subtle peaceful smile
          ctx.fillStyle = '#ad7757';
          ctx.fillRect(28, 36, 8, 8);
          ctx.fillStyle = '#6e4530';
          ctx.fillRect(22, 48, 20, 4);
          var faceTex = new T.CanvasTexture(faceCanvas);
          faceTex.magFilter = T.NearestFilter;
          faceTex.minFilter = T.NearestFilter;
          var hairMat = new T.MeshBasicMaterial({ color: 0x4a2e1b });
          var skinMat = new T.MeshBasicMaterial({ color: 0xc08a68 });
          var topMat = new T.MeshBasicMaterial({ map: faceTex });
          // BoxGeometry face order: +x, -x, +y (top=face looking skyward), -y, +z (chin), -z (crown)
          return [hairMat, hairMat, topMat, hairMat, skinMat, hairMat];
        }

        function makeZzzTexture(T) {
          var c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          var ctx = c.getContext('2d');
          ctx.clearRect(0, 0, 64, 64);
          ctx.font = 'bold 46px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineWidth = 7;
          ctx.strokeStyle = 'rgba(15, 23, 42, 0.78)';
          ctx.strokeText('Z', 32, 34);
          ctx.fillStyle = '#f8fafc';
          ctx.fillText('Z', 32, 34);
          return new T.CanvasTexture(c);
        }

        function buildWeaponGroup(T, kind, bladeColor) {
          var g = new T.Group();
          if (kind === 'sword') {
            var hilt = makeBox(T, 0.07, 0.24, 0.07, 0x5c3a21);
            hilt.position.set(0, 0.02, 0);
            var guard = makeBox(T, 0.08, 0.08, 0.34, 0x7c8594);
            guard.position.set(0, 0.16, 0);
            var blade = makeBox(T, 0.06, 0.78, 0.14, bladeColor);
            blade.position.set(0, 0.58, 0);
            var tip = makeBox(T, 0.055, 0.14, 0.09, bladeColor);
            tip.position.set(0, 1.02, 0);
            g.add(hilt, guard, blade, tip);
            g.rotation.x = -0.68;
          } else if (kind === 'bow') {
            var stave1 = makeBox(T, 0.06, 0.32, 0.06, 0x6b4423);
            stave1.position.set(0, 0.32, -0.14);
            stave1.rotation.x = 0.55;
            var staveMid = makeBox(T, 0.06, 0.34, 0.06, 0x7a4e28);
            staveMid.position.set(0, 0.06, -0.24);
            var stave2 = makeBox(T, 0.06, 0.32, 0.06, 0x6b4423);
            stave2.position.set(0, -0.20, -0.14);
            stave2.rotation.x = -0.55;
            var str = makeBox(T, 0.02, 0.88, 0.02, 0xefeadd);
            str.position.set(0, 0.06, -0.02);
            var shaft = makeBox(T, 0.035, 0.035, 0.72, 0x8b5e34);
            shaft.position.set(0, 0.06, -0.28);
            var head = makeBox(T, 0.06, 0.06, 0.12, 0xe2e8f0);
            head.position.set(0, 0.06, -0.66);
            var fletch = makeBox(T, 0.09, 0.09, 0.10, 0xf8fafc);
            fletch.position.set(0, 0.06, 0.04);
            g.add(stave1, staveMid, stave2, str, shaft, head, fletch);
          } else if (kind === 'pickaxe') {
            var handle = makeBox(T, 0.06, 0.72, 0.06, 0x6b4423);
            handle.position.set(0, 0.32, 0);
            var headTop = makeBox(T, 0.08, 0.10, 0.56, bladeColor);
            headTop.position.set(0, 0.66, 0);
            var prongA = makeBox(T, 0.075, 0.14, 0.10, bladeColor);
            prongA.position.set(0, 0.56, -0.26);
            var prongB = makeBox(T, 0.075, 0.14, 0.10, bladeColor);
            prongB.position.set(0, 0.56, 0.26);
            g.add(handle, headTop, prongA, prongB);
            g.rotation.x = -0.62;
          } else if (kind === 'axe') {
            var aHandle = makeBox(T, 0.06, 0.72, 0.06, 0x6b4423);
            aHandle.position.set(0, 0.32, 0);
            var aBlade = makeBox(T, 0.08, 0.30, 0.28, bladeColor);
            aBlade.position.set(0, 0.56, -0.14);
            g.add(aHandle, aBlade);
            g.rotation.x = -0.62;
          } else if (kind === 'torch') {
            var stick = makeBox(T, 0.08, 0.48, 0.08, 0x7c4d25);
            stick.position.set(0, 0.22, 0);
            var flame = makeBox(T, 0.11, 0.14, 0.11, 0xffc83d);
            flame.position.set(0, 0.50, 0);
            g.add(stick, flame);
            g.rotation.x = -0.35;
          }
          return g;
        }

        function ensureFxObjects(scene) {
          var T = window.THREE;
          if (!T || !scene) return false;
          if (fx.root && fx.root.parent === scene) return true;
          fx.root = new T.Group();
          fx.root.name = 'om_avatar_fx_root';

          // 1. Standing Avatar Held Gear Rig
          fx.gearRig = new T.Group();
          fx.rightHandPivot = new T.Group();
          fx.rightHandPivot.position.set(0.39, 1.00, -0.16);
          fx.weaponMeshes = {
            sword_iron: buildWeaponGroup(T, 'sword', 0xe2e8f0),
            sword_diamond: buildWeaponGroup(T, 'sword', 0x38e8e0),
            sword_stone: buildWeaponGroup(T, 'sword', 0x9ca3af),
            sword_wood: buildWeaponGroup(T, 'sword', 0xb8844c),
            bow: buildWeaponGroup(T, 'bow', 0x6b4423),
            pick_iron: buildWeaponGroup(T, 'pickaxe', 0xe2e8f0),
            pick_stone: buildWeaponGroup(T, 'pickaxe', 0x9ca3af),
            pick_wood: buildWeaponGroup(T, 'pickaxe', 0xb8844c),
            axe_iron: buildWeaponGroup(T, 'axe', 0xdce4ee),
            torch: buildWeaponGroup(T, 'torch', 0xffc83d)
          };
          Object.keys(fx.weaponMeshes).forEach(function(k) {
            fx.weaponMeshes[k].visible = false;
            fx.rightHandPivot.add(fx.weaponMeshes[k]);
          });
          fx.gearRig.add(fx.rightHandPivot);

          // Left-hand Oak & Iron Shield
          var shield = new T.Group();
          var shieldWood = makeBox(T, 0.48, 0.88, 0.07, 0x9f7443);
          var shieldTrimTop = makeBox(T, 0.54, 0.08, 0.09, 0xcbd5e1);
          shieldTrimTop.position.set(0, 0.44, 0);
          var shieldTrimBot = makeBox(T, 0.54, 0.08, 0.09, 0xcbd5e1);
          shieldTrimBot.position.set(0, -0.44, 0);
          var shieldTrimL = makeBox(T, 0.07, 0.88, 0.09, 0xcbd5e1);
          shieldTrimL.position.set(-0.24, 0, 0);
          var shieldTrimR = makeBox(T, 0.07, 0.88, 0.09, 0xcbd5e1);
          shieldTrimR.position.set(0.24, 0, 0);
          var shieldBoss = makeBox(T, 0.16, 0.18, 0.11, 0xe2e8f0);
          shield.add(shieldWood, shieldTrimTop, shieldTrimBot, shieldTrimL, shieldTrimR, shieldBoss);
          shield.position.set(-0.42, 0.94, -0.28);
          shield.rotation.y = 0.42;
          shield.visible = false;
          fx.shieldMesh = shield;
          fx.gearRig.add(shield);
          fx.gearRig.visible = false;
          fx.root.add(fx.gearRig);

          // 2. Sword Slash Crescent Sweep Ring (theta centered at +PI/2 so rx=-PI/2 aims along -Z forward)
          var ringGeo = new T.RingGeometry(0.65, 1.38, 22, 1, 0.35, 2.44);
          var ringMat = new T.MeshBasicMaterial({
            color: 0xe6f8ff,
            transparent: true,
            opacity: 0,
            side: T.DoubleSide,
            depthWrite: false
          });
          fx.slashRing = new T.Mesh(ringGeo, ringMat);
          fx.slashRing.rotation.order = 'YXZ';
          fx.slashRing.visible = false;
          fx.root.add(fx.slashRing);

          // 3. Crimson Target Hit-Flash Aura
          fx.hitFlash = makeBox(T, 0.92, 1.92, 0.92, 0xff2222, {
            transparent: true,
            opacity: 0,
            depthWrite: false
          });
          fx.hitFlash.visible = false;
          fx.root.add(fx.hitFlash);

          // 4. Parabolic Flying Voxel Arrow + Golden Trail Streak
          var arrow = new T.Group();
          var aShaft = makeBox(T, 0.055, 0.055, 0.88, 0x8b5e34);
          var aTip = makeBox(T, 0.10, 0.10, 0.18, 0xf1f5f9);
          aTip.position.set(0, 0, 0.48);
          var aFletch = makeBox(T, 0.18, 0.18, 0.14, 0xffffff);
          aFletch.position.set(0, 0, -0.40);
          arrow.add(aShaft, aTip, aFletch);
          arrow.visible = false;
          fx.arrowGroup = arrow;
          fx.root.add(arrow);

          fx.arrowStreak = makeBox(T, 0.07, 0.07, 1.35, 0xffe066, {
            transparent: true,
            opacity: 0.72,
            depthWrite: false
          });
          fx.arrowStreak.visible = false;
          fx.root.add(fx.arrowStreak);

          // 5. Horizontal Sleeping Voxel Steve + Rising Zzz Sprites
          var sRig = new T.Group();
          var headMat = makeSleepingSteveHeadMat(T);
          var sHead = new T.Mesh(new T.BoxGeometry(0.48, 0.48, 0.48), headMat);
          sHead.position.set(0, 0.24, -0.06);
          var sTorso = makeBox(T, 0.48, 0.24, 0.68, 0x18a2b2);
          sTorso.position.set(0, 0.13, 0.50);
          fx.sleepTorso = sTorso;
          var sArmLSleeve = makeBox(T, 0.20, 0.22, 0.28, 0x18a2b2);
          sArmLSleeve.position.set(-0.34, 0.12, 0.30);
          var sArmLHand = makeBox(T, 0.20, 0.20, 0.40, 0xc89270);
          sArmLHand.position.set(-0.34, 0.11, 0.62);
          var sArmRSleeve = makeBox(T, 0.20, 0.22, 0.28, 0x18a2b2);
          sArmRSleeve.position.set(0.34, 0.12, 0.30);
          var sArmRHand = makeBox(T, 0.20, 0.20, 0.40, 0xc89270);
          sArmRHand.position.set(0.34, 0.11, 0.62);
          var sLegL = makeBox(T, 0.22, 0.22, 0.60, 0x3b44a8);
          sLegL.position.set(-0.12, 0.12, 1.14);
          var sLegR = makeBox(T, 0.22, 0.22, 0.60, 0x3b44a8);
          sLegR.position.set(0.12, 0.12, 1.14);
          var sBootL = makeBox(T, 0.22, 0.22, 0.14, 0x52525b);
          sBootL.position.set(-0.12, 0.12, 1.50);
          var sBootR = makeBox(T, 0.22, 0.22, 0.14, 0x52525b);
          sBootR.position.set(0.12, 0.12, 1.50);
          sRig.add(sHead, sTorso, sArmLSleeve, sArmLHand, sArmRSleeve, sArmRHand, sLegL, sLegR, sBootL, sBootR);

          var zTex = makeZzzTexture(T);
          fx.zzzSprites = [];
          for (var zi = 0; zi < 3; zi++) {
            var sm = new T.SpriteMaterial({ map: zTex, transparent: true, opacity: 0, depthWrite: false });
            var sp = new T.Sprite(sm);
            sp.__omOwned = true;
            sp.scale.set(0.34, 0.34, 1);
            sRig.add(sp);
            fx.zzzSprites.push(sp);
          }
          sRig.visible = false;
          fx.sleepRig = sRig;
          fx.root.add(sRig);

          // 6. Clean Custom Mobs, Nametag Pills & Visible 2-Block Minecraft Beds
          fx.mobGroup = new T.Group();
          fx.mobPool = {};
          fx.tagGroup = new T.Group();
          fx.tagPool = {};
          fx.bedGroup = new T.Group();
          fx.bedPool = {};
          fx.root.add(fx.mobGroup, fx.tagGroup, fx.bedGroup);

          scene.add(fx.root);
          return true;
        }

        function resolveWeaponKey(heldItem) {
          if (!heldItem) return null;
          if (heldItem === 'bow' || heldItem === 'crossbow') return 'bow';
          if (heldItem === 'diamond_sword' || heldItem === 'netherite_sword') return 'sword_diamond';
          if (heldItem === 'iron_sword' || heldItem === 'golden_sword') return 'sword_iron';
          if (heldItem === 'stone_sword') return 'sword_stone';
          if (heldItem === 'wooden_sword') return 'sword_wood';
          if (heldItem === 'iron_pickaxe' || heldItem === 'diamond_pickaxe' || heldItem === 'netherite_pickaxe') return 'pick_iron';
          if (heldItem === 'stone_pickaxe') return 'pick_stone';
          if (heldItem === 'wooden_pickaxe') return 'pick_wood';
          if (heldItem.indexOf('_axe') !== -1) return 'axe_iron';
          if (heldItem === 'torch' || heldItem === 'lantern') return 'torch';
          return null;
        }

        function updateAvatarFx(scene) {
          var f = gimbal.frame;
          var s = f && f.selfFx;
          if (!s || !ensureFxObjects(scene)) return;

          var now = performance.now();
          var dt = fx.lastFxMs > 0 ? Math.min(0.1, Math.max(0.001, (now - fx.lastFxMs) / 1000)) : 0.016;
          fx.lastFxMs = now;

          // Smoothly track companion avatar position & yaw
          if (!fx.hasPos) {
            fx.curPos = { x: s.pos.x, y: s.pos.y, z: s.pos.z };
            fx.curYaw = s.yaw;
            fx.hasPos = true;
          } else {
            var k = expK(dt, 0.045);
            fx.curPos.x += (s.pos.x - fx.curPos.x) * k;
            fx.curPos.y += (s.pos.y - fx.curPos.y) * k;
            fx.curPos.z += (s.pos.z - fx.curPos.z) * k;
            fx.curYaw = lerpAngleJs(fx.curYaw, s.yaw, k);
          }

          // 1. Standing Held Gear & Shield
          var showGear = Boolean(s.visible && !s.isSleeping);
          fx.gearRig.visible = showGear;
          if (showGear) {
            fx.gearRig.position.set(fx.curPos.x, fx.curPos.y, fx.curPos.z);
            fx.gearRig.rotation.y = fx.curYaw;
            var wKey = resolveWeaponKey(s.heldItem);
            Object.keys(fx.weaponMeshes).forEach(function(k) {
              fx.weaponMeshes[k].visible = k === wKey;
            });
            fx.shieldMesh.visible = s.offhandItem === 'shield';
          }

          // 2. Trigger new melee swing FX
          if (s.swingSeq && s.swingSeq !== fx.lastSwingSeq) {
            fx.lastSwingSeq = s.swingSeq;
            fx.swingTimer = 0.28;
            fx.slashTimer = 0.26;
            if (fx.slashRing) {
              var fwdX = -Math.sin(s.yaw);
              var fwdZ = -Math.cos(s.yaw);
              fx.slashRing.position.set(s.pos.x + fwdX * 0.78, s.pos.y + 1.08, s.pos.z + fwdZ * 0.78);
              fx.slashRing.rotation.set(-Math.PI / 2, s.yaw, 0);
              fx.slashRing.scale.set(0.85, 0.85, 1);
              fx.slashRing.visible = true;
            }
            if (s.swingTarget && fx.hitFlash) {
              fx.hitPos = { x: s.swingTarget.x, y: s.swingTarget.y, z: s.swingTarget.z };
              fx.hitFlash.position.set(s.swingTarget.x, s.swingTarget.y + 0.96, s.swingTarget.z);
              fx.hitTimer = 0.28;
              fx.hitFlash.visible = true;
            }
          }

          if (fx.swingTimer > 0) {
            fx.swingTimer = Math.max(0, fx.swingTimer - dt);
            var uSwing = 1 - fx.swingTimer / 0.28;
            var angle = uSwing < 0.2 ? 0.35 * (uSwing / 0.2)
              : uSwing < 0.65 ? 0.35 - 2.15 * ((uSwing - 0.2) / 0.45)
              : -1.80 * (1 - (uSwing - 0.65) / 0.35);
            fx.rightHandPivot.rotation.set(angle, 0, uSwing < 0.65 ? -0.22 * uSwing : 0);
          } else {
            fx.rightHandPivot.rotation.set(0, 0, 0);
          }

          if (fx.slashTimer > 0 && fx.slashRing) {
            fx.slashTimer = Math.max(0, fx.slashTimer - dt);
            var uSlash = 1 - fx.slashTimer / 0.26;
            fx.slashRing.material.opacity = 0.88 * (1 - uSlash);
            var sc = 0.82 + 0.52 * uSlash;
            fx.slashRing.scale.set(sc, sc, 1);
            fx.slashRing.visible = fx.slashTimer > 0;
          } else if (fx.slashRing) {
            fx.slashRing.visible = false;
          }

          // 3. Trigger new parabolic arrow shot FX
          if (s.shotSeq && s.shotSeq !== fx.lastShotSeq && s.shotFrom && s.shotTo) {
            fx.lastShotSeq = s.shotSeq;
            fx.arrowFlight = {
              from: { x: s.shotFrom.x, y: s.shotFrom.y, z: s.shotFrom.z },
              to: { x: s.shotTo.x, y: s.shotTo.y, z: s.shotTo.z },
              elapsed: 0,
              duration: 0.34,
              impacted: false
            };
          }

          if (fx.arrowFlight && fx.arrowGroup && fx.arrowStreak) {
            var af = fx.arrowFlight;
            af.elapsed += dt;
            var u = Math.min(1, af.elapsed / af.duration);
            var arc = Math.sin(u * Math.PI) * 0.48;
            var px = af.from.x + (af.to.x - af.from.x) * u;
            var py = af.from.y + (af.to.y - af.from.y) * u + arc;
            var pz = af.from.z + (af.to.z - af.from.z) * u;
            var uNext = Math.min(1, u + 0.06);
            var nx = af.from.x + (af.to.x - af.from.x) * uNext;
            var ny = af.from.y + (af.to.y - af.from.y) * uNext + Math.sin(uNext * Math.PI) * 0.48;
            var nz = af.from.z + (af.to.z - af.from.z) * uNext;
            fx.arrowGroup.position.set(px, py, pz);
            fx.arrowGroup.lookAt(nx, ny, nz);
            fx.arrowGroup.visible = true;

            var uPrev = Math.max(0, u - 0.14);
            var sx = af.from.x + (af.to.x - af.from.x) * uPrev;
            var sy = af.from.y + (af.to.y - af.from.y) * uPrev + Math.sin(uPrev * Math.PI) * 0.48;
            var sz = af.from.z + (af.to.z - af.from.z) * uPrev;
            fx.arrowStreak.position.set((px + sx) * 0.5, (py + sy) * 0.5, (pz + sz) * 0.5);
            fx.arrowStreak.lookAt(px, py, pz);
            fx.arrowStreak.visible = u > 0.04 && u < 0.98;

            if (u >= 0.90 && !af.impacted) {
              af.impacted = true;
              if (fx.hitFlash) {
                fx.hitPos = { x: af.to.x, y: af.to.y, z: af.to.z };
                fx.hitFlash.position.set(af.to.x, af.to.y + 0.35, af.to.z);
                fx.hitTimer = 0.32;
                fx.hitFlash.visible = true;
              }
            }
            if (af.elapsed >= af.duration) {
              fx.arrowGroup.visible = false;
              fx.arrowStreak.visible = false;
              fx.arrowFlight = null;
            }
          }

          if (fx.hitTimer > 0 && fx.hitFlash) {
            fx.hitTimer = Math.max(0, fx.hitTimer - dt);
            fx.hitFlash.material.opacity = 0.52 * (fx.hitTimer / 0.30);
            fx.hitFlash.visible = fx.hitTimer > 0;
          } else if (fx.hitFlash) {
            fx.hitFlash.visible = false;
          }

          // 4. Horizontal Sleeping Voxel Steve on White Bed Mattress + Rising Zzz
          var showSleep = Boolean(s.isSleeping && s.bedPos);
          fx.sleepRig.visible = showSleep;
          if (showSleep) {
            fx.sleepRig.position.set(s.bedPos.x, s.bedPos.y + 0.57, s.bedPos.z);
            fx.sleepRig.rotation.y = s.bedYaw || 0;
            var tSec = now / 1000;
            if (fx.sleepTorso) {
              fx.sleepTorso.scale.y = 1 + Math.sin(tSec * 2.2) * 0.06;
            }
            for (var i = 0; i < fx.zzzSprites.length; i++) {
              var sp = fx.zzzSprites[i];
              var phase = ((tSec * 0.42) + i * 0.333) % 1;
              sp.position.set(
                0.14 + Math.sin(phase * Math.PI * 2 + i) * 0.14,
                0.62 + phase * 1.45,
                -0.06 - phase * 0.12
              );
              var scZ = 0.24 + phase * 0.22;
              sp.scale.set(scZ, scZ, 1);
              sp.material.opacity = phase < 0.2 ? (phase / 0.2) * 0.92 : (1 - (phase - 0.2) / 0.8) * 0.92;
            }
          }

          // 5. Render Crisp Upright Animated Voxel Mobs (replaces prismarine-viewer collapsed zombie/creeper cubes)
          var T = window.THREE;
          var activeMobIds = {};
          var mobs = Array.isArray(s.mobs) ? s.mobs : [];
          var kMob = expK(dt, 0.05);
          var tNowSec = now / 1000;
          var hitFlashCapturedByMob = false;
          for (var mi = 0; mi < mobs.length; mi++) {
            var m = mobs[mi];
            var mid = String(m.id);
            activeMobIds[mid] = true;
            var rec = fx.mobPool[mid];
            if (!rec || rec.kind !== m.name) {
              if (rec) fx.mobGroup.remove(rec.mesh);
              var mesh = buildCustomMob(T, m.name);
              mesh.position.set(m.pos.x, m.pos.y, m.pos.z);
              mesh.rotation.y = m.yaw || 0;
              fx.mobGroup.add(mesh);
              rec = { kind: m.name, mesh: mesh, x: m.pos.x, y: m.pos.y, z: m.pos.z, yaw: m.yaw || 0, walkPhase: 0 };
              fx.mobPool[mid] = rec;
            }
            var dxm = m.pos.x - rec.x;
            var dzm = m.pos.z - rec.z;
            var speed = Math.hypot(dxm, dzm) / Math.max(0.016, dt);
            rec.x += (m.pos.x - rec.x) * kMob;
            rec.y += (m.pos.y - rec.y) * kMob;
            rec.z += (m.pos.z - rec.z) * kMob;
            rec.yaw = lerpAngleJs(rec.yaw, m.yaw || 0, kMob);
            rec.mesh.position.set(rec.x, rec.y, rec.z);
            rec.mesh.rotation.y = rec.yaw;

            // Smooth walking leg swing & eerie zombie arm bob
            if (speed > 0.35) {
              rec.walkPhase += dt * Math.min(12, speed * 2.2);
            }
            var swing = speed > 0.35 ? Math.sin(rec.walkPhase) * 0.55 : 0;
            var legs = rec.mesh.__omLegs || [];
            for (var li2 = 0; li2 < legs.length; li2++) {
              legs[li2].rotation.x = (li2 % 2 === 0 ? 1 : -1) * swing;
            }
            var arms = rec.mesh.__omArms || [];
            for (var ai2 = 0; ai2 < arms.length; ai2++) {
              arms[ai2].rotation.x = Math.sin(tNowSec * 3.5 + ai2) * 0.08;
            }

            // Vanilla-authentic crimson damage tint on hit!
            var isHit = false;
            if (fx.hitTimer > 0 && fx.hitPos) {
              var hd = Math.hypot(rec.x - fx.hitPos.x, rec.z - fx.hitPos.z);
              if (hd < 2.2) {
                isHit = true;
                hitFlashCapturedByMob = true;
              }
            }
            var tints = rec.mesh.__omTintTargets || [];
            for (var ti = 0; ti < tints.length; ti++) {
              tints[ti].mat.color.setHex(isHit ? 0xff4242 : tints[ti].base);
            }
          }
          // When a custom mob shows native crimson body tint, hide the coarse translucent box overlay!
          if (hitFlashCapturedByMob && fx.hitFlash) {
            fx.hitFlash.visible = false;
          }
          Object.keys(fx.mobPool).forEach(function(id) {
            if (!activeMobIds[id]) {
              fx.mobGroup.remove(fx.mobPool[id].mesh);
              delete fx.mobPool[id];
            }
          });

          // 6. Crisp Minecraft Nametag Pills (depthWrite: false -> ZERO sky-colored head holes!)
          var activeTags = {};
          var players = Array.isArray(s.players) ? s.players : [];
          for (var pi = 0; pi < players.length; pi++) {
            var pl = players[pi];
            var u = pl.username;
            activeTags[u] = true;
            var tagSp = fx.tagPool[u];
            if (!tagSp) {
              tagSp = makeNametagSprite(T, u);
              fx.tagGroup.add(tagSp);
              fx.tagPool[u] = tagSp;
            }
            tagSp.position.set(pl.pos.x, pl.pos.y + 2.16, pl.pos.z);
          }
          Object.keys(fx.tagPool).forEach(function(u) {
            if (!activeTags[u]) {
              fx.tagGroup.remove(fx.tagPool[u]);
              delete fx.tagPool[u];
            }
          });

          // 7. Visible 2-Block 3D Minecraft Beds (prismarine-viewer omits Bed BlockEntities!)
          var activeBeds = {};
          var beds = Array.isArray(s.beds) ? s.beds : [];
          for (var bi = 0; bi < beds.length; bi++) {
            var b = beds[bi];
            activeBeds[b.key] = true;
            var bedMesh = fx.bedPool[b.key];
            if (!bedMesh) {
              bedMesh = buildVoxelBed(T, b.colorHex);
              fx.bedGroup.add(bedMesh);
              fx.bedPool[b.key] = bedMesh;
            }
            bedMesh.position.set(b.pos.x, b.pos.y, b.pos.z);
            bedMesh.rotation.y = b.yaw || 0;
          }
          Object.keys(fx.bedPool).forEach(function(bk) {
            if (!activeBeds[bk]) {
              fx.bedGroup.remove(fx.bedPool[bk]);
              delete fx.bedPool[bk];
            }
          });

          // Defensively hide any legacy prismarine-viewer Sprite (which lacks depthWrite:false & punches sky holes)
          if (scene.traverse) {
            scene.traverse(function(obj) {
              if (obj && obj.isSprite && !obj.__omOwned && obj.visible) {
                obj.visible = false;
              }
            });
          }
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
                  if (this && this.isScene && !this.__omInFx) {
                    window.__omScene = this;
                    this.__omInFx = true;
                    try { updateAvatarFx(this); } catch (e) {} finally { this.__omInFx = false; }
                  }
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

  let swingSeq = 0;
  let lastSwingTarget: { x: number; y: number; z: number } | null = null;
  let shotSeq = 0;
  let lastShotFrom: { x: number; y: number; z: number } | null = null;
  let lastShotTo: { x: number; y: number; z: number } | null = null;

  const resolveBedSleepTransform = (): {
    bedPos: { x: number; y: number; z: number } | null;
    bedYaw: number;
  } => {
    if (!bot.isSleeping || !bot.entity) return { bedPos: null, bedYaw: 0 };
    const headBed =
      bot.findBlock({
        matching: (b) => b.name.endsWith("_bed"),
        useExtraInfo: (b) => {
          const props = (b as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.();
          return props?.["part"] === "head";
        },
        maxDistance: 5,
      }) ??
      bot.findBlock({
        matching: (b) => b.name.endsWith("_bed"),
        maxDistance: 4,
      });
    if (!headBed) {
      const p = bot.entity.position;
      return { bedPos: { x: p.x, y: Math.floor(p.y), z: p.z }, bedYaw: 0 };
    }
    const props = (headBed as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {};
    const facing = String(props["facing"] ?? "north");
    const bedYaw =
      facing === "south"
        ? Math.PI
        : facing === "west"
          ? Math.PI / 2
          : facing === "east"
            ? -Math.PI / 2
            : 0;
    return {
      bedPos: {
        x: headBed.position.x + 0.5,
        y: headBed.position.y,
        z: headBed.position.z + 0.5,
      },
      bedYaw,
    };
  };

  const CUSTOM_MOB_TYPES = new Set(["zombie", "husk", "drowned", "creeper", "skeleton", "stray"]);

  const BED_COLOR_HEX: Record<string, number> = {
    white_bed: 0xf4f6f8,
    red_bed: 0xd93838,
    blue_bed: 0x3b6cd4,
    light_blue_bed: 0x67b7e8,
    green_bed: 0x4b8a3b,
    yellow_bed: 0xf0c83c,
    orange_bed: 0xe87b2c,
    pink_bed: 0xee8db2,
    purple_bed: 0x8b46bd,
    black_bed: 0x262930,
  };

  let cachedBeds: SceneBedFx[] = [];
  let lastBedScanMs = 0;

  const scanNearbyBeds = (): SceneBedFx[] => {
    const now = Date.now();
    if (now - lastBedScanMs < 400 || !bot.entity) return cachedBeds;
    lastBedScanMs = now;
    const found: SceneBedFx[] = [];
    try {
      const positions = bot.findBlocks({
        matching: (b) => b.name.endsWith("_bed"),
        maxDistance: 28,
        count: 16,
      });
      for (const bp of positions) {
        const blk = bot.blockAt(bp);
        if (!blk) continue;
        const props =
          (blk as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {};
        if (props["part"] !== "head") continue;
        const facing = String(props["facing"] ?? "north");
        const yaw =
          facing === "south"
            ? Math.PI
            : facing === "west"
              ? Math.PI / 2
              : facing === "east"
                ? -Math.PI / 2
                : 0;
        found.push({
          key: `${bp.x},${bp.y},${bp.z}`,
          pos: { x: bp.x + 0.5, y: bp.y, z: bp.z + 0.5 },
          yaw,
          colorHex: BED_COLOR_HEX[blk.name] ?? 0xf4f6f8,
        });
      }
    } catch {
      // ignore transient world scan error
    }
    cachedBeds = found;
    return cachedBeds;
  };

  const buildSelfFx = (showSelf: boolean): SelfAvatarFxState | undefined => {
    if (!bot.entity) return undefined;
    const pos = bot.entity.position;
    const isSleeping = Boolean(bot.isSleeping);
    const { bedPos, bedYaw } = resolveBedSleepTransform();
    const offhandSlot =
      typeof (bot as unknown as { getEquipmentDestSlot?: (s: string) => number }).getEquipmentDestSlot === "function"
        ? (bot as unknown as { getEquipmentDestSlot: (s: string) => number }).getEquipmentDestSlot("off-hand")
        : 45;
    const offhandItem = bot.inventory?.slots?.[offhandSlot]?.name ?? null;

    const mobs: SceneMobFx[] = [];
    const players: ScenePlayerTagFx[] = [];
    if (showSelf && !isSleeping && bot.username) {
      players.push({ username: bot.username, pos: { x: pos.x, y: pos.y, z: pos.z } });
    }
    for (const ent of Object.values(bot.entities ?? {})) {
      if (!ent || !ent.isValid || !ent.position || ent === bot.entity) continue;
      if (ent.position.distanceTo(pos) > 42) continue;
      const eName = String(ent.name ?? "").toLowerCase();
      if (CUSTOM_MOB_TYPES.has(eName)) {
        mobs.push({
          id: ent.id,
          name: eName,
          pos: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
          yaw: typeof ent.yaw === "number" ? ent.yaw : 0,
        });
      } else if (ent.type === "player" && ent.username) {
        players.push({
          username: ent.username,
          pos: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
        });
      }
    }

    return {
      visible: showSelf,
      pos: { x: pos.x, y: pos.y, z: pos.z },
      yaw: bot.entity.yaw,
      heldItem: bot.heldItem?.name ?? null,
      offhandItem,
      isSleeping,
      bedPos,
      bedYaw,
      swingSeq,
      swingTarget: lastSwingTarget,
      shotSeq,
      shotFrom: lastShotFrom,
      shotTo: lastShotTo,
      mobs,
      players,
      beds: scanNearbyBeds(),
    };
  };

  const notifyCombatSwing = (targetPos?: { x: number; y: number; z: number }): void => {
    swingSeq += 1;
    lastSwingTarget = targetPos ? { x: targetPos.x, y: targetPos.y, z: targetPos.z } : null;
    for (const entry of clients.values()) {
      if (entry.clientId === "vision_cdp") continue;
      entry.emitCurrentPose(false);
    }
  };

  const notifyArrowShot = (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ): void => {
    shotSeq += 1;
    lastShotFrom = { x: from.x, y: from.y, z: from.z };
    lastShotTo = { x: to.x, y: to.y, z: to.z };
    for (const entry of clients.values()) {
      if (entry.clientId === "vision_cdp") continue;
      entry.emitCurrentPose(false);
    }
  };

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
    // Filter prismarine-viewer's broken collapsed mob meshes & Z-buffer-punching username Sprites
    // (rendered cleanly at 60 FPS in our browser Three.js layer instead).
    const suppressedEntityIds = new Set<number | string>();
    const filteredEmit = (event: string, data: unknown) => {
      if (event === "entity" && data && typeof data === "object") {
        const rec = data as Record<string, unknown>;
        const id = rec["id"] as number | string | undefined;
        const name = typeof rec["name"] === "string" ? rec["name"].toLowerCase() : "";
        if (id !== undefined && name && CUSTOM_MOB_TYPES.has(name)) {
          suppressedEntityIds.add(id);
          return;
        }
        if (id !== undefined && suppressedEntityIds.has(id)) {
          if (rec["delete"]) suppressedEntityIds.delete(id);
          return;
        }
        if (rec["username"] !== undefined) {
          const { username: _omit, ...clean } = rec;
          socket.emit(event, clean);
          return;
        }
      }
      socket.emit(event, data);
    };
    const worldViewSocket = new Proxy(socket, {
      get(target, prop, receiver) {
        if (prop === "emit") return filteredEmit;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const worldView = new WorldView(bot.world, viewDistance, bot.entity.position, worldViewSocket);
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
      // Hide standing prismarine-viewer avatar while sleeping so our horizontal sleeping voxel Steve lies cleanly on the bed.
      const effectiveShow = showSelf && !bot.isSleeping;
      if (effectiveShow) {
        socket.emit("entity", {
          id: "om_self_avatar",
          name: "player",
          pos: bot.entity.position,
          width: 0.6,
          height: 1.8,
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
          selfFx: buildSelfFx(entry.override.showSelf),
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
          selfFx: buildSelfFx(false),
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
          selfFx: buildSelfFx(true),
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
        const fxDirX = -Math.sin(entry.followState.azimuthYaw);
        const fxDirZ = -Math.cos(entry.followState.azimuthYaw);
        const rx = Math.cos(entry.followState.azimuthYaw);
        const rz = -Math.sin(entry.followState.azimuthYaw);
        const dist = entry.mode === "overview" ? 9.5 : entry.followState.distance;
        const height = entry.mode === "overview" ? 9.5 : entry.followState.height;
        const side = entry.mode === "overview" ? dist * 0.52 : 0.65;
        const frac = entry.followState.boomFraction;
        const selfFx = buildSelfFx(true);
        const focusTarget =
          selfFx?.isSleeping && selfFx.bedPos
            ? { x: selfFx.bedPos.x, y: selfFx.bedPos.y + 0.75, z: selfFx.bedPos.z }
            : raw.lookAt;
        const smoothEye = {
          x: pos.x + (-fxDirX * dist + rx * side) * frac,
          y: pos.y + 1.4 + height * frac,
          z: pos.z + (-fxDirZ * dist + rz * side) * frac,
        };
        const smoothAngles = computeLookAngles(smoothEye, focusTarget);
        syncSelfAvatar(true);
        pushSseFrame(entry.clientId, {
          mode: entry.mode,
          instant: instantSnap || entry.clientId === "vision_cdp",
          eyePos: smoothEye,
          lookAt: focusTarget,
          yaw: smoothAngles.yaw,
          pitch: smoothAngles.pitch,
          selfFx,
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
    notifyCombatSwing,
    notifyArrowShot,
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
