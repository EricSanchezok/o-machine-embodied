import { describe, expect, it } from "vitest";

import { isBuiltBlockName, isProtectedClearBlock } from "../src/knowledge/blocks.js";
import { isVehicleOrMount } from "../src/knowledge/entities.js";
import {
  computeElytraGuidance,
  decodeMountMetadataFlags,
  ELYTRA_ABORT_DURABILITY,
  ELYTRA_MAX_DURABILITY,
  ELYTRA_MIN_TAKEOFF_DURABILITY,
  getBestTemporaryTraversalMaterial,
  getElytraRemainingDurability,
  getVehicleControlProfile,
  isBoatEntityName,
  isBoatItemName,
  isMinecartEntityName,
  isRawNaturalTerrainBlock,
  isSoftEntrapmentBlock,
  projectCrossDimensionCoords,
  solveEnderPearlTrajectory,
  isSafeElytraFirework,
} from "../src/knowledge/mobility.js";
import { extractItemRichInfo } from "../src/observation/decode/items.js";

const ALL_1214_BOAT_AND_RAFT_NAMES = [
  "oak_boat",
  "oak_chest_boat",
  "spruce_boat",
  "spruce_chest_boat",
  "birch_boat",
  "birch_chest_boat",
  "jungle_boat",
  "jungle_chest_boat",
  "acacia_boat",
  "acacia_chest_boat",
  "dark_oak_boat",
  "dark_oak_chest_boat",
  "mangrove_boat",
  "mangrove_chest_boat",
  "cherry_boat",
  "cherry_chest_boat",
  "pale_oak_boat",
  "pale_oak_chest_boat",
  "bamboo_raft",
  "bamboo_chest_raft",
] as const;

