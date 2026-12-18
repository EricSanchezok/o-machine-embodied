/**
 * Action Domain Sub-Router (`action/dispatch_life.ts`) — Dispatches living-base (`farm`),
 * villager trading (`trade`), and non-crafting workstation (`station`) atomic actions.
 */

import type { Bot } from "mineflayer";

import type { PotionContainerKind } from "../knowledge/economy.js";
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
import { useAnvil } from "./skills/stations/anvil.js";
import { useBrewingStand } from "./skills/stations/brewing.js";
import { useEnchantingTable } from "./skills/stations/enchanting.js";
import {
  useGrindstone,
  useSmithingTable,
} from "./skills/stations/smithing_grindstone.js";
import {
  configureBeacon,
  useStonecutter,
  writeSignedBook,
} from "./skills/stations/utility_stations.js";
import {
  executeVillagerTrade,
  inspectVillagerTrades,
  rollVillagerProfession,
} from "./skills/stations/villagers.js";
import type { AtomicActionContext, AtomicActionOutcome } from "./space_types.js";

function strProp(
  props: Record<string, string | boolean | number> | undefined,
  key: string,
): string | undefined {
  const v = props?.[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function numProp(
  props: Record<string, string | boolean | number> | undefined,
  key: string,
): number | undefined {
  const v = props?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export async function dispatchLifeAndStationAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome | null> {
  const { isCancelled, store, worldRecord, unreachable, markProgress, onSubmitted } = context;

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
          shouldYieldForDialogue: context.shouldYieldForDialogue,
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
          isCancelled,
          onSubmitted,
          markProgress,
        });

      default:
        return {
          ok: false,
          summary: `Unsupported farm mode '${params.mode ?? ""}'. Use harvest, plant, till, till_dry, bonemeal, compost, beehive, campfire, breed, tame, tend, lure, pet_sit, pet_stand, or fish.`,
        };
    }
  }

  if (params.action === "trade") {
    const mode = (params.mode ?? "inspect").toLowerCase();
    const props = params.properties;
    const profession = strProp(props, "profession");
    const enchant = strProp(props, "enchant");
    const maxPrice = numProp(props, "max_price");
    const tradeIndex = numProp(props, "trade_index");

    switch (mode) {
      case "inspect":
        return inspectVillagerTrades(bot, {
          entityId: params.entity_id,
          profession: profession ?? params.target,
          store,
          worldRecord,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "buy":
      case "execute":
        return executeVillagerTrade(bot, {
          entityId: params.entity_id,
          profession,
          tradeIndex,
          buyItem: params.target,
          sellItem: strProp(props, "sell"),
          enchant,
          count: params.count,
          maxPrice,
          store,
          worldRecord,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "sell":
        return executeVillagerTrade(bot, {
          entityId: params.entity_id,
          profession,
          tradeIndex,
          sellItem: params.target ?? strProp(props, "sell"),
          buyItem: strProp(props, "buy"),
          count: params.count,
          store,
          worldRecord,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "roll_profession":
        return rollVillagerProfession(bot, {
          entityId: params.entity_id,
          workstationPos: params.pos,
          target: params.target,
          enchant,
          maxPrice,
          maxAttempts: numProp(props, "max_attempts") ?? params.count,
          lockTrade: props?.lock_trade === true,
          store,
          worldRecord,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      default:
        return {
          ok: false,
          summary: `Unsupported trade mode '${params.mode ?? ""}'. Use inspect, buy, sell, or roll_profession.`,
        };
    }
  }

  if (params.action === "station") {
    const rawMode = (params.mode ?? "").toLowerCase().trim();
    const props = params.properties;
    const [stationPart, subOpFromMode] = rawMode.includes(":")
      ? rawMode.split(":", 2)
      : [rawMode, undefined];
    const stationKind = stationPart || strProp(props, "station")?.toLowerCase() || "";
    const subOp = (subOpFromMode ?? strProp(props, "op") ?? "").toLowerCase();

    switch (stationKind) {
      case "enchant":
      case "enchanting":
      case "enchanting_table":
        return useEnchantingTable(bot, {
          mode:
            subOp === "inspect" || subOp === "reroll" || subOp === "enchant"
              ? subOp
              : "enchant",
          pos: params.pos,
          target: params.target,
          tier: numProp(props, "tier") ?? params.count,
          preferEnchant: strProp(props, "enchant") ?? strProp(props, "prefer_enchant"),
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "anvil":
        return useAnvil(bot, {
          mode:
            subOp === "preview" || subOp === "combine" || subOp === "repair" || subOp === "rename"
              ? subOp
              : undefined,
          pos: params.pos,
          leftItem: params.target ?? strProp(props, "left_item"),
          rightItem: strProp(props, "right_item") ?? params.held_item,
          enchant: strProp(props, "enchant"),
          newName: strProp(props, "new_name") ?? strProp(props, "name"),
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "grindstone":
        return useGrindstone(bot, {
          mode: subOp === "repair_merge" ? "repair_merge" : "disenchant",
          pos: params.pos,
          target: params.target,
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "smith":
      case "smithing":
      case "smithing_table":
        return useSmithingTable(bot, {
          pos: params.pos,
          target: params.target ?? strProp(props, "base"),
          template: strProp(props, "template"),
          addition: strProp(props, "addition") ?? params.held_item,
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "brew":
      case "brewing":
      case "brewing_stand": {
        const rawContainer = strProp(props, "container");
        const containerKind: PotionContainerKind | undefined =
          rawContainer === "splash_potion" ||
          rawContainer === "lingering_potion" ||
          rawContainer === "potion"
            ? rawContainer
            : undefined;
        return useBrewingStand(bot, {
          mode:
            subOp === "step" || subOp === "collect" || subOp === "status" || subOp === "brew"
              ? subOp
              : "brew",
          pos: params.pos,
          target: params.target,
          containerKind,
          count: params.count,
          wait: props?.wait === true,
          store,
          worldRecord,
          isCancelled,
          onSubmitted,
          markProgress,
        });
      }

      case "stonecutter":
        return useStonecutter(bot, {
          pos: params.pos,
          inputItem: strProp(props, "input") ?? params.held_item,
          outputItem: params.target,
          count: params.count,
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "beacon":
        return configureBeacon(bot, {
          pos: params.pos,
          primaryEffect: params.target ?? strProp(props, "primary_effect"),
          secondaryEffect: strProp(props, "secondary_effect"),
          store,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      case "book":
      case "lectern":
      case "edit_book":
        return writeSignedBook(bot, {
          pages:
            params.pages ??
            (strProp(props, "pages_text") ? strProp(props, "pages_text")!.split("\n---\n") : []),
          title: strProp(props, "title") ?? params.target,
          lecternPos: params.pos,
          isCancelled,
          onSubmitted,
          markProgress,
        });

      default:
        return {
          ok: false,
          summary: `Unsupported station '${params.mode ?? ""}'. Use enchanting_table[:inspect|enchant|reroll], anvil[:preview|combine|repair|rename], grindstone[:disenchant|repair_merge], smithing_table, brewing_stand[:brew|step|collect|status], stonecutter, beacon, or book.`,
        };
    }
  }

  return null;
}
