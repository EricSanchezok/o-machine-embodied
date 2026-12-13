/**
 * Shared Mineflayer 4.39.0 / Java 1.21.4 Typed Extensions (`shared/mineflayer_ext.ts`).
 *
 * Responsibility: Centralize narrow, strongly-typed accessors for live Mineflayer runtime
 * properties missing or outdated in `@types/mineflayer` (`bot.vehicle`, `bot._client.write`,
 * `entity.elytraFlying`/`isInWater`/`isInLava`, `bot.tool`, `pathfinder` extensions) so the rest
 * of the codebase avoids repetitive `as unknown as` casts.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

export interface RawMinecraftClient {
  write?: (name: string, params: Record<string, unknown>) => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface MountedVehicleEntity {
  id: number;
  name?: string;
  position: Vec3;
  yaw?: number;
  pitch?: number;
  isValid?: boolean;
  metadata?: unknown[];
  passengers?: unknown[];
}

export interface EntityPhysicsFlags {
  isInWater: boolean;
  isInLava: boolean;
  elytraFlying: boolean;
  crouching: boolean;
}

export interface MineflayerToolPlugin {
  equipForBlock: (block: unknown) => Promise<void>;
}

export interface MineflayerPathfinderEx {
  setGoal?: (goal: unknown, dynamic?: boolean) => void;
  setMovements?: (movements: unknown) => void;
  goto?: (goal: unknown) => Promise<void>;
  getPathTo?: (movements: unknown, goal: unknown, timeoutMs?: number) => {
    status: string;
    path: Array<{ x: number; y: number; z: number }>;
  };
  bestHarvestTool?: (block: unknown) => unknown;
  isMoving?: () => boolean;
  movements?: { allowOpenClosedDoors?: boolean } & Record<string, unknown>;
}

export function getRawClient(bot: Bot | null | undefined): RawMinecraftClient | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { _client?: RawMinecraftClient })._client;
}

export function writeRawPacket(
  bot: Bot | null | undefined,
  packetName: string,
  params: Record<string, unknown>,
): boolean {
  const client = getRawClient(bot);
  if (!client?.write) return false;
  client.write(packetName, params);
  return true;
}

export function getMountedVehicle(bot: Bot | null | undefined): MountedVehicleEntity | null {
  if (!bot) return null;
  return (bot as unknown as { vehicle?: MountedVehicleEntity | null }).vehicle ?? null;
}

export function clearMountedVehicle(bot: Bot | null | undefined): MountedVehicleEntity | null {
  if (!bot) return null;
  const current = getMountedVehicle(bot);
  if (!current) return null;
  (bot as unknown as { vehicle: MountedVehicleEntity | null }).vehicle = null;
  if (Array.isArray(current.passengers) && bot.entity) {
    const idx = current.passengers.indexOf(bot.entity);
    if (idx >= 0) current.passengers.splice(idx, 1);
  }
  return current;
}

export function getEntityPhysicsFlags(
  entity: Bot["entity"] | null | undefined,
): EntityPhysicsFlags {
  if (!entity) {
    return { isInWater: false, isInLava: false, elytraFlying: false, crouching: false };
  }
  const ext = entity as Bot["entity"] & {
    isInWater?: boolean;
    isInLava?: boolean;
    elytraFlying?: boolean;
    crouching?: boolean;
    metadata?: unknown[];
  };
  return {
    isInWater: Boolean(ext.isInWater),
    isInLava: Boolean(ext.isInLava),
    elytraFlying: Boolean(ext.elytraFlying),
    crouching: Boolean(ext.crouching || ((Number(ext.metadata?.[0] ?? 0) & 0x02) !== 0)),
  };
}

export function getToolPlugin(bot: Bot | null | undefined): MineflayerToolPlugin | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { tool?: MineflayerToolPlugin }).tool;
}

export function getPathfinderEx(bot: Bot | null | undefined): MineflayerPathfinderEx | undefined {
  if (!bot) return undefined;
  return (bot as unknown as { pathfinder?: MineflayerPathfinderEx }).pathfinder;
}

export function getBlockProperties(block: unknown): Record<string, unknown> {
  if (!block || typeof block !== "object") return {};
  const fn = (block as { getProperties?: () => Record<string, unknown> }).getProperties;
  return typeof fn === "function" ? (fn.call(block) ?? {}) : {};
}

export function getBlockShapes(block: unknown): number[][] | undefined {
  if (!block || typeof block !== "object") return undefined;
  const shapes = (block as { shapes?: number[][] }).shapes;
  return Array.isArray(shapes) ? shapes : undefined;
}

export interface WeatherState {
  isRaining: boolean;
  rainState: number;
  thunderState: number;
}

export function getWeatherState(bot: Bot | null | undefined): WeatherState {
  if (!bot) return { isRaining: false, rainState: 0, thunderState: 0 };
  const ext = bot as unknown as Partial<WeatherState>;
  return {
    isRaining: Boolean(ext.isRaining),
    rainState: Number(ext.rainState ?? 0),
    thunderState: Number(ext.thunderState ?? 0),
  };
}
