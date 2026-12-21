/**
 * Shared action dispatch types & coordinate normalization for `action/space.ts` and its domain
 * sub-routers (`dispatch_world.ts`, `dispatch_life.ts`). Keeps the internal import graph strictly
 * acyclic.
 */

import { Vec3 } from "vec3";

import type { ObservationStore } from "../observation/record/store.js";
import type { WorldRecord } from "../observation/record/world_record.js";
import type { ActionEffect, ActionOutcomeDisposition, AtomicActionParams } from "../shared/actions.js";
import type { UnreachableBlocks } from "./reachability.js";
import type { ActionTarget } from "./target.js";

/** Synchronous, read-only evidence from this execution while its inputs are still owned. */
export type ReadProgress = () => Pick<AtomicActionOutcome, "summary" | "data"> | undefined;

export interface AtomicActionContext {
  selection?: ActionTarget;
  allowAttacks?: boolean;
  /** Equipment is ready. A different choice can now release these inputs immediately. */
  onSteeringStarted?: () => void;
  /** Only fresh repetitions of the current sustained choice extend this hold. */
  lastSelectedAtMs?: () => number;
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  store?: ObservationStore;
  isCancelled: () => boolean;
  arrivalRange?: number;
  autonomous?: boolean;
  protectedPartner?: string;
  inventoryTargets?: Record<string, number>;
  attemptId?: string;
  markProgress?: () => void;
  onCue?: (text: string) => void;
  onGiftTossed?: () => void;
  /** Bind a skill's selected resource at the first physical submission. */
  onSubmitted?: (resolved?: AtomicActionParams, readProgress?: ReadProgress) => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
  allowContainerDemolition?: boolean;
  reserve?: Record<string, number>;
  blueprintMissing?: Record<string, number>;
  targetChanged?: () => boolean;
  /** Cooperative dialogue early-yield predicate (set only by Brain synchronous `act`, never Cerebellum). */
  shouldYieldForDialogue?: () => boolean;
}

export interface AtomicActionOutcome {
  effect?: ActionEffect;
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  deliveryStatus?: "confirmed_received" | "tossed_uncollected";
  disposition?: ActionOutcomeDisposition;
}

export function floorPos(pos: { x: number; y: number; z: number }): Vec3 {
  return new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
}
