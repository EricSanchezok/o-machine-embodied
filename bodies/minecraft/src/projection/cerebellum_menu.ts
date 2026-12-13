/** Ground selectable operations in one observation. Only labels and ids cross the wire. */
import type {
  BodyProjectionContext,
  BodyProjectionTopic,
  DecisionAxisSpec,
  DiscreteOption,
} from "@omachine/body-sdk";
import { Vec3 } from "vec3";
import {
  CROP_REPLANT_SEED,
  HAZARD_BLOCK_NAMES,
  isContainerBlock,
  isFurnaceBlock,
  isProtectedClearBlock,
  MATURE_CROP_MAX_AGE,
} from "../knowledge/blocks.js";
import { getArmorSlotKind, scoreArmorPiece } from "../knowledge/combat.js";
import { ARROW_ITEM_NAMES, isValidFuel, pickBestSafeFoodFromCounts } from "../knowledge/items.js";
import { hasScaffoldBlockInInventory } from "../knowledge/placement.js";
import {
  COMPASS_DIRECTIONS,
  getCompassDirectionFromDelta,
  type NearbyInteractable,
} from "../observation/read/sensors.js";
import {
  evaluateActiveDanger,
  type ConnectedWorldSnapshot,
} from "../observation/read/snapshot.js";
import {
  isNonInterruptibleOptionId,
  isSurvivalOptionId,
  type AtomicActionParams,
  type BlueprintProgress,
  type OptionPriorityTier,
} from "../shared/actions.js";
import type { NearbyPlayerInfo } from "./salience.js";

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
}

export type Target = {
  ref: string | null;
  pos: Vec3;
  block?: string;
  entity?: number;
  player?: string;
};

export type GazeTarget = Target | { direction: { yaw: number; pitch: number } };

export type Operation =
  | {
      kind: "move";
      mode: "exit" | "follow" | "approach" | "away" | "collect" | "travel";
      target: Target;
    }
  | { kind: "hold" | "surface" | "escape" | "evade" | "nod" | "wave" }
  | { kind: "scaffold_up"; target: Vec3 }
  | { kind: "scaffold_clear"; target: Vec3 }
  | { kind: "act"; params: AtomicActionParams };

const TIER_ORDER: Readonly<Record<OptionPriorityTier, number>> = {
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
  finishAssignment?: boolean;
  required?: Record<string, number>;
}

export interface DecisionMenu {
  actions: Map<string, ActionChoice>;
  gaze: Map<string, GazeTarget>;
  axes: DecisionAxisSpec[];
  topics: Record<string, BodyProjectionTopic>;
  options: DiscreteOption[];
  world: number;
  connection: number;
  issuedAt: number;
}

function point({ x, y, z }: { x: number; y: number; z: number }) {
  return new Vec3(x, y, z);
}

function blockCenter(pos: Vec3) {
  return pos.offset(0.5, 0.5, 0.5);
}

function coordinate(pos: Vec3) {
  return pos.toArray().join(",");
}

