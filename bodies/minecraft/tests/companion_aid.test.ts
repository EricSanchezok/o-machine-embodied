import { actionContext } from "./fixtures/activity.js";
import { simulatedNavigation } from "./fixtures/navigation.js";
import { Vec3 } from "vec3";
import { expect, it, vi } from "vitest";
import { selectActionTarget } from "../src/action/target.js";
import { executeAtomicAction } from "../src/action/space.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { encounter, replacementEntity } from "./fixtures/encounter.js";

function assistance() {
  const { bot, store, menu, injury } = encounter();
  const partner = bot.entities[3]!;
  partner.position = new Vec3(1.8, 64, 0);
  const activate = vi.fn();
  const submit = vi.fn();
  const equip = vi.fn(async (item) => { bot.heldItem = item; });
  const click = vi.fn();
  const walk = vi.fn(() => { throw Error("unexpected pursuit"); });
  Object.assign(bot, {
    equip, activateItem: activate, clickWindow: click,
    ...simulatedNavigation(walk),
    look: async (yaw: number, pitch: number) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
  });
  injury(3, 4);
  const choices = (reserve = {}) =>
    menu({ activity: "follow", partner: "Morgan", reserve }).actions;
  const choose = (suffix = "") => {
    const action = choices().get("aid_heal:Morgan" + suffix)?.operation;
    if (action?.kind !== "act") throw Error("missing option " + suffix);
    return () => executeAtomicAction(bot, action.params, {
      worldRecord: store.worldRecord, store,
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
      autonomous: true,
      onSubmitted: submit,
    });
  };
  const add = (name: string, count: number, potion?: string) => {
    const slot = bot.inventory.items().length + 9;
    const item = {
      name, slot, count, type: bot.registry.itemsByName[name]!.id,
      ...(potion && { components: [{ type: "potion_contents", data: { potionId: potion } }] }),
    };
    bot.inventory.items().push(item as ReturnType<typeof bot.inventory.items>[number]);
    Object.assign(bot.inventory.slots, { [slot]: item });
    return item;
  };
  return { bot, store, partner, activate, submit, equip, click, walk, choices, choose, add };
}

it("keeps pursuit separate from food aid when the recipient leaves the landing", async () => {
  const { partner, choose, choices, click, walk, submit } = assistance();
  const send = choose();
  partner.position = new Vec3(5, 64, 0);
  expect(choices().has("aid_heal:Morgan")).toBe(false);
  expect(choices().has("approach:Morgan")).toBe(true);
  expect(await send()).toMatchObject({ ok: false, disposition: "benign" });
  expect(walk).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("rechecks the landing after aiming without consuming the injury", async () => {
  const { bot, partner, choices, choose, submit, click } = assistance();
  const send = choose();
  Object.assign(bot, { once: (_event: string, finish: () => void) => {
    partner.position = new Vec3(0, 64, -3);
    finish();
  } });
  expect(await send()).toMatchObject({ ok: false, disposition: "benign" });
  expect(submit).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  partner.position = new Vec3(1.8, 64, 0);
  expect(choices().has("aid_heal:Morgan")).toBe(true);
});

it("binds the offered surplus through execution even when another food becomes available", async () => {
  const { bot, choices, choose, add, submit, click } = assistance();
  const send = choose();
  add("bread", 3);
  expect(choices({ cooked_beef: 5 }).get("aid_heal:Morgan")?.operation).toMatchObject({
    params: { target: "bread" },
  });
  expect(choices({ cooked_beef: 5, bread: 2 }).has("aid_heal:Morgan")).toBe(false);
  bot.inventory.slots[10]!.count = 1;
  expect(await send()).toMatchObject({ ok: false, disposition: "benign" });
  expect(submit).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});

it("offers each feasible aid independently and refuses to benefit an enemy entering the splash", async () => {
  const { bot, choices, add, choose, equip, submit, click, activate } = assistance();
  add("splash_potion", 1, "harming");
  expect(choices().has("aid_heal:Morgan:splash")).toBe(false);
  const remedy = add("splash_potion", 1, "healing");
  expect(choices().has("aid_heal:Morgan")).toBe(true);
  expect(choices({ splash_potion: 2 }).has("aid_heal:Morgan:splash")).toBe(false);
  const splash = choose(":splash");
  equip.mockImplementationOnce(async (item) => {
    bot.heldItem = item;
    bot.entities[4]!.position = new Vec3(4, 64, 0);
  });
  expect(await splash()).toMatchObject({ ok: false, disposition: "benign" });
  expect(equip).toHaveBeenCalledWith(remedy, "hand");
  expect(choices().has("aid_heal:Morgan:splash")).toBe(false);
  expect(choices().has("aid_heal:Morgan")).toBe(true);
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
});

it("keeps a clear splash possible beyond tossing distance without assuming healing", async () => {
  const { partner, choices, add, choose, submit, activate } = assistance();
  partner.position = new Vec3(3.6, 64, 0);
  add("splash_potion", 1, "regeneration");
  expect(choices().has("aid_heal:Morgan")).toBe(false);
  expect(await choose(":splash")()).toMatchObject({
    ok: true, data: { item: "splash_potion", healing_observed: false },
  });
  expect(activate).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(choices().has("aid_heal:Morgan:splash")).toBe(false);
});

it.each(["give", "aid_heal"] as const)("binds a queued %s to the original recipient", async action => {
  const { bot, store, partner, submit, click, equip } = assistance();
  const params = { action, player: "Morgan", target: "cooked_beef", count: 1 };
  const selection = selectActionTarget(bot, params, store);
  const other = replacementEntity(partner, { uuid: "replacement" });
  bot.entities[3] = other;
  bot.players.Morgan!.entity = other;
  const result = await executeAtomicAction(bot, params, actionContext({ store, selection, onSubmitted: submit }));
  expect(result).toMatchObject({ ok: false, effect: "not_submitted", disposition: "benign" });
  expect(submit).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect(equip).not.toHaveBeenCalled();
});

it("loses only the affected form of aid when a packet layout changes", () => {
  const { bot, add, choices } = assistance();
  add("splash_potion", 1, "healing");
  const protocol = structuredClone(bot.registry.protocol);
  protocol.play.toServer.types.packet_use_item[1].push({ name: "revision", type: "i32" });
  Object.assign(bot, { registry: { ...bot.registry, protocol } });
  expect(choices().has("aid_heal:Morgan:splash")).toBe(false);
  expect(choices().has("aid_heal:Morgan")).toBe(true);
});
