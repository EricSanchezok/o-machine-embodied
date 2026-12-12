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
  | "window";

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
}

export type BlueprintKind =
  | "starter_house"
  | "watchtower"
  | "shelter_box"
  | "bridge"
  | "fence_enclosure"
  | "crafting_station"
  | "custom";

/** Verified world matches cover the team. They do not attribute placement to a player. */
export interface BlueprintProgress {
  name: string;
  kind: BlueprintKind;
  revision: number;
  origin: Vec3;
  material: string;
  placed: number;
  total: number;
  remaining: number;
  unknown: number;
  conflicts: number;
  missing: Record<string, number>;
  cells: Array<{
    pos: Vec3;
    ref: string;
    expected: string;
    properties?: Record<string, string | boolean | number>;
    actual: string | null;
    state: "empty" | "conflict" | "unknown";
    supported: boolean;
  }>;
  pctDone: number;
  readyToBuildNow: boolean;
  complete: boolean;
}
