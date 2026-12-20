import type { Bot } from "mineflayer";
import { describe, expect, it, vi } from "vitest";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";

import {
  analyzeDigSafety,
  ensureJava1214DigTimeCompat,
  estimateAccurateDigTimeMs,
} from "../src/action/skills/primitives/blocks.js";
import {
  equipBestToolForBlock,
  selectSmartToolForBlock,
} from "../src/action/skills/primitives/loadout.js";
import { VALUABLE_TOOL_DURABILITY_FLOOR } from "../src/knowledge/durability.js";

const mcData = minecraftData("1.21.4");

function makeItem1214(
  name: string,
  slot: number,
  options: { damage?: number; enchantIds?: Array<{ id: number; level: number }> } = {},
) {
  const def = mcData.itemsByName[name]!;
  const componentMap = new Map<string, { type: string; data: unknown }>();
  if (options.damage !== undefined) {
    componentMap.set("damage", { type: "damage", data: options.damage });
  }
  if (options.enchantIds && options.enchantIds.length > 0) {
    componentMap.set("enchantments", {
      type: "enchantments",
      data: { enchantments: options.enchantIds, showTooltip: true },
    });
  }
  return {
    type: def.id,
    name,
    slot,
    count: 1,
    maxDurability: def.maxDurability,
    durabilityUsed: options.damage ?? 0,
    componentMap,
  };
}

