/**
 * `knowledge/resources.ts` — Pure static Minecraft 1.21.4 generalized resource acquisition graph:
 * mining (ore veins, wild trees, special blocks with Silk Touch / Fortune / Shears / pickaxe tier /
 * hazard rules), fluid source scooping, renewable entity extraction, mob-drop hunting, optimal Y /
 * dimension hints, and 9->1 storage block compression tables.
 *
 * Boundary: 100% pure static knowledge (zero live `bot`/`world` queries).
 */

export type ToolTier = "none" | "wood" | "stone" | "iron" | "diamond" | "netherite";

export type ResourceAcquisitionKind =
  | "mine_vein"
  | "mine_tree"
  | "mine_surface"
  | "mine_special"
  | "scoop_fluid"
  | "entity_extract"
  | "hunt_mob";

export type HarvestHazardKind = "lava_underneath" | "gravity_column" | "underwater";

export interface SpecialHarvestRule {
  requiredPickaxeTier?: Exclude<ToolTier, "none">;
  preferredEnchant?: "silk_touch" | "fortune";
  requiresSilkTouch?: boolean;
  requiresShears?: boolean;
  hazard?: HarvestHazardKind;
  expectedDropsPerBlock?: number;
}

export interface ResourceSourceRoute {
  kind: ResourceAcquisitionKind;
  /** Exact Minecraft block, fluid, or entity name to target in the world. */
  sourceName: string;
  /** Required held item for non-mining routes (e.g. `bucket`, `glass_bottle`, `shears`). */
  requiredItem?: string;
  special?: SpecialHarvestRule;
  dimensionHint?: "overworld" | "the_nether" | "the_end";
  optimalYRange?: readonly [number, number];
  note?: string;
}

export const TOOL_TIER_RANK: Readonly<Record<ToolTier, number>> = {
  none: 0,
  wood: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
};

export function parseToolTier(itemName: string): ToolTier {
  if (itemName.startsWith("netherite_")) return "netherite";
  if (itemName.startsWith("diamond_")) return "diamond";
  if (itemName.startsWith("iron_")) return "iron";
  if (itemName.startsWith("stone_")) return "stone";
  if (itemName.startsWith("wooden_") || itemName.startsWith("golden_")) return "wood";
  return "none";
}

export function pickaxeNameForTier(tier: Exclude<ToolTier, "none">): string {
  return tier === "wood" ? "wooden_pickaxe" : `${tier}_pickaxe`;
}

/**
 * Blocks that benefit from Silk Touch when harvested as themselves (either zero drop or degraded
 * drop without Silk Touch).
 */
export const SILK_TOUCH_PREFERRED_BLOCKS: ReadonlySet<string> = new Set([
  "glass",
  "tinted_glass",
  "glass_pane",
  "ice",
  "packed_ice",
  "blue_ice",
  "glowstone",
  "sea_lantern",
  "bookshelf",
  "chiseled_bookshelf",
  "grass_block",
  "mycelium",
  "podzol",
  "crimson_nylium",
  "warped_nylium",
  "bee_nest",
  "beehive",
  "ender_chest",
  "gilded_blackstone",
  "budding_amethyst",
  "amethyst_cluster",
  "sculk",
  "sculk_catalyst",
  "sculk_sensor",
  "calibrated_sculk_sensor",
  "sculk_shrieker",
  "sculk_vein",
  "turtle_egg",
  "campfire",
  "soul_campfire",
  "melon",
]);

export function prefersSilkTouchForBlock(blockName: string): boolean {
  return (
    SILK_TOUCH_PREFERRED_BLOCKS.has(blockName) ||
    blockName.endsWith("_glass") ||
    blockName.endsWith("_glass_pane") ||
    blockName.endsWith("_coral_block") ||
    blockName.endsWith("_coral") ||
    blockName.endsWith("_coral_fan")
  );
}

/** Blocks that require or strongly prefer `shears` to drop cleanly as themselves. */
export const SHEARS_PREFERRED_BLOCKS: ReadonlySet<string> = new Set([
  "cobweb",
  "vine",
  "glow_lichen",
  "twisting_vines",
  "weeping_vines",
  "hanging_roots",
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "seagrass",
  "nether_sprouts",
  "pale_hanging_moss",
]);

