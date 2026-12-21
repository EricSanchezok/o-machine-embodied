import type { Bot } from "mineflayer";
import loadBlock from "prismarine-block";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { installPositionedCollisions } from "../src/shared/positioned_collision.js";
import { plannedCollisions } from "../src/knowledge/collision.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";

const registry = getMinecraftRegistry(null);
const Block = loadBlock("1.21.4");

// Reference geometry sampled through Paper 1.21.4 build 232,
// BlockData.getCollisionShape(Location). No player or map data.
const cases: {
  name: string;
  props: Record<string, string>;
  x: number;
  z: number;
  box: number[];
}[] = [
  {
    name: "bamboo",
    props: {},
    x: 1,
    z: -1,
    box: [0.45625001192092896, 0, 0.22291667014360428, 0.643750011920929, 1, 0.4104166701436043],
  },
  {
    name: "pointed_dripstone",
    props: { thickness: "tip", vertical_direction: "down" },
    x: 2110,
    z: -602,
    box: [0.4375, 0.3125, 0.3291666805744171, 0.8125, 1, 0.7041666805744171],
  },
  {
    name: "pointed_dripstone",
    props: { thickness: "base", vertical_direction: "up" },
    x: 2110,
    z: -602,
    box: [0.25, 0, 0.14166668057441711, 1, 1, 0.8916666805744171],
  },
];

describe("Java block collisions at the requested cell", () => {
  it.each(cases)("uses the planned position for $name at $x, $z", ({ name, props, x, z, box }) => {
    const plan = plannedCollisions(registry);
    const origin = plan.index(name, props, new Vec3(0, 64, 0));
    const here = plan.index(name, props, new Vec3(x, 64, z));
    expect(plan.palette.shapes[here]).toEqual([box]);
    expect(origin).not.toBe(here);
    expect(plan.index(name, props, new Vec3(x, 91, z))).toBe(here);
    expect(plan.index(name, props, new Vec3(0, 91, 0))).toBe(origin);
  });

  it.each(cases)("agrees with physics without moving other instances of $name", ({ name, props, x, z, box }) => {
    const origin = new Vec3(0, 64, 0);
    const sample = new Vec3(x + 0.9, 64.9, z + 0.1);
    const state = Block.fromProperties(name, { waterlogged: "false", ...props }, 0);
    const read = vi.fn((point: Vec3, _extraInfos?: boolean) => {
      if (point.y < 0) return null;
      const block = Block.fromStateId(state.stateId, 0);
      block.position = point.floored();
      return block;
    });
    const bot = { blockAt: read } as unknown as Bot;
    const before = state.shapes.map(shape => [...shape]);
    installPositionedCollisions(bot);
    expect(bot.blockAt(sample, false)?.shapes).toEqual([box]);
    expect(read).toHaveBeenCalledWith(sample, false);
    expect(bot.blockAt(origin)?.shapes).toEqual(before);
    expect(state.shapes).toEqual(before);
    expect(bot.blockAt(sample.offset(0, -100, 0))).toBeNull();
  });
});
