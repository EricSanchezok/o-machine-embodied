import type { Vec3 } from "vec3";

/**
 * Semantic severity of a System-1 action outcome:
 * - `"ok"`: action completed its goal.
 * - `"benign"`: already satisfied, target naturally gone (picked up / despawned), or cleanly interrupted.
 * - `"transient"`: single-tick physical miss handled locally by System-1 (aerial mob out of reach,
 *   single detour, momentary reposition miss, unpickable drop marked unreachable); repeated hits still escalate via stall.
 * - `"blocked"`: genuine actionable obstruction warranting `topics.blocked` escalation to the Brain.
 */
export type ActionOutcomeDisposition = "ok" | "benign" | "transient" | "blocked";

/**
 * Declarative policy specification for one atomic Brain/Cerebellum physical action.
 * Every downstream list (`handshake.ts` enum, `tools.ts` validation/gating/damage-cancel,
 * `project.ts` non-locking set, `adapter.ts` respawn survival, `projection/menu/` survival verbs)
 * derives mechanically from `ATOMIC_ACTION_SPEC` — eliminating multi-file shotgun surgery.
 */
export interface AtomicActionSpec {
  /** Safe to retry immediately without a duplicate-submission reconciliation lock in `WorldProject`. */
  readonly nonLocking: boolean;
  /** Whether taking 1 tick of scratch damage cancels an in-flight Brain `act()` call. */
  readonly cancelOnDamage: boolean;
  /** Whether pre-commit `checkAction` dialogue watermark gating applies before executing. */
  readonly dialogueGated: boolean;
  /** Whether this action is exempt from `params.allowed` stripping and always offered under danger. */
  readonly survivalAlways: boolean;
  /** Whether this action intentionally triggers a cross-dimension `respawn` (must survive world transitions). */
  readonly survivesWorldTransition?: boolean;
  /**
   * Optional sort rank inside `set_directive.params.allowed` enum (omit for actions that are
   * always-on survival verbs or Brain-only atomic utilities like `move_to`/`look`).
   */
  readonly directiveAllowedRank?: number;
}

/**
 * Single authoritative registry of all atomic `act` verbs.
 * Key declaration order defines the canonical `act.action` JSON Schema enum order.
 */
export const ATOMIC_ACTION_SPEC = {
  interact: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 20,
  },
  mount: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 30,
  },
  dismount: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 40,
  },
  mine: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 80,
  },
  hunt: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 85,
  },
  place: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 90,
  },
  craft: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 100,
  },
  smelt: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 110,
  },
  farm: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 115,
  },
  trade: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 117,
  },
  station: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 118,
  },
  chest: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 120,
  },
  give: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 130,
  },
  drop: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 140,
  },
  equip: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 150,
  },
  use: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 160,
  },
  move_to: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
  },
  pearl: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 50,
  },
  glide: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 60,
  },
  portal: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    survivesWorldTransition: true,
    directiveAllowedRank: 70,
  },
  window: {
    nonLocking: false,
    cancelOnDamage: true,
    dialogueGated: true,
    survivalAlways: false,
    directiveAllowedRank: 170,
  },
  look: {
    nonLocking: true,
    cancelOnDamage: true,
    dialogueGated: false,
    survivalAlways: false,
  },
  shoot: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 10,
  },
  melee: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 12,
  },
  aid_heal: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 14,
  },
  recover_corpse: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: false,
    directiveAllowedRank: 16,
  },
  reposition: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: true,
  },
  retreat: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: true,
  },
  extinguish: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: true,
  },
  consume: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: true,
  },
  equip_gear: {
    nonLocking: true,
    cancelOnDamage: false,
    dialogueGated: false,
    survivalAlways: true,
  },
} as const satisfies Record<string, AtomicActionSpec>;

export type AtomicActionName = keyof typeof ATOMIC_ACTION_SPEC;

const ACTION_SPEC_TABLE: Readonly<Record<AtomicActionName, AtomicActionSpec>> = ATOMIC_ACTION_SPEC;

