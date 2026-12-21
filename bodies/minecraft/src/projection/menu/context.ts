/**
 * Projection Menu Context (`projection/menu/context.ts`) — Shared domain types, builder state,
 * survival/build-support filtering, and option registration helpers for `projection/menu/*`.
 */

import type {
  BodyProjectionContext,
  BodyProjectionTopic,
  DecisionAxisSpec,
  DiscreteOption,
} from "@omachine/body-sdk";
import { Vec3 } from "vec3";

import { measureDestination } from "../../shared/coords.js";
import { assistsPartner, type ActivityParams } from "../../shared/activity.js";
import { companionExposure } from "../../observation/read/companion.js";
import { resolveResourceRoutes } from "../../knowledge/resources.js";
import type { NearbyInteractable } from "../../observation/read/sensors.js";
import {
  evaluateActiveDanger,
  type ConnectedWorldSnapshot,
} from "../../observation/read/snapshot.js";
import {
  isNonInterruptibleOptionId,
  isSurvivalOptionId,
  SURVIVAL_ACTION_VERBS,
  type AtomicActionParams,
  type BlueprintProgress,
  type OptionPriorityTier,
} from "../../shared/actions.js";
import type { NearbyPlayerInfo } from "../salience.js";

export interface ProjectedWorldView
  extends Omit<ConnectedWorldSnapshot, "players" | "interactables"> {
  players: NearbyPlayerInfo[];
  interactables: NearbyInteractable[];
  recentKeywords: string[];
  harvestableResources: ConnectedWorldSnapshot["harvestableBlocks"];
  headings: Record<string, string>;
  craftableNow: Array<{ item: string; needsTable: boolean; haveCount: number }>;
  smeltableNow: Array<{ input: string; output: string; haveInput: number }>;
  blueprintProgress: BlueprintProgress | null;
  skyMood: string;
  vantage: string;
  lastGiftTossAtMs?: number;
  isUnreachableBlock?: (pos: Vec3) => boolean;
  socialEmoteCoolingDown?: boolean;
  repositionCoolingDown?: boolean;
}

export type Target = {
  ref: string | null;
  pos: Vec3;
  block?: string;
  arrivalRange?: number;
  entity?: number;
  player?: string;
  recipient?: { name: string; ref: string | null };
};

export type GazeTarget = Target | { direction: { yaw: number; pitch: number } };

export type Operation =
  | {
      kind: "move";
      mode: "exit" | "follow" | "approach" | "away" | "collect" | "travel";
      target: Target;
    }
  | { kind: "hold" | "surface" | "escape" | "nod" | "wave" }
  | { kind: "build_advance"; protectedCells?: readonly Vec3[]; maxOps?: number }
  | { kind: "act"; params: AtomicActionParams };

export const TIER_ORDER: Readonly<Record<OptionPriorityTier, number>> = {
  survival: 0,
  aid: 1,
  assignment_support: 2,
  assignment_primary: 3,
  ambient: 4,
};

export interface ActionChoice {
  id: string;
  operation: Operation;
  target?: Target;
  urgent: boolean;
  window?: number;
  slotItem?: string;
  blueprintRevision?: number;
  continuation?: ActionChoice[];
  once?: boolean;
  primary?: boolean;
  protection?: boolean;
  required?: Record<string, number>;
}

export interface DecisionMenu {
  hasDanger: boolean;
  actions: Map<string, ActionChoice>;
  gaze: Map<string, GazeTarget>;
  axes: DecisionAxisSpec[];
  topics: Record<string, BodyProjectionTopic>;
  options: DiscreteOption[];
  world: number;
  connection: number;
  issuedAt: number;
  hitSequence: number;
}

export function point({ x, y, z }: { x: number; y: number; z: number }): Vec3 {
  return new Vec3(x, y, z);
}

export function blockCenter(pos: Vec3): Vec3 {
  return pos.offset(0.5, 0.5, 0.5);
}

export function coordinate(pos: Vec3): string {
  return pos.toArray().join(",");
}

export function makeTopic(
  summary: string,
  urgency: BodyProjectionTopic["urgency"] = "normal",
  haltCerebellum = false,
): BodyProjectionTopic {
  return {
    summary,
    urgency,
    halt_cerebellum: haltCerebellum,
  };
}

