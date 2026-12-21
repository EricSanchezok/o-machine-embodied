import { expect, it, vi } from "vitest";
import { readMeleeOpening } from "../src/observation/read/threats.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { assignment } from "./fixtures/activity.js";
import { alignedEscort, encounter, equipment } from "./fixtures/encounter.js";

const escort = { activity: "follow", partner: "Morgan" };

function approach(dx = 1, dz = 0) {
  const { bot, menu, sense } = encounter();
  const origin = bot.entity.position.set(0.5, 64, 0.5);
  const target = bot.entities[4]!;
  Object.assign(target, { width: 0.6, height: 1.8 });
  const scale = 4 / Math.hypot(dx, dz);
  target.position = origin.offset(dx * scale, 0, dz * scale);
  bot.entities[2]!.position = origin.offset(5, 0, 7);
  bot.entities[3]!.position = target.position.offset(-dz, 0, dx);
  const read = () => sense(escort).hostiles.find(h => h.id === target.id)?.melee;
  return { bot, target, menu, read, sense };
}

it.each([[1, 0], [-1, 0], [0, 1], [0, -1], [-1, 1], [1, -1]])(
  "distinguishes an available strike step along (%i,%i) from a hit or permission",
  (dx, dz) => {
    const { read, menu } = approach(dx, dz);
    expect(read()).toMatchObject({
      opening: "out_of_reach",
      strike_step_m: Number(Math.hypot(dx, dz).toFixed(1)),
    });
    const actions = menu(escort);
    const label = (id: string) => actions.options.find(option => option.id === id)?.label;
    expect(label("melee:4")).toMatch(/step.*strik/i);
    expect(label("reposition")).toMatch(/farther/i);
    expect(actions.actions.has("retreat")).toBe(true);
    expect(menu({ ...escort, allow_attacks: false }).actions.has("melee:4")).toBe(false);
  },
);

it.each(["air", "water", "lava", "magma_block"])(
  "keeps the lower bound without promising a step over %s",
  floor => {
    const { bot, read } = approach();
    bot.__setBlock(1, 63, 0, floor);
    expect(read()).toEqual({ opening: "out_of_reach", minimum_approach_m: 0.7 });
  },
);

it("checks footing, other bodies, the swing ray and the current target again", () => {
  const { bot, target, sense } = approach();
  const hostile = sense(escort).hostiles.find(h => h.id === 4)!;
  const read = () => readMeleeOpening(bot, hostile);
  const player = bot.entities[2]!;
  for (const x of [1.25, 2.75]) {
    player.position.set(x, 64, 0.5);
    expect(read()).not.toHaveProperty("strike_step_m");
  }
  player.position.set(5.5, 64, 0.5);
  expect(read()).toHaveProperty("strike_step_m", 1);
  const block = bot.blockAt.bind(bot);
  const unloaded = vi.spyOn(bot, "blockAt").mockImplementation(
    pos => pos.floored().x === 2 ? null : block(pos),
  );
  expect(read()).not.toHaveProperty("strike_step_m");
  unloaded.mockRestore();
  bot.entity.onGround = false;
  expect(read()).not.toHaveProperty("strike_step_m");
  bot.entity.onGround = true;
  target.position.x += 1;
  expect(read()).not.toHaveProperty("strike_step_m");
  target.position.x -= 2;
  expect(read()).toEqual({ opening: "clear", sword: "sprint_required" });
  target.isValid = false;
  expect(read()).toBeUndefined();
});

it("distinguishes a shot across a companion from urgent movement of this body", () => {
  const { sense } = alignedEscort();
  const task = { ...escort, allow_attacks: false };
  const view = { ...buildProjectedWorldView(sense(task), null), repositionCoolingDown: true };
  const menu = () => buildDecisionMenu(view, assignment(task).current);
  const arrow = {
    id: 5, ref: null, name: "arrow", pos: view.position.offset(2, 1, 0),
    impactPoint: view.position, target: "Morgan", eta_ms: 120, distance_m: 2,
  };
  view.incomingProjectiles.push(arrow);
  expect(menu().topics.danger?.summary).toMatch(/arrow.*Morgan.*120ms/);
  expect(menu().actions.has("reposition")).toBe(false);
  expect(menu().actions.has("melee:4")).toBe(false);
  expect(menu().actions.has("shield:4")).toBe(true);
  view.repositionCoolingDown = false;
  expect(menu().actions.get("reposition")?.urgent).toBe(false);
  view.repositionCoolingDown = true;
  view.incomingProjectiles.push({ ...arrow, id: 6, target: "self", eta_ms: 180 });
  expect(menu().actions.get("reposition")?.urgent).toBe(true);
  expect(menu().topics.danger?.summary).toMatch(/arrow.*you.*180ms/);
  view.incomingProjectiles.pop();
  arrow.name = "potion";
  expect(menu().actions.get("reposition")?.urgent).toBe(true);
});

it("offers only a safe hand beside a player and restores the sword when sprinting is possible", () => {
  const { bot, target, menu, read } = approach();
  target.position.x -= 1.5;
  bot.entities[3]!.position = target.position.offset(0, 0, 1.5);
  const sword = equipment("iron_sword", 36);
  const pick = equipment("iron_pickaxe", 37);
  bot.inventory.slots[36] = sword;
  bot.inventory.slots[37] = pick;
  Object.assign(bot.inventory, { items: () => [sword, pick] });
  bot.food = 6;
  expect(read()).toMatchObject({ opening: "clear", sword: "unsafe" });
  expect(menu(escort).actions.has("melee:4")).toBe(false);
  expect(menu(escort).actions.get("melee:4:iron_pickaxe")?.operation).toMatchObject({
    kind: "act", params: { action: "melee", entity_id: 4, held_item: "iron_pickaxe" },
  });
  const axe = equipment("wooden_axe", 38);
  bot.inventory.slots[38] = axe;
  Object.assign(bot.inventory, { items: () => [sword, pick, axe] });
  expect(menu(escort).actions.get("melee:4:wooden_axe")?.operation).toMatchObject({
    kind: "act", params: { action: "melee", entity_id: 4, held_item: "wooden_axe" },
  });
  expect(menu(escort).actions.has("melee:4")).toBe(false);
  bot.food = 10;
  expect(read()).toMatchObject({ opening: "clear", sword: "sprint_required" });
  expect(menu(escort).actions.has("melee:4:iron_pickaxe")).toBe(false);
  expect(menu(escort).actions.has("melee:4")).toBe(true);
  for (let y = 60; y < 64; y++) bot.__setBlock(0, y, -1, "air");
  expect(menu(escort).actions.has("melee:4")).toBe(false);
  bot.entities[3]!.position.y += 4;
  expect(read()).not.toHaveProperty("sword");
  expect(menu(escort).actions.has("melee:4")).toBe(true);
});
