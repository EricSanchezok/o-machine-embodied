/**
 * Policy — System-2 Brain (`policy/brain/tool_connection.ts`) — Handles server connection,
 * status overview, session project updates, and waypoint pinning tools.
 */

import { pendingImpacts } from "../../action/removal.js";
import type { BodyInvokeToolCommand, BodyToolResult } from "@omachine/body-sdk";
import { Vec3 } from "vec3";

import { publicEvidence } from "../../observation/decode/evidence.js";
import { captureHudSnapshot } from "../../observation/read/scans.js";
import { readServerOverview } from "../../observation/read/server.js";
import { readWorldSnapshot } from "../../observation/read/snapshot.js";
import {
  projectLastDeathSummary,
  projectMeleeEquipment,
  projectNearbyDoors,
  projectTacticalFooting,
  projectThreats,
} from "../../projection/perception_frame.js";
import {
  errorToolResult,
  okToolResult,
  parseCoordinateArgument,
  requireConnectedBot,
  type MinecraftToolHost,
} from "./tool_helpers.js";

export async function handleConnectionTool(
  command: BodyInvokeToolCommand,
  args: Record<string, unknown>,
  host: MinecraftToolHost,
  reportProgress: (message: string) => Promise<void>,
): Promise<BodyToolResult> {
  const redactor = host.getRedactor();

  switch (command.tool_name) {
    case "join_server": {
      const explicitAuth =
        args["auth"] === "microsoft" || args["auth"] === "offline" ? args["auth"] : undefined;
      const result = await host.joinServer(
        {
          host: typeof args["host"] === "string" ? args["host"] : undefined,
          port: typeof args["port"] === "number" ? args["port"] : undefined,
          username: typeof args["username"] === "string" ? args["username"] : undefined,
          auth: explicitAuth,
          version: typeof args["version"] === "string" ? args["version"] : undefined,
          server_password:
            typeof args["server_password"] === "string" ? args["server_password"] : undefined,
          profile: typeof args["profile"] === "string" ? args["profile"] : undefined,
          save_profile:
            typeof args["save_profile"] === "string" ? args["save_profile"] : undefined,
        },
        reportProgress,
      );
      return okToolResult(
        command.call_id,
        redactor.scrub(
          `Connected to Minecraft server ${String(result["server"])} as ${String(result["username"])} (authme=${String(result["authme_action"])}).`,
        ),
        publicEvidence(result, redactor) as Record<string, unknown>,
      );
    }

    case "leave_server": {
      const reason = typeof args["reason"] === "string" ? args["reason"] : "requested by Brain";
      const note = await host.leaveServer(reason);
      return okToolResult(command.call_id, redactor.scrub(note), { connected: false });
    }

    case "server_status":
      return buildServerStatusResult(command.call_id, host, Number(args.terrain_offset ?? 0));

    case "update_project": {
      requireConnectedBot(host);
      if (args.keep_view !== undefined || args.forget_view !== undefined) {
        if (Object.keys(args).length !== 1) throw Error("Save or forget one picture separately from editing project notes.");
        const directory = host.project.viewDirectory;
        if (!directory) throw Error("This world has no active visual album.");
        const views = host.getObservationStore().views;
        const keep = args.keep_view !== undefined;
        const id = String(args.keep_view ?? args.forget_view);
        if (keep) await views.keep(directory, id);
        else await views.forget(directory, id);
        return okToolResult(command.call_id, keep ? "Saved privately for this world." : "Removed local view.", {view_id:id});
      }
      host.project.update(
        redactor.scrub(String(args.note ?? "")),
        typeof args.reviewed === "string" ? args.reviewed : undefined,
      );
      return okToolResult(
        command.call_id,
        "Recorded for this world.",
        publicEvidence(host.project.summary(), redactor) as Record<string, unknown>,
      );
    }

    case "pin_waypoint": {
      requireConnectedBot(host);
      const name = String(args["name"] ?? "").trim();
      const pos = parseCoordinateArgument(args["pos"]);
      if (!name || !pos) {
        return errorToolResult(
          command.call_id,
          "pin_waypoint requires non-empty 'name' and coordinate object 'pos' ({ x, y, z }).",
        );
      }
      const note =
        typeof args["note"] === "string" ? redactor.scrub(args["note"].trim()) : undefined;
      const landmark = host
        .getObservationStore()
        .worldRecord.setLandmark(name, new Vec3(pos.x, pos.y, pos.z), "waypoint", note);
      host.project.remember(host.getObservationStore());
      return okToolResult(
        command.call_id,
        `Pinned waypoint '${landmark.name}' at (${landmark.pos.x}, ${landmark.pos.y}, ${landmark.pos.z}).`,
        {
          name: landmark.name,
          pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
        },
      );
    }

    default:
      return errorToolResult(command.call_id, `Unknown tool '${command.tool_name}'.`);
  }
}