export function prefersShearsForBlock(blockName: string): boolean {
  return SHEARS_PREFERRED_BLOCKS.has(blockName) || blockName.endsWith("_leaves");
}

/** Blocks that yield bonus drops with `fortune` (never waste Fortune on plain stone/dirt). */
export function prefersFortuneForBlock(blockName: string): boolean {
  return (
    blockName.endsWith("_ore") ||
    blockName === "glowstone" ||
    blockName === "sea_lantern" ||
    blockName === "amethyst_cluster" ||
    blockName === "gilded_blackstone" ||
    blockName === "gravel"
  );
}

/**
 * Blocks that are cheap bulk materials (plain stone/dirt/netherrack/cobble/wood) where we should
 * prefer an expendable unenchanted tool over burning enchanted diamond/netherite durability.
 */
export function isCheapBulkDigBlock(blockName: string): boolean {
  return (
    blockName === "stone" ||
    blockName === "cobblestone" ||
    blockName === "deepslate" ||
    blockName === "cobbled_deepslate" ||
    blockName === "andesite" ||
    blockName === "diorite" ||
    blockName === "granite" ||
    blockName === "tuff" ||
    blockName === "netherrack" ||
    blockName === "dirt" ||
    blockName === "coarse_dirt" ||
    blockName === "sand" ||
    blockName === "red_sand" ||
    blockName === "gravel" ||
    blockName === "clay" ||
    blockName === "basalt" ||
    blockName === "blackstone" ||
    blockName === "sandstone" ||
    blockName === "red_sandstone"
  );
}

/** 9->1 reversible storage compression pairs for field inventory relief. */
export const COMPRESSIBLE_STORAGE_RECIPES: ReadonlyArray<{
  input: string;
  block: string;
  ratio: 9 | 4;
}> = [
  { input: "raw_iron", block: "raw_iron_block", ratio: 9 },
  { input: "raw_copper", block: "raw_copper_block", ratio: 9 },
  { input: "raw_gold", block: "raw_gold_block", ratio: 9 },
  { input: "coal", block: "coal_block", ratio: 9 },
  { input: "redstone", block: "redstone_block", ratio: 9 },
  { input: "lapis_lazuli", block: "lapis_block", ratio: 9 },
  { input: "iron_ingot", block: "iron_block", ratio: 9 },
  { input: "copper_ingot", block: "copper_block", ratio: 9 },
  { input: "gold_ingot", block: "gold_block", ratio: 9 },
  { input: "diamond", block: "diamond_block", ratio: 9 },
  { input: "emerald", block: "emerald_block", ratio: 9 },
  { input: "wheat", block: "hay_block", ratio: 9 },
  { input: "dried_kelp", block: "dried_kelp_block", ratio: 9 },
  { input: "bone_meal", block: "bone_block", ratio: 9 },
  { input: "slime_ball", block: "slime_block", ratio: 9 },
  { input: "quartz", block: "quartz_block", ratio: 4 },
  { input: "clay_ball", block: "clay", ratio: 4 },
  { input: "glowstone_dust", block: "glowstone", ratio: 4 },
];

