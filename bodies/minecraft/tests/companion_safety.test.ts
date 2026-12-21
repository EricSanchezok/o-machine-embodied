import { EventEmitter } from "node:events";
import { observeFootstep } from "../src/observation/ingest/footsteps.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { BodyArbiter } from "../src/action/arbiter.js";
import { ActionAttempt } from "../src/action/evidence.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { beginItemUse } from "../src/action/skills/primitives/item_use.js";
import { executeAtomicAction } from "../src/action/space.js";
import { WorldProject } from "../src/interface/project.js";
import {
  applyDamageEventPacket,
  handleCooldownAndStatusPacket,
} from "../src/observation/ingest/packet_combat.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { summarizeHostiles } from "../src/projection/threat_summary.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import {
  buildProjectedWorldView,
  projectPerceptionFrame,
  projectThreats,
  type ProjectionContext,
} from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { assignment } from "./fixtures/activity.js";
import { encounter, replacementEntity } from "./fixtures/encounter.js";
import { createFakeBot } from "./fixtures/world.js";

it("keeps uncertain contact distinct from clear sight, a sealed barrier and no observations", () => {
  const { sense } = encounter();
  const hostile = sense({}).hostiles[0]!;
  const below = {
    ...hostile, access: "unknown" as const, distance: 17, height_diff: -14, has_los: false,
    playerExposures: [], targeting_player: null,
  };
  expect(summarizeHostiles([])).toBe("no hostiles");
  const remote = summarizeHostiles([below]);
  expect(remote).toContain("access unknown");
  expect(remote).not.toContain("no hostiles");
  const hidden = summarizeHostiles([{ ...below, targeting_player: "Morgan" }]);
  expect(hidden).toContain("14m below");
  expect(hidden).toContain("sight blocked");
  expect(hidden).toContain("path unknown");
  expect(hidden).not.toContain("behind_barrier");
  const unseen = summarizeHostiles([{ ...below, height_diff: 15, has_los: null, targeting_player: "Morgan" }]);
  expect(unseen).toContain("15m above");
  expect(unseen).toContain("sight and path unknown");
  expect(unseen).not.toContain("sight blocked");
  const exposed = { ...below, id: 51, access: "direct_los" as const, has_los: true };
  expect(summarizeHostiles([below, exposed])).toContain("HOSTILES(exposed)");
  const behind = { ...below, id: 52, access: "blocked_by_barrier" as const };
  expect(summarizeHostiles([below, behind])).not.toContain("no exposed hostiles");
  expect(summarizeHostiles([behind])).toContain("behind_barrier");
});

it("never invents a damage source or grants rescue authority to a bystander or recipient", () => {
  const { menu, sense, injury } = encounter();
  const follow = { activity: "follow", partner: "Morgan" };
  injury(2);
  injury(3);
  const snap = sense(follow);
  expect(snap.companionUnderAttack).toMatchObject({ player: "Morgan", attackerId: null });
  expect(snap.hostiles[0]?.targeting_player).toBeNull();
  expect(menu(follow).actions.get("approach:Morgan")).toMatchObject({ protection: true, urgent: true });
  for (const params of [
    { partner: "Morgan", material: "bread" },
    { ...follow, protection: "self" },
  ]) {
    const actions = menu(params).actions;
    for (const name of ["Sam", "Morgan"]) {
      expect(actions.get("approach:" + name)?.protection).not.toBe(true);
      expect(actions.has("aid_heal:" + name)).toBe(false);
    }
  }
});

it.each([1, -1])("distinguishes the companion's line of fire from our own cover (%s)", (side) => {
  const { bot, menu, sense } = encounter();
  const params = { activity: "guard", partner: "Morgan" };
  const danger = bot.entities[4]!;
  Object.assign(danger, { name: "skeleton", heldItem: { name: "bow" } });
  danger.position.set(8.5, 64, 0.5);
  bot.entities[3]!.position.set(8.5, 64, 0.5 + side * 6);
  bot.entity.position.set(0.5, 64, 0.5);
  const wall = (x: number, z: number, material: string) => {
    for (const y of [64, 65, 66]) bot.__setBlock(x, y, z, material);
  };
  wall(4, 0, "stone");
  const exposure = menu(params);
  expect(projectThreats(sense(params).hostiles)[0]).toMatchObject({
    has_los: false,
    exposed_players: ["Morgan"],
    ranged_lines_to: ["Morgan"],
  });
  expect(exposure.actions.get("melee:4")).toMatchObject({ protection: true, urgent: true });
  const label = (id: string) => exposure.options.find((option) => option.id === id)?.label;
  expect(label("melee:4")).toContain("line to Morgan");
  expect(label("melee:4")).not.toContain("line to you");
  expect(label("hold_position")).toContain("Morgan");
  expect(exposure.topics.danger?.summary).toContain("Morgan");
  expect(sense(params).hostiles[0]?.targeting_player).toBeNull();
  expect(menu({ ...params, allowed: ["hold"] }).actions.has("melee:4")).toBe(false);
  expect(menu({ ...params, protection: "self" }).actions.get("melee:4")?.protection).not.toBe(true);
  wall(8, 3 * side, "stone");
  wall(4, 0, "air");
  const shelter = menu(params);
  expect(projectThreats(sense(params).hostiles)[0]).toMatchObject({
    has_los: true,
    exposed_players: expect.arrayContaining(["Sam", "Morgan"]),
    ranged_lines_to: ["Sam"],
  });
  expect(shelter.options.find((o) => o.id === "hold_position")?.label).not.toContain("Sam");
  expect(shelter.options.find((o) => o.id === "melee:4")?.label).not.toContain("line to Morgan");
  expect(shelter.actions.get("melee:4")?.urgent).toBe(false);
});

it("keeps a ranged option when the companion is in danger beyond pursuit reach", () => {
  const { bot, menu, sense } = encounter();
  const params = { activity: "follow", partner: "Morgan" };
  const threat = bot.entities[4]!;
  threat.name = "skeleton";
  threat.position.set(22, 64, 0);
  bot.entities[3]!.position.set(22, 64, 6);
  expect(projectThreats(sense(params).hostiles)[0]).toMatchObject({ ranged_lines_to: ["Morgan"] });
  const options = menu(params);
  expect(options.actions.get("shoot:4")).toMatchObject({ protection: true, urgent: true });
  expect(options.actions.has("melee:4")).toBe(false);
  expect(options.topics.danger?.summary).toContain("Morgan");
  threat.position.x = 17;
  expect(menu(params).actions.has("melee:4")).toBe(true);
});

it("does not promote an unknown ray, a stale player, or a neutral mob into a firing line", () => {
  const { bot, menu, sense } = encounter();
  const params = { activity: "guard", partner: "Morgan" };
  const threat = bot.entities[4]!;
  Object.assign(threat, { name: "skeleton", heldItem: { name: "bow" } });
  const partner = bot.entities[3]!;
  partner.position.set(10, 64, 11);
  const lines = () => projectThreats(sense(params).hostiles)[0]?.ranged_lines_to;
  expect(lines()).toContain("Morgan");
  const blockAt = bot.blockAt.bind(bot);
  bot.blockAt = (pos, ...args) => (Math.floor(pos.z) === 5 ? null : blockAt(pos, ...args));
  expect(lines() ?? []).not.toContain("Morgan");
  bot.blockAt = blockAt;
  partner.isValid = false;
  expect(lines() ?? []).not.toContain("Morgan");
  partner.isValid = true;
  threat.name = "enderman";
  expect(lines() ?? []).not.toContain("Morgan");
  expect(menu(params).actions.has("melee:4")).toBe(false);
});

