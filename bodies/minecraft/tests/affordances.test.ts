import { describe, expect, it } from "vitest";

import {
  classifyAffordanceBlock,
  classifyAffordanceEntity,
  isOverheadShelterBlock,
  isPartnerWorkingTool,
} from "../src/knowledge/affordances.js";

describe("Ecological affordance taxonomy (Vanilla + Mod generalization)", () => {
  it("classifies warmth, workshop, and nature blocks accurately including modded names", () => {
    const litCampfire = classifyAffordanceBlock("campfire", { lit: true });
    expect(litCampfire?.kind).toBe("warmth_hearth");
    expect(litCampfire?.crouchFriendly).toBe(true);
    expect(classifyAffordanceBlock("campfire", { lit: false })).toBeNull();

    expect(classifyAffordanceBlock("furnace", { lit: true })?.kind).toBe("warmth_hearth");
    expect(classifyAffordanceBlock("furnace", { lit: false })?.kind).toBe("workshop_study");
    expect(classifyAffordanceBlock("create:brass_brazier", { lit: true })?.kind).toBe(
      "warmth_hearth",
    );

    expect(classifyAffordanceBlock("enchanting_table")?.kind).toBe("workshop_study");
    expect(classifyAffordanceBlock("ars_nouveau:arcane_pedestal")?.kind).toBe("workshop_study");
    expect(classifyAffordanceBlock("oak_sign")?.kind).toBe("workshop_study");

    expect(classifyAffordanceBlock("poppy")?.kind).toBe("nature_curiosity");
    expect(classifyAffordanceBlock("amethyst_cluster")?.kind).toBe("nature_curiosity");
    expect(classifyAffordanceBlock("biomesoplenty:cherry_blossom")?.kind).toBe("nature_curiosity");
    expect(classifyAffordanceBlock("stone")).toBeNull();
    expect(classifyAffordanceBlock("air")).toBeNull();
  });

  it("classifies charming animals, villagers, and modded passive creatures while rejecting hostiles", () => {
    const cat = classifyAffordanceEntity({ name: "cat", type: "mob" });
    expect(cat?.kind).toBe("living_company");
    expect(cat?.crouchFriendly).toBe(true);

    const villager = classifyAffordanceEntity({ name: "villager", type: "mob" });
    expect(villager?.kind).toBe("living_company");
    expect(villager?.crouchFriendly).toBe(false);

    const moddedPet = classifyAffordanceEntity({ name: "alexsmobs:capybara", type: "animal" });
    expect(moddedPet?.kind).toBe("living_company");

    expect(classifyAffordanceEntity({ name: "zombie", type: "hostile" })).toBeNull();
    expect(classifyAffordanceEntity({ name: "arrow", type: "projectile" })).toBeNull();
    expect(classifyAffordanceEntity({ name: "Eric", type: "player" })).toBeNull();
  });

  it("distinguishes real overhead rain cover and partner active work tools", () => {
    expect(isOverheadShelterBlock("stone_bricks", "block")).toBe(true);
    expect(isOverheadShelterBlock("oak_leaves", "block")).toBe(true);
    expect(isOverheadShelterBlock("torch", "empty")).toBe(false);
    expect(isOverheadShelterBlock("glass_pane", "block")).toBe(false);
    expect(isOverheadShelterBlock("oak_fence", "block")).toBe(false);
    expect(isOverheadShelterBlock("lava", "empty")).toBe(false);

    expect(isPartnerWorkingTool("diamond_pickaxe")).toBe(true);
    expect(isPartnerWorkingTool("birch_planks")).toBe(true);
    expect(isPartnerWorkingTool("torch")).toBe(true);
    expect(isPartnerWorkingTool("cooked_beef")).toBe(false);
    expect(isPartnerWorkingTool("iron_sword")).toBe(false);
  });
});