const EXPLICIT_ITEM_ROUTES: Readonly<Record<string, readonly ResourceSourceRoute[]>> = {
  // --- Ores & Minerals ---
  coal: [
    {
      kind: "mine_vein",
      sourceName: "coal_ore",
      special: { requiredPickaxeTier: "wood", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [0, 192],
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_coal_ore",
      special: { requiredPickaxeTier: "wood", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-64, 0],
    },
  ],
  raw_iron: [
    {
      kind: "mine_vein",
      sourceName: "iron_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-24, 56],
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_iron_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-64, 0],
    },
  ],
  raw_copper: [
    {
      kind: "mine_vein",
      sourceName: "copper_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 3 },
      dimensionHint: "overworld",
      optimalYRange: [0, 96],
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_copper_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 3 },
      dimensionHint: "overworld",
      optimalYRange: [-16, 0],
    },
  ],
  raw_gold: [
    {
      kind: "mine_vein",
      sourceName: "gold_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-64, 32],
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_gold_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-64, 0],
    },
  ],
  gold_nugget: [
    {
      kind: "mine_vein",
      sourceName: "nether_gold_ore",
      special: { requiredPickaxeTier: "wood", preferredEnchant: "fortune", expectedDropsPerBlock: 4 },
      dimensionHint: "the_nether",
      optimalYRange: [10, 117],
    },
  ],
  diamond: [
    {
      kind: "mine_vein",
      sourceName: "deepslate_diamond_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-59, -16],
      note: "Densest around Y=-58; watch for lava lakes at Y=-54.",
    },
    {
      kind: "mine_vein",
      sourceName: "diamond_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-16, 16],
    },
  ],
  redstone: [
    {
      kind: "mine_vein",
      sourceName: "deepslate_redstone_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 4 },
      dimensionHint: "overworld",
      optimalYRange: [-59, 0],
    },
    {
      kind: "mine_vein",
      sourceName: "redstone_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 4 },
      dimensionHint: "overworld",
      optimalYRange: [0, 15],
    },
  ],
  lapis_lazuli: [
    {
      kind: "mine_vein",
      sourceName: "lapis_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 6 },
      dimensionHint: "overworld",
      optimalYRange: [-32, 32],
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_lapis_ore",
      special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune", expectedDropsPerBlock: 6 },
      dimensionHint: "overworld",
      optimalYRange: [-64, 0],
    },
  ],
  emerald: [
    {
      kind: "mine_vein",
      sourceName: "emerald_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [32, 256],
      note: "Found in mountain/windswept biomes.",
    },
    {
      kind: "mine_vein",
      sourceName: "deepslate_emerald_ore",
      special: { requiredPickaxeTier: "iron", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "overworld",
      optimalYRange: [-16, 0],
    },
  ],
  quartz: [
    {
      kind: "mine_vein",
      sourceName: "nether_quartz_ore",
      special: { requiredPickaxeTier: "wood", preferredEnchant: "fortune", expectedDropsPerBlock: 1 },
      dimensionHint: "the_nether",
      optimalYRange: [10, 117],
    },
  ],
  ancient_debris: [
    {
      kind: "mine_vein",
      sourceName: "ancient_debris",
      special: { requiredPickaxeTier: "diamond", expectedDropsPerBlock: 1 },
      dimensionHint: "the_nether",
      optimalYRange: [8, 22],
      note: "Densest around Y=15 in the Nether.",
    },
  ],

  // --- Special & Bulk Blocks ---
  cobblestone: [
    {
      kind: "mine_surface",
      sourceName: "stone",
      special: { requiredPickaxeTier: "wood", expectedDropsPerBlock: 1 },
    },
    {
      kind: "mine_surface",
      sourceName: "cobblestone",
      special: { requiredPickaxeTier: "wood", expectedDropsPerBlock: 1 },
    },
  ],
  cobbled_deepslate: [
    {
      kind: "mine_surface",
      sourceName: "deepslate",
      special: { requiredPickaxeTier: "wood", expectedDropsPerBlock: 1 },
      optimalYRange: [-64, 0],
    },
  ],
  obsidian: [
    {
      kind: "mine_special",
      sourceName: "obsidian",
      special: {
        requiredPickaxeTier: "diamond",
        hazard: "lava_underneath",
        expectedDropsPerBlock: 1,
      },
      note: "Requires diamond+ pickaxe; check/douse lava directly underneath before breaking.",
    },
  ],
  flint: [
    {
      kind: "mine_special",
      sourceName: "gravel",
      special: { preferredEnchant: "fortune", hazard: "gravity_column", expectedDropsPerBlock: 0.2 },
    },
  ],
  gravel: [
    {
      kind: "mine_special",
      sourceName: "gravel",
      special: { hazard: "gravity_column", expectedDropsPerBlock: 1 },
    },
  ],
  sand: [
    {
      kind: "mine_special",
      sourceName: "sand",
      special: { hazard: "gravity_column", expectedDropsPerBlock: 1 },
    },
  ],
  red_sand: [
    {
      kind: "mine_special",
      sourceName: "red_sand",
      special: { hazard: "gravity_column", expectedDropsPerBlock: 1 },
    },
  ],
  clay_ball: [
    {
      kind: "mine_special",
      sourceName: "clay",
      special: { hazard: "underwater", expectedDropsPerBlock: 4 },
      note: "Usually submerged in rivers/swamps/lush caves; monitor oxygen.",
    },
  ],
  glowstone_dust: [
    {
      kind: "mine_special",
      sourceName: "glowstone",
      special: { preferredEnchant: "fortune", expectedDropsPerBlock: 3 },
      dimensionHint: "the_nether",
    },
  ],
  glowstone: [
    {
      kind: "mine_special",
      sourceName: "glowstone",
      special: { requiresSilkTouch: true, preferredEnchant: "silk_touch", expectedDropsPerBlock: 1 },
      dimensionHint: "the_nether",
    },
  ],
  ice: [
    {
      kind: "mine_special",
      sourceName: "ice",
      special: { requiresSilkTouch: true, preferredEnchant: "silk_touch", expectedDropsPerBlock: 1 },
    },
  ],
  packed_ice: [
    {
      kind: "mine_special",
      sourceName: "packed_ice",
      special: { requiresSilkTouch: true, preferredEnchant: "silk_touch", expectedDropsPerBlock: 1 },
    },
  ],
  blue_ice: [
    {
      kind: "mine_special",
      sourceName: "blue_ice",
      special: { requiresSilkTouch: true, preferredEnchant: "silk_touch", expectedDropsPerBlock: 1 },
    },
  ],
  amethyst_shard: [
    {
      kind: "mine_special",
      sourceName: "amethyst_cluster",
      special: { requiredPickaxeTier: "wood", preferredEnchant: "fortune", expectedDropsPerBlock: 4 },
    },
  ],
  sugar_cane: [
    {
      kind: "mine_surface",
      sourceName: "sugar_cane",
      note: "Harvest above the bottom block along shorelines so it regrows.",
    },
  ],
  bamboo: [{ kind: "mine_surface", sourceName: "bamboo" }],
  cactus: [{ kind: "mine_surface", sourceName: "cactus" }],
  kelp: [{ kind: "mine_special", sourceName: "kelp", special: { hazard: "underwater" } }],
  snowball: [{ kind: "mine_surface", sourceName: "snow", note: "Dig snow or snow_block with a shovel." }],

  // --- Fluids & Renewable Entity Extracts ---
  water_bucket: [
    {
      kind: "scoop_fluid",
      sourceName: "water",
      requiredItem: "bucket",
      note: "Scoop from a stationary water source block (level=0) using an empty bucket.",
    },
  ],
  lava_bucket: [
    {
      kind: "scoop_fluid",
      sourceName: "lava",
      requiredItem: "bucket",
      note: "Stand on a solid safe ledge and scoop a stationary lava source block (level=0).",
    },
  ],
  powder_snow_bucket: [
    {
      kind: "scoop_fluid",
      sourceName: "powder_snow",
      requiredItem: "bucket",
      note: "Scoop powder_snow with an empty bucket.",
    },
  ],
  water_bottle: [
    {
      kind: "scoop_fluid",
      sourceName: "water",
      requiredItem: "glass_bottle",
      note: "Fill glass_bottle from any water source block.",
    },
  ],
  milk_bucket: [
    {
      kind: "entity_extract",
      sourceName: "cow",
      requiredItem: "bucket",
      note: "Interact with an adult cow while holding an empty bucket (non-lethal).",
    },
  ],

  // --- Combat & Animal Mob Drops ---
  bone: [
    { kind: "hunt_mob", sourceName: "skeleton", note: "Use shield vs arrows; drops 0-2 bones." },
    { kind: "hunt_mob", sourceName: "stray" },
    { kind: "hunt_mob", sourceName: "bogged" },
  ],
  arrow: [{ kind: "hunt_mob", sourceName: "skeleton" }],
  string: [
    { kind: "hunt_mob", sourceName: "spider" },
    { kind: "hunt_mob", sourceName: "cave_spider" },
    { kind: "mine_special", sourceName: "cobweb", special: { expectedDropsPerBlock: 1 } },
  ],
  spider_eye: [
    { kind: "hunt_mob", sourceName: "spider" },
    { kind: "hunt_mob", sourceName: "cave_spider" },
  ],
  gunpowder: [
    {
      kind: "hunt_mob",
      sourceName: "creeper",
      note: "Prefer bow/crossbow or hit-and-retreat knockback to avoid blast.",
    },
    { kind: "hunt_mob", sourceName: "ghast", dimensionHint: "the_nether" },
  ],
  ender_pearl: [
    {
      kind: "hunt_mob",
      sourceName: "enderman",
      note: "Stand under 2-high ceiling or water edge when possible.",
    },
  ],
  blaze_rod: [
    {
      kind: "hunt_mob",
      sourceName: "blaze",
      dimensionHint: "the_nether",
      note: "Found in Nether Fortresses; bring shield or fire resistance.",
    },
  ],
  ghast_tear: [{ kind: "hunt_mob", sourceName: "ghast", dimensionHint: "the_nether" }],
  magma_cream: [{ kind: "hunt_mob", sourceName: "magma_cube", dimensionHint: "the_nether" }],
  slime_ball: [{ kind: "hunt_mob", sourceName: "slime", note: "Spawns in swamps at night or slime chunks below Y=40." }],
  rotten_flesh: [
    { kind: "hunt_mob", sourceName: "zombie" },
    { kind: "hunt_mob", sourceName: "husk" },
    { kind: "hunt_mob", sourceName: "drowned" },
  ],
  phantom_membrane: [{ kind: "hunt_mob", sourceName: "phantom" }],
  prismarine_shard: [{ kind: "hunt_mob", sourceName: "guardian", special: { hazard: "underwater" } }],
  prismarine_crystals: [{ kind: "hunt_mob", sourceName: "guardian", special: { hazard: "underwater" } }],
  leather: [
    { kind: "hunt_mob", sourceName: "cow", note: "Hunt wild adult cows only (never named/tamed/fenced pets)." },
    { kind: "hunt_mob", sourceName: "hoglin", dimensionHint: "the_nether" },
  ],
  beef: [{ kind: "hunt_mob", sourceName: "cow" }],
  porkchop: [
    { kind: "hunt_mob", sourceName: "pig" },
    { kind: "hunt_mob", sourceName: "hoglin", dimensionHint: "the_nether" },
  ],
  chicken: [{ kind: "hunt_mob", sourceName: "chicken" }],
  feather: [{ kind: "hunt_mob", sourceName: "chicken" }],
  mutton: [{ kind: "hunt_mob", sourceName: "sheep" }],
  ink_sac: [{ kind: "hunt_mob", sourceName: "squid", special: { hazard: "underwater" } }],
  glow_ink_sac: [{ kind: "hunt_mob", sourceName: "glow_squid", special: { hazard: "underwater" } }],
  rabbit_hide: [{ kind: "hunt_mob", sourceName: "rabbit" }],
};

