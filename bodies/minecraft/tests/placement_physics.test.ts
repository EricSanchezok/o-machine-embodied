import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";
import { placeBlockAtPosition } from "../src/action/skills/primitives/blocks.js";
import {
  blockToInventoryItemName,
  classifyPlacementFamily,
  computePlacementLookAngles,
  matchesExpectedBlockState,
  selectPlacementFace,
} from "../src/knowledge/placement.js";

describe("Minecraft 1.21.4 placement physics (knowledge/placement.ts)", () => {
  it("maps wall-variant and alternate placed block IDs back to inventory item names", () => {
    expect(blockToInventoryItemName("wall_torch")).toBe("torch");
    expect(blockToInventoryItemName("soul_wall_torch")).toBe("soul_torch");
    expect(blockToInventoryItemName("redstone_wall_torch")).toBe("redstone_torch");
    expect(blockToInventoryItemName("oak_wall_sign")).toBe("oak_sign");
    expect(blockToInventoryItemName("spruce_wall_hanging_sign")).toBe("spruce_hanging_sign");
    expect(blockToInventoryItemName("stone_bricks")).toBe("stone_bricks");
  });

  it("classifies all 1.21.4 placement families accurately", () => {
    expect(classifyPlacementFamily("wall_torch", { facing: "north" })).toBe("wall_attached");
    expect(classifyPlacementFamily("ladder", { facing: "east" })).toBe("wall_attached");
    expect(classifyPlacementFamily("stone_button", { face: "wall", facing: "west" })).toBe(
      "wall_attached",
    );
    expect(classifyPlacementFamily("lantern", { hanging: true })).toBe("ceiling_attached");
    expect(classifyPlacementFamily("oak_hanging_sign")).toBe("ceiling_attached");
    expect(classifyPlacementFamily("stone_button", { face: "ceiling" })).toBe("ceiling_attached");
    expect(classifyPlacementFamily("torch")).toBe("floor_required");
    expect(classifyPlacementFamily("oak_door", { facing: "south", half: "lower" })).toBe(
      "floor_required",
    );
    expect(classifyPlacementFamily("lantern", { hanging: false })).toBe("floor_required");
    expect(classifyPlacementFamily("sand")).toBe("gravity");
    expect(classifyPlacementFamily("white_concrete_powder")).toBe("gravity");
    expect(classifyPlacementFamily("oak_stairs", { facing: "north", half: "top" })).toBe(
      "half_oriented",
    );
    expect(classifyPlacementFamily("oak_log", { axis: "x" })).toBe("axis_oriented");
    expect(classifyPlacementFamily("stone_bricks")).toBe("generic");
  });

  it("enforces exact support neighbor and click normal for wall, ceiling, floor, half, and axis blocks", () => {
    // Wall torch facing east MUST click the west neighbor (-1,0,0) on its +X face.
    expect(
      selectPlacementFace("wall_torch", { facing: "east" }, (dx, dy, dz) => dx === -1 && dy === 0 && dz === 0),
    ).toEqual({ offset: [-1, 0, 0], face: [1, 0, 0] });
    expect(
      selectPlacementFace("wall_torch", { facing: "east" }, (dx, dy, dz) => dx === 0 && dy === -1 && dz === 0),
    ).toBeNull();

    // Hanging lantern requires ceiling support (0,+1,0) with downward face (0,-1,0).
    expect(
      selectPlacementFace("lantern", { hanging: true }, (dx, dy, dz) => dx === 0 && dy === 1 && dz === 0),
    ).toEqual({ offset: [0, 1, 0], face: [0, -1, 0] });
    expect(
      selectPlacementFace("lantern", { hanging: true }, (dx, dy, dz) => dx === 0 && dy === -1 && dz === 0),
    ).toBeNull();

    // Floor torch / door / gravity sand require support directly below (0,-1,0).
    expect(
      selectPlacementFace("torch", {}, (dx, dy, dz) => dx === 0 && dy === -1 && dz === 0),
    ).toEqual({ offset: [0, -1, 0], face: [0, 1, 0] });
    expect(
      selectPlacementFace("sand", {}, (dx, dy, dz) => dx === 1 && dy === 0 && dz === 0),
    ).toBeNull();

    // Upside-down top stairs cannot click a floor block (+Y normal); must click ceiling or side face with half="top".
    const topStairSide = selectPlacementFace(
      "oak_stairs",
      { facing: "north", half: "top" },
      (dx, dy, dz) => (dx === 0 && dy === -1 && dz === 0) || (dx === 1 && dy === 0 && dz === 0),
    );
    expect(topStairSide).toEqual({ offset: [1, 0, 0], face: [-1, 0, 0], half: "top" });

    // Horizontal log axis="x" picks an X-axis face.
    const xLog = selectPlacementFace(
      "oak_log",
      { axis: "x" },
      (dx, dy, dz) => (dx === 0 && dy === -1 && dz === 0) || (dx === -1 && dy === 0 && dz === 0),
    );
    expect(xLog).toEqual({ offset: [-1, 0, 0], face: [1, 0, 0], half: undefined });
  });

  it("computes accurate Mineflayer look yaw/pitch for stairs, doors, chests, pistons, anvils, and wall blocks", () => {
    const floorFace = { offset: [0, -1, 0] as const, face: [0, 1, 0] as const };
    // Wall torch relies purely on clicked face, not look yaw.
    expect(
      computePlacementLookAngles("wall_torch", { facing: "north" }, { offset: [0, 0, 1], face: [0, 0, -1] }),
    ).toBeNull();
    // Stairs / door face player direction (north => yaw=0).
    expect(computePlacementLookAngles("oak_stairs", { facing: "north" }, floorFace)).toEqual({
      yaw: 0,
      pitch: 0,
    });
    expect(computePlacementLookAngles("oak_door", { facing: "south" }, floorFace)).toEqual({
      yaw: Math.PI,
      pitch: 0,
    });
    // Chest / furnace face TOWARD player (north => player looks south, yaw=PI).
    expect(computePlacementLookAngles("chest", { facing: "north" }, floorFace)).toEqual({
      yaw: Math.PI,
      pitch: 0,
    });
    // 6-directional piston up/down pitch.
    expect(computePlacementLookAngles("piston", { facing: "up" }, floorFace)).toEqual({
      yaw: 0,
      pitch: -Math.PI / 2,
    });
    expect(computePlacementLookAngles("piston", { facing: "down" }, floorFace)).toEqual({
      yaw: 0,
      pitch: Math.PI / 2,
    });
    // Anvil is rotated +90 deg from look.
    expect(computePlacementLookAngles("anvil", { facing: "north" }, floorFace)).toEqual({
      yaw: Math.PI / 2,
      pitch: 0,
    });
  });

  it("verifies expected block states cleanly while ignoring unspecified auto-computed neighbor states", () => {
    expect(
      matchesExpectedBlockState(
        "oak_stairs",
        { facing: "north", half: "bottom", shape: "outer_left", waterlogged: false },
        "oak_stairs",
        { facing: "north", half: "bottom" },
      ),
    ).toBe(true);
    expect(
      matchesExpectedBlockState(
        "oak_stairs",
        { facing: "south", half: "bottom" },
        "oak_stairs",
        { facing: "north" },
      ),
    ).toBe(false);
    expect(
      matchesExpectedBlockState("wall_torch", { facing: "east" }, "wall_torch", { facing: "east" }),
    ).toBe(true);
    expect(matchesExpectedBlockState("torch", {}, "wall_torch", { facing: "east" })).toBe(false);
    expect(matchesExpectedBlockState("cave_air", {}, "air")).toBe(true);
  });

  it("places inventory 'torch' as 'wall_torch' and verifies expectedBlockName without false mismatch", async () => {
    const blocks = new Map<string, { name: string; boundingBox: string; position: Vec3; getProperties: () => Record<string, unknown> }>();
    const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    blocks.set("0,64,0", {
      name: "stone_bricks",
      boundingBox: "block",
      position: new Vec3(0, 64, 0),
      getProperties: () => ({}),
    });
    blocks.set("1,64,0", {
      name: "air",
      boundingBox: "empty",
      position: new Vec3(1, 64, 0),
      getProperties: () => ({}),
    });

    const placeWithOptions = vi.fn(async (refBlock: { position: Vec3 }, faceVec: Vec3) => {
      const dest = refBlock.position.plus(faceVec);
      blocks.set(key(dest), {
        name: "wall_torch",
        boundingBox: "empty",
        position: dest,
        getProperties: () => ({ facing: "east" }),
      });
    });

    const bot = {
      entity: { position: new Vec3(2.5, 64, 0.5), yaw: 0, pitch: 0 },
      inventory: {
        items: () => [{ name: "torch", count: 8 }],
      },
      equip: vi.fn(async () => {}),
      look: vi.fn(async () => {}),
      waitForTicks: vi.fn(async () => {}),
      blockAt: (p: Vec3) =>
        blocks.get(key(p)) ?? {
          name: "air",
          boundingBox: "empty",
          position: p.floored(),
          getProperties: () => ({}),
        },
      placeBlock: placeWithOptions,
      _placeBlockWithOptions: placeWithOptions,
    } as unknown as Bot;

    const ok = await placeBlockAtPosition(
      bot,
      new Vec3(1, 64, 0),
      "torch",
      () => false,
      undefined,
      { facing: "east" },
      undefined,
      "wall_torch",
    );
    expect(ok).toBe(true);
    expect(placeWithOptions).toHaveBeenCalledTimes(1);
    const [refArg, faceArg] = placeWithOptions.mock.calls[0]!;
    expect(refArg.position).toEqual(new Vec3(0, 64, 0));
    expect(faceArg).toEqual(new Vec3(1, 0, 0));
  });
});
