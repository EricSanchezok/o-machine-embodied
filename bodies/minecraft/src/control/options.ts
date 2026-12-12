/**
 * Layer 3 (`control/options.ts`) — System-1 Cerebellum dynamic affordance projector (<= 40
 * orthogonal options) and `buildPerceptionFrame` coordinator.
 *
 * Projects a pure L1 `ConnectedWorldSnapshot` into the compact, low-entropy discrete option menu
 * evaluated by TypeSafe Jev at up to 5 Hz, keeping System-1 decisive while System-2 Brain uses
 * `query` + `act` for high-cardinality symbolic precision.
 *
 * Imports ONLY Layer 0 (`protocol/auth.ts`), Layer 1 (`perception/*`), and Layer 2 (`motor/blueprint.ts`
 * type). Never imports `runtime/` or peer L3 modules.
 */

import type { ActiveExecution, BodyPerceptionFrame, DiscreteOption } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { isBedBlock, isFurnaceBlock, isLogBlock } from "../knowledge/blocks.js";
import type { BlueprintManager } from "../motor/blueprint.js";
import { getPickaxeTier, hasUnequippedBetterGear } from "../observation/read/sensors.js";
import type { ObservedEvent } from "../observation/record/event_log.js";
import type { DynamicRecipeRegistry } from "../observation/record/server_recipes.js";
import type { WorldMemory } from "../perception/memory.js";
import {
  pickDynamicShareableItems,
  selectExploreDirections,
} from "../perception/sensors.js";
import {
  formatWorldSnapshotToFrame,
  type ProjectedWorldSnapshot,
  senseProjectedSnapshot,
} from "../perception/snapshot.js";
import type { SecretRedactor } from "../shared/redaction.js";

const MAX_CEREBELLUM_OPTIONS = 40;

