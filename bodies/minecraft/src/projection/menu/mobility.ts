/**
 * Projection Menu (`projection/menu/mobility.ts`) — Compass exploration, curated gaze targets,
 * destination travel/driving, boat reclaim, cross-dimension portals, and landmark visits.
 */

import { COMPASS_DIRECTIONS, getCompassDirectionFromDelta, measureDestination } from "../../shared/coords.js";
import { coordinate, point, type MenuBuilderContext } from "./context.js";

function isAlreadyAtPoint(
  here: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
  radiusXZ = 2.2,
  maxDy = 1.5,
): boolean {
  const tx = Number.isInteger(target.x) ? target.x + 0.5 : target.x;
  const tz = Number.isInteger(target.z) ? target.z + 0.5 : target.z;
  return (
    Math.hypot(tx - here.x, tz - here.z) < radiusXZ &&
    Math.abs(target.y - here.y) <= maxDy
  );
}

export function offerRoutesAndViews(ctx: MenuBuilderContext): void {
  const {
    view,
    site,
    destination,
    allowed,
    isActiveBuild,
    isActiveGather,
    gaze,
    gazeChoices,
    act,
    move,
  } = ctx;
  const suppressOffTaskTravel = isActiveBuild && !allowed?.has("travel") && !destination;
  const blockedDirs = new Set(view.blockedCompassDirs ?? []);
  const isUnderground =
    view.depthBand !== "surface" ||
    (view.skyLight !== null && view.skyLight !== undefined && view.skyLight <= 4) ||
    blockedDirs.size >= 6;

  for (const { name, dx, dz } of COMPASS_DIRECTIONS) {
    const pos = view.position.offset(dx * 8, 0, dz * 8);
    if (!suppressOffTaskTravel && !blockedDirs.has(name)) {
      move("travel", "explore:" + name, `Explore ${name} · ${view.headings[name] ?? "unseen"}`, {
        ref: null,
        pos,
      });
    }
    const scenery = [...new Set(view.terrain[name]?.filter(Boolean))].join(", ");
    gazeChoices[name] = `Look ${name} · ${scenery} · ${view.headings[name] ?? "horizon"}`;
    // Store pure directional angles for compass gaze so walking past 8 m never triggers a 180° whip.
    gaze.set(name, { direction: { yaw: Math.atan2(-dx, -dz), pitch: 0 } });
  }
  const sights = new Set<string>();
  for (const { name, pos, ref, distance_m } of view.harvestableResources) {
    if (distance_m < 2 || sights.has(name) || sights.size >= 8) continue;
    sights.add(name);
    const bearing = getCompassDirectionFromDelta(pos.x - view.position.x, pos.z - view.position.z);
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
  const approach = measureDestination(ctx.params, view);
  const hasUnreachedDestination = Boolean(
    destination && !(approach?.reached ?? isAlreadyAtPoint(view.position, destination)),
  );
  if (destination && hasUnreachedDestination) {
    if (view.mobility?.mounted) {
      act(
        "drive:" + coordinate(point(destination)),
        `Drive ${view.mobility.mounted.name} toward ${coordinate(point(destination))}`,
        { action: "move_to", pos: destination },
        { pos: point(destination), ref: null, arrivalRange: approach?.radius },
      );
    } else if (
      isUnderground &&
      destination.y >= view.position.y + 3 &&
      blockedDirs.size >= 5 &&
      !isActiveBuild
    ) {
      const destPos = point(destination);
      act(
        "return_surface",
        `Climb existing stairs or tunnel safe 1:1 staircase up to ${coordinate(destPos)}`,
        { action: "mine", mode: "tunnel_surface", pos: destPos },
        { ref: null, pos: destPos },
      );
    } else if (view.destinationBuried && view.bestPickaxe !== null && !isActiveBuild) {
      const destPos = point(destination);
      act(
        "tunnel_to:" + coordinate(destPos.floored()),
        `Dig a walkable 3D stepped tunnel to buried target ${coordinate(destPos.floored())}`,
        { action: "mine", mode: "tunnel_to", pos: destPos },
        { ref: null, pos: destPos },
      );
    } else {
      const destPoint = point(destination);
      const destCell = destPoint.floored();
      const snappedNote = view.resolvedDestination
        ? ` (ground below y=${view.resolvedDestination.snappedFromY})`
        : "";
      move(
        "travel",
        "visit:" + coordinate(destCell),
        "Go to " + coordinate(destCell) + snappedNote +
          (approach ? ` (within ${approach.radius} blocks, ${approach.distance.toFixed(2)} away)` : ""),
        { pos: destPoint, ref: null, arrivalRange: approach?.radius },
      );
    }
  }
  if (
    isUnderground &&
    !isActiveBuild &&
    !suppressOffTaskTravel &&
    !ctx.actions.has("return_surface") &&
    (view.depthBand !== "surface" || blockedDirs.size >= 5)
  ) {
    act(
      "return_surface",
      "Climb existing tunnel or dig a safe 1:1 walkable staircase back to open sky",
      { action: "mine", mode: "tunnel_surface" },
    );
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
  if (!suppressOffTaskTravel && !(isActiveGather && hasUnreachedDestination)) {
    const undergroundSurfaceTunnelReady = ctx.actions.has("return_surface") && blockedDirs.size >= 5;
    for (const landmark of view.landmarks) {
      if (
        landmark.kind === "player_last_seen" &&
        (!landmark.updatedAtMs ||
          view.players.some(
            (p) => landmark.name.toLowerCase() === "player_" + p.username.toLowerCase(),
          ))
      )
        continue;
      if (landmark.kind === "death" && view.lastDeath && !view.lastDeath.recovered) continue;
      if (isAlreadyAtPoint(view.position, landmark.pos, 3.5, 2.5)) continue;
      if (undergroundSurfaceTunnelReady && landmark.pos.y >= view.position.y + 5) continue;
      move(
        "travel",
        "visit:" + coordinate(landmark.pos),
        (landmark.kind === "player_last_seen" ? "Check last known position of " : "Visit ") +
          landmark.name,
        {
          ref: null,
          pos: landmark.pos,
        },
      );
    }
  }
}