/**
 * Resolves all known acquisition routes for any Minecraft item or block name (including pattern
 * fallbacks for logs, ores, wool, glass, leaves, and mod-added `*_ore`/`*_log` blocks).
 */
export function resolveResourceRoutes(itemOrBlockName: string): readonly ResourceSourceRoute[] {
  const clean = itemOrBlockName.trim().toLowerCase().replace(/^minecraft:/, "");
  if (!clean) return [];

  const direct = EXPLICIT_ITEM_ROUTES[clean];
  if (direct) return direct;

  if (clean.endsWith("_wool") || clean === "wool") {
    return [
      {
        kind: "entity_extract",
        sourceName: "sheep",
        requiredItem: "shears",
        note: "Prefer shearing sheep (renewable, non-lethal) when carrying shears.",
      },
      { kind: "hunt_mob", sourceName: "sheep" },
    ];
  }
  if (clean.endsWith("_log") || clean.endsWith("_stem") || clean === "bamboo_block") {
    return [{ kind: "mine_tree", sourceName: clean }];
  }
  if (clean.endsWith("_ore")) {
    return [
      {
        kind: "mine_vein",
        sourceName: clean,
        special: { requiredPickaxeTier: "stone", preferredEnchant: "fortune" },
      },
    ];
  }
  if (prefersShearsForBlock(clean)) {
    return [
      {
        kind: "mine_special",
        sourceName: clean,
        special: { requiresShears: true },
        requiredItem: "shears",
      },
    ];
  }
  if (prefersSilkTouchForBlock(clean)) {
    return [
      {
        kind: "mine_special",
        sourceName: clean,
        special: { requiresSilkTouch: true, preferredEnchant: "silk_touch" },
      },
    ];
  }
  return [{ kind: "mine_surface", sourceName: clean }];
}

