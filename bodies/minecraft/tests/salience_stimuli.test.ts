import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { classifySoundEvent } from "../src/knowledge/sounds.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { readLookCandidates } from "../src/observation/read/sight.js";
import { ObservationStore, type SalientStimulus } from "../src/observation/record/store.js";
import { SecretRedactor } from "../src/shared/redaction.js";

describe("Auditory/social salience and speech shared_focus", () => {
  it("classifies Minecraft 1.21.4 sounds into alert, social, ambient, and ignore", () => {
    expect(classifySoundEvent("minecraft:entity.creeper.primed")).toEqual({
      category: "alert",
      label: "creeper hiss",
    });
    expect(classifySoundEvent("entity.generic.explode").category).toBe("alert");
    expect(classifySoundEvent("block.chest.open").category).toBe("social");
    expect(classifySoundEvent("block.wooden_door.open").category).toBe("social");
    expect(classifySoundEvent("block.water.ambient").category).toBe("ambient");
    expect(classifySoundEvent("music.game").category).toBe("ignore");
    expect(classifySoundEvent("block.stone.step").category).toBe("ignore");
  });

  it("captures sound_effect, explosion, and player wave packets as SalientStimulus without altering ChangeHistory", () => {
    const client = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), {
      _client: client,
      username: "Emily",
      entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 },
      entities: {
        2: { id: 2, uuid: "u-eric", type: "player", username: "Eric", position: new Vec3(4, 64, 0) },
      },
      registry: { entities: {}, entitiesByName: { player: { metadataKeys: [] } } },
    }) as unknown as Bot;

    const store = new ObservationStore();
    const fired: SalientStimulus[] = [];
    const detach = attachPacketIngest(bot, store, new SecretRedactor(), undefined, (s) =>
      fired.push(s),
    );

    client.emit(
      "packet",
      { soundName: "minecraft:entity.creeper.primed", x: 48, y: 512, z: 0 },
      { name: "sound_effect", state: "play" },
    );
    client.emit("packet", { entityId: 2, animation: 0 }, { name: "animation", state: "play" });
    client.emit("packet", { x: 8, y: 64, z: 0 }, { name: "explosion", state: "play" });

    expect(fired.map((s) => s.kind)).toEqual(["sound", "player_swing", "explosion"]);
    expect(fired[0]?.label).toBe("creeper hiss");
    expect(fired[0]?.pos?.x).toBe(6);
    expect(store.getRecentStimuli().length).toBe(3);
    detach();
  });

  it("decodes Java 1.21.4 ItemSoundHolder sound_effect packets (inline soundName and 0-based soundId)", () => {
    const client = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), {
      _client: client,
      username: "Emily",
      version: "1.21.4",
      entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 },
      entities: {},
      registry: { entities: {}, entitiesByName: { player: { metadataKeys: [] } } },
    }) as unknown as Bot;

    const store = new ObservationStore();
    const fired: SalientStimulus[] = [];
    const detach = attachPacketIngest(bot, store, new SecretRedactor(), undefined, (s) =>
      fired.push(s),
    );

    // Registry-indexed ItemSoundHolder (`n > 0` -> 0-based soundId = 395 -> entity.creeper.primed).
    client.emit(
      "packet",
      {
        sound: { soundId: 395 },
        x: 48,
        y: 512,
        z: 0,
      },
      { name: "sound_effect", state: "play" },
    );
    // Inline ItemSoundHolder (`n === 0` in registryEntryHolder, as emitted by /playsound).
    client.emit(
      "packet",
      {
        sound: { data: { soundName: "minecraft:block.chest.open" } },
        x: 32,
        y: 512,
        z: 16,
      },
      { name: "sound_effect", state: "play" },
    );

    expect(fired).toHaveLength(2);
    expect(fired[0]?.urgency).toBe("alert");
    expect(fired[0]?.label).toBe("creeper hiss");
    expect(fired[1]?.urgency).toBe("social");
    expect(fired[1]?.label).toBe("container opened");
    detach();
  });

  it("grounds demonstrative speech with geometric looking_at_candidates and emits a player_speech stimulus", () => {
    const chestPos = new Vec3(0, 65, -4);
    const bot = {
      username: "Emily",
      game: { dimension: "overworld" },
      entity: { id: 1, position: new Vec3(2, 64, 0), yaw: 0, pitch: 0 },
      players: {
        Eric: {
          uuid: "u-eric",
          entity: {
            id: 2,
            uuid: "u-eric",
            username: "Eric",
            position: new Vec3(0, 64, 0),
            yaw: 0, // facing North (-Z) directly toward chest at (0, 65, -4)
            pitch: 0,
            height: 1.8,
          },
        },
      },
      entities: {
        2: { id: 2, uuid: "u-eric", username: "Eric", position: new Vec3(0, 64, 0), height: 1.8 },
      },
      blockAt: (pos: Vec3) => {
        if (pos.floored().equals(chestPos)) {
          return { name: "chest", shapes: [[0, 0, 0, 1, 1, 1]] };
        }
        return { name: "air", shapes: [] };
      },
    } as unknown as Bot;

    const store = new ObservationStore();
    store.columns.set("0,-1", { revision: 1, blockLight: 0n, skyLight: 0n, biomes: true });
    const candidates = readLookCandidates(bot, store, new Vec3(0, 65.62, 0), 0, 0, {
      excludeEntityId: 2,
    });
    expect(candidates[0]?.kind).toBe("block");
    expect(candidates[0]?.name).toBe("chest");
    expect(candidates[0]?.pos).toEqual({ x: 0, y: 65, z: -4 });

    const lines: Array<{ scene: Record<string, unknown> }> = [];
    const stimuli: SalientStimulus[] = [];
    const ingest = new ChatIngest(store, new SecretRedactor(), {
      onPlayerMessage: (line) => lines.push(line as unknown as { scene: Record<string, unknown> }),
      onSalientStimulus: (s) => stimuli.push(s),
    });
    ingest.handleIncomingPlayerChat(bot, "Eric", "Look at this chest!", "chat");

    expect(stimuli).toHaveLength(1);
    expect(stimuli[0]?.kind).toBe("player_speech");
    expect(stimuli[0]?.speaker).toBe("Eric");
    expect((lines[0]?.scene.looking_at_candidates as Array<{ name: string }>)[0]?.name).toBe("chest");
  });
});
