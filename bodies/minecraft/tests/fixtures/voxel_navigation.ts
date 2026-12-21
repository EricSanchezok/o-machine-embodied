import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import pathfinderPkg, { type Move } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { getMinecraftRegistry } from "../../src/knowledge/registry.js";

export function gridStep(from: Vec3): Move {
  return Object.assign(from.clone(), {
    remainingBlocks: 0,
    cost: 0,
    toBreak: [],
    toPlace: [],
    parkour: false,
    hash: [from.x, from.y, from.z].join(","),
  });
}

const EMPTY_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "lava",
  "oxeye_daisy",
  "short_grass",
  "poppy",
  "torch",
]);

export function makeVoxelBot(options: {
  pos: Vec3;
  blockAtName: (x: number, y: number, z: number) => string | null;
  blockProps?: (x: number, y: number, z: number) => Record<string, unknown>;
  attachRealPathfinder?: boolean;
  players?: Record<string, unknown>;
}): Bot {
  const mcData = getMinecraftRegistry(null);
  const emitter = new EventEmitter();
  const controlState: Record<string, boolean> = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  const entity = {
    id: 1,
    position: options.pos.clone(),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
    isInLava: false,
    height: 1.8,
  };

  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry: mcData,
    entity,
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isSleeping: false,
    isRaining: false,
    thunderState: 0,
    time: { timeOfDay: 4_000 },
    game: { dimension: "overworld", minY: -64, height: 384 },
    inventory: {
      items: () => [],
      slots: new Array(46).fill(null),
    },
    entities: { 1: entity },
    players: {
      Emily: { username: "Emily", listed: true, entity },
      ...(options.players ?? {}),
    },
    controlState,
    setControlState: (key: string, val: boolean) => {
      controlState[key] = val;
    },
    clearControlStates: () => {
      for (const k of Object.keys(controlState)) controlState[k] = false;
    },
    look: async (yaw: number, pitch: number) => {
      entity.yaw = yaw;
      entity.pitch = pitch;
    },
    lookAt: async () => {},
    activateBlock: async () => {},
    findBlocks: () => [],
    findBlock: () => null,
    blockAt: (pos: Vec3) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const name = options.blockAtName(x, y, z);
      if (name === null) return null;
      const props = options.blockProps?.(x, y, z) ?? {};
      const isDoor =
        name.endsWith("_door") || name.endsWith("_fence_gate") || name.endsWith("_trapdoor");
      const open = props.open === true;
      const isEmpty = EMPTY_BLOCKS.has(name) || (isDoor && open);
      const isFence = name.endsWith("_fence") || name.endsWith("_wall");
      const def = mcData.blocksByName[name];
      return {
        name,
        type: def?.id ?? (isEmpty ? 0 : 1),
        boundingBox: isEmpty ? "empty" : "block",
        shapes: isEmpty
          ? []
          : isFence
            ? [[0.375, 0, 0.375, 0.625, 1.5, 0.625]]
            : [[0, 0, 0, 1, 1, 1]],
        position: new Vec3(x, y, z),
        skyLight: isEmpty ? 15 : 0,
        light: 15,
        metadata: 0,
        diggable: false,
        canHarvest: () => false,
        digTime: () => 1_000,
        getProperties: () => ({ ...props }),
      };
    },
    world: {
      getBlock: (pos: Vec3) => (bot as unknown as Bot).blockAt(pos),
    },
  }) as unknown as Bot;

  if (options.attachRealPathfinder) {
    (pathfinderPkg.pathfinder as (b: Bot) => void)(bot);
  }
  return bot;
}
