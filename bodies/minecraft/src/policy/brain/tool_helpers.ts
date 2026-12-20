/**
 * Shared types & pure argument parsers for `policy/brain/tools.ts` and its domain handlers
 * (`tool_connection.ts`, `tool_blueprint.ts`). Keeps `policy/brain/` strictly acyclic.
 */

import { type BodyToolResult, jsonPart, textPart } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { BodyArbiter } from "../../action/arbiter.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { AtomicActionParams, HandoffEvidence } from "../../shared/actions.js";
import type { SecretRedactor } from "../../shared/redaction.js";

export interface JoinServerParams {
  host?: string;
  port?: number;
  username?: string;
  auth?: "offline" | "microsoft";
  version?: string;
  server_password?: string;
  profile?: string;
  save_profile?: string;
}

export interface MinecraftToolHost {
  readonly visionCapturer?: import("../../observation/view/vision.js").MinecraftVisionCapturer;
  getViewer?(): import("../../observation/view/viewer.js").ViewerHandle | null;
  project: {
    readonly viewDirectory?: string;
    summary(terrainOffset?: number): unknown;
    recentHandoffs(): HandoffEvidence[];
    pendingEffects(): readonly { attemptId: string }[];
    update(note: string, reviewed?: string): void;
    duplicateReason?(params: AtomicActionParams): string | undefined;
    submit(
      bot: Bot,
      params: AtomicActionParams,
      optionId?: string,
      attempt?: string,
    ): import("../../action/evidence.js").SettleAttempt;
    saveDesign(plans: BlueprintBuilder): void;
    remember(store: ObservationStore): void;
  };
  getActivityProgress?(): Record<string, unknown> | undefined;
  getProtectedPartner?(): string | undefined;
  readonly allowAttacks?: boolean;
  getBot(): Bot | null;
  getServerLabel(): string | null;
  getObservationStore(): ObservationStore;
  getArbiter(): BodyArbiter;
  getUnreachableBlocks(): UnreachableBlocks;
  getBlueprints(): BlueprintBuilder;
  listSavedProfiles(): string[];
  getRedactor(): SecretRedactor;
  getOnlinePlayers(): string[];
  isVisionReady(): boolean;
  getLastDisconnectReason(): string | null;
  sendCommandAndCapture(command: string, maxWaitMs?: number, beforeSend?: () => void): Promise<string[]>;
  flushPendingDialogue(): Promise<void>;
  prunePlayerChatCues(): void;
  pushCue(text: string): void;
  notifyGiftTossed(): void;
  joinServer(
    params: JoinServerParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<Record<string, unknown>>;
  leaveServer(reason?: string): Promise<string>;
}

export function okToolResult(
  callId: string,
  summary: string,
  data?: Record<string, unknown>,
): BodyToolResult {
  const parts = [textPart(summary)];
  if (data !== undefined) {
    parts.push(jsonPart(data));
  }
  return { call_id: callId, parts, is_error: false };
}

export function errorToolResult(
  callId: string,
  message: string,
  data?: Record<string, unknown>,
): BodyToolResult {
  return { ...okToolResult(callId, message, data), is_error: true };
}

export function requireConnectedBot(host: MinecraftToolHost): Bot {
  const bot = host.getBot();
  if (!bot || !bot.entity) {
    throw new Error("You are in the lobby. A server connection is required to play.");
  }
  return bot;
}

export function parseCoordinateArgument(
  raw: unknown,
): { x: number; y: number; z: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Coordinate 'pos' must be an object with finite numeric x, y, z.");
  }
  const record = raw as Record<string, unknown>;
  const x = Number(record["x"]);
  const y = Number(record["y"]);
  const z = Number(record["z"]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error("Coordinate 'pos' requires finite numeric x, y, z.");
  }
  return { x, y, z };
}

export function parseIngredientsArgument(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("'ingredients' must be an object mapping item names to positive integers.");
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error(`Invalid ingredient count for '${key}': expected positive integer.`);
    }
    out[key] = value;
  }
  return out;
}

export function parsePropertiesArgument(
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("'properties' must be an object of string, integer, or boolean block states.");
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isInteger(value))
    ) {
      throw new Error(`Invalid block state property '${key}'.`);
    }
    out[key] = value;
  }
  return out;
}