it("can offer control after a tool when an authorized intervention is time-sensitive before injury", () => {
  const { bot, sense } = encounter();
  const params = { activity: "follow", partner: "Morgan" };
  const agent = bot.entities[4]!;
  agent.name = "skeleton";
  agent.position.set(8, 64, 1);
  bot.entities[3]!.position.set(8, 64, 7);
  const input: ProjectionContext = {
    snapshot: sense(params),
    assignment: assignment(params).current,
    redactor: new SecretRedactor(),
    activeExecution: null,
    controlRevision: 3,
    blueprintProgress: null,
    filterOptions: (options) => options.filter((o) => o.id === "melee:4"),
  };
  expect(projectPerceptionFrame(input).projection?.request_directive_resume).toBe(true);
  agent.name = "zombie";
  expect(
    projectPerceptionFrame({ ...input, snapshot: sense(params) }).projection
      ?.request_directive_resume,
  ).toBeFalsy();
});

it("keeps regrouping distinct from taking cover and interrupting an attack", () => {
  const { bot, menu, injury } = encounter();
  const guard = { activity: "guard", partner: "Morgan" };
  const danger = bot.entities[4]!;
  Object.assign(danger, { name: "skeleton", heldItem: { name: "bow" } });
  const next = menu(guard);
  expect(next.actions.get("approach:Morgan")).toMatchObject({
    protection: true, urgent: false, operation: { kind: "move", mode: "approach" },
  });
  expect(next.options.filter((option) => option.id.endsWith(":Morgan"))).toContainEqual(
    expect.objectContaining({ id: "approach:Morgan", preempt_hysteresis: false }),
  );
  expect(next.actions.has("cover:Morgan")).toBe(false);
  expect(next.options.find((option) => option.id === "melee:4")?.label).toMatch(/close/i);
  injury(3, 4);
  expect(menu(guard).actions.get("approach:Morgan")?.urgent).toBe(true);
  expect(menu({ ...guard, allowed: ["hold"] }).actions.has("approach:Morgan")).toBe(false);
  expect(menu({ ...guard, protection: "self" }).actions.has("approach:Morgan")).toBe(false);
});

it("separates a clear strike from an approach and a player screening the target", () => {
  const { bot, store, menu, sense } = encounter();
  const task = { activity: "guard", partner: "Morgan" };
  const mob = bot.entities[4]!;
  Object.assign(mob, { name: "skeleton", heldItem: { name: "bow" }, width: 0.6, height: 1.8 });
  const read = () => sense(task).hostiles.find((h) => h.id === 4)?.melee;
  const label = (id: string) => menu(task).options.find((o) => o.id === id)?.label;
  mob.position.x = 4.25;
  expect(read()).toMatchObject({ opening: "out_of_reach", minimum_approach_m: 1 });
  expect(label("melee:4")).toMatch(/close.*1\.0m/i);
  expect(label("reposition")).toMatch(/yourself/i);
  expect(label("reposition")).toMatch(/no strike/i);
  mob.position.x = 2.5;
  expect(read()?.opening).toBe("clear");
  expect(label("melee:4")).toMatch(/in reach/i);
  store.combat.lastSwingAt = Date.now();
  expect(label("melee:4")).toContain("ready in");
  bot.entities[2]!.position.x = 1.3;
  expect(read()?.opening).toBe("player_in_way");
  expect(label("melee:4")).toMatch(/angle.*player/i);
  bot.entities[2]!.position.x = 3;
  expect(read()?.opening).toBe("clear");
  expect(menu({ ...task, allowed: ["hold"] }).actions.has("melee:4")).toBe(false);
});

it("keeps a single player injury when the client echoes the damage packet", () => {
  const { bot, store, sense, injury } = encounter();
  const world = Object.assign(new EventEmitter(), bot);
  const detach = attachWorldEventIngest(world, store);
  const player = Object.assign(bot.entities[3]!, { type: "player" });
  const source = bot.entities[4]!;
  const playerRef = store.entityRef(player.id, player.uuid);
  const sourceRef = store.entityRef(source.id, source.uuid);
  const task = { activity: "guard", partner: "Morgan" };
  try {
    injury(3, 4);
    const record = store.combat.recentInjury("Morgan")!;
    record.aidSubmitted = true;
    world.emit("entityHurt", player, source);
    expect(store.combat.recentInjury("Morgan")).toBe(record);
    expect(sense(task).companionUnderAttack?.aidSubmitted).toBe(true);
    injury(3, 4);
    injury(3);
    expect(sense(task).companionUnderAttack).toMatchObject({ observedHits: 3, attackerId: null });
    const expected = [
      { player: "Morgan", player_ref: playerRef, source_ref: sourceRef },
      { player: "Morgan", player_ref: playerRef, source_ref: sourceRef },
      { player: "Morgan", player_ref: playerRef, source_ref: null },
    ];
    for (const kind of ["players", "entities"]) {
      expect(executeWorldQuery({ kind }, { bot, store }).data.recent_player_damage).toMatchObject(expected);
    }
    expect(store.combat.recentInjury("Morgan", Date.now() + 11_000)).toBeUndefined();
    expect(store.combat.recentPlayerDamage(Date.now() + 11_000)).toHaveLength(3);
    expect(store.combat.recentPlayerDamage(Date.now() + 31_000)).toEqual([]);
    store.combat.resetForBody();
    expect(store.combat.recentPlayerDamage(Date.now())).toEqual([]);
  } finally {
    detach();
  }
});

it("does not attribute an earlier injury to a new attacker or victim with the same id", () => {
  const { bot, sense, injury } = encounter();
  const task = { activity: "follow", partner: "Morgan" };
  injury(3, 4);
  bot.entities[4] = replacementEntity(bot.entities[4]!, { uuid: "new-source" });
  expect(sense(task).companionUnderAttack?.attackerId).toBeNull();
  const next = replacementEntity(bot.entities[3]!, { uuid: "another-player" });
  bot.entities[3] = next;
  bot.players.Morgan!.entity = next;
  expect(sense(task).companionUnderAttack).toBeNull();
  injury(3, 4);
  expect(sense(task).companionUnderAttack?.observedHits).toBe(1);
});

it("keeps unknown sources unknown and bounds the visible injury history", () => {
  const { bot, store, sense } = encounter();
  const guard = { activity: "guard", partner: "Morgan" };
  for (let i = 0; i < 18; i++) {
    applyDamageEventPacket(bot, store, {
      entityId: 3, sourceCauseId: 6, sourceDirectId: 5,
    }, {}, {});
  }
  const injuries = store.combat.recentPlayerDamage(Date.now());
  expect(injuries).toHaveLength(12);
  expect(injuries[0]).toMatchObject({ player: "Morgan", source_ref: null, source: null });
  bot.entities[5] = replacementEntity(bot.entities[4]!, { id: 5, uuid: "late" });
  expect(sense(guard).companionUnderAttack).toMatchObject({ observedHits: 12, attackerId: null });
  expect(sense(guard).hostiles.every((h) => !h.targeting_player)).toBe(true);
});

