/** Ground selectable operations in one observation. Only labels and ids cross the wire. */
import type { BodyProjectionContext, DecisionAxisSpec, DiscreteOption } from "@omachine/body-sdk";
import { Vec3 } from "vec3";
import {
  COMPASS_DIRECTIONS,
  getCompassDirectionFromDelta,
  type NearbyInteractable,
} from "../observation/read/sensors.js";
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { AtomicActionParams, BlueprintProgress } from "../shared/actions.js";
import { MATURE_CROP_MAX_AGE, CROP_REPLANT_SEED } from "../knowledge/blocks.js";
import { isValidFuel } from "../knowledge/items.js";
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
export type Operation =
  | {
      kind: "move";
      mode: "exit" | "follow" | "approach" | "away" | "collect" | "travel";
      target: Target;
    }
  | { kind: "hold" | "surface" | "escape" | "nod" }
  | { kind: "defend"; entity: number; name: string }
  | { kind: "act"; params: AtomicActionParams };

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
  inventory?: Record<string, number>;
  required?: Record<string, number>;
}
export interface DecisionMenu {
  actions: Map<string, ActionChoice>;
  gaze: Map<string, Target>;
  axes: DecisionAxisSpec[];
  topics: Record<string, string>;
  options: DiscreteOption[];
  world: number;
  connection: number;
  chatRevision: number;
  issuedAt: number;
}

function point({ x, y, z }: { x: number; y: number; z: number }) {
  return new Vec3(x, y, z);
}
function coordinate(pos: Vec3) {
  return pos.toArray().join(",");
}

