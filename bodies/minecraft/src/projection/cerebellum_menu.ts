/**
 * Projection (`projection/cerebellum_menu.ts`) — System-1 Cerebellum dynamic affordance
 * candidate menu builder (<= 40 orthogonal discrete options).
 *
 * Responsibility: Project a salience-enriched connected world view into a crisp, orthogonal,
 * priority-ordered candidate option list for System-1 Cerebellum (Jev).
 * Non-responsibility: Does NOT apply Cerebellum failure tabu suppression (that policy concern
 * belongs in `policy/cerebellum/option_history.ts` via `filterTabuOptions`) and does NOT execute
 * any option (`policy/cerebellum/executor.ts`).
 */

import type { DiscreteOption } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";

import { isBedBlock, isFurnaceBlock, isLogBlock } from "../knowledge/blocks.js";
import { getPickaxeTier, type NearbyInteractable } from "../observation/read/sensors.js";
import type { BlueprintProgress, ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import {
  type NearbyPlayerInfo,
  pickDynamicShareableItems,
  selectExploreDirections,
} from "./salience.js";

export const MAX_CEREBELLUM_OPTIONS = 40;

export interface ProjectedWorldView
  extends Omit<ConnectedWorldSnapshot, "players" | "interactables"> {
  players: NearbyPlayerInfo[];
  interactables: NearbyInteractable[];
  recentKeywords: string[];
  harvestableResources: Array<{ name: string; distance_m: number; pos: Vec3 }>;
  headings: Record<string, string>;
  craftableNow: Array<{ item: string; needsTable: boolean; haveCount: number }>;
  smeltableNow: Array<{ input: string; output: string; haveInput: number }>;
  blueprintProgress: BlueprintProgress | null;
  skyMood: string;
  vantage: string;
  lastGiftTossAtMs?: number;
}

/**
 * Projects a live `ProjectedWorldView` into <= 40 crisp, orthogonal System-1 candidate affordances
 * (unfiltered by policy tabu history).
 */
export function buildDynamicOptions(view: ProjectedWorldView): DiscreteOption[] {
  const options: DiscreteOption[] = [];
  const seenOptionIds = new Set<string>();

  const pushCandidate = (option: DiscreteOption) => {
    if (options.length >= MAX_CEREBELLUM_OPTIONS) return;
    if (seenOptionIds.has(option.id)) return;
    seenOptionIds.add(option.id);
    options.push(option);
  };

  // 1. Acute Survival & Combat (highest priority, never truncated)
  if (view.hazards.includes("in_lava")) {
    pushCandidate({
      id: "escape_lava",
      label: "Swim toward nearby dry ground without digging or opening doors",
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis: true,
    });
  }
  const activeHostiles = view.hostiles.filter(
    (hostile) => !hostile.is_neutral || hostile.distance <= 5.0,
  );
  if (activeHostiles.length > 0) {
    const closestHostile = activeHostiles[0]!;
    const hasCloseCreeper = activeHostiles.some(
      (hostile) => hostile.name === "creeper" && hostile.distance < 8,
    );
    pushCandidate({
      id: "flee_danger",
      label: `Sprint away from ${activeHostiles.length} hostile(s) (closest: ${closestHostile.display_name ?? closestHostile.name} ${closestHostile.distance.toFixed(1)}m ${closestHostile.relative_dir})`,
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis:
        hasCloseCreeper ||
        (view.health !== null && view.health <= 10) ||
        closestHostile.distance <= 5,
    });

    const rangedCreeper = view.hasRangedBow
      ? activeHostiles.find((hostile) => hostile.name === "creeper" && hostile.distance >= 4.0)
      : undefined;
    if (rangedCreeper && view.health !== null && view.health >= 7) {
      pushCandidate({
        id: "attack:creeper",
        label: `Shoot nearest creeper (${rangedCreeper.distance.toFixed(1)}m ${rangedCreeper.relative_dir}) with bow and arrows`,
        tags: ["combat", "ranged"],
        interruptible: true,
        preempt_hysteresis: rangedCreeper.distance <= 12,
      });
    }

    const meleeTarget = activeHostiles.find((hostile) => hostile.name !== "creeper");
    if (meleeTarget && view.health !== null && view.health >= 7) {
      pushCandidate({
        id: `attack:${meleeTarget.name}`,
        label: `Fight nearest ${meleeTarget.display_name ?? meleeTarget.name} (${meleeTarget.distance.toFixed(1)}m ${meleeTarget.relative_dir}) with best weapon & shield`,
        tags: ["combat"],
        interruptible: true,
        preempt_hysteresis: meleeTarget.distance <= 4.5,
      });
    }
  }

  if (view.isSleeping && activeHostiles.length === 0) {
    pushCandidate({
      id: "hold_position",
      label: "Stay peacefully asleep in bed until morning or woken by a new order",
      tags: ["rest", "idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (view.mountedVehicle) {
    pushCandidate({
      id: "dismount",
      label: `Dismount from ${view.mountedVehicle}`,
      tags: ["movement", "vehicle"],
      interruptible: true,
      preempt_hysteresis: activeHostiles.length > 0,
    });
  }

  if (
    view.bestSafeFood &&
    ((view.food !== null && view.food < 18) || (view.health !== null && view.health < 16))
  ) {
    pushCandidate({
      id: `eat:${view.bestSafeFood}`,
      label: `Eat ${view.bestSafeFood} (hp=${view.health}/20, food=${view.food}/20)`,
      tags: ["survival", "heal"],
      interruptible: false,
      preempt_hysteresis:
        (view.health !== null && view.health <= 12) || (view.food !== null && view.food <= 8),
    });
  }

  if (view.betterGearAvailable) {
    pushCandidate({
      id: "equip_best_gear",
      label: "Equip better armor, off-hand shield, and best weapon from inventory",
      tags: ["combat", "gear"],
      interruptible: true,
      preempt_hysteresis: activeHostiles.length > 0,
    });
  }

  // 2. Social & Co-op Player Options (Follow, Protect, Shared Gaze, Dynamic Give)
  for (const player of view.players.slice(0, 2)) {
    if (player.nearby_threats.length > 0) {
      pushCandidate({
        id: `protect:${player.username}`,
        label: `Protect ${player.username} (${player.distance_m}m ${player.relative_dir}) from ${player.nearby_threats.join(", ")}`,
        tags: ["coop", "combat"],
        interruptible: true,
        preempt_hysteresis: true,
      });
    }
    pushCandidate({
      id: `follow:${player.username}`,
      label: `Follow ${player.username} smoothly at ~3m (currently ${player.distance_m}m ${player.relative_dir}, holding ${player.held_item ?? "nothing"})`,
      tags: ["coop", "movement"],
      interruptible: true,
      preempt_hysteresis: false,
    });
    if (player.distance_m <= 16) {
      pushCandidate({
        id: `look_with:${player.username}`,
        label: `Stand beside ${player.username} (${player.distance_m}m) and look the same way they are gazing (${player.looking_at})`,
        tags: ["coop", "social"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
    if (player.distance_m <= 24) {
      for (const shareable of pickDynamicShareableItems(
        view.inventoryCounts,
        view.recentKeywords,
        3,
      )) {
        pushCandidate({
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
  const respawnLandmark = view.landmarks.find((landmark) => landmark.name === "respawn");
  let interactOptionCount = 0;
  for (const interactable of view.interactables) {
    if (interactOptionCount >= 6) break;
    if (
      interactable.category === "bed" &&
      !view.isNightOrDusk &&
      view.weather !== "thunder" &&
      respawnLandmark &&
      respawnLandmark.pos.distanceTo(view.position) <= 12
    ) {
      continue;
    }
    if (interactable.target === "crafting_table" || isFurnaceBlock(interactable.target)) {
      continue;
    }

    let label = `Interact with nearby ${interactable.target} (${interactable.distance_m}m away)`;
    if (interactable.category === "bed") {
      label =
        view.isNightOrDusk || view.weather === "thunder"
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

    pushCandidate({
      id: `interact:${interactable.target}`,
      label,
      tags: ["interact", interactable.category],
      interruptible: true,
      preempt_hysteresis: false,
    });
    interactOptionCount += 1;
  }

  // 4. Unified Placement (`place:<item>`)
  if (view.lightLevel !== null && view.lightLevel <= 7 && view.torchesCount > 0) {
    pushCandidate({
      id: "place:torch",
      label: `Place a torch nearby (light=${view.lightLevel}, have ${view.torchesCount}) to illuminate area`,
      tags: ["place", "lighting"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  const carriedBed = Object.keys(view.inventoryCounts).find(
    (itemName) => isBedBlock(itemName) && (view.inventoryCounts[itemName] ?? 0) > 0,
  );
  if (carriedBed && (view.nearbyBedDistance === null || view.nearbyBedDistance > 14)) {
    pushCandidate({
      id: `place:${carriedBed}`,
      label: `Place 2-block ${carriedBed} on clear flat ground nearby`,
      tags: ["place", "rest"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  for (const [stationName, nearbyDistance] of [
    ["crafting_table", view.nearbyTableDistance],
    ["furnace", view.nearbyFurnaceDistance],
    ["chest", view.nearbyContainerDistance],
  ] as const) {
    if (
      (view.inventoryCounts[stationName] ?? 0) > 0 &&
      (nearbyDistance === null || nearbyDistance > 14)
    ) {
      pushCandidate({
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
    view.drops.length > 0 &&
    (!view.lastGiftTossAtMs || view.nowMs - view.lastGiftTossAtMs > 6_000)
  ) {
    const dropPreview = view.drops
      .slice(0, 3)
      .map((drop) => `${drop.item_name ?? "item"}@${drop.distance_m}m`)
      .join(", ");
    pushCandidate({
      id: "gather_drops",
      label: `Pick up ${view.drops.length} dropped item(s) nearby (${dropPreview})`,
      tags: ["gather", "loot"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (view.blueprintProgress && view.blueprintProgress.readyToBuildNow) {
    const progress = view.blueprintProgress;
    pushCandidate({
      id: `build_next:${progress.name}`,
      label: `Place next 4 blocks of '${progress.name}' (${progress.placed}/${progress.total}, ${progress.pctDone}% done)`,
      tags: ["build"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (view.matureCropsCount > 0) {
    pushCandidate({
      id: "farm_crops",
      label: `Harvest ${view.matureCropsCount} mature crop(s) nearby and immediately replant seeds`,
      tags: ["gather", "farming"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const resource of view.harvestableResources.slice(0, 5)) {
    pushCandidate({
      id: `mine:${resource.name}`,
      label: `Harvest nearby ${resource.name} (${resource.distance_m}m away) with best tool`,
      tags: ["gather", isLogBlock(resource.name) ? "wood" : "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  const hasVisibleStone = view.harvestableResources.some(
    (resource) =>
      resource.name === "stone" || resource.name === "deepslate" || resource.name.endsWith("_ore"),
  );
  if (
    !hasVisibleStone &&
    getPickaxeTier(view.inventoryCounts) >= 1 &&
    view.depthBand === "surface"
  ) {
    pushCandidate({
      id: "dig_to_stone",
      label: "Safely dig a stepped shaft down to exposed stone/ores (checks lava/gravel safety)",
      tags: ["gather", "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (view.animals.length > 0 && ((view.food !== null && view.food < 16) || !view.bestSafeFood)) {
    const closestAnimal = view.animals[0]!;
    pushCandidate({
      id: `hunt:${closestAnimal.name}`,
      label: `Hunt nearby ${closestAnimal.name} (${closestAnimal.distance_m}m away) for food/wool`,
      tags: ["gather", "food"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const craftable of view.craftableNow.slice(0, 4)) {
    pushCandidate({
      id: `craft:${craftable.item}`,
      label: `Craft ${craftable.item} NOW (have ${craftable.haveCount}${craftable.needsTable ? ", uses crafting_table" : ""})`,
      tags: ["craft"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const smeltable of view.smeltableNow.slice(0, 2)) {
    pushCandidate({
      id: `smelt:${smeltable.input}`,
      label: `Smelt ${smeltable.input} into ${smeltable.output} in furnace (have ${smeltable.haveInput})`,
      tags: ["smelt"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // Dynamic container deposit/withdraw (zero hardcoded item whitelist).
  if (view.nearbyContainerDistance !== null && view.freeSlots <= 8) {
    const largestSurplus = Object.entries(view.inventoryCounts)
      .filter(
        ([itemName, count]) => count > 16 && itemName !== "torch" && itemName !== view.bestSafeFood,
      )
      .sort((a, b) => b[1] - a[1])[0];
    if (largestSurplus) {
      pushCandidate({
        id: `store:${largestSurplus[0]}`,
        label: `Store ${largestSurplus[0]} (${largestSurplus[1]}) into nearby container (${Math.round(view.nearbyContainerDistance)}m away, ${view.freeSlots} free slots)`,
        tags: ["storage"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  const nearbyContainers = view.containers.filter(
    (container) => container.pos.distanceTo(view.position) <= 24,
  );
  if (nearbyContainers.length > 0) {
    const withdrawCandidates: Array<{
      item: string;
      count: number;
      distance: number;
      score: number;
    }> = [];
    for (const container of nearbyContainers) {
      const distance = Math.round(container.pos.distanceTo(view.position));
      for (const [itemName, count] of Object.entries(container.items)) {
        if (count <= 0) continue;
        const ownedCount = view.inventoryCounts[itemName] ?? 0;
        let score = ownedCount === 0 ? 40 : ownedCount < 4 ? 20 : 0;
        for (const keyword of view.recentKeywords) {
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
      pushCandidate({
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
    view.players.map((player) => `player_${player.username.toLowerCase()}`),
  );
  for (const landmark of view.landmarks) {
    if (visiblePlayerLandmarks.has(landmark.name)) continue;
    const distance = Math.round(landmark.pos.distanceTo(view.position));
    if (distance <= 4) continue;
    pushCandidate({
      id: `travel_to:${landmark.name}`,
      label: `Travel safely to landmark '${landmark.name}' (${landmark.kind}, ${distance}m away${landmark.note ? `: ${landmark.note}` : ""})`,
      tags: ["movement", "travel"],
      interruptible: true,
      preempt_hysteresis:
        landmark.kind === "shelter" && view.isNightOrDusk && activeHostiles.length > 0,
    });
    if (options.length >= MAX_CEREBELLUM_OPTIONS - 5) break;
  }

  // 7. Spatially Spread Compass Scouting & Hold
  const exploreDirections = selectExploreDirections(view.headings, 4);
  for (const [direction, description] of exploreDirections) {
    pushCandidate({
      id: `explore:${direction}`,
      label: `Scout ${direction} (~14m): ${description}`,
      tags: ["explore"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (!options.some((option) => option.id === "hold_position")) {
    pushCandidate({
      id: "hold_position",
      label: "Hold current position safely and stay alert",
      tags: ["idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  return options;
}