export interface PerceptionContext {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  memory: WorldMemory;
  blueprints: BlueprintManager;
  serverRecipes?: DynamicRecipeRegistry;
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  recentCues: readonly ObservedEvent[];
  lastActionBar?: { text: string; timestampMs: number } | null;
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

/**
 * Senses the live world via Layer 1 (`senseWorldSnapshot`), projects dynamic orthogonal options
 * for System-1 Cerebellum (`buildDynamicOptions`), and formats the `om-body/0-alpha` frame.
 */
export function buildPerceptionFrame(context: PerceptionContext): BodyPerceptionFrame {
  const blueprintProgress =
    context.bot && context.bot.entity ? context.blueprints.evaluateProgress(context.bot) : null;

  const snapshot = senseProjectedSnapshot({
    sequence: context.sequence,
    bot: context.bot,
    serverLabel: context.serverLabel,
    memory: context.memory,
    blueprintProgress,
    serverRecipes: context.serverRecipes,
    activeExecution: context.activeExecution,
    currentDirectiveRevision: context.currentDirectiveRevision,
    recentCues: context.recentCues,
    lastActionBar: context.lastActionBar,
    lastGiftTossAtMs: context.lastGiftTossAtMs,
    redactor: context.redactor,
  });

  const options = snapshot.connected ? buildDynamicOptions(snapshot) : [];
  return formatWorldSnapshotToFrame(snapshot, options);
}

/**
 * Projects a live `ConnectedWorldSnapshot` into <= 40 crisp, orthogonal System-1 affordances.
 */
export function buildDynamicOptions(snapshot: ProjectedWorldSnapshot): DiscreteOption[] {
  const options: DiscreteOption[] = [];
  const seenOptionIds = new Set<string>();

  const pushIfAllowed = (option: DiscreteOption) => {
    if (options.length >= MAX_CEREBELLUM_OPTIONS) return;
    if (seenOptionIds.has(option.id)) return;
    if (!snapshot.memory.isTabu(option.id, snapshot.nowMs)) {
      seenOptionIds.add(option.id);
      options.push(option);
    }
  };

  // 1. Acute Survival & Combat (highest priority, never truncated)
  const activeHostiles = snapshot.hostiles.filter(
    (hostile) => !hostile.is_neutral || hostile.distance <= 5.0,
  );
  if (activeHostiles.length > 0) {
    const closestHostile = activeHostiles[0]!;
    const hasCloseCreeper = activeHostiles.some(
      (hostile) => hostile.name === "creeper" && hostile.distance < 8,
    );
    pushIfAllowed({
      id: "flee_danger",
      label: `Sprint away from ${activeHostiles.length} hostile(s) (closest: ${closestHostile.display_name ?? closestHostile.name} ${closestHostile.distance.toFixed(1)}m ${closestHostile.relative_dir})`,
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis:
        hasCloseCreeper || snapshot.health <= 10 || closestHostile.distance <= 5,
    });

    const rangedCreeper = snapshot.hasRangedBow
      ? activeHostiles.find((hostile) => hostile.name === "creeper" && hostile.distance >= 4.0)
      : undefined;
    if (rangedCreeper && snapshot.health >= 7) {
      pushIfAllowed({
        id: "attack:creeper",
        label: `Shoot nearest creeper (${rangedCreeper.distance.toFixed(1)}m ${rangedCreeper.relative_dir}) with bow and arrows`,
        tags: ["combat", "ranged"],
        interruptible: true,
        preempt_hysteresis: rangedCreeper.distance <= 12,
      });
    }

    const meleeTarget = activeHostiles.find((hostile) => hostile.name !== "creeper");
    if (meleeTarget && snapshot.health >= 7) {
      pushIfAllowed({
        id: `attack:${meleeTarget.name}`,
        label: `Fight nearest ${meleeTarget.display_name ?? meleeTarget.name} (${meleeTarget.distance.toFixed(1)}m ${meleeTarget.relative_dir}) with best weapon & shield`,
        tags: ["combat"],
        interruptible: true,
        preempt_hysteresis: meleeTarget.distance <= 4.5,
      });
    }
  }

  if (snapshot.bot.isSleeping && activeHostiles.length === 0) {
    pushIfAllowed({
      id: "hold_position",
      label: "Stay peacefully asleep in bed until morning or woken by a new order",
      tags: ["rest", "idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (snapshot.mountedVehicle) {
    pushIfAllowed({
      id: "dismount",
      label: `Dismount from ${snapshot.mountedVehicle}`,
      tags: ["movement", "vehicle"],
      interruptible: true,
      preempt_hysteresis: activeHostiles.length > 0,
    });
  }

  if (snapshot.bestSafeFood && (snapshot.food < 18 || snapshot.health < 16)) {
    pushIfAllowed({
      id: `eat:${snapshot.bestSafeFood}`,
      label: `Eat ${snapshot.bestSafeFood} (hp=${snapshot.health}/20, food=${snapshot.food}/20)`,
      tags: ["survival", "heal"],
      interruptible: false,
      preempt_hysteresis: snapshot.health <= 12 || snapshot.food <= 8,
    });
  }

  if (hasUnequippedBetterGear(snapshot.bot)) {
    pushIfAllowed({
      id: "equip_best_gear",
      label: "Equip better armor, off-hand shield, and best weapon from inventory",
      tags: ["combat", "gear"],
      interruptible: true,
      preempt_hysteresis: activeHostiles.length > 0,
    });
  }

  // 2. Social & Co-op Player Options (Follow, Protect, Shared Gaze, Dynamic Give)
  for (const player of snapshot.players.slice(0, 2)) {
    if (player.under_attack_by.length > 0) {
      pushIfAllowed({
        id: `protect:${player.username}`,
        label: `Protect ${player.username} (${player.distance_m}m ${player.relative_dir}) from ${player.under_attack_by.join(", ")}`,
        tags: ["coop", "combat"],
        interruptible: true,
        preempt_hysteresis: true,
      });
    }
    pushIfAllowed({
      id: `follow:${player.username}`,
      label: `Follow ${player.username} smoothly at ~3m (currently ${player.distance_m}m ${player.relative_dir}, holding ${player.held_item ?? "nothing"})`,
      tags: ["coop", "movement"],
      interruptible: true,
      preempt_hysteresis: false,
    });
    if (player.distance_m <= 16) {
      pushIfAllowed({
        id: `look_with:${player.username}`,
        label: `Stand beside ${player.username} (${player.distance_m}m) and look the same way they are gazing (${player.looking_at})`,
        tags: ["coop", "social"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
    if (player.distance_m <= 24) {
      for (const shareable of pickDynamicShareableItems(
        snapshot.inventoryCounts,
        snapshot.recentKeywords,
        3,
      )) {
        pushIfAllowed({
          id: `give:${player.username}:${shareable.name}`,
          label: `Walk to ${player.username} (${player.distance_m}m) and toss ${shareable.name} (have ${shareable.count})`,
          tags: ["coop", "item"],
          interruptible: true,
          preempt_hysteresis: false,
        });
      }
    }
  }

  // 3. Dynamic World Interactions (`interact:<target>`)
  const respawnLandmark = snapshot.memory.getLandmark("respawn");
  let interactOptionCount = 0;
  for (const interactable of snapshot.interactables) {
    if (interactOptionCount >= 6) break;
    if (
      interactable.category === "bed" &&
      !snapshot.isNightOrDusk &&
      snapshot.weather !== "thunder" &&
      respawnLandmark &&
      respawnLandmark.pos.distanceTo(snapshot.position) <= 12
    ) {
      continue;
    }
    if (interactable.target === "crafting_table" || isFurnaceBlock(interactable.target)) {
      continue;
    }

    let label = `Interact with nearby ${interactable.target} (${interactable.distance_m}m away)`;
    if (interactable.category === "bed") {
      label =
        snapshot.isNightOrDusk || snapshot.weather === "thunder"
          ? `Sleep in nearby ${interactable.target} (${interactable.distance_m}m away) to pass night and set spawn`
          : `Touch nearby ${interactable.target} (${interactable.distance_m}m away) to set daytime respawn point`;
    } else if (interactable.category === "container") {
      label =
        interactable.known_items_count !== undefined
          ? `Open nearby ${interactable.target} (${interactable.distance_m}m away, last saw ${interactable.known_items_count} item(s)) to inspect contents`
          : `Open nearby ${interactable.target} (${interactable.distance_m}m away) to inspect what is inside`;
    } else if (interactable.category === "door") {
      label = `${interactable.open ? "Close" : "Open"} nearby ${interactable.target} (${interactable.distance_m}m away, currently ${interactable.open ? "open" : "closed"})`;
    } else if (interactable.category === "vehicle") {
      label = `Mount nearby ${interactable.target} (${interactable.distance_m}m away)`;
    } else if (interactable.category === "npc") {
      label = `Interact with ${interactable.display_name ?? interactable.target} (${interactable.distance_m}m away)`;
    } else if (interactable.category === "animal") {
      label = `Feed / interact with nearby ${interactable.target} (${interactable.distance_m}m away)`;
    }

    pushIfAllowed({
      id: `interact:${interactable.target}`,
      label,
      tags: ["interact", interactable.category],
      interruptible: true,
      preempt_hysteresis: false,
    });
    interactOptionCount += 1;
  }

  // 4. Unified Placement (`place:<item>`)
  if (snapshot.lightLevel <= 7 && snapshot.torchesCount > 0) {
    pushIfAllowed({
      id: "place:torch",
      label: `Place a torch nearby (light=${snapshot.lightLevel}, have ${snapshot.torchesCount}) to illuminate area`,
      tags: ["place", "lighting"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  const carriedBed = Object.keys(snapshot.inventoryCounts).find(
    (itemName) => isBedBlock(itemName) && (snapshot.inventoryCounts[itemName] ?? 0) > 0,
  );
  if (carriedBed && (snapshot.nearbyBedDistance === null || snapshot.nearbyBedDistance > 14)) {
    pushIfAllowed({
      id: `place:${carriedBed}`,
      label: `Place 2-block ${carriedBed} on clear flat ground nearby`,
      tags: ["place", "rest"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  for (const [stationName, nearbyDistance] of [
    ["crafting_table", snapshot.nearbyTableDistance],
    ["furnace", snapshot.nearbyFurnaceDistance],
    ["chest", snapshot.nearbyContainerDistance],
  ] as const) {
    if (
      (snapshot.inventoryCounts[stationName] ?? 0) > 0 &&
      (nearbyDistance === null || nearbyDistance > 14)
    ) {
      pushIfAllowed({
        id: `place:${stationName}`,
        label: `Place carried ${stationName} on clear flat ground nearby`,
        tags: ["place", "station"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  // 5. Loot, Blueprint, Crops, Mining, Hunting, Crafting, Smelting, Container Logistics
  if (
    snapshot.drops.length > 0 &&
    (!snapshot.lastGiftTossAtMs || snapshot.nowMs - snapshot.lastGiftTossAtMs > 6_000)
  ) {
    const dropPreview = snapshot.drops
      .slice(0, 3)
      .map((drop) => `${drop.item_name ?? "item"}@${drop.distance_m}m`)
      .join(", ");
    pushIfAllowed({
      id: "gather_drops",
      label: `Pick up ${snapshot.drops.length} dropped item(s) nearby (${dropPreview})`,
      tags: ["gather", "loot"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (snapshot.blueprintProgress && snapshot.blueprintProgress.readyToBuildNow) {
    const progress = snapshot.blueprintProgress;
    pushIfAllowed({
      id: `build_next:${progress.name}`,
      label: `Place next 4 blocks of '${progress.name}' (${progress.placed}/${progress.total}, ${progress.pctDone}% done)`,
      tags: ["build"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (snapshot.matureCropsCount > 0) {
    pushIfAllowed({
      id: "farm_crops",
      label: `Harvest ${snapshot.matureCropsCount} mature crop(s) nearby and immediately replant seeds`,
      tags: ["gather", "farming"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const resource of snapshot.harvestableResources.slice(0, 5)) {
    pushIfAllowed({
      id: `mine:${resource.name}`,
      label: `Harvest nearby ${resource.name} (${resource.distance_m}m away) with best tool`,
      tags: ["gather", isLogBlock(resource.name) ? "wood" : "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  const hasVisibleStone = snapshot.harvestableResources.some(
    (resource) =>
      resource.name === "stone" ||
      resource.name === "deepslate" ||
      resource.name.endsWith("_ore"),
  );
  if (
    !hasVisibleStone &&
    getPickaxeTier(snapshot.inventoryCounts) >= 1 &&
    snapshot.depthBand === "surface"
  ) {
    pushIfAllowed({
      id: "dig_to_stone",
      label: "Safely dig a stepped shaft down to exposed stone/ores (checks lava/gravel safety)",
      tags: ["gather", "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (snapshot.animals.length > 0 && (snapshot.food < 16 || !snapshot.bestSafeFood)) {
    const closestAnimal = snapshot.animals[0]!;
    pushIfAllowed({
      id: `hunt:${closestAnimal.name}`,
      label: `Hunt nearby ${closestAnimal.name} (${closestAnimal.distance_m}m away) for food/wool`,
      tags: ["gather", "food"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const craftable of snapshot.craftableNow.slice(0, 4)) {
    pushIfAllowed({
      id: `craft:${craftable.item}`,
      label: `Craft ${craftable.item} NOW (have ${craftable.haveCount}${craftable.needsTable ? ", uses crafting_table" : ""})`,
      tags: ["craft"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const smeltable of snapshot.smeltableNow.slice(0, 2)) {
    pushIfAllowed({
      id: `smelt:${smeltable.input}`,
      label: `Smelt ${smeltable.input} into ${smeltable.output} in furnace (have ${smeltable.haveInput})`,
      tags: ["smelt"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // Dynamic container deposit/withdraw (zero hardcoded item whitelist).
  if (snapshot.nearbyContainerDistance !== null && snapshot.freeSlots <= 8) {
    const largestSurplus = Object.entries(snapshot.inventoryCounts)
      .filter(
        ([itemName, count]) =>
          count > 16 && itemName !== "torch" && itemName !== snapshot.bestSafeFood,
      )
      .sort((a, b) => b[1] - a[1])[0];
    if (largestSurplus) {
      pushIfAllowed({
        id: `store:${largestSurplus[0]}`,
        label: `Store ${largestSurplus[0]} (${largestSurplus[1]}) into nearby container (${Math.round(snapshot.nearbyContainerDistance)}m away, ${snapshot.freeSlots} free slots)`,
        tags: ["storage"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  const nearbyContainers = snapshot.memory
    .listKnownContainers(snapshot.nowMs)
    .filter((container) => container.pos.distanceTo(snapshot.position) <= 24);
  if (nearbyContainers.length > 0) {
    const withdrawCandidates: Array<{
      item: string;
      count: number;
      distance: number;
      score: number;
    }> = [];
    for (const container of nearbyContainers) {
      const distance = Math.round(container.pos.distanceTo(snapshot.position));
      for (const [itemName, count] of Object.entries(container.items)) {
        if (count <= 0) continue;
        const ownedCount = snapshot.inventoryCounts[itemName] ?? 0;
        let score = ownedCount === 0 ? 40 : ownedCount < 4 ? 20 : 0;
        for (const keyword of snapshot.recentKeywords) {
          if (keyword.length >= 3 && itemName.includes(keyword)) score += 100;
        }
        if (score > 0) withdrawCandidates.push({ item: itemName, count, distance, score });
      }
    }
    withdrawCandidates.sort((a, b) => b.score - a.score || a.distance - b.distance);
    const seenWithdrawItems = new Set<string>();
    for (const candidate of withdrawCandidates) {
      if (seenWithdrawItems.size >= 2) break;
      if (seenWithdrawItems.has(candidate.item)) continue;
      seenWithdrawItems.add(candidate.item);
      pushIfAllowed({
        id: `take:${candidate.item}`,
        label: `Withdraw ${candidate.item} from remembered container (${candidate.distance}m away, chest had ${candidate.count})`,
        tags: ["storage", "supply"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  // 6. Named Landmarks Travel
  const visiblePlayerLandmarks = new Set(
    snapshot.players.map((player) => `player_${player.username.toLowerCase()}`),
  );
  for (const landmark of snapshot.memory.listLandmarks()) {
    if (visiblePlayerLandmarks.has(landmark.name)) continue;
    const distance = Math.round(landmark.pos.distanceTo(snapshot.position));
    if (distance <= 4) continue;
    pushIfAllowed({
      id: `travel_to:${landmark.name}`,
      label: `Travel safely to landmark '${landmark.name}' (${landmark.kind}, ${distance}m away${landmark.note ? `: ${landmark.note}` : ""})`,
      tags: ["movement", "travel"],
      interruptible: true,
      preempt_hysteresis:
        landmark.kind === "shelter" && snapshot.isNightOrDusk && activeHostiles.length > 0,
    });
    if (options.length >= MAX_CEREBELLUM_OPTIONS - 5) break;
  }

  // 7. Spatially Spread Compass Scouting & Hold
  const exploreDirections = selectExploreDirections(snapshot.headings, 4);
  for (const [direction, description] of exploreDirections) {
    pushIfAllowed({
      id: `explore:${direction}`,
      label: `Scout ${direction} (~14m): ${description}`,
      tags: ["explore"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (!options.some((option) => option.id === "hold_position")) {
    pushIfAllowed({
      id: "hold_position",
      label: "Hold current position safely and stay alert",
      tags: ["idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  return options;
}