export function buildDecisionMenu(
  view: ProjectedWorldView,
  assignment?: BodyProjectionContext,
): DecisionMenu {
  const actions = new Map<string, ActionChoice>();
  const options: DiscreteOption[] = [];
  const topics: Record<string, string> = {};
  const gaze = new Map<string, Target>();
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
  const add = (
    family: string,
    id: string,
    label: string,
    operation: Operation,
    target?: Target,
    urgent = false,
  ) => {
    if (actions.has(id)) return;
    const verb =
      operation.kind === "act"
        ? operation.params.action
        : operation.kind === "move"
          ? operation.mode
          : operation.kind;
    if (
      allowed &&
      !allowed.has(verb) &&
      verb !== "hold" &&
      !["escape", "surface", "exit"].includes(verb)
    )
      return;
    const choice: ActionChoice = { id, operation, target, urgent };
    if (operation.kind === "act") {
      const action = operation.params;
      if (action.action === "window") {
        choice.window = view.window?.id;
        choice.slotItem = view.window?.slots.find((slot) => slot.slot === action.slot)?.item;
      }
      choice.finishAssignment = params.once === true;
      choice.once =
        params.once === true || ["give", "drop", "chest", "window"].includes(action.action);
      if (
        (action.target &&
          ["give", "drop", "equip", "use", "place", "smelt"].includes(action.action)) ||
        (action.action === "chest" && action.mode === "store")
      ) {
        const name = action.target!;
        choice.required = { [name]: (action.count ?? 1) + (reserve[name] ?? 0) };
      }
      if (action.action === "smelt" && action.mode === "collect") delete choice.required;
      if (["craft", "smelt"].includes(action.action)) choice.inventory = view.inventoryCounts;
      if (building && ["place", "mine", "craft"].includes(action.action))
        choice.blueprintRevision = building.revision;
    }
    actions.set(id, choice);
    options.push({
      id,
      label,
      tags: [family],
      target_ref: target?.ref ?? undefined,
      interruptible: true,
      preempt_hysteresis: urgent,
    });
  };
  const act = (
    id: string,
    label: string,
    params: AtomicActionParams,
    target?: Target,
    urgent = false,
  ) => add(params.action, id, label, { kind: "act", params }, target, urgent);
  const move = (
    mode: Extract<Operation, { kind: "move" }>["mode"],
    id: string,
    label: string,
    target: Target,
    urgent = false,
  ) => add("movement", id, label, { kind: "move", mode, target }, target, urgent);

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
    path: travelHeading
      ? `Look ahead along the route toward ${travelHeading}`
      : "Face the route when moving, hold the same view while stopped",
    keep: `Hold this exact angle${facing ? " toward " + facing : ""} to study something stationary`,
  };
  if (view.players.length) add("social", "nod", "Give a brief friendly nod", { kind: "nod" });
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
    },
    {
      name: "gaze",
      instructions: `${orientation} Keep a comfortable view, turn with movement or focus on something relevant. Let the current activity and recent motion guide your choice.`,
      choices: gazeChoices,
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
        loose: "Give extra room and stay within sight",
      },
    });
  if (
    view.hazards.some((h) => h !== "in_water" && h !== "dark") ||
    view.hostiles.some((h) => !h.is_neutral)
  )
    topics.danger = `Check possible danger near ${coordinate(view.position.floored())}: ${[...view.hazards, ...view.hostiles.map((h) => h.name)].join(", ")}.`;
  if (view.worldLabels.length)
    topics.unknown =
      "An unfamiliar sign or interaction may need interpretation: " + view.worldLabels[0]!.text;
  if (item && available(item) < count)
    topics.supplies = `Need ${count} ${item}, have ${available(item)} available after reservations.`;
  if (
    !params.quiet &&
    (view.worldLabels.length ||
      view.players.length ||
      view.landmarks.length > 1 ||
      view.flowersNearby ||
      view.waterNearby)
  )
    topics.share = `Consider sharing a noteworthy discovery near ${coordinate(view.position.floored())}: ${view.biome}, ${view.skyMood}. Only when there is something new to share.`;
  if (!params.quiet || view.hazards.length)
    topics.consult = `Ask for help if unsure how to proceed near ${coordinate(view.position.floored())}. Report incomplete or conflicting evidence when it matters.`;
  if (params.quiet) {
    for (const key of ["share", "unknown", "consult"]) delete topics[key];
  }
  options.sort((a, b) => a.tags![0]!.localeCompare(b.tags![0]!));
  return {
    options,
    actions,
    axes,
    gaze,
    topics,
    world: view.world,
    connection: view.connection,
    chatRevision: view.chatRevision,
    issuedAt: view.nowMs,
  };

  function offerSurvivalAndWindow() {
    add("rest", "hold_position", "Stay here and observe. Leave others room.", { kind: "hold" });
    if (view.hazards.includes("in_lava"))
      add(
        "survival",
        "escape_lava",
        "Swim toward a dry ledge",
        { kind: "escape" },
        undefined,
        true,
      );
    if (view.isSubmerged || view.breathing.feetInWater || view.hazards.includes("in_water")) {
      if (view.isSubmerged !== false)
        add("survival", "surface", "Swim up for air", { kind: "surface" }, undefined, true);
      for (const { pos, ref, ground } of view.airSpaces.filter(
        (cell) => !["magma_block", "cactus", "campfire"].includes(cell.ground),
      ))
        move(
          "exit",
          "exit:" + coordinate(pos),
          `Swim out over ${ground} at ${coordinate(pos)}`,
          { ref, pos, block: "air" },
          true,
        );
    }
    if (view.mountedVehicle) act("dismount", "Dismount", { action: "dismount" });
    if (view.window) {
      act("window:close", "Close the current window", { action: "window", mode: "close" });
      for (const { slot, item, count } of view.window.slots)
        if (params.window_slot === slot)
          act("window:" + slot, `Click ${item} ×${count} in slot ${slot}`, {
            action: "window",
            mode: "click",
            slot,
          });
      topics.window = `Check the meaning of ${view.openWindowTitle} and any cost before confirming a choice.`;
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
        (!view.lastGiftTossAtMs || view.nowMs - view.lastGiftTossAtMs > 15_000) &&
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
    for (const threat of view.hostiles) {
      if (threat.is_neutral) continue;
      const target = { entity: threat.id, ref: threat.ref ?? null, pos: threat.pos };
      move(
        "away",
        "evade:" + threat.id,
        `Move away from ${threat.name} ${threat.relative_dir}`,
        target,
        true,
      );
      add(
        "defence",
        "defend:" + threat.id,
        `Defend against ${threat.name} ${threat.relative_dir} near ${threat.near_player ?? "you"}`,
        { kind: "defend", entity: threat.id, name: threat.name },
        target,
        true,
      );
    }
    for (const drop of view.drops) {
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
      gaze.set(name, { ref: null, pos: pos.offset(0, 1.62, 0) });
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
    if (destination)
      move(
        "travel",
        "visit:" + coordinate(point(destination)),
        "Go to " + coordinate(point(destination)),
        { pos: point(destination), ref: null },
      );
    for (const landmark of view.landmarks)
      move("travel", "visit:" + coordinate(landmark.pos), "Visit " + landmark.name, {
        ref: null,
        pos: landmark.pos,
      });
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
      if (entry.distance_m > 3 && (!dense || (atSite(pos) && site) || entry.kind === "entity"))
        move("approach", "approach:" + key, "Approach " + what, target);
      if (entry.distance_m < (dense ? 4 : 8) && Object.keys(gazeChoices).length < 180) {
        gaze.set("see:" + key, target);
        gazeChoices["see:" + key] = "Look at " + what;
      }
      if (!mutable(pos)) continue;
      const mode = entry.open === undefined ? undefined : entry.open ? "close" : "open";
      if (entry.category === "container") {
        act("inspect:" + key, "Inspect " + what, { action: "chest", mode: "inspect", pos }, target);
        const remembered = view.containers.find((c) => pos.equals(c.pos));
        for (const material of Object.keys(view.inventoryCounts)) {
          if (dense && !site && entry.distance_m > 4 && !remembered && material !== item) continue;
          if ((item && material !== item) || available(material) < count) continue;
          act(
            `store:${key}:${material}`,
            `Put ${count} ${material} in ${what}`,
            { action: "chest", mode: "store", pos, target: material, count },
            target,
          );
        }
        for (const [material, total] of Object.entries(remembered?.items ?? {})) {
          if ((item && material !== item) || total < count) continue;
          act(
            `take:${key}:${material}`,
            `Take ${count} ${material} from ${what} if still there`,
            { action: "chest", mode: "take", pos, target: material, count },
            target,
          );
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
          if (item && site)
            act(
              "collect_output:" + key,
              `Collect ${item} from ${key}`,
              { action: "smelt", mode: "collect", target: item, pos },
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
        act(
          `interact:${entry.target}:${key}`,
          `${mode ?? "Interact with"} ${what}`,
          { action: "interact", target: entry.target, ...location, mode },
          target,
        );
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
    if (params.build_revision !== undefined) return;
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
    for (const name of Object.keys(view.inventoryCounts)) {
      if (available(name) <= 0) continue;
      if (view.heldItem !== name)
        act("equip:" + name, "Hold " + name, { action: "equip", target: name });
      if (name === view.bestSafeFood && (view.food ?? 20) < 20)
        act(
          "eat:" + name,
          "Eat " + name,
          { action: "use", target: name },
          undefined,
          (view.food ?? 20) < 7,
        );
      else if (view.heldItem === name)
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
        if (
          !mutable(pos) ||
          building?.footprint?.has(coordinate(pos)) ||
          (!site && pos.distanceTo(view.position) > 1.9) ||
          view.players.some((p) => point(p.pos).distanceTo(pos) < 1.4)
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
    for (const recipe of view.craftableRecipes) {
      if (
        !recipe.craftable_now ||
        recipe.unresolved ||
        (recipe.needs_table && !view.nearbyCraftingTable)
      )
        continue;
      if (params.strict_count && recipe.item === item && recipe.result_count > count) continue;
      if (Object.entries(recipe.ingredients).some(([name, n]) => available(name) < n)) continue;
      act(
        "craft:" + recipe.item,
        `Craft ${recipe.result_count} ${recipe.item} using ${JSON.stringify(recipe.ingredients)}`,
        { action: "craft", target: recipe.item, count: 1, ingredients: recipe.ingredients },
      );
    }
  }

  function offerConstruction() {
    if (!building || params.build_revision === undefined) return;
    if (params.build_revision !== building.revision) {
      topics.plan = "Design revision changed. Review the new plan before working.";
      return;
    }
    if (building.conflicts || building.unknown)
      topics.plan =
        building.name +
        " has " +
        building.conflicts +
        " conflicts and " +
        building.unknown +
        " unknown cells.";
    for (const cell of building.cells) {
      const { pos, expected, actual } = cell;
      if (
        !actual ||
        !mutable(pos) ||
        view.players.some((p) => point(p.pos).distanceTo(pos) < 1.4) ||
        view.position.distanceTo(pos) < 1.25
      )
        continue;
      const target = { pos, ref: cell.ref, block: actual };
      if (
        cell.state === "clear" &&
        allowed?.has("mine") &&
        !/(chest|barrel|shulker_box|furnace|hopper|water|lava|bedrock|spawner|sign|_bed)$/.test(
          actual,
        )
      ) {
        act(
          "clear:" + coordinate(pos),
          "Clear " + actual + " for " + building.name + " @" + coordinate(pos),
          { action: "mine", mode: "clear", target: actual, pos, count: 1 },
          target,
        );
      } else if (
        cell.supported &&
        available(expected) > 0 &&
        cell.properties?.half !== "upper" &&
        cell.properties?.part !== "head"
      ) {
        act(
          "place:" + expected + ":" + coordinate(pos),
          "Build " + building.name + ": " + expected + " @" + coordinate(pos),
          { action: "place", target: expected, pos, properties: cell.properties },
          target,
        );
      }
    }
  }

  // Offer a run alongside its individual operations. Never infer a second
  // target that the player or the current observation did not permit.
  function offerRuns() {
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
      for (const axis of ["x", "z"] as const) {
        const key = [
          axis,
          choice.id.split(":")[0],
          a.target,
          JSON.stringify(a.properties),
          p.y,
          p[axis === "x" ? "z" : "x"],
        ].join("/");
        const row = rows.get(key) ?? [];
        row.push(choice);
        rows.set(key, row);
      }
    }
    for (const [key, row] of rows) {
      const axis = key[0] as "x" | "z";
      const index = (choice: ActionChoice) => choice.target!.pos[axis];
      row.sort((a, b) => index(a) - index(b));
      for (let start = 0; start < row.length; ) {
        let end = start + 1;
        while (end < row.length && index(row[end]!) === index(row[end - 1]!) + 1) end++;
        const run = row.slice(start, end);
        start = end;
        if (run.length < 2) continue;
        if (
          run.at(-1)!.target!.pos.distanceTo(view.position) <
          run[0]!.target!.pos.distanceTo(view.position)
        )
          run.reverse();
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
  }
}