it("offers a handoff only for a live permitted intervention at a safe boundary", () => {
  const { bot, sense, injury } = encounter();
  const params = { activity: "follow", partner: "Morgan" };
  const input = () => ({
    snapshot: sense(params),
    assignment: assignment(params).current,
    redactor: new SecretRedactor(),
    activeExecution: null,
    controlRevision: 4,
    blueprintProgress: null,
  });
  const distant = input();
  injury(3, 4);
  const intervention = input();
  bot.entities[4]!.position.x = 2;
  const danger = input();
  const projects = (overrides: Partial<ProjectionContext>) =>
    projectPerceptionFrame({ ...danger, ...overrides }).projection?.request_directive_resume;
  expect(projects({})).toBe(true);
  expect(projects({ assignment: undefined })).toBeFalsy();
  expect(projects({ filterOptions: () => [] })).toBeFalsy();
  expect(
    projects({ filterOptions: (options) => options.filter((o) => o.id === "hold_position") }),
  ).toBeFalsy();
  expect(
    projects({
      activeExecution: {
        action_id: "using-station",
        interruptible: false,
        stalled: false,
        elapsed_ms: 1,
      },
    }),
  ).toBeFalsy();
  expect(projects({ snapshot: { ...danger.snapshot, usingItem: true } })).toBeFalsy();
  expect(projects({ snapshot: { ...danger.snapshot, window: { id: 12, slots: [] } } })).toBeFalsy();
  const approach: Pick<ProjectionContext, "filterOptions"> = {
    filterOptions: (options) => options.filter((option) => option.id === "approach:Morgan"),
  };
  expect(projects({ ...distant, ...approach })).toBeFalsy();
  expect(projects({ ...intervention, ...approach })).toBe(true);
  const self = { ...params, protection: "self" };
  expect(
    projects({ ...intervention, ...approach, assignment: assignment(self).current }),
  ).toBeFalsy();
  expect(projects({ snapshot: { ...distant.snapshot, hostiles: [] } })).toBeFalsy();
  expect(projectBrainView(danger, null).projection?.request_directive_resume).toBeFalsy();
});

it("marks the current exchange by identity and does not transfer it to a replacement", () => {
  const { bot, menu, injury } = encounter();
  bot.entities[4]!.position.x = 3;
  const label = () => menu({ activity: "guard", partner: "Morgan" }).options
    .find((option) => option.id === "melee:4")?.label;
  injury(bot.entity.id, 4);
  expect(label()).toContain("hit you");
  injury(bot.entity.id, 4);
  expect(label()).toContain("hit you ×2");
  injury(4, bot.entity.id);
  expect(label()).toContain("you hit");
  bot.entities[4] = replacementEntity(bot.entities[4]!, { uuid: "replacement" });
  expect(label()).not.toMatch(/hit you|you hit/);
});

it("reports received hits even after health regenerates, without reassigning an old source", () => {
  const { bot, store, sense } = encounter();
  const ref = store.entityRef(4, bot.entities[4]!.uuid);
  applyDamageEventPacket(bot, store, {
    entityId: bot.entity.id, sourceCauseId: 5, sourceDirectId: 22,
  }, {}, {});
  bot.entities[4] = replacementEntity(bot.entities[4]!, { uuid: "new-source" });
  const input = {
    snapshot: sense({}),
    controlRevision: 3,
    blueprintProgress: null,
    activeExecution: null,
    redactor: new SecretRedactor(),
  };
  const receipt = [{ source_ref: ref, source: "zombie", via: "indirect", at_ms: expect.any(Number) }];
  expect(projectPerceptionFrame(input).state).toHaveProperty("recent_damage_taken", receipt);
  expect(projectBrainView(input, store.lastDeath).state).toHaveProperty("recent_damage_taken", receipt);
  const query = () => executeWorldQuery({ kind: "entities" }, { bot, store }).data;
  expect(query().recent_damage_taken).toEqual(receipt);
  expect(store.combat.recentDamageTaken(Date.now() + 5_000)).toEqual([]);
  store.combat.resetForBody();
  expect(query().recent_damage_taken).toBeUndefined();
});

it("retains bounded personal damage and shield evidence for review after the live exchange", () => {
  vi.useFakeTimers();
  try {
    const { bot, store, sense, injury } = encounter();
    const first = Date.now();
    const query = () => executeWorldQuery({ kind: "entities" }, { bot, store }).data;
    const status = (entityId: number) =>
      handleCooldownAndStatusPacket(bot, store, "entity_status", { entityId, entityStatus: 29 }, {});
    const project = () => projectBrainView({
      snapshot: sense({}), controlRevision: 1, blueprintProgress: null, activeExecution: null,
      redactor: new SecretRedactor(),
    }, null);
    const read = () => project().state;
    status(3);
    expect(query().recent_defense).toBeUndefined();
    injury(bot.entity.id, 4);
    vi.advanceTimersByTime(500);
    injury(bot.entity.id);
    vi.advanceTimersByTime(500);
    status(bot.entity.id);
    vi.advanceTimersByTime(8_000);
    const review = {
      window_ms: 30_000, damage_event_limit: 12, damage_events: 2, first_damage_at_ms: first,
      last_damage_at_ms: first + 500, last_shield_block_at_ms: first + 1_000,
      shield_signal_limit: 12, shield_signals: [{ at_ms: first + 1_000, via: "status" }],
      damage: [
        { source_ref: store.entityRef(4, bot.entities[4]!.uuid), source: "zombie", via: "unknown", at_ms: first },
        { source_ref: null, source: null, via: "unknown", at_ms: first + 500 },
      ],
    };
    expect(read()).not.toHaveProperty("recent_damage_taken");
    expect(read()).toHaveProperty("recent_defense", review);
    expect(project().summary_text).toContain("last shield block 8s ago");
    expect(project().summary_text).toContain("2 damage events recorded for you");
    expect(project().summary_text).toContain("source unknown");
    expect(query().recent_defense).toEqual(review);
    expect(executeWorldQuery({ kind: "self" }, { bot, store }).data.recent_defense).toEqual(review);
    expect(store.combat.recentDefense(first - 1)).toBeUndefined();
    vi.advanceTimersByTime(21_501);
    expect(query().recent_defense).toEqual({
      window_ms: 30_000, damage_event_limit: 12, damage_events: 0, last_shield_block_at_ms: first + 1_000,
      shield_signal_limit: 12, shield_signals: review.shield_signals,
    });
    vi.advanceTimersByTime(500);
    expect(query().recent_defense).toBeUndefined();
    for (let i = 0; i < 15; i++) injury(bot.entity.id, 4);
    expect(read()).toMatchObject({ recent_defense: { damage_events: 12 } });
    store.combat.resetForBody();
    expect(read()).not.toHaveProperty("recent_defense");
  } finally {
    vi.useRealTimers();
  }
});

it("bounds personal shield signals without inferring the number or target of blocked attacks", () => {
  const { store } = encounter();
  for (let i = 0; i < 15; i++) store.combat.recordShieldSignal("sound", 100 + i);
  store.combat.recordShieldSignal("status", 114);
  const review = store.combat.recentDefense(115)!;
  expect(review.shield_signals).toHaveLength(12);
  expect(review.shield_signals![0]).toEqual({ via: "sound", at_ms: 104 });
  expect(review.shield_signals!.slice(-2)).toEqual([
    { via: "sound", at_ms: 114 }, { via: "status", at_ms: 114 },
  ]);
  expect(store.combat.recentDefense(110)?.last_shield_block_at_ms).toBe(110);
  expect(store.combat.recentDefense(30_115)).toBeUndefined();
  store.combat.resetForBody();
  expect(store.combat.recentDefense(115)).toBeUndefined();
});