function buildServerStatusResult(
  callId: string,
  host: MinecraftToolHost,
  offset: number,
): BodyToolResult {
  const redactor = host.getRedactor();
  const bot = host.getBot();
  const savedProfiles = host.listSavedProfiles();
  const lastDisconnectReason = host.getLastDisconnectReason();
  if (!bot || !bot.entity) {
    const lobbySummary = lastDisconnectReason
      ? `Currently in Lobby (not connected; last disconnect: ${redactor.scrub(lastDisconnectReason)}).`
      : "Currently in Lobby (not connected to a Minecraft server).";
    return okToolResult(callId, lobbySummary, {
      connected: false,
      saved_profiles: savedProfiles,
      vision_ready: host.isVisionReady(),
      last_disconnect_reason: lastDisconnectReason ? redactor.scrub(lastDisconnectReason) : null,
    });
  }

  const store = host.getObservationStore();
  const snapshot = readWorldSnapshot({
    sequence: 0,
    bot,
    serverLabel: host.getServerLabel(),
    store,
    assignmentParams: { partner: host.getProtectedPartner?.() },
    includeTacticalFooting: true,
  });
  const blueprintProgress = host.getBlueprints().evaluateProgress(bot, store);
  const worldRecord = store.worldRecord;
  const landmarks = worldRecord.listLandmarks().map((landmark) => ({
    name: landmark.name,
    kind: landmark.kind,
    last_observed_ms: landmark.updatedAtMs || null,
    pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
  }));
  const knownContainers = worldRecord.listKnownContainers().map((container) => ({
    pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
    items: { ...container.items },
  }));
  const respawnLandmark = worldRecord.getLandmark("respawn");
  const now = Date.now();
  const combat = store.combat.recentCombat(now);
  const injuries = store.combat.recentPlayerDamage(now);
  const overview = readServerOverview(store, host.getOnlinePlayers());
  const hud = captureHudSnapshot(bot, store, now);
  const position = bot.entity.position;

  const serializedBlueprint = blueprintProgress
    ? (() => {
        const {
          footprint: _omitFootprint,
          solidFootprint: _omitSolidFootprint,
          ...rest
        } = blueprintProgress;
        return { ...rest, cells: blueprintProgress.cells.slice(0, 12) };
      })()
    : null;

  const payload: Record<string, unknown> = {
    connected: true,
    server: host.getServerLabel(),
    username: bot.username,
    version: bot.version,
    dimension: snapshot.connected ? snapshot.dimension : (bot.game?.dimension ?? null),
    depth_band: snapshot.connected ? snapshot.depthBand : "unknown",
    light_level: snapshot.connected ? snapshot.lightLevel : null,
    sky_light: snapshot.connected ? snapshot.skyLight : null,
    pos: { x: position.x, y: position.y, z: position.z },
    feet_cell: snapshot.connected ? snapshot.feetCell : position.floored(),
    blocks_below_feet: snapshot.connected ? snapshot.blocksBelowFeet : null,
    facing: snapshot.connected ? snapshot.facing : null,
    time_phase: snapshot.connected ? snapshot.timePhase : "unknown",
    time_of_day: snapshot.connected ? snapshot.timeOfDay : null,
    weather: snapshot.connected ? snapshot.weather : "unknown",
    biome: snapshot.connected ? snapshot.biome : "unknown",
    health: bot.health ?? null,
    ...(snapshot.connected && snapshot.absorption > 0 ? { absorption: snapshot.absorption } : {}),
    food: bot.food ?? null,
    saturation: snapshot.connected ? snapshot.saturation : null,
    ...(snapshot.connected && snapshot.foodRegen && { food_regen: snapshot.foodRegen }),
    xp_level: bot.experience?.level ?? 0,
    xp_progress: bot.experience?.progress ?? 0,
    oxygen: snapshot.connected ? snapshot.oxygen : null,
    ...(snapshot.connected && snapshot.onFire ? { on_fire: true } : {}),
    ...(snapshot.connected && snapshot.activeEffects.length > 0
      ? { active_effects: snapshot.activeEffects }
      : {}),
    ...(snapshot.connected && snapshot.shieldCooldownMs > 0
      ? { shield_cooldown_ms: snapshot.shieldCooldownMs }
      : {}),
    breathing: snapshot.connected ? snapshot.breathing : null,
    hazards: snapshot.connected ? snapshot.hazards : [],
    ...(snapshot.connected && { mobility: snapshot.mobility }),
    ...(combat.length && { recent_combat: combat }),
    ...(snapshot.connected && snapshot.recentDefense && { recent_defense: snapshot.recentDefense }),
    ...(snapshot.connected && snapshot.recentSpacing && { recent_spacing: snapshot.recentSpacing }),
    ...(injuries.length && { recent_player_damage: injuries }),
    ...(snapshot.connected && snapshot.recentMeleeInterruption && {
      recent_melee_interruption: snapshot.recentMeleeInterruption,
    }),
    threats: snapshot.connected ? projectThreats(snapshot.hostiles, 6) : [],
    ...(snapshot.connected &&
      snapshot.recentDamageDealt?.length && { recent_damage_dealt: snapshot.recentDamageDealt }),
    ...(snapshot.connected &&
      snapshot.recentDamageTaken?.length && { recent_damage_taken: snapshot.recentDamageTaken }),
    ...(snapshot.connected && snapshot.tacticalFooting
      ? { tactical_footing: projectTacticalFooting(snapshot.tacticalFooting) }
      : {}),
    ...(snapshot.connected && projectNearbyDoors(snapshot.interactables, 6).length > 0
      ? { nearby_doors: projectNearbyDoors(snapshot.interactables, 6) }
      : {}),
    ...(snapshot.connected && snapshot.companionUnderAttack
      ? { companion_under_attack: snapshot.companionUnderAttack }
      : {}),
    held_item: snapshot.connected ? snapshot.heldItem : (bot.heldItem?.name ?? null),
    offhand_item: snapshot.connected ? snapshot.offhandItem : null,
    armor: snapshot.connected ? snapshot.armorEquipped : [],
    weapon: snapshot.connected ? snapshot.meleeEquipment.weapon?.name ?? null : null,
    ...(snapshot.connected && projectMeleeEquipment(snapshot.meleeEquipment)),
    best_pickaxe: snapshot.connected ? snapshot.bestPickaxe : null,
    free_slots: snapshot.connected ? snapshot.freeSlots : null,
    open_window: snapshot.connected ? snapshot.openWindowTitle : null,
    inventory: snapshot.connected ? snapshot.inventoryCounts : {},
    ...overview,
    respawn_point: respawnLandmark
      ? { x: respawnLandmark.pos.x, y: respawnLandmark.pos.y, z: respawnLandmark.pos.z }
      : null,
    last_death:
      snapshot.connected && snapshot.lastDeath
        ? projectLastDeathSummary(snapshot.lastDeath)
        : store.lastDeath,
    activity_progress: host.getActivityProgress?.(),
    project: host.project.summary(offset),
    pending_impacts: pendingImpacts(bot),
    known_containers: knownContainers,
    hud,
    vision_ready: host.isVisionReady(),
    active_blueprint: serializedBlueprint,
    landmarks,
    saved_profiles: savedProfiles,
  };

  return okToolResult(
    callId,
    redactor.scrub(
      `Connected to ${host.getServerLabel()} as ${bot.username} at (${Math.floor(position.x)}, ${Math.floor(position.y)}, ${Math.floor(position.z)}) hp=${bot.health ?? "?"} food=${bot.food ?? "?"} xpLv=${bot.experience?.level ?? 0} | listed players=${overview.listed_players} | advertised command roots=${overview.advertised_roots}.`,
    ),
    publicEvidence(payload, redactor) as Record<string, unknown>,
  );
}
