import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import {
  distanceToRaySegment,
  evaluateAffordanceStandSpot,
  evaluateCompanionEqs,
  evaluateShelterEqs,
  gazeRayVector,
  hasOverheadCover,
  isNearDoorwayOrChoke,
  isPredictiveCollisionImminent,
} from "../src/action/eqs.js";

function makeWorldBot(
  botPos: Vec3,
  blockFn?: (cell: Vec3) => { name: string; boundingBox: string } | null,
) {
  return {
    entity: { position: botPos.clone(), yaw: 0, pitch: 0 },
    blockAt(p: Vec3) {
      const f = p.floored();
      const custom = blockFn?.(f);
      if (custom !== undefined) return custom;
      if (f.y <= 63) return { name: "stone", boundingBox: "block" };
      return { name: "air", boundingBox: "empty" };
    },
  } as unknown as Bot;
}

describe("Environment Query System (action/eqs.ts)", () => {
  it("keeps companion out of partner crosshair cone and widens clearance when partner is working", () => {
    // Partner at (0.5, 64, 0.5) facing straight North (-Z, yaw=0) holding a pickaxe.
    // Bot starts directly in partner's crosshair at (0.5, 64, -3.5).
    const bot = makeWorldBot(new Vec3(0.5, 64, -3.5));
    const partner = {
      pos: new Vec3(0.5, 64, 0.5),
      yaw: 0,
      pitch: 0,
      isMoving: false,
      isSneaking: true,
      heldItem: "diamond_pickaxe",
    };

    const res = evaluateCompanionEqs(bot, {
      partner,
      spacing: "loose",
      committedSpot: new Vec3(0.5, 64, -3.5),
    });
    expect(res).not.toBeNull();
    expect(res!.currentBlocked).toBe(true);
    const ray = gazeRayVector(partner.yaw, partner.pitch);
    const { dist } = distanceToRaySegment(
      res!.pos.offset(0, 1.0, 0),
      partner.pos.offset(0, 1.62, 0),
      ray,
      0.5,
      6.5,
    );
    expect(dist).toBeGreaterThan(1.6);
  });

  it("rejects doorway and 1-block bottleneck cells and marks urgent yield when blocking one", () => {
    const bot = makeWorldBot(new Vec3(0.5, 64, 0.5), (cell) => {
      if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
      if (cell.x === 0 && cell.y === 64 && cell.z === 0) {
        return { name: "oak_door", boundingBox: "empty" };
      }
      if ((cell.x === -1 || cell.x === 1) && cell.y >= 64 && cell.y <= 65 && cell.z === 0) {
        return { name: "stone_bricks", boundingBox: "block" };
      }
      return { name: "air", boundingBox: "empty" };
    });

    expect(isNearDoorwayOrChoke(bot, new Vec3(0, 64, 0))).toBe(true);
    const res = evaluateCompanionEqs(bot, {
      partner: { pos: new Vec3(0.5, 64, 3.5), yaw: 0, isMoving: false },
      spacing: "loose",
      committedSpot: new Vec3(0.5, 64, 0.5),
    });
    expect(res).not.toBeNull();
    expect(res!.yieldUrgent).toBe(true);
    expect(isNearDoorwayOrChoke(bot, res!.pos.floored())).toBe(false);
  });

  it("predicts head-on partner approach >1.5m early and yields laterally clear of their path", () => {
    const botPos = new Vec3(0.5, 64, -2.2);
    const partnerPos = new Vec3(0.5, 64, 0.2);
    const partnerVel = new Vec3(0, 0, -3.2); // walking fast North straight toward bot

    const check = isPredictiveCollisionImminent(botPos, partnerPos, partnerVel);
    expect(check.imminent).toBe(true);
    expect(Math.abs(check.lateralDir?.x ?? 0)).toBeGreaterThan(0.9);

    const bot = makeWorldBot(botPos);
    const res = evaluateCompanionEqs(bot, {
      partner: {
        pos: partnerPos,
        yaw: 0,
        velocity: partnerVel,
        isMoving: true,
      },
      spacing: "loose",
      committedSpot: botPos,
    });
    expect(res).not.toBeNull();
    expect(res!.yieldUrgent).toBe(true);
    // Lateral clearance off the X=0.5 oncoming path!
    expect(Math.abs(res!.pos.x - 0.5)).toBeGreaterThan(1.3);
  });

  it("adapts open moving loose-tether to flank/diagonal-lead vs confined corridor trailing", () => {
    const partnerMoving = {
      pos: new Vec3(0.5, 64, 0.5),
      yaw: 0,
      velocity: new Vec3(0, 0, -3.5),
      isMoving: true,
    };

    // Open terrace: expects lateral/diagonal-front companion position (not strictly behind).
    const openBot = makeWorldBot(new Vec3(3.5, 64, 0.5));
    const openRes = evaluateCompanionEqs(openBot, {
      partner: partnerMoving,
      spacing: "loose",
      committedSpot: null,
    });
    expect(openRes).not.toBeNull();
    expect(Math.abs(openRes!.pos.x - 0.5)).toBeGreaterThan(1.5);

    // Narrow 3-block-wide roofed corridor along Z: automatically trails behind (+Z)!
    const confinedBot = makeWorldBot(new Vec3(0.5, 64, 3.5), (cell) => {
      if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
      if (cell.y === 67) return { name: "stone_bricks", boundingBox: "block" };
      if (Math.abs(cell.x) >= 2 && cell.y >= 64 && cell.y <= 66) {
        return { name: "stone_bricks", boundingBox: "block" };
      }
      return { name: "air", boundingBox: "empty" };
    });
    const confinedRes = evaluateCompanionEqs(confinedBot, {
      partner: partnerMoving,
      spacing: "loose",
      committedSpot: null,
    });
    expect(confinedRes).not.toBeNull();
    expect(confinedRes!.pos.z).toBeGreaterThan(partnerMoving.pos.z + 1.0);
  });

  it("holds committed spot via spatial hysteresis and locates dry overhead shelter in rain", () => {
    const bot = makeWorldBot(new Vec3(3.5, 64, 1.5), (cell) => {
      if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
      // Roof overhang at x in [6..9], z in [-2..4], y = 67
      if (cell.y === 67 && cell.x >= 6 && cell.x <= 9 && cell.z >= -2 && cell.z <= 4) {
        return { name: "oak_planks", boundingBox: "block" };
      }
      return { name: "air", boundingBox: "empty" };
    });

    const holdRes = evaluateCompanionEqs(bot, {
      partner: { pos: new Vec3(0.5, 64, 0.5), yaw: 0, isMoving: false },
      spacing: "loose",
      committedSpot: new Vec3(3.5, 64, 1.5),
    });
    expect(holdRes?.switched).toBe(false);

    expect(hasOverheadCover(bot, new Vec3(3.5, 64, 1.5))).toBe(false);
    const shelter = evaluateShelterEqs(bot, new Vec3(3.5, 64, 1.5), null, 7.5);
    expect(shelter).not.toBeNull();
    expect(hasOverheadCover(bot, shelter!)).toBe(true);
    expect(shelter!.x).toBeGreaterThanOrEqual(6);
  });

  it("keeps Smart Object stand spots safe from fire, lava, and cliff edges", () => {
    const campfire = new Vec3(3.5, 64.5, 0.5);
    const bot = makeWorldBot(new Vec3(0.5, 64, 0.5), (cell) => {
      if (cell.x === 3 && cell.y === 64 && cell.z === 0) {
        return { name: "campfire", boundingBox: "empty" };
      }
      // Sheer cliff drop for x >= 5
      if (cell.x >= 5) return { name: "air", boundingBox: "empty" };
      if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
      return { name: "air", boundingBox: "empty" };
    });

    const spot = evaluateAffordanceStandSpot(bot, campfire, {
      anchorPos: new Vec3(0.5, 64, 0.5),
      idealMinDist: 2.0,
      idealMaxDist: 3.1,
      maxRoamRadius: 5.5,
    });
    expect(spot).not.toBeNull();
    expect(spot!.x).toBeLessThan(4.5); // never steps onto cliff edge!
    expect(Math.hypot(spot!.x - campfire.x, spot!.z - campfire.z)).toBeGreaterThanOrEqual(1.85);
  });
});
