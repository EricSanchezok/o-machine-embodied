/**
 * Observation View (`observation/view/viewer.ts`) — Zero-idle-CPU live 3D WebGL
 * `prismarine-viewer` HTTP + Socket.IO + SSE server featuring a 60 FPS browser-side cinema camera
 * gimbal, on-demand virtual camera overrides for headless VLM vision, and dynamic Minecraft
 * sky/weather WebGL atmosphere without patching `node_modules`.
 *
 * Responsibility: Render live 3D visual streams of the observed Mineflayer world while spending
 * zero background polling CPU when no interactive human viewer tab is attached.
 * Non-responsibility: Does NOT control avatar gameplay actions, modify world records, or own
 * session transport lifecycle.
 */

import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { eyeHeight } from "../read/self.js";
import { sampleAvatarBlockLight } from "../read/sensors.js";
import { PlayerSkinCache } from "./player_skins.js";
import { surfaceSampler, type SceneSurface, type MapCache } from "./scene_surfaces.js";
import { ViewerRegistry } from "./viewer_registry.js";
import { encodeViewerWorker } from "./viewer_worker.js";
import { buildCustomIndexHtml, viewerEntry } from "./viewer_client_script.js";

const require = createRequire(import.meta.url);
import {Horizon,type HorizonOptions} from "./horizon.js";
const MAX_CAMERA_MODE_BODY_BYTES = 64 * 1024;

export type ViewerCameraMode = "first_person" | "overview" | "third_person" | "orbit_overview";

export interface VirtualCameraPose {
  /** Desired world-space camera eye position (viewer subtracts 1.6 internally for Three.js). */
  eyePos: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  /** Whether to render the companion's own player avatar mesh (false in first-person). */
  showSelf: boolean;
  captureId?: number;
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
  ownSkin?():ReturnType<PlayerSkinCache["getSkinPng"]>;
  terrainStats?(): Horizon["stats"]|undefined;
  coverage?(): ReturnType<ViewerRegistry["coverage"]>;
  /** Returns true if the 20 Hz interactive push loop is actively running. */
  isPollingActive(): boolean;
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
  skinVer?: string | null;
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
  surfaces?: SceneSurface[];
}

interface CinemaTelemetryFrame {
  horizon?: ReturnType<Horizon["frame"]>;
  captureId?: number;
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
 * Pure deterministic Minecraft time-of-day, weather & local `blockLight` -> WebGL sky color + mood mapping.
 * When standing in torch/lantern-lit areas at night (`localBlockLight >= 8`), lifts canvas brightness
 * so illuminated rooms and villages render clearly in headless VLM captures.
 */
export function computeAtmosphereState(
  timeOfDay: number,
  weather: "clear" | "rain" | "thunder",
  localBlockLight?: number | null,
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
  const litNightFilter =
    typeof localBlockLight === "number" && localBlockLight >= 12
      ? "brightness(0.94) contrast(1.03)"
      : typeof localBlockLight === "number" && localBlockLight >= 8
        ? "brightness(0.80) contrast(1.05)"
        : null;

  if (weather === "thunder") {
    return {
      timePhase,
      weather,
      skyRgb: timePhase === "night" ? [0.05, 0.07, 0.13] : [0.28, 0.33, 0.40],
      canvasFilter:
        timePhase === "night"
          ? (litNightFilter ?? "brightness(0.58) contrast(1.08)")
          : "brightness(0.78) saturate(0.85)",
      label: `Thunderstorm (${timePhase})`,
    };
  }
  if (weather === "rain") {
    return {
      timePhase,
      weather,
      skyRgb: timePhase === "night" ? [0.06, 0.09, 0.16] : [0.44, 0.52, 0.60],
      canvasFilter:
        timePhase === "night"
          ? (litNightFilter ?? "brightness(0.62) contrast(1.05)")
          : "brightness(0.86) saturate(0.88)",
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
        canvasFilter: litNightFilter ?? "brightness(0.62) contrast(1.08) saturate(0.92)",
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
      const shift = expDampAlpha(dtSec, 1.5);
      anchorPos = {
        x: anchorPos.x + dx * shift,
        y: botPos.y,
        z: anchorPos.z + dz * shift,
      };
    }
  }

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

  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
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
  return Boolean(
    v && typeof (v as OrbitCenter).x === "number" && typeof (v as OrbitCenter).z === "number",
  );
}

export async function startPrismarineViewer(
  bot: Bot,
  port: number,
  defaultCamera: ViewerCameraMode | boolean = "first_person",
  viewDistance = 6,
  maps?: MapCache,
  horizonOptions?:HorizonOptions,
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
    handshake?: {
      headers?: Record<string, string | undefined>;
      query?: Record<string, string | undefined>;
    };
    emit(event: string, data: unknown): void;
    on(event: string, cb: () => void): void;
    disconnect(close?: boolean): void;
  }

