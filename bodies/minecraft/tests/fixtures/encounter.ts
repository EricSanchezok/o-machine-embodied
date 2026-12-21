import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { vi } from "vitest";
import { Vec3 } from "vec3";
import { applyDamageEventPacket } from "../../src/observation/ingest/packet_combat.js";
import { readWorldSnapshot } from "../../src/observation/read/snapshot.js";
import { ObservationStore } from "../../src/observation/record/store.js";
import { buildDecisionMenu } from "../../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../../src/projection/perception_frame.js";
import { assignment } from "./activity.js";
import { createFakeBot } from "./world.js";

const load = createRequire(import.meta.url);
const registry = load("prismarine-registry")("1.21.4");
const Entity: new (id: number) => Bot["entity"] = load("prismarine-entity")(registry);
const Item: new (id: number, count: number) => NonNullable<Bot["heldItem"]> = load("prismarine-item")(registry);

export function replacementEntity(source: Bot["entity"], changes: Partial<Bot["entity"]> = {}) {
  return Object.assign(new Entity(source.id), source, changes);
}

export function equipment(name: string, slot: number) {
  const item = new Item(registry.itemsByName[name].id, 1);
  item.slot = slot;
  return item;
}

export function encounter() {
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

export function escortLane() {
  const trial = encounter();
  const { bot } = trial;
  bot.entity.position = new Vec3(3.5, 64, 1.5);
  bot.players.Morgan!.entity.position = new Vec3(2.5, 64, 0.5);
  Object.assign(bot.entities[4]!, {
    name: "skeleton", height: 1.99, position: new Vec3(11.5, 64, 0.5), equipment: [{ name: "bow" }],
  });
  for (let x = 0; x <= 12; x++) for (let z = -3; z <= 4; z++) bot.__setBlock(x, 63, z, "stone");
  bot.inventory.slots[45] = equipment("shield", 45);
  return trial;
}

export function alignedEscort() {
  const lane = escortLane();
  const { bot } = lane;
  bot.entity.position.z = 0.5;
  Object.assign(bot, {
    setControlState: vi.fn(), activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(),
  });
  return lane;
}