function makeTopic(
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

export function buildDecisionMenu(
  view: ProjectedWorldView,
  assignment?: BodyProjectionContext,
): DecisionMenu {
  const actions = new Map<string, ActionChoice>();
  const options: DiscreteOption[] = [];
  const topics: Record<string, BodyProjectionTopic> = {};
  const gaze = new Map<string, GazeTarget>();
  const { params = {} } = assignment ?? {};
  const item = typeof params.material === "string" ? params.material : null;
  const count = typeof params.count === "number" ? params.count : 1;
  const reserve = (params.reserve ?? {}) as Record<string, number>;
  const available = (name: string) => (view.inventoryCounts[name] ?? 0) - (reserve[name] ?? 0);
  const site = params.target as Vec3 | undefined;
  const destination = (params.destination ?? site) as Vec3 | undefined;
  const atSite = (pos: Vec3) => !site || pos.equals(site);
  const protectedCells = (params.protected ?? []) as Vec3[];
  const mutable = (pos: Vec3) => atSite(pos) && !protectedCells.some((cell) => pos.equals(cell));
  const allowed = Array.isArray(params.allowed) ? new Set(params.allowed) : null;
  const building = view.blueprintProgress;
  const dense = view.interactables.length > 24;

  const danger = evaluateActiveDanger(view);
  const hasDanger = danger.hasDanger;
  const optionTiers = new Map<string, OptionPriorityTier>();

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
  if (item) {
    neededMaterials.set(item, Math.max(neededMaterials.get(item) ?? 0, count));
  }

  const add = (
    family: string,
    id: string,
    label: string,
    operation: Operation,
    target?: Target,
    urgent = false,
    tier?: OptionPriorityTier,
  ) => {
    if (actions.has(id)) return;
    const verb =
      operation.kind === "act"
        ? operation.params.action
        : operation.kind === "move"
          ? operation.mode
          : operation.kind === "scaffold_up" || operation.kind === "scaffold_clear"
            ? "place"
            : operation.kind;
    // Survival & immediate-aid options are NEVER stripped by `params.allowed` or `isActiveBuild`.
    const isSurvivalOption =
      isSurvivalOptionId(id) ||
      (id === "dismount" && hasDanger) ||
      ["hold", "escape", "surface", "evade", "exit", "defend", "extinguish", "consume", "equip_gear", "recover_corpse", "aid_heal"].includes(verb);
    // Construction mobility, self-scaffold cleanup, and supply restock/craft remain available
    // during an active build revision unless explicitly disabled.
    const isBuildSupportOption =
      isActiveBuild &&
      (id.startsWith("build_move:") ||
        operation.kind === "scaffold_up" ||
        operation.kind === "scaffold_clear" ||
        (params.allow_chest_restock !== false &&
          neededMaterials.size > 0 &&
          (id.startsWith("inspect:") || id.startsWith("take:"))) ||
        (neededMaterials.size > 0 && id.startsWith("craft:")));
    if (allowed && !allowed.has(verb) && !isSurvivalOption && !isBuildSupportOption) {
      return;
    }
    const resolvedTier: OptionPriorityTier =
      tier ??
      (isSurvivalOption && id !== "hold_position" && id !== "recover_corpse" && !id.startsWith("aid_heal:")
        ? "survival"
        : id.startsWith("aid_heal:") || id === "recover_corpse"
          ? "aid"
          : isBuildSupportOption
            ? "assignment_support"
            : family === "social" || family === "rest" || id.startsWith("explore:")
              ? "ambient"
              : "assignment_primary");
    optionTiers.set(id, resolvedTier);
    const choice: ActionChoice = { id, operation, target, urgent };
    if (operation.kind === "act") {
      const action = operation.params;
      if (action.action === "window") {
        choice.window = view.window?.id;
        choice.slotItem = view.window?.slots.find((slot) => slot.slot === action.slot)?.item;
      }
      choice.finishAssignment = params.once === true && !isSurvivalOption;
      choice.once =
        (params.once === true && !isSurvivalOption) ||
        ["drop", "chest", "window"].includes(action.action);
      if (
        (action.target &&
          ["give", "drop", "equip", "use", "place", "smelt"].includes(action.action)) ||
        (action.action === "chest" && action.mode === "store")
      ) {
        const name = action.target!;
        choice.required = { [name]: (action.count ?? 1) + (reserve[name] ?? 0) };
      }
      if (action.action === "smelt" && action.mode === "collect") delete choice.required;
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
  const act = (
    id: string,
    label: string,
    params: AtomicActionParams,
    target?: Target,
    urgent = false,
    tier?: OptionPriorityTier,
  ) => add(params.action, id, label, { kind: "act", params }, target, urgent, tier);
  const move = (
    mode: Extract<Operation, { kind: "move" }>["mode"],
    id: string,
    label: string,
    target: Target,
    urgent = false,
    tier?: OptionPriorityTier,
  ) => add("movement", id, label, { kind: "move", mode, target }, target, urgent, tier);

  const { yaw } = view.viewAngles;
  const facing = Number.isFinite(yaw)
    ? getCompassDirectionFromDelta(-Math.sin(yaw), -Math.cos(yaw))
    : null;
  const travelHeading =
    view.velocity && Math.hypot(view.velocity.x, view.velocity.z) > 0.025
      ? getCompassDirectionFromDelta(view.velocity.x, view.velocity.z)
      : null;
  const motion = travelHeading
    ? `Moving ${travelHeading}.`
    : view.velocity
      ? "Standing still."
      : "";
  const duration =
    view.steadyViewMs == null ? "" : ` for ${(view.steadyViewMs / 1000).toFixed(1)}s`;
  const orientation = facing ? `Facing ${facing}${duration}. ${motion}` : motion;
  const gazeChoices: Record<string, string> = {
    natural: travelHeading
      ? `Natural human gaze: follow the route toward ${travelHeading}, check terrain, and glance briefly at sounds or speakers`
      : "Natural human gaze: rest comfortably, glance briefly at sounds or speakers, and avoid fidgeting",
    keep: `Hold this exact angle${facing ? " toward " + facing : ""} to study something stationary`,
  };
  if (view.players.length) {
    add("social", "nod", "Give a friendly double-crouch greeting", { kind: "nod" });
    add("social", "wave", "Give a brief friendly arm wave", { kind: "wave" });
  }
  offerSurvivalAndWindow();
  offerCompanionship();
  offerResponsesToEntities();
  offerRoutesAndViews();
  offerInteractions();
  offerHarvest();
  offerInventoryActions();
  offerConstruction();
  if (
    !params.once &&
    !params.strict_count &&
    !(params.until as { inventory?: unknown } | undefined)?.inventory
  )
    offerRuns();

  const axes: DecisionAxisSpec[] = [
    {
      name: "gait",
      instructions: "How to move if travelling? Respect the company and the terrain.",
      choices: {
        walk: "Walk at a relaxed pace",
        run: "Sprint when a safe straight route permits it",
        sneak: "Crouch and move quietly",
      },
      min_hold_ms: 1_500,
      switch_margin: 0.2,
    },
    {
      name: "gaze",
      instructions: `${orientation} Prefer 'natural' for smooth movement, terrain lookahead, and automatic brief glances at sounds or speakers. Choose a specific target only when intentionally focusing on a person, vista, threat, or object of interest.`,
      choices: gazeChoices,
      min_hold_ms: 2_500,
      switch_margin: 0.22,
    },
  ];
  if (view.players.length)
    axes.push({
      name: "spacing",
      instructions: "Where to walk relative to a companion?",
      choices: {
        left: "Beside them on the left",
        right: "Beside them on the right",
        trail: "A few steps behind",
        loose: "Give extra room and explore comfortably within sight",
      },
      min_hold_ms: 2_500,
      switch_margin: 0.22,
    });
  if (hasDanger) {
    const threatSummaries = danger.immediateThreats.slice(0, 4).map((h) => {
      const tags: string[] = [];
      if (h.is_swelling) tags.push("swelling");
      if (h.targeting_player) tags.push(`attacking ${h.targeting_player}`);
      else if (h.is_charging_ranged) tags.push("drawing");
      return `${h.display_name ?? h.name}@${h.distance.toFixed(0)}m${tags.length ? `(${tags.join(",")})` : ""}`;
    });
    const parts = [
      ...danger.activeHazards,
      ...threatSummaries,
      ...(view.incomingProjectiles.length > 0
        ? [`incoming ${view.incomingProjectiles[0]!.name} (${view.incomingProjectiles[0]!.eta_ms}ms)`]
        : []),
    ];
    topics.danger = makeTopic(
      `Active danger near ${coordinate(view.position.floored())}: ${parts.join(", ")}.`,
      "high",
      false,
    );
  }
  if (view.worldLabels.length) {
    topics.unknown = makeTopic(
      "An unfamiliar sign or interaction may need interpretation: " + view.worldLabels[0]!.text,
    );
  }
  if (item && available(item) < count) {
    topics.supplies = makeTopic(
      `Need ${count} ${item}, have ${available(item)} available after reservations.`,
    );
  }
  if (
    !params.quiet &&
    (view.worldLabels.length ||
      view.players.length ||
      view.landmarks.length > 1 ||
      view.flowersNearby ||
      view.waterNearby)
  ) {
    topics.share = makeTopic(
      `Consider sharing a noteworthy discovery near ${coordinate(view.position.floored())}: ${view.biome}, ${view.skyMood}. Only when there is something new to share.`,
    );
  }
  if (!params.quiet || hasDanger) {
    topics.consult = makeTopic(
      `Ask for help if unsure how to proceed near ${coordinate(view.position.floored())}. Report incomplete or conflicting evidence when it matters.`,
      hasDanger ? "high" : "normal",
    );
  }
  if (params.quiet) {
    for (const key of ["share", "unknown"]) delete topics[key];
    if (!hasDanger) delete topics.consult;
  }
  options.sort(
    (a, b) =>
      TIER_ORDER[optionTiers.get(a.id) ?? "ambient"] -
        TIER_ORDER[optionTiers.get(b.id) ?? "ambient"] ||
      a.tags![0]!.localeCompare(b.tags![0]!),
  );
  return {
    options,
    actions,
    axes,
    gaze,
    topics,
    world: view.world,
    connection: view.connection,
    issuedAt: view.nowMs,
  };

  function offerSurvivalAndWindow() {
    add("rest", "hold_position", "Stay here and observe. Leave others room.", { kind: "hold" });
    if (view.hazards.includes("in_lava"))
      add(
        "survival",
        "escape_lava",
        "URGENT: Escape lava immediately onto the nearest safe dry ground or water",
        { kind: "escape" },
        undefined,
        true,
        "survival",
      );
    if (
      (view.onFire && !view.hasFireResistance) ||
      view.hazards.includes("hazard_block_contact") ||
      view.freezing
    ) {
      act(
        "extinguish_self",
        view.onFire
          ? "URGENT: Extinguish fire (step into water or quick water-bucket douse & scoop)"
          : "URGENT: Step off hazardous surface block immediately",
        { action: "extinguish" },
        undefined,
        true,
        "survival",
      );
    }
    if (view.isSubmerged || view.breathing.feetInWater || view.hazards.includes("in_water")) {
      if (view.isSubmerged !== false)
        add(
          "survival",
          "surface",
          view.hazards.includes("low_oxygen")
            ? "URGENT: Swim up to the surface for air immediately"
            : "Swim up for air",
          { kind: "surface" },
          undefined,
          true,
          "survival",
        );
      // Cap water exit options to the 4 nearest safe dry landings (prevents 121-cell option flood).
      const safeExits = view.airSpaces
        .filter((cell) => !HAZARD_BLOCK_NAMES.has(cell.ground))
        .sort(
          (a, b) =>
            a.pos.distanceTo(view.position) - b.pos.distanceTo(view.position),
        )
        .slice(0, 4);
      for (const { pos, ref, ground } of safeExits)
        move(
          "exit",
          "exit:" + coordinate(pos),
          `Swim out over ${ground} at ${coordinate(pos)}`,
          { ref, pos, block: "air" },
          true,
          "survival",
        );
    }
    if (view.mountedVehicle) {
      act(
        "dismount",
        hasDanger ? "URGENT: Dismount vehicle to fight or evade" : "Dismount",
        { action: "dismount" },
        undefined,
        hasDanger,
        hasDanger ? "survival" : "assignment_primary",
      );
    }
    // Survival gear readiness: offer `equip_gear` whenever carrying better armor, shield, or totem during danger.
    if (hasDanger) {
      const equippedScores = new Map<string, number>();
      for (const piece of view.armorDetail) {
        const scored = scoreArmorPiece(piece);
        if (scored) equippedScores.set(scored.slot, scored.score);
      }
      const hasBetterArmor = Object.keys(view.inventoryCounts).some((name) => {
        const slot = getArmorSlotKind(name);
        if (!slot) return false;
        const candidateScore = scoreArmorPiece({ name })?.score ?? 0;
        return candidateScore > (equippedScores.get(slot) ?? 0);
      });
      const needsOffhandUpgrade =
        ((view.health ?? 20) <= 10 &&
          view.hasTotemInInventory &&
          view.offhandItem !== "totem_of_undying") ||
        (view.hasShieldInInventory &&
          view.offhandItem !== "shield" &&
          view.offhandItem !== "totem_of_undying");
      if (hasBetterArmor || needsOffhandUpgrade) {
        act(
          "equip_gear",
          "Equip best armor and ready offhand shield/totem for combat",
          { action: "equip_gear" },
          undefined,
          true,
          "survival",
        );
      }
    }
    // L2 Suffocation / Entanglement urgent self-rescue (gravel cave-in, cobweb, powder snow, leaves).
    if (view.mobility?.suffocating_or_trapped?.blocked) {
      act(
        "escape_entrapment",
        `URGENT: Break entrapping ${view.mobility.suffocating_or_trapped.block_name ?? "block"} to avoid suffocation`,
        { action: "move_to", mode: "escape_entrapment" },
        undefined,
        true,
        "survival",
      );
    }
    // Always-edible combat consumables (work even at 20/20 full hunger!).
    const hp = view.health ?? 20;
    if (hp <= 12) {
      for (const apple of ["enchanted_golden_apple", "golden_apple"] as const) {
        if (available(apple) > 0) {
          act(
            `consume:${apple}`,
            `URGENT: Eat ${apple} for absorption & regeneration (HP=${Math.round(hp)}/20)`,
            { action: "consume", target: apple },
            undefined,
            hp <= 10,
            "survival",
          );
          break;
        }
      }
    }
    if (available("potion") > 0 && (hp <= 13 || (view.onFire && !view.hasFireResistance))) {
      act(
        "consume:potion",
        "URGENT: Drink healing/fire-resistance potion",
        { action: "consume", target: "potion" },
        undefined,
        hp <= 10 || view.onFire,
        "survival",
      );
    }
    if (available("milk_bucket") > 0 && view.hasNegativeEffect) {
      const urgentMilk = view.activeEffects.some(
        (e) => e.name === "poison" || e.name === "wither",
      );
      act(
        "consume:milk_bucket",
        `Drink milk_bucket to cure active negative effect (${view.activeEffects.map((e) => e.name).join(", ")})`,
        { action: "consume", target: "milk_bucket" },
        undefined,
        urgentMilk,
        "survival",
      );
    }
    // Decision 2A: High-priority corpse recovery after death when gear actually dropped.
    if (
      view.lastDeath &&
      !view.lastDeath.recovered &&
      view.lastDeath.missing_items_count > 0 &&
      view.lastDeath.distance_m !== null
    ) {
      const deathCoord = coordinate(view.lastDeath.pos);
      const etaLabel =
        view.lastDeath.despawn_eta_s !== null ? `, despawn ~${view.lastDeath.despawn_eta_s}s` : "";
      act(
        "recover_corpse",
        `Recover dropped corpse gear (${view.lastDeath.missing_items_count} missing items @ ${deathCoord}, ${view.lastDeath.distance_m}m${etaLabel})`,
        { action: "recover_corpse", pos: view.lastDeath.pos },
        { ref: null, pos: view.lastDeath.pos },
        false,
        "aid",
      );
    }
    if (view.window) {
      act("window:close", "Close the current window", { action: "window", mode: "close" });
      const pinnedSlot =
        typeof params.window_slot === "number" ? params.window_slot : undefined;
      // Offer clickable GUI slots when Brain explicitly authorized `window` or pinned a slot;
      // unapproved plugin/shop popups only offer `window:close` + `topics.window` for safety.
      if (pinnedSlot !== undefined || allowed?.has("window")) {
        for (const { slot, item: slotItemName, count: slotCount } of view.window.slots) {
          if (pinnedSlot !== undefined && pinnedSlot !== slot) continue;
          act("window:" + slot, `Click ${slotItemName} ×${slotCount} in slot ${slot}`, {
            action: "window",
            mode: "click",
            slot,
          });
        }
      }
      topics.window = makeTopic(
        `Check the meaning of ${view.openWindowTitle} and any cost before confirming a choice.`,
      );
    }
  }

  function offerCompanionship() {
    for (const player of view.players) {
      const name = player.username;
      const target = { player: name, ref: player.ref, pos: point(player.pos) };
      gaze.set("at_" + name, target);
      gaze.set("with_" + name, target);
      gazeChoices["at_" + name] =
        player.relative_dir === "ahead"
          ? `Focus directly on ${name}, already ahead of you`
          : `Turn to glance at ${name} (${player.relative_dir})`;
      gazeChoices["with_" + name] = `Look where ${name} looks (${player.looking_at})`;
      if (!params.partner || params.partner === name)
        move(
          "follow",
          "follow:" + name,
          `Walk with ${name}, continuously match their movement and leave personal space`,
          target,
        );
      move("approach", "approach:" + name, "Get within talking distance of " + name, target);
      move("away", "away:" + name, "Give " + name + " more space", target);
      if (
        (!view.lastGiftTossAtMs || view.nowMs - view.lastGiftTossAtMs > 2_000) &&
        (!params.partner || params.partner === name)
      ) {
        for (const material of Object.keys(view.inventoryCounts)) {
          if ((item && material !== item) || available(material) < count) continue;
          act(
            `give:${name}:${material}`,
            `Offer ${count} ${material} to ${name} by tossing`,
            { action: "give", player: name, target: material, count },
            target,
          );
        }
      }
    }
  }

  function offerResponsesToEntities() {
    // Single group-aware tactical retreat option (replaces noisy 2xN per-mob `evade:<id>` flood).
    if (danger.immediateThreats.length > 0 || view.incomingProjectiles.length > 0) {
      const top = danger.immediateThreats[0];
      const swellingCount = danger.immediateThreats.filter((h) => h.is_swelling).length;
      const evadeLabel = swellingCount > 0
        ? `URGENT: Evade ${swellingCount} swelling creeper(s) & ${danger.immediateThreats.length} threat(s) toward safe cover`
        : top
          ? `Evade ${danger.immediateThreats.length} active threat(s) (closest: ${top.display_name ?? top.name} ${top.distance.toFixed(1)}m ${top.relative_dir})`
          : `Evade incoming ${view.incomingProjectiles[0]!.name}`;
      add("survival", "evade", evadeLabel, { kind: "evade" }, undefined, true, "survival");
    }

    // Strictly cap `defend:<id>` to top 6 immediate threats matching `state.threats` 1:1.
    for (const threat of danger.immediateThreats.slice(0, 6)) {
      const target: Target = { entity: threat.id, ref: threat.ref ?? null, pos: threat.pos };
      const tags: string[] = [];
      if (threat.targeting_player) tags.push(`attacking ${threat.targeting_player} — peel/assist!`);
      if (threat.is_swelling) tags.push("SWELLING!");
      if (threat.is_charging_ranged) tags.push("drawing ranged");
      if (threat.has_axe) tags.push("axe-wielder");
      if (threat.is_provoked) tags.push("provoked");
      if (!threat.has_los) tags.push("behind cover");
      const detail = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      act(
        "defend:" + threat.id,
        `Defend vs ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir})${detail}`,
        { action: "defend", entity_id: threat.id, target: threat.name },
        target,
        true,
        threat.targeting_player ? "aid" : "survival",
      );
      // Fulfill gaze axis promise: expose top 2 immediate threats as explicit gaze targets.
      if (gaze.size < 40 && danger.immediateThreats.indexOf(threat) < 2) {
        const gazeId = `threat:${threat.id}`;
        gaze.set(gazeId, target);
        gazeChoices[gazeId] =
          `Watch threat ${threat.display_name ?? threat.name} (${threat.distance.toFixed(1)}m ${threat.relative_dir})`;
      }
    }

    // Companion healing / supply aid when a nearby player just took damage and bot has surplus supplies.
    const hurtCompanionName =
      view.companionUnderAttack?.player ??
      view.recentStimuli.find((s) => s.kind === "player_hurt" && s.age_ms <= 8_000)?.speaker ??
      null;
    if (hurtCompanionName) {
      const mate = view.players.find((p) => p.username === hurtCompanionName);
      const hasAidSupply =
        available("splash_potion") > 0 ||
        available("golden_apple") > 0 ||
        (view.bestSafeFood !== null && available(view.bestSafeFood) >= 2);
      if (mate && mate.distance_m <= 16 && hasAidSupply) {
        act(
          `aid_heal:${mate.username}`,
          `Aid injured teammate ${mate.username} (${mate.distance_m.toFixed(1)}m) with healing/food supply`,
          { action: "aid_heal", player: mate.username },
          { player: mate.username, ref: mate.ref, pos: point(mate.pos) },
          true,
          "aid",
        );
      }
    }

    // Suppress redundant 20-36 single-drop `collect:<id>` spam right next to an active death site
    // because `recover_corpse` sweeps all corpse drops in one clean batch.
    const corpseSweepActive = Boolean(
      view.lastDeath &&
        !view.lastDeath.recovered &&
        view.lastDeath.missing_items_count > 0 &&
        view.lastDeath.distance_m !== null &&
        view.lastDeath.distance_m <= 16,
    );
    for (const drop of view.drops) {
      if (
        corpseSweepActive &&
        view.lastDeath &&
        drop.pos.distanceTo(view.lastDeath.pos) <= 10
      ) {
        continue;
      }
      if (
        view.freeSlots === 0 &&
        !view.stacks.some((s) => s.name === drop.item_name && (s.room === null || s.room > 0))
      )
        continue;
      move(
        "collect",
        "collect:" + drop.id,
        `Collect ${drop.count ?? "?"} ${drop.item_name ?? "unknown drop"} at ${coordinate(drop.pos.floored())}`,
        { entity: drop.id, ref: drop.ref, pos: drop.pos },
      );
    }
  }

  function offerRoutesAndViews() {
    for (const { name, dx, dz } of COMPASS_DIRECTIONS) {
      const pos = view.position.offset(dx * 8, 0, dz * 8);
      move("travel", "explore:" + name, `Explore ${name} · ${view.headings[name] ?? "unseen"}`, {
        ref: null,
        pos,
      });
      const scenery = [...new Set(view.terrain[name]?.filter(Boolean))].join(", ");
      gazeChoices[name] = `Look ${name} · ${scenery} · ${view.headings[name] ?? "horizon"}`;
      // Store pure directional angles for compass gaze so walking past 8 m never triggers a 180° whip.
      gaze.set(name, { direction: { yaw: Math.atan2(-dx, -dz), pitch: 0 } });
    }
    const sights = new Set<string>();
    for (const { name, pos, ref, distance_m } of view.harvestableResources) {
      if (distance_m < 2 || sights.has(name) || sights.size >= 8) continue;
      sights.add(name);
      const bearing = getCompassDirectionFromDelta(
        pos.x - view.position.x,
        pos.z - view.position.z,
      );
      const id = "see:" + coordinate(pos);
      gaze.set(id, { pos, ref, block: name });
      gazeChoices[id] = `Look at the ${name} to the ${bearing}, ${distance_m}m away`;
    }
    // Curated salient sights: active stimuli, signs/labels, and explicit directive targets
    // (never dumping 180 static nearby blocks into every 2Hz gaze choice).
    for (const stimulus of view.recentStimuli.slice(-3)) {
      if (!stimulus.pos) continue;
      const pos = stimulus.pos.floored();
      const id = "see:stim:" + coordinate(pos);
      if (gaze.has(id)) continue;
      gaze.set(id, { pos, ref: null });
      gazeChoices[id] =
        `Look toward ${stimulus.label}${stimulus.bearing ? " (" + stimulus.bearing + ")" : ""}${stimulus.distance_m !== null ? " " + stimulus.distance_m + "m" : ""}`;
    }
    for (const label of view.worldLabels.slice(0, 3)) {
      const pos = point(label.pos);
      const id = "see:label:" + coordinate(pos);
      if (gaze.has(id)) continue;
      gaze.set(id, { pos, ref: null });
      gazeChoices[id] = `Look at sign/label "${label.text.slice(0, 40)}" (${label.distance_m}m)`;
    }
    if (site) {
      const targetPos = point(site);
      const id = "see:" + coordinate(targetPos);
      if (!gaze.has(id)) {
        gaze.set(id, { pos: targetPos, ref: null });
        gazeChoices[id] = `Look at assigned target @${coordinate(targetPos)}`;
      }
    }
    if (destination) {
      if (view.mobility?.mounted) {
        act(
          "drive:" + coordinate(point(destination)),
          `Drive ${view.mobility.mounted.name} toward ${coordinate(point(destination))}`,
          { action: "move_to", pos: destination },
          { pos: point(destination), ref: null },
        );
      } else {
        move(
          "travel",
          "visit:" + coordinate(point(destination)),
          "Go to " + coordinate(point(destination)),
          { pos: point(destination), ref: null },
        );
      }
    }
    if (view.mobility?.mounted?.kind === "boat") {
      act(
        "dismount:reclaim",
        `Exit ${view.mobility.mounted.name} and reclaim boat into inventory`,
        { action: "dismount", reclaim_boat: true },
      );
    }
    for (const portal of view.nearbyPortals ?? []) {
      const pCoord = coordinate(portal.pos);
      act(
        `portal:${pCoord}`,
        portal.kind === "unlit_nether_frame"
          ? `Ignite and enter obsidian portal frame @${pCoord} (${portal.distance_m}m)`
          : `Traverse ${portal.kind} @${pCoord} (${portal.distance_m}m)`,
        { action: "portal", pos: { x: portal.pos.x, y: portal.pos.y, z: portal.pos.z } },
        { ref: null, pos: portal.pos },
      );
    }
    for (const landmark of view.landmarks) {
      if (landmark.kind === "death" && view.lastDeath && !view.lastDeath.recovered) continue;
      move("travel", "visit:" + coordinate(landmark.pos), "Visit " + landmark.name, {
        ref: null,
        pos: landmark.pos,
      });
    }
  }

  function offerInteractions() {
    for (const entry of view.interactables) {
      const pos = point(entry.pos);
      const target: Target = {
        ref: entry.ref,
        pos,
        entity: entry.entity_id,
        block: entry.kind === "block" ? entry.target : undefined,
      };
      const key = entry.entity_id !== undefined ? "e" + entry.entity_id : coordinate(pos);
      const what = `${entry.display_name ?? entry.target} @${key} ${entry.distance_m}m`;
      if (
        entry.distance_m > 3 &&
        (!isActiveBuild || entry.kind === "entity" || (atSite(pos) && site)) &&
        (!dense || (atSite(pos) && site) || entry.kind === "entity")
      )
        move("approach", "approach:" + key, "Approach " + what, target);
      if (!mutable(pos)) continue;
      // Canonical door mode symmetry: `"open"` | `"closed"`.
      const mode = entry.open === undefined ? undefined : entry.open ? "closed" : "open";
      if (entry.category === "container") {
        act("inspect:" + key, "Inspect " + what, { action: "chest", mode: "inspect", pos }, target);
        const remembered = view.containers.find((c) => pos.equals(c.pos));
        const inventoryNames = Object.keys(view.inventoryCounts);
        const allowBulkStore =
          Boolean(item) ||
          Boolean(allowed?.has("chest")) ||
          Boolean(site) ||
          view.freeSlots <= 4 ||
          (!isActiveBuild && !dense && entry.distance_m <= 5 && inventoryNames.length <= 8);
        if (allowBulkStore) {
          for (const material of inventoryNames) {
            if (dense && !site && entry.distance_m > 4 && !remembered && material !== item)
              continue;
            if ((item && material !== item) || available(material) < count) continue;
            act(
              `store:${key}:${material}`,
              `Put ${count} ${material} in ${what}`,
              { action: "chest", mode: "store", pos, target: material, count },
              target,
            );
          }
        }
        const allowChestRestock = params.allow_chest_restock !== false;
        if (allowChestRestock || allowed?.has("chest") || Boolean(item) || !isActiveBuild) {
          for (const [material, total] of Object.entries(remembered?.items ?? {})) {
            if (item && material !== item) continue;
            if (isActiveBuild && !allowed?.has("chest") && !item && !neededMaterials.has(material))
              continue;
            const neededQty = neededMaterials.get(material);
            const takeCount =
              neededQty !== undefined && !params.once
                ? Math.min(Math.max(1, neededQty), total, 64)
                : count;
            if (total < takeCount) continue;
            act(
              `take:${key}:${material}`,
              `Take ${takeCount} ${material} from ${what} if still there`,
              { action: "chest", mode: "take", pos, target: material, count: takeCount },
              target,
            );
          }
        }
      } else {
        if (
          entry.category === "bed" &&
          !view.isNightOrDusk &&
          view.landmarks.some((mark) => mark.name === "respawn" && mark.pos.equals(pos))
        )
          continue;
        if (entry.category === "furnace") {
          act(
            "check:" + key,
            "Inspect furnace at " + key,
            { action: "smelt", mode: "check", pos },
            target,
          );
          act(
            "collect_output:" + key,
            item ? `Collect ${item} from furnace at ${key}` : `Collect smelted output from furnace at ${key}`,
            { action: "smelt", mode: "collect", ...(item ? { target: item } : {}), pos },
            target,
          );
          const fuel = Object.keys(view.inventoryCounts).find(
            (name) => isValidFuel(name) && available(name) > 0,
          );
          for (const { input, output } of view.smeltableNow) {
            if (!fuel || available(input) < (input === fuel ? 2 : 1)) continue;
            act(
              `smelt:${input}:${key}`,
              `Start smelting one ${input} into ${output} using ${fuel} at ${key}`,
              { action: "smelt", target: input, count: 1, pos, fuel },
              target,
            );
          }
        }
        const location = entry.kind === "entity" ? { entity_id: entry.entity_id } : { pos };
        const actionVerb = mode === "closed" ? "Close" : mode === "open" ? "Open" : "Interact with";
        // `craft:*` uses nearby crafting tables directly without manual GUI interaction.
        if (!(isActiveBuild && entry.target === "crafting_table" && !site)) {
          act(
            `interact:${entry.target}:${key}`,
            `${actionVerb} ${what}`,
            { action: "interact", target: entry.target, ...location, mode },
            target,
          );
        }
        if (entry.target === "sheep" && available("shears") > 0)
          act(
            "shear:" + key,
            "Shear " + what,
            { action: "interact", target: "sheep", ...location, held_item: "shears" },
            target,
          );
      }
    }
  }

  function offerHarvest() {
    // During active construction, still allow harvesting whenever blueprint materials are short.
    if (params.build_revision !== undefined && !hasBlueprintMaterialGap) return;
    const perMaterial = new Map<string, number>();
    for (const resource of [...view.matureCrops, ...view.harvestableResources]) {
      const { name, pos, ref } = resource;
      if (
        Object.hasOwn(MATURE_CROP_MAX_AGE, name) &&
        params.replant === true &&
        available(CROP_REPLANT_SEED[name] ?? "") < 1
      )
        continue;
      if (
        !mutable(pos) ||
        building?.footprint?.has(coordinate(pos)) ||
        ("near_build" in resource && resource.near_build) ||
        pos.equals(view.position.floored().offset(0, -1, 0))
      )
        continue;
      const seen = perMaterial.get(name) ?? 0;
      if (seen >= 4 && name !== item && !site && !Object.hasOwn(MATURE_CROP_MAX_AGE, name))
        continue;
      perMaterial.set(name, seen + 1);
      act(
        `mine:${name}:${coordinate(pos)}`,
        `Harvest ${name} @${coordinate(pos)}`,
        { action: "mine", target: name, pos, count: 1, replant: params.replant === true },
        { ref, pos, block: name },
      );
    }
  }

  function offerInventoryActions() {
    // If bestSafeFood is reserved, fall back to the next-best unreserved safe food in inventory.
    const unreservedSafeFood =
      view.bestSafeFood && available(view.bestSafeFood) > 0
        ? view.bestSafeFood
        : pickBestSafeFoodFromCounts(view.inventoryCounts, reserve);

    for (const name of Object.keys(view.inventoryCounts)) {
      if (available(name) <= 0) continue;
      const skipNoisyEquip =
        (ARROW_ITEM_NAMES.has(name) && name !== item) ||
        (isActiveBuild &&
          view.placeable.includes(name) &&
          name !== item &&
          !name.includes("torch") &&
          !name.includes("lantern"));
      if (view.heldItem !== name && !skipNoisyEquip)
        act("equip:" + name, "Hold " + name, { action: "equip", target: name });
      const foodNow = view.food ?? 20;
      const healthNow = view.health ?? 20;
      const shouldOfferEat =
        name === unreservedSafeFood && (foodNow <= 18 || (healthNow < 18 && foodNow < 20));
      const urgentEat = foodNow < 7 || (healthNow <= 12 && foodNow < 18);
      if (shouldOfferEat)
        act(
          "eat:" + name,
          urgentEat
            ? `URGENT: Eat ${name} (HP=${Math.round(healthNow)}/20, food=${foodNow}/20)`
            : "Eat " + name,
          { action: "use", target: name },
          undefined,
          urgentEat,
          "survival",
        );
      else if (
        view.heldItem === name &&
        (name === "water_bucket" ||
          name === "lava_bucket" ||
          name === "ender_pearl" ||
          name === "flint_and_steel" ||
          name === "fishing_rod" ||
          name === "spyglass" ||
          name === "firework_rocket" ||
          name === "wind_charge" ||
          name === "bone_meal" ||
          name === "splash_potion" ||
          name === "lingering_potion" ||
          name === "experience_bottle" ||
          name === "snowball" ||
          name === "egg" ||
          name === "goat_horn" ||
          name === "writable_book" ||
          name === "written_book" ||
          name === "map" ||
          name === "filled_map" ||
          name === "shears")
      )
        act("use:" + name, "Use held " + name, { action: "use", target: name });
      if (params.discard === true && item === name && available(name) >= count)
        act("drop:" + name, `Discard ${count} ${name}`, { action: "drop", target: name, count });
      if (
        params.build_revision !== undefined ||
        (building && !site) ||
        !view.placeable.includes(name) ||
        (item && name !== item)
      )
        continue;
      for (const { pos, ref } of view.airSpaces) {
        const center = blockCenter(pos);
        if (
          !mutable(pos) ||
          building?.footprint?.has(coordinate(pos)) ||
          (!site && center.distanceTo(view.position) > 2.2) ||
          view.players.some((p) => point(p.pos).distanceTo(center) < 1.15)
        )
          continue;
        act(
          `place:${name}:${coordinate(pos)}`,
          pos.equals(view.position.floored())
            ? `Jump and place ${name} underfoot @${coordinate(pos)}`
            : `Place ${name} @${coordinate(pos)}`,
          { action: "place", target: name, pos },
          { ref, pos, block: "air" },
        );
      }
    }
    const canAutoPlaceTable =
      available("crafting_table") > 0 ||
      Object.keys(view.inventoryCounts).some((n) => n.endsWith("_planks") && available(n) >= 4);
    for (const recipe of view.craftableRecipes) {
      if (!recipe.craftable_now || recipe.unresolved) continue;
      if (recipe.needs_table && !view.nearbyCraftingTable && !(isActiveBuild && canAutoPlaceTable))
        continue;
      if (params.strict_count && recipe.item === item && recipe.result_count > count) continue;
      if (Object.entries(recipe.ingredients).some(([name, n]) => available(name) < n)) continue;
      if (isActiveBuild && neededMaterials.size > 0 && recipe.item !== item) {
        const isEmergencyCombatCraft =
          hasDanger &&
          (recipe.item === "shield" ||
            recipe.item === "arrow" ||
            recipe.item === "bow" ||
            recipe.item === "bread" ||
            recipe.item.endsWith("_sword") ||
            recipe.item.endsWith("_helmet") ||
            recipe.item.endsWith("_chestplate") ||
            recipe.item.endsWith("_leggings") ||
            recipe.item.endsWith("_boots"));
        const isBuildRelevant =
          isEmergencyCombatCraft ||
          neededMaterials.has(recipe.item) ||
          recipe.item === "crafting_table" ||
          recipe.item === "stick" ||
          recipe.item === "torch" ||
          recipe.item === "scaffolding" ||
          recipe.item.endsWith("_planks") ||
          recipe.item.endsWith("_pickaxe") ||
          recipe.item.endsWith("_axe") ||
          recipe.item.endsWith("_shovel");
        if (!isBuildRelevant) continue;
      }
      const neededQty = neededMaterials.get(recipe.item);
      let batches = 1;
      if (neededQty !== undefined && !params.once && !params.strict_count) {
        const maxAffordable = Math.min(
          ...Object.entries(recipe.ingredients).map(([ing, n]) => Math.floor(available(ing) / n)),
        );
        const targetBatches = Math.ceil(neededQty / Math.max(1, recipe.result_count));
        batches = Math.max(1, Math.min(targetBatches, maxAffordable, 16));
      }
      act(
        "craft:" + recipe.item,
        `Craft ${recipe.result_count * batches} ${recipe.item} (${batches}×) using ${JSON.stringify(recipe.ingredients)}`,
        { action: "craft", target: recipe.item, count: batches, ingredients: recipe.ingredients },
      );
    }
  }

  function offerConstruction() {
    if (!building || params.build_revision === undefined) return;
    if (params.build_revision !== building.revision) {
      topics.plan = makeTopic("Design revision changed. Review the new plan before working.");
      return;
    }
    if (building.conflicts || building.unknown)
      topics.plan = makeTopic(
        building.name +
          " has " +
          building.conflicts +
          " conflicts and " +
          building.unknown +
          " unknown cells.",
      );
    const canClear = !allowed || allowed.has("mine");
    const allowContainerDemo = params.allow_container_demolition === true;
    let localWorkOffered = 0;

    for (const cell of building.cells) {
      const { pos, expected, actual } = cell;
      const center = blockCenter(pos);
      if (
        !actual ||
        !mutable(pos) ||
        view.players.some((p) => point(p.pos).distanceTo(center) < 1.15)
      )
        continue;
      const target = { pos, ref: cell.ref, block: actual };
      if ((cell.state === "clear" || cell.state === "conflict") && canClear) {
        if (isContainerBlock(actual) || isFurnaceBlock(actual)) {
          const remembered = view.containers.find((c) => pos.equals(c.pos));
          const key = coordinate(pos);
          if (!allowContainerDemo && !remembered) {
            act(
              "inspect:" + key,
              `Inspect ${actual} @${key} before clearing`,
              { action: "chest", mode: "inspect", pos },
              target,
            );
            topics.plan = makeTopic(
              `Container ${actual} at ${key} blocks ${building.name}; inspect and empty it before clearing.`,
            );
            localWorkOffered++;
            continue;
          }
          if (!allowContainerDemo && remembered && Object.keys(remembered.items).length > 0) {
            for (const [mat, qty] of Object.entries(remembered.items)) {
              const takeQty = Math.min(Math.max(1, qty), 64);
              act(
                `take:${key}:${mat}`,
                `Empty ${takeQty} ${mat} from ${actual} @${key} before demolition`,
                { action: "chest", mode: "take", pos, target: mat, count: takeQty },
                target,
              );
            }
            localWorkOffered++;
            continue;
          }
        } else if (isProtectedClearBlock(actual) && building.mode !== "demolish") {
          continue;
        }
        act(
          "clear:" + coordinate(pos),
          "Clear " + actual + " for " + building.name + " @" + coordinate(pos),
          { action: "mine", mode: "clear", target: actual, pos, count: 1 },
          target,
        );
        localWorkOffered++;
      } else if (
        cell.state === "empty" &&
        cell.supported &&
        available(expected) > 0 &&
        cell.properties?.half !== "upper" &&
        cell.properties?.part !== "head"
      ) {
        act(
          "place:" + expected + ":" + coordinate(pos),
          "Build " + building.name + ": " + expected + " @" + coordinate(pos),
          {
            action: "place",
            target: expected,
            expected_block: cell.expectedBlock,
            pos,
            properties: cell.properties,
          },
          target,
        );
        localWorkOffered++;
      }
    }

    if (building.needsScaffoldAt && hasScaffoldBlockInInventory(view.inventoryCounts, reserve)) {
      const targetPos = building.needsScaffoldAt;
      add(
        "construction",
        "scaffold_up:" + coordinate(targetPos),
        `Build temporary scaffold to reach upper layer @${coordinate(targetPos)}`,
        { kind: "scaffold_up", target: targetPos },
      );
      localWorkOffered++;
    }

    if (
      building.nextScaffoldClearCell &&
      (building.placed === building.total || (localWorkOffered === 0 && !building.needsScaffoldAt))
    ) {
      const scaffoldPos = building.nextScaffoldClearCell;
      add(
        "construction",
        "scaffold_clear:" + coordinate(scaffoldPos),
        `Remove temporary scaffold @${coordinate(scaffoldPos)} (${building.scaffoldCount} left)`,
        { kind: "scaffold_clear", target: scaffoldPos },
      );
      localWorkOffered++;
    }

    if (localWorkOffered === 0) {
      if (building.nearestActionableCell) {
        const dest = building.nearestActionableCell;
        move(
          "travel",
          "build_move:" + coordinate(dest),
          `Move to next construction sector @${coordinate(dest)}`,
          { pos: dest, ref: null },
        );
      } else if (building.nearestUnloadedCell) {
        const dest = building.nearestUnloadedCell;
        move(
          "travel",
          "build_move:" + coordinate(dest),
          `Move closer to load blueprint sector @${coordinate(dest)}`,
          { pos: dest, ref: null },
        );
      }
    }
  }

  function offerRuns() {
    const MAX_RUN_LEN = 16;
    const rows = new Map<string, ActionChoice[]>();
    for (const choice of actions.values()) {
      if (choice.operation.kind !== "act" || !choice.target) continue;
      const a = choice.operation.params;
      if (
        !["mine", "place"].includes(a.action) ||
        a.replant ||
        (a.action === "place" && choice.target.pos.equals(view.position.floored()))
      )
        continue;
      const p = choice.target.pos;
      for (const axis of ["x", "z", "y"] as const) {
        const ortho =
          axis === "x"
            ? `${p.y},${p.z}`
            : axis === "z"
              ? `${p.y},${p.x}`
              : `${p.x},${p.z}`;
        const key = [
          axis,
          choice.id.split(":")[0],
          a.target,
          a.expected_block ?? "",
          JSON.stringify(a.properties),
          ortho,
        ].join("/");
        const row = rows.get(key) ?? [];
        row.push(choice);
        rows.set(key, row);
      }
    }
    for (const [key, row] of rows) {
      const axis = key[0] as "x" | "z" | "y";
      const index = (choice: ActionChoice) => choice.target!.pos[axis];
      row.sort((a, b) => index(a) - index(b));
      for (let start = 0; start < row.length; ) {
        let end = start + 1;
        while (
          end < row.length &&
          end - start < MAX_RUN_LEN &&
          index(row[end]!) === index(row[end - 1]!) + 1
        )
          end++;
        const run = row.slice(start, end);
        start = end;
        if (run.length < 2) continue;
        const firstAct = run[0]!.operation;
        if (firstAct.kind !== "act") continue;
        if (axis === "y") {
          // Place columns strictly bottom-up; mine/clear columns strictly top-down.
          if (firstAct.params.action === "mine") run.reverse();
        } else if (
          run.at(-1)!.target!.pos.distanceTo(view.position) <
          run[0]!.target!.pos.distanceTo(view.position)
        ) {
          run.reverse();
        }
        const first = run[0]!;
        if (first.operation.kind !== "act") continue;
        const a = first.operation.params;
        if (a.action === "place") run.splice(Math.max(0, available(a.target!)));
        if (run.length < 2) continue;
        const id = "row:" + axis + ":" + first.id;
        act(
          id,
          a.action +
            " " +
            a.target +
            " ×" +
            run.length +
            " from " +
            coordinate(first.target!.pos) +
            " to " +
            coordinate(run.at(-1)!.target!.pos) +
            " while clear",
          a,
          first.target,
        );
        const choice = actions.get(id);
        if (choice) choice.continuation = run.slice(1);
      }
    }

    // Reach-Sphere Rapid Batch Placement: during active construction, let Cerebellum rapid-place
    // up to 24 stocked, supported blueprint cells currently inside the bot's legal 4.5m reach sphere
    // in one high-throughput burst (5x-10x faster than single-row slow-turn stepping).
    if (isActiveBuild) {
      const reachableBuildChoices: ActionChoice[] = [];
      for (const choice of actions.values()) {
        if (
          !choice.id.startsWith("place:") ||
          choice.operation.kind !== "act" ||
          choice.operation.params.action !== "place" ||
          !choice.target
        ) {
          continue;
        }
        const cellPos = choice.target.pos;
        if (cellPos.equals(view.position.floored())) continue;
        if (cellPos.offset(0.5, 0.5, 0.5).distanceTo(view.position) <= 4.5) {
          reachableBuildChoices.push(choice);
        }
      }
      if (reachableBuildChoices.length >= 2) {
        reachableBuildChoices.sort(
          (a, b) =>
            a.target!.pos.y - b.target!.pos.y ||
            a.target!.pos.distanceTo(view.position) - b.target!.pos.distanceTo(view.position),
        );
        const budget = new Map<string, number>();
        const batch: ActionChoice[] = [];
        for (const c of reachableBuildChoices) {
          if (batch.length >= 24) break;
          if (c.operation.kind !== "act" || !c.operation.params.target) continue;
          const mat = c.operation.params.target;
          const remainingStock = budget.has(mat) ? budget.get(mat)! : Math.max(0, available(mat));
          if (remainingStock <= 0) continue;
          budget.set(mat, remainingStock - 1);
          batch.push(c);
        }
        if (batch.length >= 2) {
          // Only emit `build_sphere` when it strictly improves over a single-axis `row:`
          // (spans >1 axis, mixes materials, or batches more cells than the longest single row).
          const xs = new Set(batch.map((c) => c.target!.pos.x)).size;
          const ys = new Set(batch.map((c) => c.target!.pos.y)).size;
          const zs = new Set(batch.map((c) => c.target!.pos.z)).size;
          const mats = new Set(
            batch.map((c) => (c.operation.kind === "act" ? c.operation.params.target : "")),
          ).size;
          const spansMultiAxis = [xs > 1, ys > 1, zs > 1].filter(Boolean).length >= 2;
          const longestRowLen = [...actions.values()]
            .filter((c) => c.id.startsWith("row:") && c.continuation)
            .reduce((max, c) => Math.max(max, 1 + (c.continuation?.length ?? 0)), 0);
          if (spansMultiAxis || mats > 1 || batch.length > longestRowLen) {
            const first = batch[0]!;
            if (first.operation.kind === "act") {
              const sphereId = `build_sphere:${batch.length}`;
              act(
                sphereId,
                `Rapid-place ${batch.length} reachable blueprint blocks within 4.5m reach (bottom-up)`,
                first.operation.params,
                first.target,
                false,
                "assignment_primary",
              );
              const sphereChoice = actions.get(sphereId);
              if (sphereChoice) sphereChoice.continuation = batch.slice(1);
            }
          }
        }
      }
    }
  }
}