  interface ClientEntry {
    socket: SocketLike;
    clientId: string;
    interactive: boolean;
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
    cleanup: () => void;
  }

  const getAtmosphere = (): AtmosphereState => {
    const timeOfDay = bot.time?.timeOfDay ?? 6_000;
    const weather: AtmosphereState["weather"] =
      bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear";
    return computeAtmosphereState(timeOfDay, weather, sampleAvatarBlockLight(bot));
  };

  const registry = new ViewerRegistry(bot.version);
  const clients = new Map<string, ClientEntry>();
  const sseStreams = new Map<string, Set<http.ServerResponse>>();
  const skinCache = new PlayerSkinCache();
  skinCache.observeBotPlayers(bot);
  const onPlayerInfoPacket = (pkt: unknown) => {
    skinCache.handlePlayerInfoPacket(pkt, bot);
  };
  bot._client?.on?.("player_info", onPlayerInfoPacket);
  let broadcastTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  let swingSeq = 0;
  let lastSwingTarget: { x: number; y: number; z: number } | null = null;
  let shotSeq = 0;
  let lastShotFrom: { x: number; y: number; z: number } | null = null;
  let lastShotTo: { x: number; y: number; z: number } | null = null;

  const hasInteractiveClients = (): boolean => {
    for (const entry of clients.values()) {
      if (entry.interactive) return true;
    }
    return false;
  };

  const syncBroadcastTimer = (): void => {
    if (closed || !hasInteractiveClients()) {
      if (broadcastTimer) {
        clearInterval(broadcastTimer);
        broadcastTimer = null;
      }
      return;
    }
    if (!broadcastTimer) {
      broadcastTimer = setInterval(() => {
        for (const entry of clients.values()) {
          if (!entry.interactive) continue;
          entry.emitCurrentPose(false);
        }
      }, 50);
    }
  };

  const getBedBlockIds = (): number[] => {
    const blocksByName = getMinecraftRegistry(bot)?.blocksByName ?? {};
    const ids: number[] = [];
    for (const [name, def] of Object.entries(blocksByName)) {
      if (name.endsWith("_bed") && typeof def?.id === "number") {
        ids.push(def.id);
      }
    }
    return ids;
  };