describe("Substrate B static Java 1.21.4 mobility physics & taxonomy", () => {
  it("recognizes all Java 1.21.4 boat, chest_boat, raft, minecart, and mount entities cleanly", () => {
    for (const name of ALL_1214_BOAT_AND_RAFT_NAMES) {
      expect(isBoatEntityName(name)).toBe(true);
      expect(isBoatItemName(name)).toBe(true);
      expect(isVehicleOrMount(null, name)).toBe(true);
      const profile = getVehicleControlProfile(name);
      expect(profile.kind).toBe("boat");
      expect(profile.requiresTame).toBe(false);
      expect(profile.requiresSaddle).toBe(false);
    }
    expect(isBoatEntityName("boat")).toBe(true);
    expect(isMinecartEntityName("minecart")).toBe(true);
    expect(isMinecartEntityName("chest_minecart")).toBe(false);
    expect(isVehicleOrMount(null, "chest_minecart")).toBe(false);
    expect(isVehicleOrMount(null, "pig")).toBe(true);
    expect(isVehicleOrMount(null, "strider")).toBe(true);
    expect(isVehicleOrMount(null, "camel")).toBe(true);
    expect(getVehicleControlProfile("horse").canJump).toBe(true);
    expect(getVehicleControlProfile("strider").boostItem).toBe("warped_fungus_on_a_stick");
    expect(getVehicleControlProfile("pig").boostItem).toBe("carrot_on_a_stick");
  });

  it("decodes exact Java 1.21.4 horse flags (0x02 tamed, 0x04 saddled) and strider/pig saddle metadata", () => {
    const horseKeys = ["entity_flags", "air", "custom_name", "flags", "chest"];
    const wildHorse = decodeMountMetadataFlags("horse", [0, 300, null, 0x00, false], horseKeys);
    expect(wildHorse.tamed).toBe(false);
    expect(wildHorse.saddled).toBe(false);

    const tamedUnsaddled = decodeMountMetadataFlags("horse", [0, 300, null, 0x02, false], horseKeys);
    expect(tamedUnsaddled.tamed).toBe(true);
    expect(tamedUnsaddled.saddled).toBe(false);

    const rideableDonkey = decodeMountMetadataFlags("donkey", [0, 300, null, 0x06, true], horseKeys);
    expect(rideableDonkey.tamed).toBe(true);
    expect(rideableDonkey.saddled).toBe(true);
    expect(rideableDonkey.chested).toBe(true);

    const striderKeys = ["boost_time", "suffocating", "saddle"];
    const strider = decodeMountMetadataFlags("strider", [40, false, true], striderKeys);
    expect(strider.tamed).toBe(true);
    expect(strider.saddled).toBe(true);
    expect(strider.boostTime).toBe(40);
    expect(strider.suffocating).toBe(false);

    const pig = decodeMountMetadataFlags("pig", [0, false, false], striderKeys);
    expect(pig.saddled).toBe(false);
  });

  it("solves discrete-tick Ender Pearl trajectories across flat, elevated, and downward targets and rejects out-of-range throws", () => {
    const cases = [
      { label: "flat 20m", eye: { x: 0, y: 65.62, z: 0 }, target: { x: 20, y: 64.5, z: 0 } },
      { label: "cliff +8m at 22m", eye: { x: 10, y: 65.62, z: -5 }, target: { x: 32, y: 73.5, z: -5 } },
      { label: "valley -10m at 24m", eye: { x: 0, y: 81.62, z: 0 }, target: { x: 17, y: 71.5, z: 17 } },
    ];
    for (const tc of cases) {
      const sol = solveEnderPearlTrajectory({ shooterEye: tc.eye, targetPos: tc.target });
      expect(sol, tc.label).not.toBeNull();
      expect(sol!.missDistance, tc.label).toBeLessThanOrEqual(1.25);

      // Independently forward-simulate Java 1.21.4 ThrownEnderpearl physics (v0=1.5, drag=0.99, g=-0.03)
      let x = tc.eye.x;
      let y = tc.eye.y;
      let z = tc.eye.z;
      let vx = -Math.sin(sol!.yaw) * Math.cos(sol!.pitch) * 1.5;
      let vy = Math.sin(sol!.pitch) * 1.5;
      let vz = -Math.cos(sol!.yaw) * Math.cos(sol!.pitch) * 1.5;
      let minDist = Infinity;
      for (let tick = 1; tick <= sol!.flightTicks + 2; tick++) {
        x += vx;
        y += vy;
        z += vz;
        const d = Math.hypot(x - tc.target.x, y - tc.target.y, z - tc.target.z);
        if (d < minDist) minDist = d;
        vx *= 0.99;
        vy = vy * 0.99 - 0.03;
        vz *= 0.99;
      }
      expect(minDist, tc.label).toBeLessThanOrEqual(1.25);
    }

    expect(
      solveEnderPearlTrajectory({
        shooterEye: { x: 0, y: 65.62, z: 0 },
        targetPos: { x: 90, y: 65, z: 0 },
      }),
    ).toBeNull();

    // Multi-arc obstacle avoidance: elevated +8m cliff pad whose front lip at x=19, y=72 blocks the low arc!
    const highArc = solveEnderPearlTrajectory({
      shooterEye: { x: 0.5, y: 65.62, z: 0.5 },
      targetPos: { x: 22.5, y: 72.15, z: 0.5 },
      isPointBlocked: (pt) =>
        Math.floor(pt.x) >= 19 &&
        Math.floor(pt.x) <= 25 &&
        Math.floor(pt.y) <= 71,
    });
    expect(highArc).not.toBeNull();
    expect(highArc!.pitch).toBeGreaterThan(0.65);
    expect(highArc!.missDistance).toBeLessThanOrEqual(1.25);
  });

  it("decodes 1.21.4 firework components, rejects explosive firework stars, and enforces Elytra durability & guidance safety", () => {
    const safeRocketItem = {
      name: "firework_rocket",
      count: 16,
      components: [
        { type: "fireworks", data: { flight_duration: 1, explosions: [] } },
      ],
    };
    const trapExplosiveRocket = {
      name: "firework_rocket",
      count: 8,
      components: [
        {
          type: "fireworks",
          data: {
            flight_duration: 1,
            explosions: [{ shape: "large_ball", colors: [0xff0000] }],
          },
        },
      ],
    };

    const safeInfo = extractItemRichInfo(safeRocketItem);
    const trapInfo = extractItemRichInfo(trapExplosiveRocket);
    expect(safeInfo.firework).toEqual({ flight_duration: 1, has_explosions: false });
    expect(trapInfo.firework).toEqual({ flight_duration: 1, has_explosions: true });
    expect(isSafeElytraFirework(safeRocketItem, safeInfo)).toBe(true);
    expect(isSafeElytraFirework(trapExplosiveRocket, trapInfo)).toBe(false);

    // Durability checks
    expect(
      getElytraRemainingDurability({
        name: "elytra",
        components: [{ type: "damage", data: ELYTRA_MAX_DURABILITY - 20 }],
      }),
    ).toBe(20);
    expect(20 < ELYTRA_MIN_TAKEOFF_DURABILITY).toBe(true);
    expect(
      getElytraRemainingDurability({
        name: "elytra",
        components: [{ type: "damage", data: 100 }],
      }),
    ).toBe(332);

    // Guidance phases: obstacle pull-up, low durability emergency land, spiral flare land, climb
    const pullUp = computeElytraGuidance({
      pos: { x: 0, y: 80, z: 0 },
      vel: { x: 0.8, y: -0.1, z: 0 },
      target: { x: 150, y: 70, z: 0 },
      groundYBelow: 64,
      forwardObstacleDistance: 10,
      remainingDurability: 200,
      hasSafeFireworks: true,
      msSinceLastBoost: 2_000,
    });
    expect(pullUp.phase).toBe("pull_up");
    expect(pullUp.pitch).toBeGreaterThan(0.3);

    const emergency = computeElytraGuidance({
      pos: { x: 0, y: 85, z: 0 },
      vel: { x: 0.9, y: -0.1, z: 0 },
      target: { x: 150, y: 70, z: 0 },
      groundYBelow: 64,
      forwardObstacleDistance: null,
      remainingDurability: ELYTRA_ABORT_DURABILITY,
      hasSafeFireworks: true,
      msSinceLastBoost: 3_000,
    });
    expect(emergency.phase).toBe("emergency_land");
    expect(emergency.shouldBoost).toBe(false);

    const flare = computeElytraGuidance({
      pos: { x: 142, y: 73, z: 0 },
      vel: { x: 0.75, y: -0.15, z: 0 },
      target: { x: 150, y: 70, z: 0 },
      groundYBelow: 70,
      forwardObstacleDistance: null,
      remainingDurability: 200,
      hasSafeFireworks: true,
      msSinceLastBoost: 3_000,
    });
    expect(flare.phase).toBe("spiral_land");
    expect(flare.pitch).toBeGreaterThan(0.15);
    expect(flare.shouldBoost).toBe(false);
  });

  it("keeps L3 raw natural terrain strictly disjoint from player structural and protected blocks and projects 8:1 portal coords", () => {
    const rawNatural = ["stone", "deepslate", "dirt", "gravel", "sand", "netherrack", "basalt", "tuff", "granite"];
    for (const blk of rawNatural) {
      expect(isRawNaturalTerrainBlock(blk), blk).toBe(true);
      expect(isBuiltBlockName(blk), blk).toBe(false);
      expect(isProtectedClearBlock(blk), blk).toBe(false);
    }

    const structuralOrProtected = [
      "cobblestone",
      "cobbled_deepslate",
      "oak_planks",
      "spruce_planks",
      "stone_bricks",
      "oak_door",
      "iron_door",
      "chest",
      "barrel",
      "furnace",
      "crafting_table",
      "red_bed",
      "glass",
      "oak_stairs",
      "torch",
      "obsidian",
    ];
    for (const blk of structuralOrProtected) {
      expect(isRawNaturalTerrainBlock(blk), blk).toBe(false);
    }

    expect(isSoftEntrapmentBlock("gravel")).toBe(true);
    expect(isSoftEntrapmentBlock("cobweb")).toBe(true);
    expect(isSoftEntrapmentBlock("powder_snow")).toBe(true);
    expect(isSoftEntrapmentBlock("oak_leaves")).toBe(true);
    expect(isSoftEntrapmentBlock("oak_planks")).toBe(false);

    expect(getBestTemporaryTraversalMaterial({ diamond_block: 10, dirt: 12, cobblestone: 64 })).toBe("dirt");
    expect(getBestTemporaryTraversalMaterial({ oak_planks: 64 })).toBeNull();

    expect(projectCrossDimensionCoords({ x: -800, y: 72, z: 160 }, "minecraft:overworld", "minecraft:the_nether")).toEqual({
      x: -100,
      y: 72,
      z: 20,
    });
    expect(projectCrossDimensionCoords({ x: -100, y: 72, z: 20 }, "minecraft:the_nether", "minecraft:overworld")).toEqual({
      x: -800,
      y: 72,
      z: 160,
    });
  });
});