export interface MenuBuilderContext {
  readonly view: ProjectedWorldView;
  readonly params: ActivityParams;
  readonly companionRisk: ReturnType<typeof companionExposure>;
  readonly actions: Map<string, ActionChoice>;
  readonly options: DiscreteOption[];
  readonly topics: Record<string, BodyProjectionTopic>;
  readonly gaze: Map<string, GazeTarget>;
  readonly gazeChoices: Record<string, string>;
  readonly optionTiers: Map<string, OptionPriorityTier>;
  readonly item: string | null;
  readonly targetSourceBlocks: ReadonlySet<string>;
  readonly targetDropMobs: ReadonlySet<string>;
  readonly count: number;
  readonly reserve: Record<string, number>;
  readonly site: Vec3 | undefined;
  readonly destination: Vec3 | undefined;
  readonly approach: ReturnType<typeof measureDestination>;
  readonly allowed: Set<unknown> | null;
  readonly building: BlueprintProgress | null;
  readonly dense: boolean;
  readonly danger: ReturnType<typeof evaluateActiveDanger>;
  readonly hasDanger: boolean;
  readonly hasBlueprintMaterialGap: boolean;
  readonly isActiveBuild: boolean;
  readonly isActiveGather: boolean;
  readonly neededMaterials: Map<string, number>;
  available(name: string): number;
  atSite(pos: Vec3): boolean;
  mutable(pos: Vec3): boolean;
  add(
    family: string,
    id: string,
    label: string,
    operation: Operation,
    target?: Target,
    urgent?: boolean,
    tier?: OptionPriorityTier,
  ): void;
  act(
    id: string,
    label: string,
    params: AtomicActionParams,
    target?: Target,
    urgent?: boolean,
    tier?: OptionPriorityTier,
  ): void;
  move(
    mode: Extract<Operation, { kind: "move" }>["mode"],
    id: string,
    label: string,
    target: Target,
    urgent?: boolean,
    tier?: OptionPriorityTier,
  ): void;
}