  const resolveBedSleepTransform = (): {
    bedPos: { x: number; y: number; z: number } | null;
    bedYaw: number;
  } => {
    if (!bot.isSleeping || !bot.entity) return { bedPos: null, bedYaw: 0 };
    const bedIds = getBedBlockIds();
    const matching =
      bedIds.length > 0 ? bedIds : (b: { name: string }) => b.name.endsWith("_bed");
    const headBed =
      bot.findBlock({
        matching,
        useExtraInfo: (b) => {
          const props = (
            b as unknown as { getProperties?: () => Record<string, unknown> }
          ).getProperties?.();
          return props?.["part"] === "head";
        },
        maxDistance: 5,
      }) ??
      bot.findBlock({
        matching,
        maxDistance: 4,
      });
    if (!headBed) {
      const p = bot.entity.position;
      return { bedPos: { x: p.x, y: Math.floor(p.y), z: p.z }, bedYaw: 0 };
    }
    const props =
      (headBed as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ??
      {};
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
      const bedIds = getBedBlockIds();
      const matching =
        bedIds.length > 0 ? bedIds : (b: { name: string }) => b.name.endsWith("_bed");
      const positions = bot.findBlocks({
        matching,
        maxDistance: 28,
        count: 16,
      });
      for (const bp of positions) {
        const blk = bot.blockAt(bp);
        if (!blk) continue;
        const props =
          (blk as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ??
          {};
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

  const sampleSurfaces = surfaceSampler(bot, maps);
  const readSurfaces = () => {
    try {
      return sampleSurfaces();
    } catch {
      registry.noteSkipped();
      return [];
    }
  };
  const buildSelfFx = (showSelf: boolean): SelfAvatarFxState | undefined => {
    if (!bot.entity) return undefined;
    const pos = bot.entity.position;
    const isSleeping = Boolean(bot.isSleeping);
    const { bedPos, bedYaw } = resolveBedSleepTransform();
    const offhandSlot =
      typeof (bot as unknown as { getEquipmentDestSlot?: (s: string) => number })
        .getEquipmentDestSlot === "function"
        ? (bot as unknown as { getEquipmentDestSlot: (s: string) => number }).getEquipmentDestSlot(
            "off-hand",
          )
        : 45;
    const offhandItem = bot.inventory?.slots?.[offhandSlot]?.name ?? null;

    const mobs: SceneMobFx[] = [];
    const players: ScenePlayerTagFx[] = [];
    if (showSelf && !isSleeping && bot.username) {
      players.push({
        username: bot.username,
        pos: { x: pos.x, y: pos.y, z: pos.z },
        skinVer: skinCache.getSkinVersion(bot, bot.username),
      });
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
          skinVer: skinCache.getSkinVersion(bot, ent.username),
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
      surfaces: readSurfaces(),
    };
  };

  const notifyCombatSwing = (targetPos?: { x: number; y: number; z: number }): void => {
    swingSeq += 1;
    lastSwingTarget = targetPos ? { x: targetPos.x, y: targetPos.y, z: targetPos.z } : null;
    for (const entry of clients.values()) {
      if (!entry.interactive) continue;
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
      if (!entry.interactive) continue;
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
      if (targetClientId === null && !entry.interactive) continue;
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
  app.get("/api/player-skin/:username.png", async (req, res) => {
    const params = (req as unknown as { params?: Record<string, string | undefined> }).params;
    const rawUser = String(params?.["username"] ?? "").trim();
    if (!rawUser || rawUser.length > 32 || !/^[A-Za-z0-9_.-]+$/.test(rawUser)) {
      res.statusCode = 400;
      res.end("invalid username");
      return;
    }
    const resolved = await skinCache.getSkinPng(bot, rawUser);
    if (!resolved) {
      res.statusCode = 404;
      res.setHeader("Cache-Control", "no-store");
      res.end("skin unavailable");
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Content-Length", String(resolved.png.byteLength));
    res.end(resolved.png);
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
    let totalBytes = 0;
    let rejectedTooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (rejectedTooLarge) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_CAMERA_MODE_BODY_BYTES) {
        rejectedTooLarge = true;
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "request body too large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejectedTooLarge) return;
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

  const game = bot.game as { minY?: number; height?: number } | undefined;
  app.get("/index.js", async (_req, res) => {
    try {
      const script = await viewerEntry(game?.minY, game?.height);
      res.writeHead(200, { "Content-Type": "application/javascript", "Cache-Control": "no-store" });
      res.end(script);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Could not prepare the dimension renderer.");
    }
  });
  let worker: Promise<Buffer> | undefined;
  app.get("/worker.js", async (_req, res) => {
    try {
      worker ??= encodeViewerWorker(game?.minY);
      const body = await worker;
      res.writeHead(200, {
        "Content-Type": "application/javascript",
        "Content-Encoding": "gzip",
        "Content-Length": body.length,
      });
      res.end(body);
    } catch (error) {
      worker = undefined;
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(error instanceof Error ? error.message : "Could not prepare viewer worker.");
    }
  });
  setupRoutes(app, "");

  const server = http.createServer(app);
  const horizon=horizonOptions ? new Horizon(bot,horizonOptions) : undefined;
  const io = socketio(server, { path: "/socket.io" });

  io.on("connection", (socket) => {
    if (closed || !bot.entity) {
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

    const interactive = clientId !== "vision_cdp";
    if(!interactive)horizon?.resetClient();
    socket.emit("version", registry.version);
    const suppressedEntityIds = new Set<number | string>();
    const filteredEmit = (event: string, data: unknown) => {
      if ((event === "loadChunk" || event === "blockUpdate") && data && typeof data === "object") {
        const message = data as Record<string, unknown>;
        try {
          if (event === "loadChunk") {
            data = { ...message, chunk: registry.column(String(message.chunk)) };
          } else {
            data = { ...message, stateId: registry.block(Number(message.stateId)) };
          }
        } catch {
          registry.noteSkipped();
          return;
        }
      }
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
    const range = interactive ? viewDistance : Math.min(3, viewDistance);
    const worldView = new WorldView(bot.world, range, bot.entity.position, worldViewSocket);
    void worldView.init(bot.entity.position);

    let cleanedUp = false;
    const entry: ClientEntry = {
      socket,
      clientId,
      interactive,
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
      cleanup: () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
          worldView.removeListenersFromBot(bot);
        } catch {
          // ignore listener cleanup errors
        }
        if (clients.get(clientId)?.socket === socket) {
          clients.delete(clientId);
        }
        syncBroadcastTimer();
      },
    };

    socket.emit("position", {
      pos: bot.entity.position,
      yaw: bot.entity.yaw,
      pitch: bot.entity.pitch,
      addMesh: false,
    });

    const syncSelfAvatar = (showSelf: boolean) => {
      if (!bot.entity) return;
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
        if (!interactive && entry.override.showSelf) horizon?.resetClient();
        const frame: CinemaTelemetryFrame = {
          mode: "override",
          captureId: entry.override.captureId,
          horizon: !interactive && !entry.override.showSelf ? horizon?.frame({...entry.override.eyePos,yaw:entry.override.yaw}):undefined,
          instant: true,
          eyePos: entry.override.eyePos,
          yaw: entry.override.yaw,
          pitch: entry.override.pitch,
          selfFx: buildSelfFx(entry.override.showSelf),
        };
        pushSseFrame(entry.clientId, frame);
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
        const eyePos = { x: pos.x, y: pos.y + eyeHeight(bot), z: pos.z };
        pushSseFrame(entry.clientId, {
          mode: "first_person",
          instant: instantSnap || !entry.interactive,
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
          instant: instantSnap || !entry.interactive,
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
    const previousEntry = clients.get(clientId);
    if (previousEntry && previousEntry.socket !== socket) {
      previousEntry.cleanup();
    }
    clients.set(clientId, entry);

    emitPosition(true);
    worldView.listenToBot(bot);
    // Start the shared 20 Hz loop ONLY when at least one interactive human browser tab is open.
    // Headless `vision_cdp` captures push frames strictly on demand via `setClientCamera()`.
    syncBroadcastTimer();

    socket.on("disconnect", () => {
      entry.cleanup();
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
      // Push on demand when aiming a pose; releasing back to null skips idle bed scans for vision_cdp.
      if (pose !== null || entry.interactive) {
        entry.emitCurrentPose(true);
      }
      return true;
    },
    setClientMode,
    notifyCombatSwing,
    notifyArrowShot,
    getAtmosphere,
    coverage: () => registry.coverage(),
    ownSkin:()=>skinCache.getSkinPng(bot,bot.username),
    terrainStats:()=>horizon?.stats,
    hasClient(clientId: string): boolean {
      return clients.has(clientId);
    },
    isPollingActive(): boolean {
      return broadcastTimer !== null;
    },
    close() {
      closed = true;
      bot._client?.off?.("player_info", onPlayerInfoPacket);
      horizon?.close();
      skinCache.clear();
      if (broadcastTimer) {
        clearInterval(broadcastTimer);
        broadcastTimer = null;
      }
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
      for (const entry of [...clients.values()]) {
        entry.cleanup();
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