it("reviews peak separation even after returning and expires it without carrying it to another player", () => {
  vi.useFakeTimers();
  try {
    const { bot, store, sense } = encounter();
    const first = Date.now();
    const params = { activity: "follow", partner: "Morgan" };
    const sample = (distance: number, elapsed: number) => {
      vi.advanceTimersByTime(elapsed);
      bot.entity.position.x = 9 - distance;
      observeFootstep(bot, store, "Morgan");
    };
    const read = (kind: string) => executeWorldQuery({ kind }, { bot, store }).data.recent_spacing;
    sample(13, 0);
    sample(9, 600);
    sample(2, 600);
    const peak = { player: "Morgan", window_ms: 30_000, peak_m: 13, peak_at_ms: first };
    for (const kind of ["entities", "players", "self"]) expect(read(kind)).toEqual(peak);
    const snapshot = sense(params);
    expect(snapshot.recentSpacing).toEqual(peak);
    expect(store.mobility.companion.recentSpacing(first + 60_000)).toBeUndefined();
    expect(read("self")).toEqual(peak);
    expect(projectBrainView({
      snapshot, controlRevision: 1, blueprintProgress: null, activeExecution: null,
      redactor: new SecretRedactor(),
    }, null).summary_text).toContain("widest observed gap to Morgan 13m");
    for (let i = 0; i < 48; i++) sample(2, 600);
    sample(2, 1);
    expect(read("players")).toMatchObject({ peak_m: 9 });
    bot.players.Morgan!.entity = bot.entities[3] = replacementEntity(bot.entities[3]!, { uuid: "new" });
    expect(read("players")).toBeUndefined();
    sample(1.4, 50);
    expect(read("players")).toMatchObject({ peak_m: 1.4 });
    vi.advanceTimersByTime(30_001);
    expect(read("players")).toBeUndefined();
    sample(2.5, 0);
    expect(read("players")).toMatchObject({ peak_m: 2.5 });
    observeFootstep(bot, store);
    expect(read("players")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("makes the cost of pursuing a distant opponent visible without forbidding pursuit", () => {
  const { bot, menu, injury } = encounter();
  bot.entity.position = new Vec3(18, 64, 0);
  bot.entities[4]!.position = new Vec3(24, 64, 0);
  const task = { activity: "follow", partner: "Morgan" };
  injury(1, 4);
  const current = menu(task);
  const label = (id: string) => current.options.find(option => option.id === id)?.label;
  expect(label("melee:4")).toContain("15.0m from Morgan");
  expect(label("melee:4")).toContain("you are 9.0m away");
  expect(label("approach:Morgan")).toBeDefined();
  expect(current.topics.danger?.summary).toContain("recent_defense");
  expect(current.topics.danger?.summary).toContain("from zombie");
  expect(current.topics.danger?.summary).toContain("At alert time");
  expect(current.topics.danger?.summary).toContain("between turns");
  expect(current.topics.danger?.summary).toContain("outcome arrives automatically");
  expect(current.topics.danger?.summary).toContain("shared stop");
});

it("joins distances to the same threat without merging two mobs of one kind", () => {
  const { bot, sense, menu } = encounter();
  bot.entity.position = new Vec3(6, 64, 0);
  bot.entities[5] = replacementEntity(bot.entities[4]!, {
    id: 5, uuid: "uuid-5", position: new Vec3(8, 64, 0),
  });
  const params = { activity: "follow", partner: "Morgan" };
  const snapshot = sense(params);
  const frame = projectPerceptionFrame({
    snapshot, blueprintProgress: null, controlRevision: 0, activeExecution: null,
    assignment: assignment(params).current, redactor: new SecretRedactor(),
  });
  for (const summary of [frame.summary_text, menu(params).topics.danger?.summary]) {
    expect(summary?.match(/zombie/g)).toHaveLength(2);
    expect(summary).toMatch(/zombie #4 [^;]*4\.0m from you, 1\.0m from Morgan/);
    expect(summary).toMatch(/zombie #5 [^;]*2\.0m from you, 1\.0m from Morgan/);
  }
  const nearby = snapshot.players.find(p => p.username === "Morgan")!.nearby_threats;
  expect(nearby).toHaveLength(2);
  expect(new Set(nearby).size).toBe(2);
});

it("retains a companion exposure past the display limit and separates it from the avatar's blocked route", () => {
  const { sense } = encounter();
  const params = { activity: "guard", partner: "Morgan" };
  const view = sense(params);
  const target = view.hostiles[0]!;
  const bystanders = [5, 6, 7, 8].map(id => ({ ...target, id, ref: "other-" + id, playerExposures: [] }));
  const shared = {
    ...target, name: "skeleton", display_name: undefined, access: "blocked_by_barrier" as const,
    playerExposures: ["Lee", "Alex", "Morgan"].map(player => ({ player, distance: 7, rangedLine: true })),
  };
  const snapshot = { ...view, hostiles: [...bystanders, shared] };
  const task = assignment(params).current;
  const frame = projectPerceptionFrame({
    snapshot, blueprintProgress: null, controlRevision: 0, activeExecution: null,
    assignment: task, redactor: new SecretRedactor(),
  });
  const topic = buildDecisionMenu(buildProjectedWorldView(snapshot, null), task).topics.danger;
  for (const summary of [frame.summary_text, topic?.summary]) {
    expect(summary).toMatch(/skeleton #4 .*open line to Morgan \(7\.0m\).*blocked_by_barrier/);
    expect(summary?.match(/#4 /g)).toHaveLength(1);
  }
});

it("keeps delayed indirect hits visible without attributing them to a new swing", () => {
  const { bot, store, sense } = encounter();
  const ref = store.entityRef(4, bot.entities[4]!.uuid);
  const hit = (source: number) =>
    applyDamageEventPacket(
      bot,
      store,
      {
        entityId: 4,
        sourceCauseId: bot.entity.id + 1,
        sourceDirectId: source + 1,
      },
      {},
      {},
    );
  hit(19);
  expect(sense({}).recentDamageDealt).toMatchObject([{ target: "zombie", via: "indirect" }]);
  expect(store.combat.lastDirectHit(ref, 0)).toBeUndefined();
  hit(bot.entity.id);
  hit(20);
  expect(store.combat.lastDirectHit(ref, 0)).toBeDefined();
  expect(store.combat.lastDirectHit(ref, Date.now() + 1_000)).toBeUndefined();
  expect(store.combat.lastDirectHit(store.entityRef(4, "replacement"), 0)).toBeUndefined();
  expect(store.combat.recentDamageDealt(Date.now() + 6_000)).toEqual([]);
  store.combat.resetForBody();
  expect(sense({}).recentDamageDealt).toEqual([]);
});

it("offers immediate aid within the intersection of protection and explicit permissions", () => {
  const { menu, injury } = encounter();
  injury(3, 4);
  const follow = { activity: "follow", partner: "Morgan", quiet: true };
  const ordinary = menu(follow);
  expect(ordinary.actions.get("melee:4")).toMatchObject({ protection: true, urgent: true });
  expect(ordinary.topics.danger).toMatchObject({ urgency: "high", halt_cerebellum: false });
  expect(ordinary.topics.danger?.summary).not.toContain("shared stop");
  expect(ordinary.topics.danger?.summary).not.toContain("automatically");
  expect(ordinary.actions.has("aid_heal:Morgan")).toBe(false);
  expect(ordinary.actions.get("approach:Morgan")).toMatchObject({ protection: true });
  for (const allowed of [["follow"], ["follow", "shoot"], ["hold"]]) {
    const actions = menu({ ...follow, allowed }).actions;
    expect(actions.has("melee:4")).toBe(false);
    expect(actions.has("shoot:4")).toBe(allowed.includes("shoot"));
    expect(actions.has("hold_position")).toBe(true);
  }
});

it("offers a freshly identified attacker without reviving stale companion coordinates", () => {
  const { bot, menu, store, injury, sense } = encounter();
  const params = { activity: "follow", partner: "Morgan" };
  store.mobility.transit.invalidate(bot.entities, bot.entity.id);
  injury(3, 4);
  expect(menu(params).actions.has("melee:4")).toBe(false);
  store.mobility.transit.refresh(4);
  expect(sense(params).players).toHaveLength(0);
  const actions = menu(params).actions;
  expect(actions.get("melee:4")).toMatchObject({ protection: true, urgent: true });
  expect(actions.has("follow:Morgan")).toBe(false);
  expect(actions.has("approach:Morgan")).toBe(false);
  expect(menu({ ...params, protection: "self" }).actions.has("melee:4")).toBe(false);
  expect(menu({ ...params, allowed: ["follow"] }).actions.has("melee:4")).toBe(false);
  store.combat.resetForBody();
  injury(3);
  expect(menu(params).actions.has("melee:4")).toBe(false);
  store.mobility.transit.refresh(3);
  expect(menu(params).actions.has("follow:Morgan")).toBe(true);
});

it("retains one guard anchor through aid, then returns until replaced", () => {
  const { bot, sense, injury, store } = encounter();
  const task = assignment({ activity: "guard", partner: "Morgan" });
  const params = task.current!.params;
  const original = bot.entity.position.clone();
  bot.entities[4]!.position = new Vec3(27, 64, 0);
  const night = sense(params);
  night.hazards.push("dark_area_needs_torch", "lava_nearby");
  task.observe(night, null);
  expect(task.state).toMatchObject({ phase: "guarding", anchor: original });
  for (let i = 0; i < 2; i++) {
    bot.entities[4]!.position = new Vec3(10, 64, 0);
    injury(3, 4);
    bot.entity.position = new Vec3(7, 64, 0);
    task.observe(sense(params), null);
    expect(task.state).toMatchObject({ phase: "assisting", anchor: original });
    store.combat.resetForBody();
    bot.entities[4]!.position = new Vec3(27, 64, 0);
    const safe = sense(params);
    task.observe(safe, null);
    expect(task.state).toMatchObject({ phase: "returning", anchor: original });
    const { options: choices, actions: options } = buildDecisionMenu(
      buildProjectedWorldView(safe, null),
      task.current,
    );
    expect(choices.find((choice) => choice.id.startsWith("visit:"))?.label).toContain(
      "Return to guard post",
    );
    expect(choices.find((choice) => choice.id === "hold_position")?.label).toContain(
      "away from the post",
    );
    expect(options.has("visit:0,64,0")).toBe(true);
    expect(options.has("follow:Morgan")).toBe(false);
    bot.entity.position = original.clone();
    const arrival = task.observe(sense(params), null);
    expect(arrival).toMatchObject({ terminal: false, evidence: expect.stringContaining("guard post") });
    expect(task.state).toMatchObject({ phase: "guarding", anchor: original, result: arrival });
    expect(task.observe(sense(params), null)).toBeUndefined();
  }
  task.accept({
    ...task.current!,
    directive_revision: 2,
    params: { activity: "follow", partner: "Morgan" },
  });
  expect(task.state?.anchor).toBeUndefined();
});

it("keeps the observed return readable without waking a quiet assignment or its successor", () => {
  const { bot, sense } = encounter();
  bot.entities[4]!.position = new Vec3(32, 64, 0);
  const task = assignment({ activity: "guard", quiet: true, radius: 3 });
  const post = bot.entity.position.clone();
  const observe = () => task.observe(sense(task.current!.params), null);
  expect(observe()).toBeUndefined();
  bot.entity.position = post.offset(8, 0, 0);
  expect(observe()).toBeUndefined();
  bot.entity.position = post;
  expect(observe()).toBeUndefined();
  expect(task.progress()).toMatchObject({
    phase: "guarding",
    active: true,
    result: { terminal: false, evidence: expect.stringContaining("guard post") },
  });
  bot.entity.position = post.offset(8, 0, 0);
  observe();
  task.accept({
    ...task.current!,
    directive_revision: 2,
    params: { activity: "guard", destination: post },
  });
  bot.entity.position = post;
  expect(observe()).toBeUndefined();
  expect(task.progress()?.result).toBeUndefined();
});

it("requires a real departure and a supported return to the same guard area", () => {
  const { bot, sense } = encounter();
  bot.entities[4]!.position = new Vec3(32, 64, 0);
  const task = assignment({ activity: "guard", radius: 4 });
  const post = bot.entity.position.clone();
  const read = () => sense(task.current!.params);
  const sample = (overrides = {}) => task.observe({ ...read(), ...overrides }, null);
  expect(sample()).toBeUndefined();
  expect(sample({ destinationUnverified: true })).toBeUndefined();
  expect(sample()).toBeUndefined();
  bot.entity.position = post.offset(4.05, 0, 0);
  expect(sample()).toBeUndefined();
  bot.entity.position = post.offset(3.95, 0, 0);
  expect(sample()).toBeUndefined();
  bot.entity.position = post.offset(-9, 0, 0);
  expect(sample()).toBeUndefined();
  bot.entity.position = post.offset(0, 3, 0);
  expect(sample({ destinationSeparated: true })).toBeUndefined();
  bot.entity.position = post;
  expect(sample({ destinationUnverified: true })).toBeUndefined();
  expect(sample({ controls: { ...read().controls, grounded: false } })).toBeUndefined();
  expect(sample({ hazards: ["on_fire"] })).toBeUndefined();
  const arrival = sample();
  expect(arrival).toMatchObject({ terminal: false, evidence: expect.stringContaining("guard post") });
  expect(task.progress()?.result).toEqual(arrival);
  expect(sample()).toBeUndefined();
});

it("does not attack a same-name substitute or administer unknown splash contents", async () => {
  const { bot, store } = encounter();
  const attack = vi.fn(),
    use = vi.fn();
  Object.assign(bot, {
    attack,
    activateItem: use,
    inventory: { ...bot.inventory, items: () => [{ name: "splash_potion", count: 1 }] },
  });
  const context = {
    worldRecord: store.worldRecord,
    unreachable: new UnreachableBlocks(),
    store,
    isCancelled: () => false,
  };
  for (const action of ["shoot", "melee"] as const) {
    const result = await executeAtomicAction(bot, { action, entity_id: 25, target: "zombie" }, context);
    expect(result.ok).toBe(false);
  }
  const aid = await executeAtomicAction(bot, { action: "aid_heal", player: "Morgan" }, context);
  expect(aid.ok).toBe(false);
  expect(attack).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
});

it("yields once for a new flank and honors the next selection without switching enemies", async () => {
  const { bot, store } = encounter();
  const target = bot.entities[4]!;
  const other = replacementEntity(target, { id: 5, uuid: "uuid-5", position: new Vec3(10, 64, 1) });
  bot.entities[5] = other;
  target.position = new Vec3(7, 64, 0);
  const attack = vi.fn();
  const move = vi.fn((goal) => {
    if (goal) other.position = new Vec3(0,64,2);
  });
  Object.assign(bot, {
    attack, setControlState: vi.fn(), clearControlStates: vi.fn(),
    pathfinder: { setGoal: move, setMovements: vi.fn() },
    inventory: { ...bot.inventory, items: () => [] },
  });
  const strike = () => executeAtomicAction(bot, {action:"melee", entity_id:4}, {
    worldRecord: store.worldRecord, unreachable: new UnreachableBlocks(), store,
    isCancelled: () => false,
  });
  const first = await strike();
  expect(first).toMatchObject({ ok:false, disposition:"benign",data:{flank_exposed:true, swings:0} });
  expect(attack).not.toHaveBeenCalled();

  move.mockImplementation((goal) => {
    if (goal) target.position = new Vec3(2,64,0);
  });
  attack.mockImplementation(() => {
    target.isValid = false;
  });
  const second = await strike();
  expect(second).toMatchObject({ok:false, data:{flank_exposed:false, swings:1,damage_observed:false}});
  expect(attack.mock.calls).toEqual([[target]]);
});

it("hands back a distant pursuit after another opponent hurts the designated companion", async () => {
  const { bot, store, menu, injury } = encounter();
  bot.entities[5] = replacementEntity(bot.entities[4]!, {
    id: 5, uuid: "uuid-5", position: new Vec3(7, 64, 0),
  });
  const attack = vi.fn();
  const move = (goal:unknown) => { if(goal) injury(3,5); };
  Object.assign(bot,{attack, setControlState:vi.fn(),clearControlStates:vi.fn(),
    pathfinder:{setGoal:move,setMovements:vi.fn()},inventory:{...bot.inventory,items:()=>[]}});
  const result = await executeAtomicAction(bot,{action:"melee",entity_id:4},{
    worldRecord:store.worldRecord,unreachable:new UnreachableBlocks(),store,protectedPartner:"Morgan",
    isCancelled:()=>false,
  });
  expect(result).toMatchObject({ok:false,disposition:"benign",data:{interrupted_for_aid:true}});
  expect(attack).not.toHaveBeenCalled();
  const active = menu({activity:"follow",partner:"Morgan"}).actions;
  const targets = [...active.keys()].filter(id=>id.startsWith("melee:"));
  expect(targets).toEqual(["melee:5","melee:4"]);
  expect(active.get("melee:5")).toMatchObject({urgent:true});
  expect(menu({activity:"follow",partner:"Morgan",allowed:["follow"]}).actions.has("melee:5")).toBe(false);
});

it("releases pursuit when the selected target falls off a ledge", async () => {
  const { bot, store } = encounter();
  bot.__setBlock(2,63,0,"air");
  const target = bot.entities[4]!;
  const goals: unknown[] = [];
  const move = (goal: unknown) => {
    goals.push(goal);
    if (goal) target.position = new Vec3(2,60,0);
  };
  const attack = vi.fn();
  Object.assign(bot, {
    attack, setControlState: vi.fn(), clearControlStates: vi.fn(),
    pathfinder:{setGoal:move,setMovements:vi.fn()},
    inventory: { ...bot.inventory, items: () => [] },
  });
  const result = await executeAtomicAction(bot, {action:"melee", entity_id:4}, {
    worldRecord: store.worldRecord, unreachable:new UnreachableBlocks(), store,
    isCancelled: () => false,
  });
  expect(result).toMatchObject({ok:false,data:{unsafe_drop:true, swings:0}});
  expect(goals.at(-1)).toBeNull();
  expect(attack).not.toHaveBeenCalled();
});

it("revokes an outstanding submission before a replacement takes input and cancels a bow without release", async () => {
  const { bot } = encounter();
  Object.assign(bot, {
    quickBarSlot: 4,
    setQuickBarSlot: vi.fn(),
    activateItem: vi.fn(),
    deactivateItem: vi.fn(),
  });
  const arbiter = new BodyArbiter();
  const project = new WorldProject("", "test");
  const action = new ActionAttempt({ action: "mine", pos: new Vec3(1, 64, 0) }, (op) =>
    project.submit(bot, op),
  );
  const finished = vi.fn();
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  arbiter.startCerebellumTask(
    bot,
    "mine",
    async ({ signal, isCancelled, finish }) => {
      const draw = beginItemUse(bot, "draw");
      await action.run(async () => {
        action.submit(isCancelled);
        await wait;
        expect(draw.release()).toBe(false);
        return { ok: true, summary: "Late acknowledgment" };
      }, signal);
      finish(true, "done");
    },
    { onFinished: finished },
  );
  vi.mocked(bot.deactivateItem).mockClear();
  arbiter.startReflex(bot, "survival", () => () => {});
  expect(bot.setQuickBarSlot).toHaveBeenCalledWith(5);
  expect(bot.deactivateItem).not.toHaveBeenCalled();
  expect(project.summary().pending[0]?.effect).toBe("unknown");
  resume();
  await wait;
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  expect(arbiter.isReflexActive()).toBe(true);
});

it("keeps server attribution by target when a long exchange overlaps other encounters", () => {
  const { store } = encounter();
  const record = (
    id: number,
    ref: string,
    atMs: number,
    via: "direct" | "indirect" | "unknown" = "direct",
  ) => store.combat.recordDamageDealt({ targetId: id, targetRef: ref, target: "wolf", atMs, via });
  record(5, "near", 1000, "indirect");
  for (let i = 0; i < 16; i++) record(4, "v", 1500 + i * 625);
  store.combat.recordDeath({}, "v", 11100);
  record(4, "other", 11200, "unknown");
  const review = store.combat.recentCombat(12000);
  expect(review).toMatchObject([
    { target_ref: "near", hits_by_you: 1, indirect_hits: 1 },
    {
      target_ref: "v",
      hits_by_you: 16,
      direct_hits: 16,
      first_hit_at_ms: 1500,
      last_hit_at_ms: 10875,
      death_observed_at_ms: 11100,
    },
    { target_ref: "other", hits_by_you: 1, unknown_hits: 1 },
  ]);
  expect(review[2]).not.toHaveProperty("death_observed_at_ms");
  expect(store.combat.recentDamageDealt(12000)).toHaveLength(4);
  expect(store.combat.lastDirectHit("near", 0)).toBeUndefined();
  store.combat.resetForBody();
  expect(store.combat.recentCombat(12000)).toEqual([]);
});

it("bounds both event storage and report size without giving old IDs priority", () => {
  const { store } = encounter();
  for (let i = 0; i < 160; i++) {
    const targetId = i % 2;
    store.combat.recordDamageDealt({
      targetId,
      targetRef: "v" + targetId,
      target: "wolf",
      atMs: 1_000 + i,
      via: "direct",
    });
  }
  const reports = store.combat.recentCombat(3_000);
  expect(reports).toHaveLength(2);
  for (const report of reports) {
    expect(report.hits_by_you).toBe(64);
    expect(report.count_scope).toContain("128");
    expect(report.count_scope).toContain("30s");
  }
  for (let id = 3; id < 16; id++)
    store.combat.recordDamageDealt({
      targetId: id,
      targetRef: "v" + id,
      target: "wolf",
      atMs: 2000 + id,
      via: "direct",
    });
  store.combat.recordDamageDealt({
    targetId: 0,
    targetRef: "v0",
    target: "wolf",
    atMs: 2200,
    via: "direct",
  });
  const later = store.combat.recentCombat(3000);
  expect(later).toHaveLength(12);
  expect(later.at(-1)).toMatchObject({ target_ref: "v0", hits_by_you: 58, last_hit_at_ms: 2200 });
  expect(later.some((r) => r.target_ref === "v1")).toBe(false);
});

it("distinguishes two partial combat windows with the same count", () => {
  const { store } = encounter();
  for (const atMs of [1000, 1700, 18000, 18700]) {
    store.combat.recordDamageDealt({ targetId: 4, targetRef: "v", target: "wolf", atMs, via: "direct" });
  }
  const review = (now: number) => store.combat.recentCombat(now)[0];
  expect(review(19_000)).toMatchObject({
    hits_by_you: 4, first_hit_at_ms: 1000, last_hit_at_ms: 18700,
  });
  expect(review(32_000)).toMatchObject({
    hits_by_you: 2, first_hit_at_ms: 18000, last_hit_at_ms: 18700,
  });
  expect(review(49_000)).toBeUndefined();
});

it("exposes a server-confirmed shield block separately from raising, cooldown or breakage", () => {
  const { bot, store, sense } = encounter();
  const status = (entityId: number, entityStatus: number) =>
    handleCooldownAndStatusPacket(bot, store, "entity_status", { entityId, entityStatus }, {});
  status(3, 29);
  status(bot.entity.id, 30);
  expect(sense({}).recentDefense?.last_shield_block_at_ms).toBeUndefined();
  status(bot.entity.id, 29);
  expect(sense({}).recentDefense?.last_shield_block_at_ms).toBeGreaterThan(0);
  store.resetBody();
  expect(sense({}).recentDefense?.last_shield_block_at_ms).toBeUndefined();
});

it("keeps an observed death separate from a despawn and from a reused entity ID", async () => {
  const { bot, store, menu } = encounter();
  const events = new EventEmitter();
  Object.assign(bot, {
    on: events.on.bind(events),
    off: events.off.bind(events),
    once: events.once.bind(events),
    attack: vi.fn(),
  });
  const detach = attachWorldEventIngest(bot, store);
  const params = { activity: "follow", partner: "Morgan" };
  const victim = bot.entities[4]!;
  const hit = { entityId: 4, sourceCauseId: bot.entity.id + 1, sourceDirectId: bot.entity.id + 1 };
  applyDamageEventPacket(bot, store, hit, {}, {});
  applyDamageEventPacket(bot, store, hit, {}, {});
  const report = () => executeWorldQuery({ kind: "entities" }, { bot, store }).data.recent_combat;
  events.emit("entityGone", victim);
  expect(report()).toMatchObject([{ entity_id: 4, hits_by_you: 2 }]);
  expect(JSON.stringify(report())).not.toContain("death_observed");
  events.emit("entityDead", victim);
  expect(report()).toMatchObject([{ death_observed_at_ms: expect.any(Number) }]);
  expect(menu(params).actions.has("melee:4")).toBe(false);
  const outcome = await executeAtomicAction(
    bot,
    { action: "melee", entity_id: 4 },
    {
      store,
      worldRecord: store.worldRecord,
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    },
  );
  expect(outcome.ok).toBe(false);
  expect(bot.attack).not.toHaveBeenCalled();
  bot.entities[4] = replacementEntity(victim, { uuid: "replacement" });
  expect(menu(params).actions.has("melee:4")).toBe(true);
  expect(store.combat.lastDirectHit(store.entityRef(4, "replacement"), 0)).toBeUndefined();
  detach();
  events.emit("entityDead", bot.entities[4]);
  expect(store.combat.observedDeath(bot.entities[4]!, store.entityRef(4, "replacement"))).toBe(false);
  expect(store.combat.recentCombat(Date.now() + 31_000)).toEqual([]);
  store.combat.resetForBody();
  expect(report()).toBeUndefined();
});

it("offers the same safe landing for a gift and food aid, restoring both after a hazard clears", () => {
  const { bot, menu, injury } = encounter();
  bot.entities[3]!.position = new Vec3(1.8, 64, 0);
  const params = {
    activity: "follow",
    partner: "Morgan",
    material: "cooked_beef",
    allowed: ["give", "aid_heal", "follow"],
  };
  injury(3, 4);
  const choices = () => [...menu(params).actions.keys()].filter((id) => /^(give|aid_heal):/.test(id));
  const initial = choices();
  expect(initial.sort()).toEqual(["aid_heal:Morgan", "give:Morgan:cooked_beef"]);
  bot.__setBlock(2, 63, 0, "hopper");
  expect(choices()).toEqual([]);
  bot.__setBlock(2, 63, 0, "stone");
  expect(choices().sort()).toEqual(initial);
});

it("sends a supply once per observed injury and rejects a stale aid option at the throw", async () => {
  const { bot, store, menu, injury } = encounter();
  const params = { activity: "guard", partner: "Morgan" };
  const partner = bot.entities[3]!;
  partner.position = new Vec3(1.8, 64, 0);
  const events = new EventEmitter();
  const clickWindow = vi.fn(async (slot: number) => {
    const food = bot.inventory.slots[slot]!;
    food.count--;
    const drop = { id: 99, position: bot.entity.position, getDroppedItem: () => ({ ...food, count: 1 }) };
    events.emit("itemDrop", drop);
    events.emit("playerCollect", partner, drop);
  });
  Object.assign(bot, {
    on: events.on.bind(events),
    off: events.off.bind(events),
    clickWindow,
    look: async (yaw: number, pitch: number) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    waitForTicks: async () => {},
  });
  const send = () =>
    executeAtomicAction(
      bot,
      { action: "aid_heal", player: "Morgan" },
      {
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        autonomous: true,
        onSubmitted: vi.fn(),
        isCancelled: () => false,
      },
    );
  injury(3, 4);
  expect(menu(params).actions.has("aid_heal:Morgan")).toBe(true);
  expect(await send()).toMatchObject({ ok: true, deliveryStatus: "confirmed_received" });
  expect(menu(params).actions.has("aid_heal:Morgan")).toBe(false);
  expect((await send()).ok).toBe(false);
  expect(clickWindow).toHaveBeenCalledTimes(1);
  expect(menu(params).actions.has("melee:4")).toBe(true);
  injury(3, 4);
  expect(menu(params).actions.has("aid_heal:Morgan")).toBe(true);
});

it("makes a narrow escort and a dropped companion visible without granting either attack", () => {
  const { menu, sense } = encounter();
  const strict = { partner: "Morgan", allowed: ["follow"] };
  const view = sense(strict);
  const task = assignment(strict);
  expect(task.observe(view, null)).toMatchObject({
    terminal: false,
    evidence: expect.stringContaining("Attacks and aid for Morgan are excluded"),
  });
  expect(task.state?.limit).toContain('activity="follow"');
  expect(task.observe(view, null)).toBeUndefined();
  expect(menu(strict).actions.has("melee:4")).toBe(false);
  task.accept({ ...task.current!, directive_revision: 2, params: strict });
  expect(task.observe(view, null)).toBeUndefined();
  task.accept({ ...task.current!, directive_revision: 3, params: { activity: "guard" } });
  expect(task.observe(view, null)?.evidence).toContain("no longer covers Morgan");
  expect(task.activeParams?.partner).toBeUndefined();
  expect(task.observe(view, null)).toBeUndefined();
  task.accept({
    ...task.current!,
    directive_revision: 4,
    params: { activity: "guard", partner: "Morgan" },
  });
  expect(task.observe(view, null)).toBeUndefined();
  expect(task.state).toMatchObject({ partner: "Morgan", protection: "assist" });
  task.cancel();
  task.accept({ params: { activity: "guard" }, directive_revision: 6, created_at_ms: 0, intent: "Wait", rules: [] });
  expect(task.observe(view, null)).toBeUndefined();
});

it("reports the actual scope for any restricted companion activity without changing the limits", () => {
  const { sense, menu } = encounter();
  for (const activity of ["guard", "follow"]) {
    const params = { activity, partner: "Morgan", allowed: ["follow", "hold", "approach"] };
    const task = assignment(params);
    expect(task.state).toMatchObject({
      allowed: params.allowed,
      limit: expect.stringContaining("Attacks and aid for Morgan are excluded"),
    });
    expect(task.observe(sense(params), null)?.terminal).toBe(false);
    expect(menu(params).actions.has("melee:4")).toBe(false);
    for (const action of ["melee", "shoot", "aid_heal"]) {
      const partial = assignment({ ...params, allowed: [...params.allowed, action] });
      expect(partial.state?.limit).toBeUndefined();
    }
    expect(assignment({ ...params, protection: "self" }).state?.limit).toBeUndefined();
    const quiet = assignment({ ...params, quiet: true });
    expect(quiet.observe(sense(params), null)).toBeUndefined();
    expect(quiet.state?.limit).toBeDefined();
  }
});

it("can escort with an authorized delivery, then reports the work area and verified transfer separately", () => {
  const { bot, sense, menu } = encounter();
  delete bot.entities[4];
  bot.__setBlock(22, 63, 0, "stone");
  const target = new Vec3(24, 64, 0);
  const params = {
    activity: "follow",
    partner: "Morgan",
    destination: { x: 22, y: 64, z: 0 },
    transfer: "store",
    material: "torch",
    count: 3,
    target,
  };
  const task = assignment(params);
  const actions = menu(params).actions;
  expect(actions.has("follow:Morgan")).toBe(true);
  expect([...actions.keys()].some((id) => id.includes("take:"))).toBe(false);
  expect(menu({ ...params, allowed: ["chest"] }).actions.has("follow:Morgan")).toBe(false);
  expect(task.observe(sense(params), null)).toBeUndefined();
  bot.entity.position = new Vec3(22, 64, 0);
  const here = sense(params);
  expect(task.observe(here, null)).toMatchObject({
    terminal: false,
    evidence: expect.stringMatching(/work area/),
  });
  expect(task.observe(here, null)).toBeUndefined();
  expect(task.activeParams?.transfer).toBe("store");
  task.recordTransfer(
    task.activeParams!,
    { action: "chest", mode: "store", pos: target, target: "torch", count: 3 },
    { torch: 3 },
    ["block:24,64,0"],
  );
  expect(task.observe(here, null)).toMatchObject({
    terminal: true,
    evidence: expect.stringContaining("3 torch"),
  });
});

it("reports only shared sustained pauses after travel and never treats one as completion", () => {
  const { bot, sense } = encounter();
  delete bot.entities[4];
  const params = { activity: "follow", partner: "Morgan" };
  const task = assignment(params);
  const player = bot.entities[3]!;
  let now = Date.now();
  const step = (x: number, dy = 0, elapsed = 1000) => {
    bot.entity.position = new Vec3(x, 64, 0);
    player.position = new Vec3(x + 2, 64 + dy, 0);
    const view = sense(params);
    return task.observe({ ...view, nowMs: (now += elapsed) }, null);
  };
  for (let n = 0; n < 6; n++) expect(step(1)).toBeUndefined();
  for (let x = 2; x <= 19; x++) expect(step(x)).toBeUndefined();
  for (let n = 0; n < 5; n++) expect(step(19, 3)).toBeUndefined();
  expect(step(19)).toBeUndefined();
  expect(step(19)).toBeUndefined();
  expect(step(20)).toBeUndefined();
  expect(step(20, 0, 3100)).toBeUndefined();
  for (let x = 21; x <= 30; x++) expect(step(x)).toBeUndefined();
  expect(step(30)).toBeUndefined();
  expect(step(30)).toBeUndefined();
  expect(step(30)).toMatchObject({ terminal: false, evidence: expect.stringContaining("Morgan") });
  for (let n = 0; n < 30; n++) expect(step(30)).toBeUndefined();
  expect(task.activeParams?.partner).toBe("Morgan");
  for (let x = 31; x <= 46; x++) expect(step(x)).toBeUndefined();
  expect(task.state?.result).toBeUndefined();
  expect(step(46, 0, 3000)?.terminal).toBe(false);
});

it.each([
  { reviewed: false, returned: false },
  { reviewed: true, returned: false },
  { reviewed: false, returned: true },
  { reviewed: true, returned: true },
])(
  "resolves only the original late pickup (reviewed=$reviewed, returned=$returned)",
  async ({ reviewed, returned }) => {
    const { bot } = encounter();
    const project = new WorldProject("", "test");
    const give = new ActionAttempt(
      { action: "give", player: "Morgan", target: "torch", count: 1 },
      (op, id) => project.submit(bot, op, "give:Morgan", id),
    );
    const stop = new AbortController();
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const delivering = give.run(async () => {
      give.submit(() => false);
      await wait;
      if (returned) return {
        ok: false,
        effect: "no_effect",
        summary: "Recollected",
        data: { received: 0, returned: 1, tossed: 1 },
      };
      return {
        ok: true,
        summary: "Matched pickup",
        deliveryStatus: "confirmed_received",
        data: { receipt_confirmed: true, received: 1, tossed: 1 },
      };
    }, stop.signal);
    stop.abort();
    expect(project.summary().pending).toMatchObject([{ attempt_id: give.id, effect: "unknown" }]);
    if (reviewed) project.update("Player checked.", give.id);
    const other = project.submit(bot, { action: "mine", pos: new Vec3(34, 64, -91) }, "mine");
    resume();
    await delivering;
    expect(project.summary().pending).toMatchObject([{ attempt_id: other.attemptId }]);
    expect(project.summary().recent).toMatchObject([
      {
        attempt_id: give.id,
        effect: reviewed ? "unknown" : returned ? "no_effect" : "confirmed",
        status: reviewed ? "reviewed" : "reconciled",
      },
    ]);
  },
);

it("shows one interrupted handoff in both perceptions and social reads without claiming healing", () => {
  const { bot, store, sense } = encounter();
  let activity: "guard" | "follow" = "follow";
  const project = new WorldProject("", "test", () => ({ activity, partner: "Morgan" }));
  const submit = project.submit(bot, { action: "aid_heal", player: "Morgan" }, "aid_heal:Morgan");
  submit(false, "Interrupted.", "unknown");
  activity = "guard";
  expect(project.recentHandoffs()).toMatchObject([{ effect: "unknown", player: "Morgan" }]);
  submit(true, "Morgan picked up bread.", "confirmed", { receipt_confirmed: true });
  const recentHandoffs = project.recentHandoffs();
  expect(recentHandoffs).toEqual([{
    attempt_id: submit.attemptId,
    at_ms: expect.any(Number),
    action: "aid_heal",
    activity_at_submission: "follow",
    player: "Morgan",
    effect: "confirmed",
    detail: "Morgan picked up bread.",
  }]);
  const input = {
    snapshot: sense({ activity }),
    controlRevision: 3,
    blueprintProgress: null,
    activeExecution: null,
    redactor: new SecretRedactor(),
    recentHandoffs,
  };
  expect(projectBrainView(input, store.lastDeath).state).toHaveProperty("recent_handoffs", recentHandoffs);
  expect(projectPerceptionFrame(input).state).toHaveProperty("recent_handoffs", recentHandoffs);
  for (const kind of ["entities", "players"]) {
    const result = executeWorldQuery({ kind }, { bot, store, recentHandoffs });
    expect(result.data.recent_handoffs).toEqual(recentHandoffs);
  }
  expect(project.recentHandoffs(Date.now() + 31_000)).toEqual([]);
  expect(project.summary().pending).toEqual([]);
  expect(project.summary().recent).toHaveLength(1);
});

it("reports real joint travel on a name-only assignment without silently granting protection", () => {
  const { bot, sense, menu, injury, store } = encounter();
  const params = { partner: "Morgan" };
  injury(3);
  const actions = menu(params).actions;
  expect(actions.get("approach:Morgan")?.protection).not.toBe(true);
  expect(actions.has("aid_heal:Morgan")).toBe(false);
  const follow = actions.get("follow:Morgan")!.operation;
  store.combat.resetForBody();
  delete bot.entities[4];
  const task = assignment(params);
  const delivery = assignment({ ...params, material: "torch", allowed: ["give"] });
  let now = Date.now() + 15_000;
  const walk = (x: number) => {
    bot.entity.position = new Vec3(x, 64, 0);
    bot.entities[3]!.position = new Vec3(x + 2, 64, 0);
    const view = { ...sense(params), nowMs: (now += 1000) };
    expect(delivery.observe(view, null)).toBeUndefined();
    return task.observe(view, null, { operation: follow });
  };
  // A name alone has not established any movement or granted a combat role.
  expect(task.observe(sense(params), null)).toBeUndefined();
  expect(walk(1)).toMatchObject({
    terminal: false,
    evidence: expect.stringContaining('activity="follow"'),
  });
  for (let x = 2; x <= 11; x++) expect(walk(x)).toBeUndefined();
  expect(walk(11)).toBeUndefined();
  expect(walk(11)).toBeUndefined();
  expect(walk(11)).toMatchObject({ terminal: false, evidence: expect.stringContaining("stopped near") });
  for (let i = 0; i < 12; i++) expect(walk(11)).toBeUndefined();
  expect(task.state?.protection).toBeUndefined();
  expect(task.completed).toBe(false);
  task.accept({ ...task.current!, directive_revision: 2, params });
  expect(walk(12)).toBeUndefined();
  task.cancel();
  expect(walk(18)).toBeUndefined();
});
