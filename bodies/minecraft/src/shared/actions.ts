import type { Vec3 } from "vec3";

export type AtomicActionName =
  | "interact"
  | "dismount"
  | "mine"
  | "place"
  | "craft"
  | "smelt"
  | "chest"
  | "give"
  | "drop"
  | "equip"
  | "use"
  | "move_to"
  | "window"
  | "look"
  | "defend"
  | "extinguish"
  | "consume"
  | "equip_gear"
  | "recover_corpse"
  | "aid_heal"
  | "mount"
  | "pearl"
  | "glide"
  | "portal";

/** Priority tiers enforced by `projection/cerebellum_menu.ts` (Survival > Aid > Assignment > Ambient). */
export type OptionPriorityTier =
  | "survival"
  | "aid"
  | "assignment_support"
  | "assignment_primary"
  | "ambient";

/**
 * Single-source survival & immediate-aid option classifier shared across projection, option
 * history, and arbiter gating so critical survival verbs are never stripped by `params.allowed`,
 * suppressed during active building, or blocked by failed-option tabu.
 */
export function isSurvivalOptionId(id: string): boolean {
  return (
    id === "hold_position" ||
    id === "escape_lava" ||
    id === "escape_entrapment" ||
    id === "extinguish_self" ||
    id === "surface" ||
    id === "evade" ||
    id === "equip_gear" ||
    id === "recover_corpse" ||
    id.startsWith("exit:") ||
    id.startsWith("evade:") ||
    id.startsWith("defend:") ||
    id.startsWith("eat:") ||
    id.startsWith("consume:") ||
    id.startsWith("aid_heal:")
  );
}

/**
 * Options that complete a short, critical self-care pulse and should not be casually preempted
 * by non-urgent routine choices while mid-swallow.
 */
export function isNonInterruptibleOptionId(id: string): boolean {
  return id.startsWith("eat:") || id.startsWith("consume:") || id === "extinguish_self";
}

export interface AtomicActionParams {
  action: AtomicActionName;
  target?: string;
  /** Exact expected block name in world when distinct from inventory item name (e.g. `wall_torch` vs `torch`). */
  expected_block?: string;
  pos?: { x: number; y: number; z: number };
  entity_id?: number;
  player?: string;
  count?: number;
  mode?: string;
  slot?: string | number;
  fuel?: string;
  held_item?: string;
  ingredients?: Record<string, number>;
  properties?: Record<string, string | number | boolean>;
  replant?: boolean;
  recursive?: boolean;
  reclaim_boat?: boolean;
  yaw?: number;
  pitch?: number;
}

/** Verified world matches cover the team. They do not attribute placement to a player. */
export interface BlueprintProgress {
  name: string;
  mode: "build" | "demolish";
  clear: number;
  footprint?: ReadonlySet<string>;
  solidFootprint?: ReadonlySet<string>;
  revision: number;
  origin: Vec3;
  material?: string;
  placed: number;
  total: number;
  remaining: number;
  unknown: number;
  conflicts: number;
  missing: Record<string, number>;
  activeLayerY: number | null;
  nearestActionableCell: Vec3 | null;
  nearestUnloadedCell: Vec3 | null;
  needsScaffoldAt: Vec3 | null;
  scaffoldCount: number;
  nextScaffoldClearCell: Vec3 | null;
  cells: Array<{
    index: number;
    actualProperties?: Record<string, unknown>;
    pos: Vec3;
    ref: string | null;
    expected: string;
    expectedBlock: string;
    properties?: Record<string, string | boolean | number>;
    actual: string | null;
    state: "empty" | "conflict" | "unknown" | "clear";
    supported: boolean;
  }>;
  pctDone: number;
  readyToBuildNow: boolean;
  complete: boolean;
}
