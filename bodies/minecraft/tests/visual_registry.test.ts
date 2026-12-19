import { createRequire } from "node:module";
import Block from "prismarine-block";
import { Vec3 } from "vec3";
import { expect, it } from "vitest";
import { ViewerRegistry } from "../src/observation/view/viewer_registry.js";

const require = createRequire(import.meta.url);
const chunk = require("prismarine-chunk");
const { getVersion } = require("prismarine-viewer/viewer/lib/version");

it.each(["26.1", "1.21.4", "1.21.5"])(
  "translates both chunks and deltas into a real viewer registry (%s)",
  (version) => {
    const render = new ViewerRegistry(version);
    expect(getVersion(render.version)).toBe(render.version);
    const source = new (chunk(version))();
    const p = new Vec3(8, 71, 9);
    for (const facing of ["north", "east", "west", "south"]) {
      const state = Block(version).fromProperties(
        "stone_stairs",
        {
          facing,
          half: "top",
          shape: "straight",
          waterlogged: false,
        },
        0,
      );
      source.setBlockStateId(p, state.stateId);
      const snapshot = JSON.parse(source.toJson());
      snapshot.blockEntities = { hidden: "private" };
      const bytes = render.column(JSON.stringify(snapshot));
      expect(bytes).not.toContain("private");
      const target = chunk(render.version).fromJson(bytes);
      const visible = target.getBlock(p);
      expect(visible.stateId).toBe(render.block(state.stateId));
      expect(visible.name).toBe(state.name);
      expect(visible.getProperties()).toEqual(state.getProperties());
    }
    expect(render.coverage().missing).toEqual([]);
  },
);

it("reports an unavailable material and never treats a missing solid as air", () => {
  const render = new ViewerRegistry("26.1");
  const registry = require("minecraft-data")("26.1");
  const target = require("minecraft-data")(render.version);
  const extra = registry.blocksArray.find(
    (b: { name: string; boundingBox: string }) => !target.blocksByName[b.name] && b.boundingBox === "block",
  );
  expect(render.block(extra.defaultState)).not.toBe(target.blocksByName.air.defaultState);
  expect(render.coverage().missing).toContain(extra.name);
});