/** Resolves all known mob names that drop `itemName` (or returns `[itemName]` if already a mob name). */
export function resolveMobTargetsForItemOrEntity(target: string): {
  entityNames: string[];
  extractItem?: string;
  isDropQuery: boolean;
} {
  const clean = target.trim().toLowerCase().replace(/^minecraft:/, "");
  const routes = EXPLICIT_ITEM_ROUTES[clean];
  if (routes) {
    const extract = routes.find((r) => r.kind === "entity_extract");
    const huntMobs = routes.filter((r) => r.kind === "hunt_mob").map((r) => r.sourceName);
    if (extract || huntMobs.length > 0) {
      const entityNames = [...new Set([...(extract ? [extract.sourceName] : []), ...huntMobs])];
      return {
        entityNames,
        extractItem: extract?.requiredItem,
        isDropQuery: true,
      };
    }
  }
  if (clean.endsWith("_wool") || clean === "wool") {
    return { entityNames: ["sheep"], extractItem: "shears", isDropQuery: true };
  }
  return { entityNames: [clean], isDropQuery: false };
}

/**
 * Extracts concrete ore block names (e.g. `iron_ore`, `deepslate_iron_ore`) implied by an active
 * directive's `material`, `until.inventory`, or missing blueprint materials for deep vein radar.
 */
