/**
 * Projection (`projection/cerebellum_menu.ts`) — Ground selectable System-1 operations,
 * decision axes, gaze targets, and Brain consultation topics in one observation snapshot.
 *
 * Domain option synthesis is cleanly decomposed across `projection/menu/{context,survival,social,mobility,world_ops,construction}.ts`.
 */

import type { BodyProjectionContext, DecisionAxisSpec } from "@omachine/body-sdk";

import { getCompassDirectionFromDelta } from "../shared/coords.js";
import { offerConstruction, offerRuns } from "./menu/construction.js";
import {
  coordinate,
  createMenuContext,
  makeTopic,
  TIER_ORDER,
  type ActionChoice,
  type DecisionMenu,
  type GazeTarget,
  type Operation,
  type ProjectedWorldView,
  type Target,
} from "./menu/context.js";
import { sharedTravelPartner } from "../shared/activity.js";
import { summarizeRecentContact } from "./contact_review.js";
import { offerRoutesAndViews } from "./menu/mobility.js";
import { describeIncoming, offerCompanionship, offerResponsesToEntities } from "./menu/social.js";
import { offerFood, offerSurvivalAndWindow } from "./menu/survival.js";
import { offerHarvest, offerInteractions, offerInventoryActions } from "./menu/world_ops.js";

export type { ActionChoice, DecisionMenu, GazeTarget, Operation, ProjectedWorldView, Target };

export function buildDecisionMenu(
  view: ProjectedWorldView,
  assignment?: BodyProjectionContext,
): DecisionMenu {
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

  const ctx = createMenuContext(view, assignment, gazeChoices);
  const { params, actions, options, topics, gaze, optionTiers, danger, hasDanger, item, count } =
    ctx;

  const calmSleeping = Boolean(view.isSleeping) && !hasDanger;
  const passiveCalmSleep =
    calmSleeping &&
    (!ctx.allowed || (ctx.allowed.size === 1 && ctx.allowed.has("hold"))) &&
    !params.partner &&
    !params.target_pos &&
    !params.destination &&
    !params.site &&
    !params.item;

  offerSurvivalAndWindow(ctx);
  if (!passiveCalmSleep) {
    const allowSocialEmote =
      (!hasDanger && !view.socialEmoteCoolingDown) ||
      Boolean(ctx.allowed?.has("wave")) ||
      Boolean(ctx.allowed?.has("nod"));
    if (view.players.length && allowSocialEmote) {
      ctx.add("social", "nod", "Give a friendly double-crouch greeting", { kind: "nod" });
      ctx.add("social", "wave", "Give a brief friendly arm wave", { kind: "wave" });
    }

    offerCompanionship(ctx);
    offerResponsesToEntities(ctx);
    offerRoutesAndViews(ctx);
    offerInteractions(ctx);
    offerHarvest(ctx);
    offerFood(ctx);
    offerInventoryActions(ctx);
    offerConstruction(ctx);
    if (
      !params.once &&
      !params.strict_count &&
      !(params.until as { inventory?: unknown } | undefined)?.inventory
    ) {
      offerRuns(ctx);
    }
  }

  const STATIONARY_ONLY_OPTION_PREFIXES = [
    "hold_position",
    "nod",
    "wave",
    "equip_gear",
    "equip:",
    "eat:",
    "consume:",
    "extinguish_self",
    "window:",
    "use:",
    "drop:",
  ];
  const hasMovableOption = options.some(
    (opt) => !STATIONARY_ONLY_OPTION_PREFIXES.some((prefix) => opt.id === prefix || opt.id.startsWith(prefix)),
  );

  const axes: DecisionAxisSpec[] = [];
  if (!calmSleeping && hasMovableOption) {
    axes.push({
      name: "gait",
      instructions: "How to move if travelling? Respect the company and the terrain.",
      choices: {
        walk: "Walk at a relaxed pace",
        run: "Sprint when a safe straight route permits it",
        sneak: "Crouch and move quietly",
      },
      min_hold_ms: 1_500,
      switch_margin: 0.2,
    });
  }
  if (!calmSleeping) {
    axes.push({
      name: "gaze",
      instructions: `${orientation} Prefer 'natural' for smooth movement, terrain lookahead, and automatic brief glances at sounds or speakers. Choose a specific target only when intentionally focusing on a person, vista, threat, or object of interest.`,
      choices: gazeChoices,
      min_hold_ms: 2_500,
      switch_margin: 0.22,
    });
  }
  if (!calmSleeping && hasMovableOption && view.players.length) {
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
  }

  if (hasDanger) {
    const exposed = ctx.companionRisk?.exposureByThreat;
    const threats = exposed?.size
      ? view.hostiles.filter((h) => exposed.has(h.id) || danger.immediateThreats.includes(h))
      : danger.immediateThreats;
    const threatSummaries = threats.slice(0, 4).map((h) => {
      const tags: string[] = [h.access];
      if (h.height_diff >= 2) tags.push(`+${h.height_diff}m upstairs`);
      else if (h.height_diff <= -2) tags.push(`${h.height_diff}m below`);
      if (h.is_swelling) tags.push("swelling");
      const exposure = exposed?.get(h.id);
      if (exposure?.rangedLine) tags.push(`open line to ${exposure.player}`);
      if (h.targeting_player) tags.push(`hit ${h.targeting_player}`);
      if (h.is_charging_ranged) tags.push("drawing");
      return `${h.display_name ?? h.name}@${h.distance.toFixed(0)}m(${tags.join(",")})`;
    });
    const injury = ctx.companionRisk?.hurt;
    const parts = [
      ...(injury
        ? [
            `${injury.player} took damage${injury.attackerName ? " from " + injury.attackerName : ", source unknown"}`,
          ]
        : []),
      ...danger.activeHazards,
      ...threatSummaries,
      ...view.incomingProjectiles.slice(0, 4).map(describeIncoming),
    ];
    topics.danger = makeTopic(
      [
        `Near ${coordinate(view.position.floored())}, ${parts.join(", ")}.`,
        summarizeRecentContact(view),
        "Local control continues between turns.",
        assignment && !params.quiet && "After contact settles, an outcome arrives automatically. A foreground wait delays delivery.",
        sharedTravelPartner(params) && "The shared stop also summarizes the leg.",
        'query(kind="entities") has recent_defense, recent_combat, recent_player_damage and recent_spacing.',
      ].filter(Boolean).join(" "),
      "high",
      false,
    );
  }
  if (view.worldLabels.length) {
    topics.unknown = makeTopic(
      "An unfamiliar sign or interaction may need interpretation: " + view.worldLabels[0]!.text,
    );
  }
  if (item && ctx.available(item) < count) {
    topics.supplies = makeTopic(
      `Need ${count} ${item}, have ${ctx.available(item)} available after reservations.`,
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
  if (params.quiet || calmSleeping) {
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
    hasDanger,
    options,
    actions,
    axes,
    gaze,
    topics,
    world: view.world,
    connection: view.connection,
    issuedAt: view.nowMs,
  };
}
