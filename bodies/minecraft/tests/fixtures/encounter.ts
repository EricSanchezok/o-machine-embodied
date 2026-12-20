import { Vec3 } from "vec3";
import { applyDamageEventPacket } from "../../src/observation/ingest/packet_combat.js";
import { readWorldSnapshot } from "../../src/observation/read/snapshot.js";
import { ObservationStore } from "../../src/observation/record/store.js";
import { buildDecisionMenu } from "../../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../../src/projection/perception_frame.js";
import { assignment } from "./activity.js";
import { createFakeBot } from "./world.js";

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