export function extractRequestedOreBlocks(
  params?: Record<string, unknown> | null,
  blueprintMissing?: Record<string, number> | null,
): string[] {
  const candidates: string[] = [];
  if (typeof params?.material === "string" && params.material.trim()) {
    candidates.push(params.material);
  }
  const untilInv = (params?.until as { inventory?: Record<string, number> } | undefined)?.inventory;
  if (untilInv && typeof untilInv === "object") {
    candidates.push(...Object.keys(untilInv));
  }
  if (blueprintMissing && typeof blueprintMissing === "object") {
    candidates.push(...Object.keys(blueprintMissing));
  }
  const ores = new Set<string>();
  for (const item of candidates) {
    for (const route of resolveResourceRoutes(item)) {
      if (
        route.kind === "mine_vein" &&
        (route.sourceName.endsWith("_ore") || route.sourceName === "ancient_debris")
      ) {
        ores.add(route.sourceName);
      }
    }
  }
  return [...ores];
}

/**
 * Returns the minimum pickaxe tier required to harvest an ore/stone block (`"none"` when hand-diggable).
 */
export function requiredPickaxeTierForBlock(blockName: string): ToolTier {
  const clean = blockName.trim().toLowerCase().replace(/^minecraft:/, "");
  for (const routes of Object.values(EXPLICIT_ITEM_ROUTES)) {
    for (const route of routes) {
      if (route.sourceName === clean && route.special?.requiredPickaxeTier) {
        return route.special.requiredPickaxeTier;
      }
    }
  }
  if (clean === "obsidian" || clean === "crying_obsidian" || clean === "ancient_debris") {
    return "diamond";
  }
  if (
    clean.includes("diamond_ore") ||
    clean.includes("emerald_ore") ||
    clean.includes("gold_ore") ||
    clean.includes("redstone_ore")
  ) {
    return "iron";
  }
  if (clean.includes("iron_ore") || clean.includes("lapis_ore") || clean.includes("copper_ore")) {
    return "stone";
  }
  if (clean.endsWith("_ore") || clean === "stone" || clean === "deepslate" || clean === "cobblestone") {
    return "wood";
  }
  return "none";
}

/** Compatibility says where an item can come from, never where an observed pickup originated. */
export function matchesResourceSource(item: string, block: string) {
  return (
    item
      .trim()
      .toLowerCase()
      .replace(/^minecraft:/, "") === block ||
    resolveResourceRoutes(item).some(
      (route) => route.sourceName === block && route.kind.startsWith("mine_"),
    )
  );
}
