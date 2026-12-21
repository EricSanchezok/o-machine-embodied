import type { BodySessionHandle } from "@omachine/body-sdk";
import { Vec3 } from "vec3";
import { afterEach, expect, it, vi } from "vitest";
import { command, issued } from "./fixtures/decision.js";

afterEach(() => vi.restoreAllMocks());

async function trip() {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { activity, bot, adapter, sense, emitEvent, emitPerception } = await issued();
  const session: BodySessionHandle = {
    negotiatedRateHz: 5, negotiatedStreams: [], emitEvent, emitPerception,
    emitToolProgress: async () => {},
  };
  bot.entity.onGround = true;
  const assign = (params: Record<string, unknown>) =>
    adapter.onProjectionContext({ ...activity, directive_revision: 2, params });
  const after = (ms: number) => { now += ms; return sense(); };
  const invoke = async (tool_name: string, args: Record<string, unknown>) => {
    const response = await adapter.onInvokeTool(
      { call_id: tool_name, tool_name, args }, session, { isCancelled: false },
    );
    return response.result;
  };
  const stalls = () => emitEvent.mock.calls.filter(([event]) => event.code === "activity_stalled");
  return { adapter, bot, assign, after, emitEvent, invoke, stalls };
}

function mockHandExchange(bot: Awaited<ReturnType<typeof issued>>["bot"], during?: () => unknown) {
  const slots = bot.inventory.slots;
  slots[36] = slots[9]!;
  slots[9] = null;
  const moveSlotItem = vi.fn(async (from: number, to: number) => {
    [slots[from], slots[to]] = [slots[to]!, slots[from]!];
    bot.heldItem = slots[36]!;
    await during?.();
  });
  Object.assign(bot, { quickBarSlot: 0, moveSlotItem });
  return moveSlotItem;
}

const travel = { activity: "travel", destination: { x: 9, y: 64, z: 0 } };

it.each(["between frames", "during a frame"])("starts a fresh wait after a hand change %s", async timing => {
  const { bot, assign, after, invoke, stalls } = await trip();
  const moveSlotItem = mockHandExchange(bot, () => timing === "during a frame" ? after(0) : undefined);
  await assign(travel);
  await after(14_900);
  expect((await invoke("act", { action: "equip", slot: "11" })).is_error).toBe(false);
  expect(moveSlotItem).toHaveBeenCalledOnce();
  expect(bot.heldItem?.name).toBe("torch");
  expect((await after(100)).state).not.toHaveProperty("activity_stalled");
  expect(stalls()).toHaveLength(0);
  await after(14_900);
  expect(stalls()).toHaveLength(1);
});

it("breaks a wait when an autonomous action finishes between samples", async () => {
  const { adapter, bot, assign, after, stalls } = await trip();
  const moveSlotItem = mockHandExchange(bot);
  await assign({ ...travel, allowed: ["travel", "equip"] });
  const frame = await after(14_900);
  const choice = command(frame.sequence, "equip:torch", 2);
  expect((await adapter.onExecute(choice)).status).toBe("accepted");
  await vi.waitFor(() => expect(adapter.getArbiter().getActiveOptionId()).toBeNull());
  expect(moveSlotItem).toHaveBeenCalledOnce();
  expect((await after(100)).state).not.toHaveProperty("activity_stalled");
  expect(stalls()).toHaveLength(0);
  await after(15_000);
  expect(stalls()).toHaveLength(1);
});

it("keeps the wait through inspection and rejected requests with no owner change", async () => {
  const { assign, after, invoke, stalls } = await trip();
  await assign(travel);
  await after(14_900);
  expect((await invoke("server_status", {})).is_error).toBe(false);
  expect((await invoke("act", { action: "invalid" })).is_error).toBe(true);
  await after(100);
  expect(stalls()).toHaveLength(1);
  expect(stalls()[0]![0]).toMatchObject({
    summary: expect.stringContaining("Activity revision 2"),
    halt_cerebellum: false,
  });
});

it("requires a fresh joint stop even when protection ends before another frame", async () => {
  const { adapter, bot, assign, after, emitEvent } = await trip();
  const peer = {
    id: 51, uuid: "peer", name: "player", username: "Kai",
    position: new Vec3(2, 64, 0), isValid: true, yaw: 0, pitch: 0,
  };
  Object.assign(bot, { entities: { 51: peer }, players: { Kai: { username: "Kai", entity: peer } } });
  await assign({ activity: "follow", partner: "Kai" });
  bot.entity.position.x += 8;
  peer.position.x += 8;
  await after(500);
  await after(2_900);
  const finish = adapter.getArbiter().startReflex(bot, "surface", () => () => {});
  expect(finish).not.toBeNull();
  finish!("recovered");
  await after(100);
  const stops = () => emitEvent.mock.calls.filter(([event]) => event.code === "activity_threshold");
  expect(stops()).toHaveLength(0);
  await after(3_000);
  expect(stops()).toHaveLength(1);
});