describe("Substrate C1 Java 1.21.4 tool stewardship & 6-face dig safety", () => {
  // Mock server enchantment registry IDs (Java 1.21.4 Data Components use server numeric indices!).
  const serverRegistries = {
    enchantments: [
      "minecraft:protection",
      "minecraft:efficiency",
      "minecraft:silk_touch",
      "minecraft:fortune",
      "minecraft:aqua_affinity",
    ],
  };

  const makeToolBot = (items: ReturnType<typeof makeItem1214>[], heldIndex = 0) =>
    ({
      version: "1.21.4",
      registry: mcData,
      heldItem: items[heldIndex] ?? null,
      inventory: {
        items: () => items,
        slots: Array(46).fill(null),
      },
      entity: { position: new Vec3(0, 64, 0), onGround: true },
      blockAt: () => ({ name: "air" }),
      digTime: () => 2000,
    }) as never;

  it.each(["cancelled", "moved", "fragile"])(
    "re-checks authority and choice after a failed swap (%s)",
    async (mode) => {
      const items = [makeItem1214("torch", 36), makeItem1214("iron_pickaxe", 37)];
      const bot: Bot = makeToolBot(items);
      const block = { name: "iron_ore" } as NonNullable<ReturnType<Bot["blockAt"]>>;
      let cancelled = false;
      const equip = vi.fn(async () => {
        cancelled = mode === "cancelled";
        items[1] =
          mode === "fragile"
            ? makeItem1214("diamond_pickaxe", 38, { damage: 1560 })
            : makeItem1214("iron_pickaxe", 38);
        throw new Error("Interrupted swap");
      });
      const select = vi.fn(() => Object.assign(bot, { heldItem: items[1] }));
      Object.assign(bot, { equip, setQuickBarSlot: select });
      const result = equipBestToolForBlock(bot, block, () => cancelled);
      if (cancelled) await expect(result).rejects.toThrow("interrupted");
      else await expect(result).resolves.toMatchObject({ ok: mode === "moved" });
      expect(equip).toHaveBeenCalledOnce();
      if (mode === "moved") expect(select).toHaveBeenCalledWith(2);
      else expect(select).not.toHaveBeenCalled();
    },
  );

  it("decodes 1.21.4 component enchantments to pick Silk Touch, Shears, cheap Stone Pick, and guards fragile Fortune Diamond Pick", () => {
    const fragileFortuneDiamond = makeItem1214("diamond_pickaxe", 36, {
      damage: 1561 - 8, // 8 durability remaining <= 12 shatter floor!
      enchantIds: [
        { id: 1, level: 5 }, // efficiency V
        { id: 3, level: 3 }, // fortune III
      ],
    });
    const fullSilkDiamond = makeItem1214("diamond_pickaxe", 37, {
      damage: 10,
      enchantIds: [{ id: 2, level: 1 }], // silk_touch I
    });
    const stonePick = makeItem1214("stone_pickaxe", 38, { damage: 20 });
    const shears = makeItem1214("shears", 39, { damage: 0 });

    const bot = makeToolBot([fragileFortuneDiamond, fullSilkDiamond, stonePick, shears]);

    // 1. Glass -> MUST select Silk Touch diamond pickaxe (not stone pickaxe!).
    const glassPick = selectSmartToolForBlock(bot, mcData.blocksByName.glass!, { serverRegistries });
    expect(glassPick.ok).toBe(true);
    expect(glassPick.item?.slot).toBe(37);

    // 2. Cobweb / Leaves -> MUST select Shears!
    const webPick = selectSmartToolForBlock(bot, mcData.blocksByName.cobweb!, { serverRegistries });
    expect(webPick.ok).toBe(true);
    expect(webPick.itemName).toBe("shears");

    // 3. Plain stone -> MUST prefer cheap Stone Pickaxe to preserve diamond/enchanted durability!
    const stoneRes = selectSmartToolForBlock(bot, mcData.blocksByName.stone!, { serverRegistries });
    expect(stoneRes.ok).toBe(true);
    expect(stoneRes.itemName).toBe("stone_pickaxe");

    // 4. Diamond Ore when ONLY fragile Fortune pickaxe (8 <= 12) can harvest -> MUST REFUSE to shatter!
    const fragileOnlyBot = makeToolBot([fragileFortuneDiamond, stonePick]);
    const diamondOreRes = selectSmartToolForBlock(fragileOnlyBot, mcData.blocksByName.diamond_ore!, {
      serverRegistries,
    });
    expect(diamondOreRes.ok).toBe(false);
    expect(diamondOreRes.blockedValuableTool).toEqual({
      name: "diamond_pickaxe",
      remaining: 8,
    });
    expect(diamondOreRes.blockedValuableTool!.remaining).toBeLessThanOrEqual(
      VALUABLE_TOOL_DURABILITY_FLOOR,
    );
  });

  it("scales Java 1.21.4 digTime for Efficiency enchantment, underwater 5x penalty, and Aqua Affinity", () => {
    const effPick = makeItem1214("diamond_pickaxe", 36, {
      enchantIds: [{ id: 1, level: 5 }],
    });
    const aquaHelmet = makeItem1214("diamond_helmet", 5, {
      enchantIds: [{ id: 4, level: 1 }],
    });

    const dryBot = {
      version: "1.21.4",
      registry: mcData,
      heldItem: effPick,
      inventory: { items: () => [effPick], slots: Array(46).fill(null) },
      entity: { position: new Vec3(0, 64, 0), onGround: true },
      blockAt: () => ({ name: "air" }),
      digTime: () => 5000,
    } as never;
    const dryMs = estimateAccurateDigTimeMs(dryBot, mcData.blocksByName.obsidian as never, serverRegistries);
    expect(dryMs).toBeLessThan(2000); // Efficiency V speeds up over blind 5000ms baseline!

    const submergedSlots = Array(46).fill(null);
    const wetBot = {
      version: "1.21.4",
      registry: mcData,
      heldItem: effPick,
      inventory: { items: () => [effPick], slots: submergedSlots },
      entity: { position: new Vec3(0, 64, 0), onGround: true },
      blockAt: () => ({ name: "water" }),
      digTime: () => 5000,
    } as never;
    const wetNoAquaMs = estimateAccurateDigTimeMs(wetBot, mcData.blocksByName.clay as never, serverRegistries);
    expect(wetNoAquaMs).toBeGreaterThan(dryMs * 4);

    submergedSlots[5] = aquaHelmet;
    const wetWithAquaMs = estimateAccurateDigTimeMs(wetBot, mcData.blocksByName.clay as never, serverRegistries);
    expect(wetWithAquaMs).toBe(dryMs);

    // Regression test for upstream `minecraft-data` 1.21.4 `incorrect_for_wooden_tool` bug (93 blocks):
    // Efficiency V Diamond Pickaxe on Obsidian MUST compute ~2.25s..3.2s, NEVER bare-hand 75,000ms!
    ensureJava1214DigTimeCompat(dryBot, serverRegistries);
    const obsiMs = (dryBot as unknown as { digTime: (b: unknown) => number }).digTime(
      mcData.blocksByName.obsidian,
    );
    expect(obsiMs).toBeGreaterThanOrEqual(2200);
    expect(obsiMs).toBeLessThan(3500);
  });

  it("analyzes 6-face physics safety: gravity top-down hint, obsidian lava-underneath douse, and contained cobble-gen exemption", () => {
    const makeWorldBot = (blocks: Record<string, string>, botPos = new Vec3(0, 64, 2)) =>
      ({
        entity: { position: botPos },
        blockAt: (p: Vec3) => ({ name: blocks[`${p.x},${p.y},${p.z}`] ?? "air" }),
      }) as never;

    // 1. Gravel under gravel -> reports falling_column_above + dig_top_down mitigation!
    const gravelBot = makeWorldBot({ "0,64,0": "gravel", "0,65,0": "gravel" });
    const gravelRep = analyzeDigSafety(gravelBot, new Vec3(0, 64, 0));
    expect(gravelRep.safe).toBe(false);
    expect(gravelRep.hazard).toBe("falling_column_above");
    expect(gravelRep.mitigation).toBe("dig_top_down");

    // 2. Obsidian over lava -> reports lava_below + water_douse_below mitigation!
    const obsiBot = makeWorldBot({ "0,64,0": "obsidian", "0,63,0": "lava" });
    const obsiRep = analyzeDigSafety(obsiBot, new Vec3(0, 64, 0));
    expect(obsiRep.safe).toBe(false);
    expect(obsiRep.hazard).toBe("lava_below");
    expect(obsiRep.mitigation).toBe("water_douse_below");

    // 3. Cobblestone next to lava: unsafe by default, SAFE with allowContainedAdjacentLava when bot stands back!
    const cobbleGenBot = makeWorldBot({ "0,64,0": "cobblestone", "1,64,0": "lava" }, new Vec3(0, 64, 2));
    expect(analyzeDigSafety(cobbleGenBot, new Vec3(0, 64, 0)).safe).toBe(false);
    expect(
      analyzeDigSafety(cobbleGenBot, new Vec3(0, 64, 0), { allowContainedAdjacentLava: true }).safe,
    ).toBe(true);
  });
});
