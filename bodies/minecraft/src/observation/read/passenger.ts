import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { getVehicleControlProfile } from "../../knowledge/mobility.js";
import { getMountedVehicle, type MountedVehicleEntity } from "../../shared/mineflayer_ext.js";
import type { ObservationStore } from "../record/store.js";

/** A live seat and proven local steering permission are separate questions. */
export function seatMatches(
  bot: Bot,
  store: ObservationStore | undefined,
  vehicle: MountedVehicleEntity,
) {
  return (
    !!store?.mobility.transit.attached(vehicle) &&
    getMountedVehicle(bot) === vehicle &&
    bot.entities?.[vehicle.id] === vehicle &&
    !!vehicle.position &&
    !!bot.blockAt(vehicle.position)
  );
}

export function canSteer(bot: Bot, store: ObservationStore | undefined, vehicle: MountedVehicleEntity) {
  const { kind } = getVehicleControlProfile(vehicle.name);
  return (
    kind !== "minecart" &&
    kind !== "passenger_only" &&
    seatMatches(bot, store, vehicle) &&
    store?.mobility.transit.canDrive(vehicle) === true
  );
}

export function passengerStatus(bot: Bot, store: ObservationStore, destination?: Vec3, radius = 1.5) {
  const vehicle = getMountedVehicle(bot);
  const journey = store.mobility.transit.journey;
  if (!journey) return;
  if (journey.phase === "detached") return journey;
  if (!vehicle || !seatMatches(bot, store, vehicle)) return { ...journey, phase: "unknown" as const };
  const distance = destination?.distanceTo(journey.passenger_position);
  return {
    ...journey,
    ...(distance === undefined
      ? {}
      : {
          remaining_m: distance,
          arrived: distance <= radius && journey.phase === "moving" && journey.settled,
        }),
  };
}
