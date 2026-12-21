import { simulatedNavigation } from "./fixtures/navigation.js";
import { expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { resolveChoice } from "../src/interface/choices.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { CerebellumExecutor } from "../src/policy/cerebellum/executor.js";
import { BodyArbiter } from "../src/action/arbiter.js";
import { executeAtomicAction } from "../src/action/space.js";
import { selectActionTarget } from "../src/action/target.js";
import { beginItemUse, hasItemUse } from "../src/action/skills/primitives/item_use.js";
import { applyDamageEventPacket, captureSalientPacketStimulus, handleCooldownAndStatusPacket } from "../src/observation/ingest/packet_combat.js";
import { evaluateTacticalPositions } from "../src/observation/read/tactical_terrain.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView, projectThreats } from "../src/projection/perception_frame.js";
import { FOLLOW_DISTANCE } from "../src/shared/activity.js";
import { actionContext, assignment } from "./fixtures/activity.js";
import { alignedEscort, equipment, escortLane, replacementEntity } from "./fixtures/encounter.js";

const peaceful = { activity: "follow", partner: "Morgan", allow_attacks: false };

it("compares concurrent exposure without assigning every injury to the latest attacker", () => {
  const { bot, menu, injury, store } = escortLane();
  bot.entities[5] = replacementEntity(bot.entities[4]!, {
    name: "zombie", id: 5, uuid: "uuid-5",
    position: new Vec3(4.5, 64, 0.5), equipment: [],
  });
  store.combat.updateEntityCombatMeta(4, { handActive: true });
  const task = { ...peaceful, allow_attacks: true };
  const label = (id: string) => menu(task).options.find(option => option.id === id)?.label;
  injury(3, 4);
  injury(3, 5);
  injury(3, 4);
  expect(label("melee:4")).toContain("hit Morgan ×2");
  expect(label("melee:5")).toContain("hit Morgan ");
  expect(label("melee:5")).not.toContain("×2");
  expect(label("melee:5")).toContain("1 other open line to Morgan");
  expect(label("shield:4")).toContain("Morgan");
  expect(label("shield:4")).toContain("switching lowers");
  expect(label("reposition")).toContain("Morgan");
  const summary = menu(task).topics.danger?.summary;
  expect(summary).toContain("hit Morgan");
  expect(summary).toContain("drawing");
  bot.entities[4] = replacementEntity(bot.entities[4]!, { uuid: "replacement" });
  expect(label("melee:4")).not.toContain("hit Morgan");
  bot.__setBlock(7, 65, 0, "stone");
  expect(label("melee:5")).not.toContain("other open line");
});

it("compares same-kind contacts again after a knockback without choosing whom to pursue", () => {
  const { bot, menu } = escortLane();
  const task = { ...peaceful, allow_attacks: true };
  const first = bot.entities[4]!;
  Object.assign(first, { name: "zombie", equipment: [], position: new Vec3(4.5, 64, 0.5) });
  const other = replacementEntity(first, { id: 5, uuid: "uuid-5", position: new Vec3(2.5, 64, 2.5) });
  bot.entities[5] = other;
  const label = (id: number) => menu(task).options.find(o => o.id === "melee:" + id)?.label;
  expect(label(4)).toContain("#5");
  expect(label(4)).not.toContain("closest");
  expect(label(4)).not.toContain("closer");
  expect(label(5)).not.toContain("closer");
  other.position.z += 0.04;
  expect(label(5)).not.toMatch(/closest|farther/);
  first.position.x = 9.5;
  expect(label(4)).toContain("#5 closer to Morgan (2.0m)");
  expect(label(4)).toContain("within your reach");
  expect(label(5)).toContain("#4");
  expect(label(5)).toContain("approach at least");
  expect(label(5)).toMatch(/^Intercept .*closest.*Morgan/);
  expect(label(4)).toMatch(/^Press .*farther.*Morgan/);
  expect(menu(task).actions.get("melee:4")?.operation).toMatchObject({ params: { entity_id: 4 } });
  expect(menu(task).actions.get("melee:5")?.operation).toMatchObject({ params: { entity_id: 5 } });
  expect(menu(peaceful).actions.has("melee:5")).toBe(false);
  other.position.z = 13;
  expect(label(4)).not.toContain("#5");
});

it.each([[1, 0], [0, 1], [-1, 0], [0, -1]])(
  "compares a direct close against a prompt interception along %s,%s", (x, z) => {
    const { bot, menu } = escortLane();
    const task = { ...peaceful, allow_attacks: true };
    const origin = new Vec3(2.5, 64, 0.5);
    bot.entity.position = origin.offset(2 * x, 0, 2 * z);
    const first = bot.entities[4]!;
    Object.assign(first, { name: "zombie", equipment: [], position: origin.offset(7 * x, 0, 7 * z) });
    bot.entities[5] = replacementEntity(first, {
      id: 5, uuid: "uuid-5", position: origin.offset(-4 * x, 0, -4 * z),
    });
    const option = (id: string) => menu(task).options.find(o => o.id === id);
    const press = option("melee:4")!;
    const intercept = option("melee:5")!;
    expect(intercept.preempt_hysteresis).toBe(true);
    expect(press.label).toMatch(/^Press #4 .*Morgan/);
    expect(press.label).toMatch(/closing straight in.*~3\.7m from Morgan, ~7\.7m from #5/i);
    expect(press.preempt_hysteresis).toBe(false);
    expect(intercept.label).toMatch(/^Intercept #5.*Morgan/);
    expect(option("shoot:4")?.label).not.toMatch(/closing straight in/i);
    expect(option("shoot:5")?.preempt_hysteresis).toBe(true);
    first.position = bot.entity.position.offset(2.5 * x, 0, 2.5 * z);
    expect(option("melee:4")?.label).not.toMatch(/closing straight in/i);
    first.position = origin.offset(4 * x, 0, 4 * z);
    expect(option("melee:5")?.preempt_hysteresis).toBe(false);
    expect(menu(peaceful).actions.has("melee:5")).toBe(false);
  },
);

it.each([[1, 0], [0, 1], [-1, 0], [0, -1]])(
  "keeps an interception available when only the avatar remains exposed to the previous target along %s,%s",
  (x, z) => {
    const { bot, menu } = escortLane();
    const task = { ...peaceful, allow_attacks: true };
    const origin = bot.entities[3]!.position;
    const along = (distance: number) => origin.offset(distance * x, 0, distance * z);
    bot.entity.position = along(4);
    const first = bot.entities[4]!;
    Object.assign(first, { name: "zombie", equipment: [], position: along(7.3) });
    bot.entities[5] = replacementEntity(first, { id: 5, uuid: "uuid-5", position: along(-4.5) });
    const options = () => menu(task).options;
    const intercept = () => options().find(o => o.id === "melee:5");
    expect(intercept()?.preempt_hysteresis).toBe(true);
    first.position = along(8);
    expect(intercept()?.preempt_hysteresis).toBe(true);
    expect(intercept()?.label).toMatch(/Intercept #5.*Morgan.*#4.*from you/);
    expect(options().find(o => o.id === "melee:4")?.label).toMatch(/#4.*you.*#5.*Morgan/);
    expect(menu({ ...task, protection: "self" }).actions.has("melee:5")).toBe(false);
    expect(menu(peaceful).actions.has("melee:5")).toBe(false);
    first.isValid = false;
    expect(intercept()?.preempt_hysteresis).toBe(false);
    expect(intercept()?.label).not.toContain("#4");
  },
);

it("compares target motion against one partner position after an observed direct hit", () => {
  const { bot, menu, store } = escortLane();
  const task = { ...peaceful, allow_attacks: true };
  const partner = bot.entities[3]!;
  const first = bot.entities[4]!;
  Object.assign(first, { name: "zombie", equipment: [], position: partner.position.offset(3, 0, 0) });
  bot.entities[5] = replacementEntity(first, {
    id: 5, uuid: "uuid-5", position: partner.position.offset(-2, 0, 0),
  });
  const summary = () => menu(task).topics.danger?.summary;
  const hit = (direct: number) => applyDamageEventPacket(bot, store, {
    entityId: 4, sourceCauseId: bot.entity.id + 1, sourceDirectId: direct + 1,
  }, {}, {});
  hit(12);
  first.position.x += 1;
  expect(summary()).not.toContain("since your hit");
  hit(bot.entity.id);
  partner.position.x += 1;
  expect(summary()).not.toContain("since your hit");
  first.position.x += 2;
  expect(summary()).toContain("moved 2.0m farther from Morgan's current position since your hit");
  expect(summary()?.match(/since your hit/g)).toHaveLength(1);
  first.position.x -= 3;
  expect(summary()).toContain("moved 1.0m closer");
  bot.entities[4] = replacementEntity(first, { uuid: "fresh" });
  expect(summary()).not.toContain("since your hit");
});

it("requires a post-contact observation to renew a contested pursuit even in the same millisecond", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { bot, store, menu } = escortLane();
    const plan = new BlueprintBuilder();
    const params = { ...peaceful, allow_attacks: true };
    const task = assignment(params, store.combat);
    const first = bot.entities[4]!;
    const other = replacementEntity(first, {
      id: 5, uuid: "uuid-5", name: "zombie", position: new Vec3(2.5, 64, 2.5), equipment: [],
    });
    bot.entities[other.id] = other;
    const hit = (via: "direct" | "indirect") => store.combat.recordDamageDealt({
      targetId: first.id, targetRef: store.entityRef(first.id, first.uuid)!, target: first.name!, via, atMs: Date.now(),
    });
    const choose = (frame: ReturnType<typeof menu>, id: string) =>
      resolveChoice({
        sequence: 1, control_revision: 0, source_perception_sequence: 1, directive_revision: 1,
        valid_until_ms: Date.now() + 2000,
        payload: { mode: "discrete", params: {}, option_id: id, axis_choices: {} },
      }, frame, task, bot, store, plan, Date.now());
    const before = menu(params);
    hit("indirect");
    expect(choose(before, "melee:4")).toMatchObject({ choice: { id: "melee:4" } });
    hit("direct");
    expect(choose(before, "melee:4")).toMatchObject({ rejection: { status: "stale_dropped" } });
    expect(choose(before, "melee:5")).toMatchObject({ choice: { id: "melee:5" } });

    const after = menu(params);
    const followUp = "melee:4:follow_up";
    expect(choose(after, followUp)).toMatchObject({ choice: { id: followUp } });
    hit("direct");
    expect(choose(after, followUp)).toMatchObject({ rejection: { status: "stale_dropped" } });
    expect(choose(menu(params), followUp)).toMatchObject({ choice: { id: followUp } });
    other.position.z += 18;
    expect(choose(after, followUp)).toMatchObject({ choice: { id: followUp } });
  } finally {
    vi.useRealTimers();
  }
});

it("offers a fresh follow-up only for a real hit with competing exposure", () => {
  const { bot, store, menu } = escortLane();
  const task = { ...peaceful, allow_attacks: true };
  const first = bot.entities[4]!;
  bot.entities[5] = replacementEntity(first, {
    id: 5, uuid: "uuid-5", name: "zombie", position: new Vec3(2.5, 64, 2.5), equipment: [],
  });
  const hit = (via: "direct" | "indirect") => store.combat.recordDamageDealt({
    targetId: first.id, targetRef: store.entityRef(first.id, first.uuid)!, target: first.name!, via, atMs: Date.now(),
  });
  const followUp = "melee:4:follow_up";
  hit("indirect");
  expect(menu(task).actions.has(followUp)).toBe(false);
  hit("direct");
  const next = menu(task);
  expect(next.actions.has("melee:4")).toBe(false);
  expect(next.actions.get(followUp)?.operation).toMatchObject({ params: { action: "melee", entity_id: 4 } });
  expect(next.options.find(o => o.id === followUp)?.label).toContain("you hit it");
  expect(next.options.find(o => o.id === followUp)?.label).not.toContain("Follow up your hit");
  expect(next.actions.has("melee:5")).toBe(true);
  expect(menu(peaceful).actions.has(followUp)).toBe(false);
  expect(menu({ ...task, protection: "self" }).actions.has(followUp)).toBe(false);
  bot.entities[5]!.position.z += 18;
  expect(menu(task).actions.has("melee:4")).toBe(true);
  bot.entities[5]!.position.z -= 18;
  bot.entities[4] = replacementEntity(first, { uuid: "replacement" });
  expect(menu(task).actions.has(followUp)).toBe(false);
});

it("compares the nearest other exposure alongside open shots, within the active assignment", () => {
  const { bot, menu } = escortLane();
  const task = { ...peaceful, allow_attacks: true };
  const bow = bot.entities[4]!;
  bot.entities[5] = replacementEntity(bow, {
    id: 5, uuid: "uuid-5", name: "husk", equipment: [], position: new Vec3(2.5, 64, 1.5),
  });
  bot.entities[6] = replacementEntity(bow, {
    id: 6, uuid: "uuid-6", position: new Vec3(10.5, 64, 1.5),
  });
  const cover = () => menu(peaceful).options.find(o => o.id === "shield:4")?.label;
  expect(cover()).toContain("#5 closer to Morgan (1.0m)");
  expect(cover()).toContain("1 other open line to Morgan");
  expect(cover()).not.toMatch(/Press|Intercept/);
  const attack = menu(task).options.find(o => o.id === "melee:5");
  expect(attack?.label).toContain("2 other open lines to Morgan");
  expect(attack?.label).toContain("#6");
  const solo = menu({ ...task, protection: "self" });
  expect(solo.options.some(o => o.label.includes("closer to Morgan"))).toBe(false);
  expect(solo.options.some(o => o.label.includes("other open line"))).toBe(false);
  bot.entities[5]!.isValid = false;
  expect(cover()).not.toContain("#5");
});

it("reports attainable shield geometry separately from sight and successful contact", () => {
  const { bot, sense } = escortLane();
  const threat = () => projectThreats(sense(peaceful).hostiles)[0]!;
  expect(threat()).toMatchObject({
    ranged_lines_to: expect.arrayContaining(["Morgan", "Sam"]),
    shield_steps: [{ player: "Morgan", step_m: 1 }],
  });
  bot.entity.position.z = 0.5;
  expect(threat()).toMatchObject({ shield_steps: [{ player: "Morgan", step_m: 0 }] });
  bot.inventory.slots[45] = null;
  expect(threat().ranged_lines_to).toContain("Morgan");
  expect(threat().shield_steps).toBeUndefined();
});

it("keeps protection available without permission to attack, including under an explicit job", () => {
  const { menu, sense } = escortLane();
  const options = menu(peaceful).actions;
  expect([...options.keys()].filter(id => /^(shoot|melee):/.test(id))).toEqual([]);
  expect(options.has("follow:Morgan")).toBe(true);
  expect(options.get("shield:4")?.operation).toMatchObject({
    kind: "act", params: { action: "shield", entity_id: 4, player: "Morgan" },
  });
  expect(assignment(peaceful).state).toMatchObject({ allow_attacks: false });
  expect(sense(peaceful).hostiles[0]?.playerExposures?.[0]?.rangedLine).toBe(true);
  const explicit = menu({ ...peaceful, allowed: ["follow", "shield", "melee", "shoot"] }).actions;
  expect(explicit.has("shield:4")).toBe(true);
  expect([...explicit.keys()].some(id => /^(shoot|melee):/.test(id))).toBe(false);
});

it("keeps a strict follow, self-only protection and absent or unsafe lines out of interposition", () => {
  const { menu, bot } = escortLane();
  const offered = (params: Record<string, unknown>) => menu(params).actions.has("shield:4");
  expect(offered({ ...peaceful, allowed: ["follow"] })).toBe(false);
  expect(offered({ ...peaceful, protection: "self" })).toBe(false);
  expect(offered(peaceful)).toBe(true);
  bot.__setBlock(6, 65, 0, "stone");
  expect(offered(peaceful)).toBe(false);
  bot.__setBlock(6, 65, 0, "air");
  bot.__setBlock(3, 63, 0, "lava");
  bot.__setBlock(4, 63, 0, "lava");
  bot.__setBlock(5, 63, 0, "lava");
  bot.__setBlock(6, 63, 0, "lava");
  expect(offered(peaceful)).toBe(false);
});

it.each(["unarmed", "absent", "unknown", "magic", "distant"] as const)(
  "does not offer a shield without a local blockable shot (%s)",
  reason => {
    const { menu, bot } = escortLane();
    if (reason === "unarmed") bot.inventory.slots[45] = null;
    if (reason === "absent") Reflect.deleteProperty(bot.players.Morgan!, "entity");
    if (reason === "unknown") bot.entities[4]!.equipment = [];
    if (reason === "magic") Object.assign(bot.entities[4]!, { name: "witch", equipment: [{ name: "potion" }] });
    if (reason === "distant") bot.entity.position.z += 8;
    expect(menu(peaceful).actions.has("shield:4")).toBe(false);
  },
);

it.each([
  { action: "melee", entity_id: 4 },
  { action: "shoot", entity_id: 4 },
  { action: "interact", mode: "raycast_left", entity_id: 4 },
  { action: "hunt", target: "beef" },
  { action: "use" },
  { action: "use", slot: 36 },
  { action: "interact", mode: "raycast_right", pos: { x: 3, y: 65, z: 3 } },
] as const)("vetoes direct $action before taking any controls while attacks are disabled", async operation => {
  const { bot } = escortLane();
  const wake = vi.fn(() => Promise.reject(new Error("unexpected wake")));
  const weapon = equipment("crossbow", 36);
  bot.inventory.slots[36] = weapon;
  Object.assign(bot, { isSleeping: true, wake, heldItem: weapon });
  const result = await executeAtomicAction(bot, operation, actionContext({ allowAttacks: false }));
  expect(wake).not.toHaveBeenCalled();
  expect(result).toMatchObject({ ok: false, effect: "not_submitted", summary: expect.stringMatching(/attack/i) });
});

it.each([{ held_item: "crossbow" }, { slot: 36 }])(
  "checks the selected hand for an air click even before equipping it (%o)", async hand => {
    const { bot } = escortLane();
    const equip = vi.fn();
    Object.assign(bot, { heldItem: null, equip });
    bot.inventory.slots[36] = equipment("crossbow", 36);
    bot.inventory.items().push(bot.inventory.slots[36]);
    const request = { action: "interact", mode: "raycast_right", pos: { x: 7, y: 65, z: 2 }, ...hand } as const;
    const result = await executeAtomicAction(bot, request, actionContext({ allowAttacks: false }));
    expect(equip).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, effect: "not_submitted", summary: expect.stringMatching(/attack/i) });
  },
);

const shield = { action: "shield", player: "Morgan", entity_id: 4 } as const;

it("recognizes a shield contact bound to this avatar across packet formats", () => {
  const { bot, store, sense } = escortLane();
  const sound = { data: { soundName: "minecraft:item.shield.block" } };
  const heard = (entityId: number, event = sound) =>
    captureSalientPacketStimulus(bot, store, "entity_sound_effect", { entityId, sound: event });
  heard(bot.players.Morgan!.entity.id);
  heard(bot.entity.id, { data: { soundName: "mod:item.shield.block" } });
  heard(bot.entity.id, { data: { soundName: "minecraft:item.shield.break" } });
  captureSalientPacketStimulus(bot, store, "sound_effect", { x: 28, y: 512, z: 12, sound });
  expect(sense({}).recentDefense?.last_shield_block_at_ms).toBeUndefined();
  heard(bot.entity.id);
  expect(sense({}).recentDefense?.last_shield_block_at_ms).toBeGreaterThan(0);
});

it.each(["source", "recipient", "avatar"] as const)("drops a queued shield if the %s changed", async changed => {
  const { bot, store } = alignedEscort();
  const selection = selectActionTarget(bot, shield, store);
  if (changed === "source") bot.entities[4] = replacementEntity(bot.entities[4]!);
  if (changed === "recipient") bot.players.Morgan!.entity = replacementEntity(bot.entities[3]!);
  if (changed === "avatar") bot.entity = replacementEntity(bot.entity);
  const result = await executeAtomicAction(bot, shield, actionContext({ store, selection }));
  expect(result.effect).toBe("not_submitted");
  expect(bot.activateItem).not.toHaveBeenCalled();
  expect(bot.setControlState).not.toHaveBeenCalled();
});

it.each(["block", "hit", "neither"] as const)("reports alignment, blocks and companion injury independently (%s)", async event => {
  vi.useFakeTimers();
  try {
    const { bot, store, injury } = alignedEscort();
    store.combat.recordShieldSignal("sound");
    const outcome = executeAtomicAction(bot, shield, actionContext({ store, allowAttacks: false }));
    await vi.advanceTimersByTimeAsync(250);
    expect(bot.activateItem).toHaveBeenCalledWith(true);
    if (event === "block")
      handleCooldownAndStatusPacket(bot, store, "entity_status", { entityId: bot.entity.id, entityStatus: 29 }, {});
    if (event === "hit") injury(3, 4);
    bot.usingHeldItem = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(hasItemUse(bot)).toBe(true);
    await vi.advanceTimersByTimeAsync(2350);
    const result = await outcome;
    expect(result.data).toMatchObject({
      aligned: true, shield_raised: true, shield_blocked: event === "block", partner_damage_observed: event === "hit",
    });
    expect(result.ok).toBe(event === "block");
    expect(result.disposition).toBe(event === "block" ? "ok" : "benign");
    if (event !== "block") expect(result.effect).toBe("partial");
    expect(bot.activateItem).toHaveBeenCalledOnce();
    expect(bot.deactivateItem).toHaveBeenCalledOnce();
    expect(bot.attack).not.toHaveBeenCalled();
    expect(hasItemUse(bot)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("releases the actual hold on stop even if the driver loses the flag, ignoring late release", () => {
  const { bot } = alignedEscort();
  const old = beginItemUse(bot, "shield");
  bot.usingHeldItem = false;
  new BodyArbiter().stopAll(bot);
  expect(bot.deactivateItem).toHaveBeenCalledOnce();
  const next = beginItemUse(bot, "consume");
  expect(old.release()).toBe(false);
  expect(next.held).toBe(true);
  expect(next.release()).toBe(true);
  expect(bot.deactivateItem).toHaveBeenCalledTimes(2);
});

it("offers short repositioning near the companion separately from a long personal withdrawal", () => {
  const { bot } = escortLane();
  for (let x = -23; x < 27; x++) for (let z = -23; z < 27; z++) bot.__setBlock(x, 63, z, "stone");
  const partner = new Vec3(7.5, 64, 2.5);
  const origin = bot.entity.position;
  const shots = [{ pos: bot.entities[4]!.position, is_ranged: true }];
  const distances = (goalMode: "reposition" | "retreat") =>
    evaluateTacticalPositions(bot, origin, shots, { companionPos: partner, goalMode })
      .map(c => c.pos.offset(0.5, 0, 0.5).distanceTo(partner));
  expect(distances("reposition").length).toBeGreaterThan(0);
  expect(Math.max(...distances("reposition"))).toBeLessThanOrEqual(FOLLOW_DISTANCE);
  expect(Math.max(...distances("retreat"))).toBeGreaterThan(FOLLOW_DISTANCE);
});

it("aborts a projectile draw started through generic use without firing on stop", () => {
  const { bot } = alignedEscort();
  Object.assign(bot, { quickBarSlot: 3, heldItem: { name: "bow" }, setQuickBarSlot: vi.fn() });
  const previous = beginItemUse(bot, "use");
  bot.usingHeldItem = false;
  new BodyArbiter().stopAll(bot);
  expect(bot.setQuickBarSlot).toHaveBeenCalledWith(4);
  expect(bot.deactivateItem).not.toHaveBeenCalled();
  expect(previous.release()).toBe(false);
});

it("checks for fresh player coordinates after relocation before offering a step", () => {
  const { bot, store, menu } = escortLane();
  const recipient = bot.players.Morgan!.entity;
  store.mobility.transit.invalidate({ [recipient.id]: recipient }, bot.entity.id);
  expect(menu(peaceful).actions.has("shield:4")).toBe(false);
  store.mobility.transit.refresh(recipient.id);
  expect(menu(peaceful).actions.has("shield:4")).toBe(true);
});

function escortController() {
  const { bot, store, menu, sense } = alignedEscort();
  const controller = new CerebellumExecutor();
  const settle = vi.fn();
  const runtime = {
    store,
    submit: vi.fn(() => settle),
    worldRecord: store.worldRecord,
    unreachable: new UnreachableBlocks(),
    matches: () => true,
    onActionFinished: vi.fn(),
    onCue: vi.fn(),
  };
  const choose = (id: string, partner = peaceful.partner) => {
    const choice = menu({ ...peaceful, partner }).actions.get(id)!;
    return controller.executeOption(bot, choice, {}, 5, runtime);
  };
  return { bot, controller, choose, sense, store, runtime, settle, menu };
}

it("lets a selected interception replace a new engagement without retargeting on its own", async () => {
  vi.useFakeTimers();
  const { bot, menu, controller, runtime } = escortController();
  try {
    const partner = bot.entities[3]!.position;
    bot.entity.position = partner.offset(2, 0, 0);
    const first = bot.entities[4]!;
    Object.assign(first, { position: partner.offset(7, 0, 0), name: "zombie", equipment: [] });
    const choose = (target: number) => {
      const choice = menu({ ...peaceful, allow_attacks: true }).actions.get("melee:" + target)!;
      return controller.executeOption(bot, choice, {}, 5, { ...runtime, allowAttacks: true });
    };
    expect(choose(first.id)).toBe("executed");
    bot.entities[5] = replacementEntity(first, {
      id: 5, uuid: "uuid-5", position: partner.offset(-4, 0, 0),
    });
    expect(controller.activeChoice?.target?.entity).toBe(first.id);
    expect(choose(5)).toBe("executed");
    expect(controller.activeChoice?.target?.entity).toBe(5);
    controller.stop(bot);
    await vi.advanceTimersByTimeAsync(450);
    expect(bot.attack).not.toHaveBeenCalled();
    expect(runtime.submit).not.toHaveBeenCalled();
  } finally {
    controller.stop(bot);
    vi.useRealTimers();
  }
});

it.each(["block", "quiet", "later"] as const)(
  "settles a revoked hold once before the next owner, including between ticks (%s)", async event => {
    vi.useFakeTimers();
    const { bot, controller, choose, store, runtime, settle } = escortController();
    try {
      const signal = () =>
        handleCooldownAndStatusPacket(bot, store, "entity_status", { entityId: bot.entity.id, entityStatus: 29 }, {});
      signal();
      expect(choose("shield:4")).toBe("executed");
      await vi.advanceTimersByTimeAsync(150);
      expect(choose("shield:4")).toBe("executed");
      expect(hasItemUse(bot)).toBe(true);
      if (event === "block") signal();
      const at = Date.now();
      expect(choose("hold_position")).toBe("executed");
      expect(runtime.submit).toHaveBeenCalledOnce();
      expect(settle).toHaveBeenCalledExactlyOnceWith(
        false, expect.stringMatching(/Interrupted.*protection unconfirmed/), "partial",
        expect.objectContaining({
          shield_raised: true, shield_blocked: event === "block", aligned: true,
          ...(event === "block" && { last_shield_block_at_ms: at }),
        }),
      );
      const next = beginItemUse(bot, "shield");
      if (event === "later") signal();
      await vi.advanceTimersByTimeAsync(100);
      expect(next.held).toBe(true);
      expect(settle).toHaveBeenCalledOnce();
      expect(settle.mock.calls[0]![3].shield_blocked).toBe(event === "block");
      next.release();
    } finally {
      controller.stop(bot);
      vi.useRealTimers();
    }
  },
);

it("yields a stale local line before submitting, but reports an actual failed approach", async () => {
  vi.useFakeTimers();
  try {
    const { bot, store } = escortLane();
    const selection = selectActionTarget(bot, shield, store);
    const onSubmitted = vi.fn();
    const context = actionContext({ store, selection, autonomous: true, onSubmitted });
    bot.entity.onGround = false;
    expect(await executeAtomicAction(bot, shield, context)).toMatchObject({
      ok: false, effect: "not_submitted", disposition: "benign",
    });
    expect(onSubmitted).not.toHaveBeenCalled();
    bot.entity.onGround = true;
    Object.assign(bot, { setControlState: vi.fn() });
    const pending = executeAtomicAction(bot, shield, context);
    await vi.advanceTimersByTimeAsync(2600);
    expect(await pending).toMatchObject({ ok: false, effect: "no_effect", disposition: "transient" });
    expect(onSubmitted).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("shows who is being hit on the available cover even without attacking", () => {
  const { bot, menu, injury } = alignedEscort();
  const label = () => menu(peaceful).options.find(option => option.id === "shield:4")?.label;
  expect(label()).not.toContain("hit Morgan");
  injury(3, 4);
  injury(3, 4);
  expect(label()).toContain("hit Morgan ×2");
  expect(label()).toContain("aligned");
  expect(menu(peaceful).options.find(o => o.id === "reposition")?.label).toContain("open line to Morgan");
  bot.entities[4] = replacementEntity(bot.entities[4]!, { uuid: "changed" });
  expect(label()).not.toContain("hit Morgan");
});

it("keeps other protection and imminent evasion available during a step cooldown", () => {
  const { sense } = alignedEscort();
  const view = { ...buildProjectedWorldView(sense(peaceful), null), repositionCoolingDown: true };
  const choices = () => buildDecisionMenu(view, assignment(peaceful).current).actions;
  expect(choices().has("reposition")).toBe(false);
  expect(choices().has("shield:4")).toBe(true);
  expect(choices().has("retreat")).toBe(true);
  view.incomingProjectiles.push({
    id: 5, ref: null, name: "arrow", pos: view.position.offset(2, 1, 0),
    impactPoint: view.position, target: "self", eta_ms: 100, distance_m: 2,
  });
  expect(choices().get("reposition")?.urgent).toBe(true);
  expect(choices().has("melee:4")).toBe(false);
});

it("paces a settled step even with a shot still open and preserves the unsuccessful outcome", async () => {
  const { bot, controller, choose, runtime, sense } = escortController();
  const origin = bot.entity.position;
  Object.assign(bot, simulatedNavigation(async () => {
    bot.entity.position = origin.offset(0, 0, 2);
  }));
  expect(choose("reposition")).toBe("executed");
  await vi.waitFor(() => expect(runtime.onActionFinished).toHaveBeenCalled());
  expect(runtime.onActionFinished).toHaveBeenCalledWith(
    "reposition", false, expect.stringContaining("open firing line"), 5, "transient",
  );
  const current = sense(peaceful);
  expect(controller.history.isRepositionCoolingDown(current)).toBe(true);
  expect(controller.history.isRepositionCoolingDown({ ...current, health: 10 })).toBe(false);
  expect(controller.history.isRepositionCoolingDown({ ...current, health: null })).toBe(false);
  expect(controller.history.isRepositionCoolingDown({ ...current, nowMs: current.nowMs + 4000 })).toBe(false);
  const replacement = { ...current.hostiles[0]!, ref: "new" };
  expect(controller.history.isRepositionCoolingDown({ ...current, hostiles: [replacement] })).toBe(false);
  controller.history.beginAssignment();
  expect(controller.history.isRepositionCoolingDown(current)).toBe(false);
});

it.each(["expire", "switch", "stop", "lost"] as const)(
  "renews one held input on a matching choice and releases on %s", async reason => {
    vi.useFakeTimers();
    const { bot, controller, choose } = escortController();
    try {
      expect(choose("shield:4")).toBe("executed");
      await vi.advanceTimersByTimeAsync(500);
      expect(choose("shield:4")).toBe("executed");
      if (reason === "switch") {
        expect(choose("hold_position")).toBe("executed");
      } else if (reason === "stop") {
        controller.stop(bot);
      } else if (reason === "lost") {
        bot.players.Morgan!.entity = replacementEntity(bot.players.Morgan!.entity);
      } else {
        await vi.advanceTimersByTimeAsync(2000);
        expect(bot.deactivateItem).not.toHaveBeenCalled();
        expect(controller.activeChoice?.id).toBe("shield:4");
        await vi.advanceTimersByTimeAsync(500);
        expect(controller.activeChoice).toBeFalsy();
      }
      await vi.advanceTimersByTimeAsync(80);
      expect(bot.activateItem).toHaveBeenCalledOnce();
      expect(bot.deactivateItem).toHaveBeenCalledOnce();
      expect(hasItemUse(bot)).toBe(false);
    } finally {
      controller.stop(bot);
      vi.useRealTimers();
    }
  },
);

it("starts a new input when the exposed player changes under the same shooter", async () => {
  vi.useFakeTimers();
  const { bot, controller, choose } = escortController();
  try {
    expect(choose("shield:4", "Morgan")).toBe("executed");
    await vi.advanceTimersByTimeAsync(350);
    bot.players.Sam!.entity.position = new Vec3(1.8, 64, 0.5);
    expect(choose("shield:4", "Sam")).toBe("executed");
    await vi.advanceTimersByTimeAsync(180);
    expect(controller.activeChoice?.target?.recipient?.name).toBe("Sam");
    expect(bot.deactivateItem).toHaveBeenCalledOnce();
    expect(bot.activateItem).toHaveBeenCalledTimes(2);
    expect(hasItemUse(bot)).toBe(true);
  } finally {
    controller.stop(bot);
    vi.useRealTimers();
  }
});
