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
  | "defend";

export interface AtomicActionParams {
  action: AtomicActionName;
  target?: string;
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
  yaw?: number;
  pitch?: number;
}

/** Verified world matches cover the team. They do not attribute placement to a player. */
export interface BlueprintProgress {
  name: string;
  clear: number;
  footprint?: ReadonlySet<string>;
  revision: number;
  origin: Vec3;
  material?: string;
  placed: number;
  total: number;
  remaining: number;
  unknown: number;
  conflicts: number;
  missing: Record<string, number>;
  cells: Array<{
    index: number;
    actualProperties?: Record<string, unknown>;
    pos: Vec3;
    ref: string | null;
    expected: string;
    properties?: Record<string, string | boolean | number>;
    actual: string | null;
    state: "empty" | "conflict" | "unknown" | "clear";
    supported: boolean;
  }>;
  pctDone: number;
  readyToBuildNow: boolean;
  complete: boolean;
}