export const ATOMIC_ACTION_NAMES = Object.keys(ATOMIC_ACTION_SPEC) as AtomicActionName[];

export const VALID_ATOMIC_ACTION_SET: ReadonlySet<AtomicActionName> = new Set(ATOMIC_ACTION_NAMES);

export const NON_LOCKING_ACTION_SET: ReadonlySet<string> = new Set(
  ATOMIC_ACTION_NAMES.filter((name) => ACTION_SPEC_TABLE[name].nonLocking),
);

export const CANCEL_ON_DAMAGE_ACTION_SET: ReadonlySet<AtomicActionName> = new Set(
  ATOMIC_ACTION_NAMES.filter((name) => ACTION_SPEC_TABLE[name].cancelOnDamage),
);

export const DIALOGUE_GATED_ACTION_SET: ReadonlySet<AtomicActionName> = new Set(
  ATOMIC_ACTION_NAMES.filter((name) => ACTION_SPEC_TABLE[name].dialogueGated),
);

export const SURVIVES_WORLD_TRANSITION_SET: ReadonlySet<AtomicActionName> = new Set(
  ATOMIC_ACTION_NAMES.filter((name) => Boolean(ACTION_SPEC_TABLE[name].survivesWorldTransition)),
);

const CONTINUOUS_DIRECTIVE_VERBS = [
  "hold",
  "follow",
  "approach",
  "away",
  "travel",
  "collect",
  "nod",
] as const;

/** Canonical `set_directive.params.allowed` enum derived from continuous modes + `ATOMIC_ACTION_SPEC`. */
export const DIRECTIVE_ALLOWED_VERBS: readonly string[] = [
  ...CONTINUOUS_DIRECTIVE_VERBS,
  ...ATOMIC_ACTION_NAMES.filter(
    (name) => ACTION_SPEC_TABLE[name].directiveAllowedRank !== undefined,
  ).sort(
    (a, b) =>
      (ACTION_SPEC_TABLE[a].directiveAllowedRank ?? 999) -
      (ACTION_SPEC_TABLE[b].directiveAllowedRank ?? 999),
  ),
];

/** All pure self-preservation verbs exempt from `params.allowed` stripping in `projection/menu/`. */
export const SURVIVAL_ACTION_VERBS: ReadonlySet<string> = new Set([
  "hold",
  "escape",
  "surface",
  "exit",
  ...ATOMIC_ACTION_NAMES.filter((name) => ACTION_SPEC_TABLE[name].survivalAlways),
]);

/** Priority tiers enforced by `projection/cerebellum_menu.ts` (Survival > Aid > Assignment > Ambient). */
export type OptionPriorityTier =
  | "survival"
  | "aid"
  | "assignment_support"
  | "assignment_primary"
  | "ambient";

/**
 * Single-source pure self-preservation option classifier shared across projection, option
 * history, and arbiter gating so critical survival verbs are never stripped by `params.allowed`,
 * suppressed during active building, or blocked by failed-option tabu.
 *
 * Offensive combat (`shoot:*`, `melee:*`), teammate aid (`aid_heal:*`), and corpse recovery
 * (`recover_corpse`) intentionally honor `params.allowed` so Brain tactical boundaries hold.
 */
