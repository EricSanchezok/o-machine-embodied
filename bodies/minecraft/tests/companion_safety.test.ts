import { expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { BodyArbiter } from "../src/action/arbiter.js";
import { ActionAttempt } from "../src/action/evidence.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { beginDraw } from "../src/action/skills/primitives/draw.js";
import { executeAtomicAction } from "../src/action/space.js";
import { WorldProject } from "../src/interface/project.js";
import {
  applyDamageEventPacket,
  handleCooldownAndStatusPacket,
} from "../src/observation/ingest/packet_combat.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { assignment } from "./fixtures/activity.js";
import { createFakeBot } from "./fixtures/world.js";

function encounter() {
  const entity = (id: number, x: number, name: string, username?: string) => ({
    id,
    uuid: "uuid-" + id,
    name,
    username,
    position: new Vec3(x, 64, 0),
    isValid: true,
    yaw: 0,
    pitch: 0,
    velocity: new Vec3(0, 0, 0),
  });
  const stranger = entity(2, -4, "player", "Sam");
  const partner = entity(3, 9, "player", "Morgan");
  const danger = entity(4, 10, "zombie");
  const bot = createFakeBot({
    entities: { 2: stranger, 3: partner, 4: danger },
    players: {
      Sam: { entity: stranger, username: "Sam" },
      Morgan: { entity: partner, username: "Morgan" },
    },
  });
  bot.entity.onGround = true;
  const store = new ObservationStore();
  function injury(victim: number, cause?: number) {
    applyDamageEventPacket(
      bot,
      store,
      { entityId: victim, sourceCauseId: cause ? cause + 1 : 0 },
      {},
      {},
    );
  }
  function sense(params: Record<string, unknown>) {
    const snap = readWorldSnapshot({
      bot,
      store,
      sequence: 1,
      serverLabel: "test",
      assignmentParams: params,
    });
    if (!snap.connected) throw new Error("Missing world");
    return snap;
  }
  function menu(params: Record<string, unknown>) {
    return buildDecisionMenu(
      { ...buildProjectedWorldView(sense(params), null), hasRangedBow: true },
      assignment(params).current,
    );
  }
  return { bot, store, sense, menu, injury };
}

it("never invents a damage source or grants rescue authority to a bystander or recipient", () => {
  const { menu, sense, injury } = encounter();
  const follow = { activity: "follow", partner: "Morgan" };
  injury(2);
  injury(3);
  const snap = sense(follow);
  expect(snap.companionUnderAttack).toMatchObject({ player: "Morgan", attackerId: null });
  expect(snap.hostiles[0]?.targeting_player).toBeNull();
  expect(menu(follow).actions.has("cover:Morgan")).toBe(true);
  for (const params of [
    { partner: "Morgan", material: "bread" },
    { ...follow, protection: "self" },
  ]) {
    const actions = menu(params).actions;
    for (const name of ["Sam", "Morgan"]) {
      expect(actions.has("cover:" + name)).toBe(false);
      expect(actions.has("aid_heal:" + name)).toBe(false);
    }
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
  expect(store.combat.observedContact(ref, 0)).toBe(false);
  hit(bot.entity.id);
  hit(20);
  expect(store.combat.observedContact(ref, 0)).toBe(true);
  expect(store.combat.observedContact(ref, Date.now() + 1_000)).toBe(false);
  expect(store.combat.observedContact(store.entityRef(4, "replacement"), 0)).toBe(false);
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
  expect(ordinary.actions.has("aid_heal:Morgan")).toBe(true);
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
  expect(actions.has("cover:Morgan")).toBe(false);
  expect(menu({ ...params, protection: "self" }).actions.has("melee:4")).toBe(false);
  expect(menu({ ...params, allowed: ["follow"] }).actions.has("melee:4")).toBe(false);
  store.combat.companionAttacks.clear();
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
    store.combat.companionAttacks.clear();
    bot.entities[4]!.position = new Vec3(27, 64, 0);
    const safe = sense(params);
    task.observe(safe, null);
    expect(task.state).toMatchObject({ phase: "returning", anchor: original });
    const options = buildDecisionMenu(buildProjectedWorldView(safe, null), task.current).actions;
    expect(options.has("visit:0,64,0")).toBe(true);
    expect(options.has("follow:Morgan")).toBe(false);
    bot.entity.position = original.clone();
    task.observe(sense(params), null);
    expect(task.state?.phase).toBe("guarding");
  }
  task.accept({
    ...task.current!,
    directive_revision: 2,
    params: { activity: "follow", partner: "Morgan" },
  });
  expect(task.state?.anchor).toBeUndefined();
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
  const other = { ...target, id: 5, uuid: "uuid-5", position: new Vec3(10, 64, 1) };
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
  bot.entities[5] = {...bot.entities[4]!,id:5,uuid:"uuid-5",position:new Vec3(7,64,0)};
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
      const draw = beginDraw(bot);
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

it("exposes a server-confirmed shield block separately from raising, cooldown or breakage", () => {
  const { bot, store, sense } = encounter();
  const status = (entityId: number, entityStatus: number) =>
    handleCooldownAndStatusPacket(bot, store, "entity_status", { entityId, entityStatus }, {});
  status(3, 29);
  status(bot.entity.id, 30);
  expect(sense({}).shieldBlockedAt).toBeUndefined();
  status(bot.entity.id, 29);
  expect(sense({}).shieldBlockedAt).toBeGreaterThan(0);
  store.resetBody();
  expect(sense({}).shieldBlockedAt).toBeUndefined();
});
