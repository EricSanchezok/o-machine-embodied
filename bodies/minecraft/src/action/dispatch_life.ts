/**
 * Action Domain Sub-Router (`action/dispatch_life.ts`) — Dispatches living-base (`farm`),
 * villager trading (`trade`), and non-crafting workstation (`station`) atomic actions.
 */

import type { Bot } from "mineflayer";

import type { AtomicActionParams } from "../shared/actions.js";
import {
  bonemealTargets,
  cookOnCampfire,
  harvestBeehiveSafely,
  useComposter,
} from "./skills/life/farm_utilities.js";
import {
  harvestFarmArea,
  plantFarmArea,
  tillFarmland,
} from "./skills/life/farming.js";
import { fishAtWater } from "./skills/life/fishing.js";
import {
  breedAnimals,
  lureAnimalsToPos,
  tameAnimal,
  tendLivestock,
  togglePetSit,
} from "./skills/life/husbandry.js";
import type { AtomicActionContext, AtomicActionOutcome } from "./space_types.js";

export async function dispatchLifeAndStationAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, unreachable, markProgress, onSubmitted } = context;

  if (params.action === "farm") {
    const mode = (params.mode ?? "harvest").toLowerCase();
    switch (mode) {
      case "harvest":
        return harvestFarmArea(bot, {
          target: params.target,
          pos: params.pos,
          count: params.count,
          replant: params.replant,
          store,
          unreachable,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "plant":
        return plantFarmArea(bot, {
          target: params.target,
          pos: params.pos,
          count: params.count,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "till":
      case "till_dry":
        return tillFarmland(bot, {
          pos: params.pos,
          count: params.count,
          requireHydrated: mode !== "till_dry",
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "bonemeal":
        return bonemealTargets(bot, {
          target: params.target,
          pos: params.pos,
          count: params.count,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "compost":
        return useComposter(bot, {
          target: params.target,
          pos: params.pos,
          count: params.count,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "beehive":
        return harvestBeehiveSafely(bot, {
          target: params.target,
          pos: params.pos,
          autoCampfire: params.properties?.auto_campfire !== false,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "campfire":
        return cookOnCampfire(bot, {
          target: params.target,
          pos: params.pos,
          count: params.count,
          wait: params.properties?.wait === true,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "breed":
        return breedAnimals(bot, {
          target: params.target,
          count: params.count,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "tame":
        return tameAnimal(bot, {
          target: params.target,
          entityId: params.entity_id,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "pet_sit":
      case "pet_stand":
      case "pet_toggle":
        return togglePetSit(bot, {
          target: params.target,
          entityId: params.entity_id,
          desiredSitting: mode === "pet_sit" ? true : mode === "pet_stand" ? false : undefined,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "tend":
        return tendLivestock(bot, {
          target: params.target,
          count: params.count,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "lure":
        return lureAnimalsToPos(bot, {
          target: params.target,
          pos: params.pos,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "fish":
        return fishAtWater(bot, {
          pos: params.pos,
          count: params.count,
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      default:
        return {
          ok: false,
          summary: `Unsupported farm mode '${mode}'. Use harvest, plant, till, till_dry, bonemeal, compost, beehive, campfire, breed, tame, tend, lure, pet_sit, pet_stand, or fish.`,
        };
    }
  }

  return null;
}