export function createMenuContext(
  view: ProjectedWorldView,
  assignment: (BodyProjectionContext & { outgoingMaterials?: ReadonlySet<string> }) | undefined,
  gazeChoices: Record<string, string>,
): MenuBuilderContext {
  const actions = new Map<string, ActionChoice>();
  const options: DiscreteOption[] = [];
  const topics: Record<string, BodyProjectionTopic> = {};
  const gaze = new Map<string, GazeTarget>();
  const optionTiers = new Map<string, OptionPriorityTier>();
  const params = (assignment?.params ?? {}) as ActivityParams;
  const item = typeof params.material === "string" ? params.material : null;
  const count = typeof params.count === "number" ? params.count : 1;
  const reserve = (params.reserve ?? {}) as Record<string, number>;
  const available = (name: string) => (view.inventoryCounts[name] ?? 0) - (reserve[name] ?? 0);
  const site = params.target as Vec3 | undefined;
  const destination = (
    params.destination ? (view.resolvedDestination?.pos ?? params.destination) : site
  ) as Vec3 | undefined;
  const atSite = (pos: Vec3) => !site || pos.equals(site);
  const protectedCells = (params.protected ?? []) as Vec3[];
  const mutable = (pos: Vec3) => atSite(pos) && !protectedCells.some((cell) => pos.equals(cell));
  const allowed = Array.isArray(params.allowed) ? new Set(params.allowed) : null;
  const building = view.blueprintProgress;
  const dense = view.interactables.length > 24;

  const danger = evaluateActiveDanger(view);
  const companionRisk = assistsPartner(params) ? companionExposure(view, params.partner) : undefined;
  const hasDanger = danger.hasDanger || Boolean(companionRisk);

  const hasBlueprintMaterialGap = Boolean(
    building &&
      Object.entries(building.missing).some(([mat, needed]) => available(mat) < needed),
  );
  const isActiveBuild = Boolean(
    building && params.build_revision !== undefined && params.build_revision === building.revision,
  );
  const neededMaterials = new Map<string, number>();
  if (isActiveBuild && building) {
    for (const [mat, needed] of Object.entries(building.missing)) {
      const gap = needed - Math.max(0, available(mat));
      if (gap > 0) neededMaterials.set(mat, Math.max(neededMaterials.get(mat) ?? 0, gap));
    }
  }
  const untilInventory = (params.until as { inventory?: Record<string, number> } | undefined)
    ?.inventory;
  if (untilInventory) {
    for (const [mat, targetQty] of Object.entries(untilInventory)) {
      const gap = targetQty - (view.inventoryCounts[mat] ?? 0);
      if (gap > 0) neededMaterials.set(mat, Math.max(neededMaterials.get(mat) ?? 0, gap));
    }
  }
  for (const name of assignment?.outgoingMaterials ?? []) neededMaterials.delete(name);
  const isActiveGather = !isActiveBuild && neededMaterials.size > 0;
  const targetSourceBlocks = new Set<string>();
  const targetDropMobs = new Set<string>();
  // A named action can narrow harvesting without inventing an inventory deficit.
  const resources = new Set(neededMaterials.keys());
  if (
    item &&
    !untilInventory &&
    !assignment?.outgoingMaterials?.has(item) &&
    (allowed?.has("mine") || allowed?.has("farm") || allowed?.has("hunt"))
  ) {
    resources.add(item);
  }
  for (const mat of resources) {
    targetSourceBlocks.add(mat);
    for (const route of resolveResourceRoutes(mat)) {
      if (
        route.kind === "mine_vein" ||
        route.kind === "mine_special" ||
        route.kind === "mine_tree" ||
        route.kind === "mine_surface"
      ) {
        targetSourceBlocks.add(route.sourceName);
      } else if (route.kind === "hunt_mob") {
        targetDropMobs.add(route.sourceName);
      }
    }
  }

  const add: MenuBuilderContext["add"] = (
    family,
    id,
    label,
    operation,
    target,
    urgent = false,
    tier,
  ) => {
    if (actions.has(id)) return;
    if (
      view.mobility?.mounted &&
      (operation.kind === "move" ||
        (operation.kind === "act" &&
          operation.params.action === "move_to" &&
          view.mobility.mounted.control !== "steerable"))
    )
      return;
    const verb =
      operation.kind === "act"
        ? operation.params.action
        : operation.kind === "move"
          ? operation.mode
          : operation.kind === "build_advance"
            ? "place"
            : operation.kind;
    if (params.allow_attacks === false && (verb === "shoot" || verb === "melee")) return;
    // Life-preserving inputs are independent of offensive and world-write authority.
    const isSurvivalOption =
      isSurvivalOptionId(id) ||
      (id === "dismount" && hasDanger) ||
      SURVIVAL_ACTION_VERBS.has(verb);
    // Construction progress and supply restock/craft remain available during an active build.
    const isBuildPrimaryOption = isActiveBuild && operation.kind === "build_advance";
    const isBuildSupportOption =
      isActiveBuild &&
      ((params.allow_chest_restock !== false &&
        neededMaterials.size > 0 &&
        (id.startsWith("inspect:") ||
          id.startsWith("take:") ||
          id === "warehouse:restock")) ||
        (neededMaterials.size > 0 && id.startsWith("craft:")));
    if (
      allowed &&
      !allowed.has(verb) &&
      !isSurvivalOption &&
      !isBuildPrimaryOption &&
      !isBuildSupportOption
    ) {
      return;
    }
    if (
      !isSurvivalOption &&
      view.mobility?.journey?.phase === "unknown" &&
      (operation.kind === "move" || verb === "move_to")
    )
      return;
    const companionStep =
      operation.kind === "move" &&
      (operation.mode === "approach" || operation.mode === "follow" || operation.mode === "away") &&
      target?.player === params.partner &&
      (params.activity === "follow" || companionRisk);
    if (params.transfer && !isSurvivalOption && tier !== "aid" && !companionStep) {
      const access =
        operation.kind === "move" &&
        (operation.mode === "travel" ||
          (operation.mode === "approach" && site && target?.pos && atSite(target.pos)));
      if (!access && verb !== "chest" && !urgent) return;
    }
    if (params.activity && !isSurvivalOption) {
      const navigation =
        (operation.kind === "move" &&
          operation.mode === "travel" &&
          !!destination &&
          target?.arrivalRange !== undefined) ||
        (operation.kind === "act" && verb === "move_to");
      const protection = tier === "aid" || verb === "melee" || verb === "shoot";
      const work = isActiveBuild || isActiveGather || params.transfer || allowed?.has(verb);
      if (
        !companionStep &&
        !navigation &&
        !protection &&
        !work &&
        operation.kind !== "nod" &&
        operation.kind !== "wave"
      )
        return;
      if (params.activity === "guard" && !companionRisk && operation.kind === "move" && !navigation)
        return;
    }
    const resolvedTier: OptionPriorityTier =
      tier ??
      (isSurvivalOption && id !== "hold_position"
        ? "survival"
        : id.startsWith("aid_heal:")
          ? "aid"
          : isBuildSupportOption
            ? "assignment_support"
            : family === "social" || family === "rest" || id.startsWith("explore:")
              ? "ambient"
              : "assignment_primary");
    optionTiers.set(id, resolvedTier);
    const choice: ActionChoice = {
      id,
      operation,
      target,
      urgent,
      primary: resolvedTier === "assignment_primary" && !isSurvivalOption,
      protection: resolvedTier === "aid" || (urgent && ["melee", "shoot"].includes(verb)),
    };
    if (operation.kind === "act") {
      const action = operation.params;
      if (action.action === "window") {
        choice.window = view.window?.id;
        choice.slotItem = view.window?.slots.find((slot) => slot.slot === action.slot)?.item;
      }
      choice.once =
        (params.once === true && choice.primary === true) ||
        ["drop", "chest", "window"].includes(action.action);
      if (
        (action.target &&
          ["give", "aid_heal", "drop", "equip", "use", "consume", "place", "smelt"].includes(action.action)) ||
        (action.action === "chest" && action.mode === "store" && action.target)
      ) {
        const name = action.target!;
        choice.required = { [name]: (action.count ?? 1) + (reserve[name] ?? 0) };
      }
      if (action.action === "smelt" && (action.mode === "collect" || action.mode === "collect_all")) {
        delete choice.required;
      }
      if (action.action === "smelt" && action.fuel) {
        const fuelReq = (choice.required?.[action.fuel] ?? 0) + 1;
        choice.required = {
          ...(choice.required ?? {}),
          [action.fuel]: Math.max(fuelReq, (reserve[action.fuel] ?? 0) + 1),
        };
      }
      if (action.action === "craft" && action.ingredients) {
        const req: Record<string, number> = {};
        for (const [ing, qty] of Object.entries(action.ingredients)) {
          req[ing] = qty * (action.count ?? 1) + (reserve[ing] ?? 0);
        }
        choice.required = req;
      }
      if (building && ["place", "mine", "craft"].includes(action.action)) {
        choice.blueprintRevision = building.revision;
      }
    } else if (operation.kind === "build_advance" && building) {
      choice.blueprintRevision = building.revision;
      choice.once = params.once === true;
    }
    actions.set(id, choice);
    options.push({
      id,
      label,
      tags: [family],
      target_ref: target?.ref ?? undefined,
      interruptible: !isNonInterruptibleOptionId(id),
      preempt_hysteresis: urgent,
    });
  };

  const act: MenuBuilderContext["act"] = (id, label, actionParams, target, urgent = false, tier) =>
    add(actionParams.action, id, label, { kind: "act", params: actionParams }, target, urgent, tier);

  const move: MenuBuilderContext["move"] = (mode, id, label, target, urgent = false, tier) =>
    add("movement", id, label, { kind: "move", mode, target }, target, urgent, tier);

  return {
    view,
    params,
    actions,
    options,
    topics,
    gaze,
    gazeChoices,
    optionTiers,
    item,
    targetSourceBlocks,
    targetDropMobs,
    count,
    reserve,
    site,
    destination,
    approach: measureDestination(params, view),
    allowed,
    building,
    dense,
    danger,
    companionRisk,
    hasDanger,
    hasBlueprintMaterialGap,
    isActiveBuild,
    isActiveGather,
    neededMaterials,
    available,
    atSite,
    mutable,
    add,
    act,
    move,
  };
}