export function isSurvivalOptionId(id: string): boolean {
  return (
    id === "hold_position" ||
    id === "escape_lava" ||
    id === "escape_entrapment" ||
    id === "extinguish_self" ||
    id === "surface" ||
    id === "reposition" ||
    id === "retreat" ||
    id === "equip_gear" ||
    id.startsWith("exit:") ||
    id.startsWith("eat:") ||
    id.startsWith("consume:")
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
  /** Exact multi-item restock target counts for `chest(mode="restock")`. */
  items?: Record<string, number>;
  /** Up to 4 lines of text to write onto a placed/edited sign (`place` or `interact`). */
  sign_text?: string[];
  /** Page strings for `station(mode="book")` (`writable_book` / signed `written_book`). */
  pages?: string[];
  properties?: Record<string, string | number | boolean>;
  replant?: boolean;
  recursive?: boolean;
  reclaim_boat?: boolean;
  /** Hold sneak/shift during `interact` (for server plugin shift-right-click graves/blocks). */
  sneak?: boolean;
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
  activePhase?: number;
  totalPhases?: number;
  nearestActionableCell: Vec3 | null;
  nearestUnloadedCell: Vec3 | null;
  needsScaffoldAt: Vec3 | null;
  scaffoldCount: number;
  cleanupOnly: boolean;
  standingOnScaffold: boolean;
  nextScaffoldClearCell: Vec3 | null;
  cells: Array<{
    index: number;
    actualProperties?: Record<string, unknown>;
    pos: Vec3;
    ref: string | null;
    expected: string;
    expectedBlock: string;
    properties?: Record<string, string | boolean | number>;
    phase?: number;
    signText?: string[];
    actual: string | null;
    state: "empty" | "conflict" | "unknown" | "clear" | "sign_text" | "toggle_open";
    supported: boolean;
  }>;
  pctDone: number;
  readyToBuildNow: boolean;
  complete: boolean;
}

/** Mode constraints shared by both policy callers before taking control. */
export function invalidActionInput(params: AtomicActionParams): string | undefined {
  const { action, count, target, properties } = params;
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 2304))
    return "Choose a positive whole count up to 2304.";
  if (
    ["interact", "give", "drop"].includes(action) &&
    params.slot !== undefined &&
    (!Number.isInteger(Number(params.slot)) || Number(params.slot) < 9 || Number(params.slot) > 45)
  )
    return "Select a carried inventory slot from 9 through 45.";
  if (
    properties?.reviewed_impact !== undefined &&
    (action !== "mine" ||
      !params.pos ||
      typeof properties.reviewed_impact !== "string" ||
      !properties.reviewed_impact.trim())
  )
    return "Use reviewed_impact only for mining a specific reviewed position.";
  const mode = params.mode?.trim().toLowerCase();
  if (action === "smelt") {
    if (mode && !["start", "check", "collect", "batch_smelt", "collect_all"].includes(mode))
      return "Choose start, batch_smelt, check, collect or collect_all.";
    if (
      ((!mode || mode === "start" || mode === "batch_smelt") && !target?.trim()) ||
      Object.keys(params.items ?? {}).length ||
      Object.keys(params.ingredients ?? {}).length
    ) {
      return "Smelting takes one input item type per run. Set target to its name and count to the quantity. Collect before switching inputs.";
    }
  }
  if (action === "station") {
    const [station, op] = (mode || String(properties?.station ?? "").toLowerCase()).split(":");
    if (station === "anvil") {
      const fields = new Set([
        "station",
        "op",
        "left_item",
        "right_item",
        "enchant",
        "new_name",
        "name",
      ]);
      const operation = op ?? String(properties?.op ?? "").toLowerCase();
      if (operation && !["preview", "combine", "repair", "rename"].includes(operation))
        return "Choose anvil:preview, anvil:combine, anvil:repair or anvil:rename.";
      if (
        Object.entries(properties ?? {}).some(
          ([key, val]) => !fields.has(key) || typeof val !== "string" || !val.trim(),
        ) ||
        (mode && mode.split(":").length > 2) ||
        (properties?.station && properties.station !== station) ||
        (properties?.name && properties.new_name && properties.name !== properties.new_name) ||
        (operation === "rename" &&
          ((!properties?.new_name && !properties?.name) ||
            !!properties?.right_item ||
            !!params.held_item)) ||
        params.slot !== undefined ||
        params.items ||
        params.ingredients ||
        (target && properties?.left_item && target !== properties.left_item) ||
        (params.held_item &&
          properties?.right_item &&
          params.held_item !== properties.right_item) ||
        (op && properties?.op && op !== properties.op)
      ) {
        return "Choose one anvil target (target or properties.left_item) and one material (held_item or properties.right_item). Use properties.new_name for a rename.";
      }
    }
  }
}
