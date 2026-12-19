/**
 * Static Knowledge (`knowledge/placement.ts`) — Single-source Minecraft 1.21.4 block placement
 * physics, support-face solver, orientation solver, block-to-item mapping, and state matcher.
 *
 * Shared identically by BOTH `action/skills/building.ts` (`supported` & match checks) and
 * `action/skills/blocks.ts` (`placeBlockAtPosition`) so blueprint readiness and physical
 * placement can NEVER disagree or enter place-conflict-clear loops.
 *
 * Boundary: Pure static game knowledge only. Zero live `bot` / world queries.
 */

import { isAirBlock } from "./blocks.js";

export type HorizontalFacing = "north" | "south" | "east" | "west";
export type BlockStateProperties = Record<string, string | number | boolean>;

export interface PlacementDirection {
  name: HorizontalFacing;
  dx: number;
  dz: number;
  yaw: number;
}

export const HORIZONTAL_DIRECTIONS: readonly PlacementDirection[] = [
  { name: "north", dx: 0, dz: -1, yaw: 0 },
  { name: "south", dx: 0, dz: 1, yaw: Math.PI },
  { name: "west", dx: -1, dz: 0, yaw: Math.PI / 2 },
  { name: "east", dx: 1, dz: 0, yaw: -Math.PI / 2 },
];

export interface PlacementFaceCandidate {
  /** Neighbor offset `(dx, dy, dz)` relative to the target cell holding the support block. */
  offset: readonly [number, number, number];
  /** Click normal `(fx, fy, fz)` pointing from the support block into the target cell. */
  face: readonly [number, number, number];
}

export interface SelectedPlacementFace extends PlacementFaceCandidate {
  /** Required vertical click half when placing top/bottom slabs, stairs, or trapdoors on a side face. */
  half?: "top" | "bottom";
}

const WALL_PREFERRED_FACES: readonly PlacementFaceCandidate[] = [
  { offset: [1, 0, 0], face: [-1, 0, 0] },
  { offset: [-1, 0, 0], face: [1, 0, 0] },
  { offset: [0, 0, 1], face: [0, 0, -1] },
  { offset: [0, 0, -1], face: [0, 0, 1] },
  { offset: [0, -1, 0], face: [0, 1, 0] },
  { offset: [0, 1, 0], face: [0, -1, 0] },
];

const HANGING_ENTITY_ITEMS = new Set(["item_frame", "glow_item_frame", "painting"]);
const PLACEABLE_ENTITY_ITEMS = new Set([
  "item_frame",
  "glow_item_frame",
  "painting",
  "armor_stand",
]);

/** True for items placed via `block_place` that spawn hanging entities instead of world blocks. */
export function isHangingEntityItem(itemName: string): boolean {
  return HANGING_ENTITY_ITEMS.has(itemName);
}

/** True for items placed via `block_place` that spawn an entity (`item_frame`, `glow_item_frame`, `painting`, `armor_stand`). */
export function isPlaceableEntityItem(itemName: string): boolean {
  return PLACEABLE_ENTITY_ITEMS.has(itemName);
}

const ALL_PLACEMENT_FACES: readonly PlacementFaceCandidate[] = [
  { offset: [0, -1, 0], face: [0, 1, 0] },
  { offset: [1, 0, 0], face: [-1, 0, 0] },
  { offset: [-1, 0, 0], face: [1, 0, 0] },
  { offset: [0, 0, 1], face: [0, 0, -1] },
  { offset: [0, 0, -1], face: [0, 0, 1] },
  { offset: [0, 1, 0], face: [0, -1, 0] },
];

const BLOCK_TO_ITEM_MAP: Record<string, string> = {
  wall_torch: "torch",
  soul_wall_torch: "soul_torch",
  redstone_wall_torch: "redstone_torch",
  redstone_wire: "redstone",
  tripwire: "string",
  wheat: "wheat_seeds",
  carrots: "carrot",
  potatoes: "potato",
  beetroots: "beetroot_seeds",
  cocoa: "cocoa_beans",
  pumpkin_stem: "pumpkin_seeds",
  melon_stem: "melon_seeds",
  water: "water_bucket",
  lava: "lava_bucket",
  powder_snow: "powder_snow_bucket",
};

/** Maps wall-variant / crop / wire block IDs to the actual inventory item needed to place them. */
export function blockToInventoryItemName(blockName: string): string {
  if (BLOCK_TO_ITEM_MAP[blockName]) return BLOCK_TO_ITEM_MAP[blockName]!;
  if (blockName.endsWith("_wall_sign")) return blockName.replace("_wall_sign", "_sign");
  if (blockName.endsWith("_wall_hanging_sign")) {
    return blockName.replace("_wall_hanging_sign", "_hanging_sign");
  }
  if (blockName.endsWith("_wall_banner")) return blockName.replace("_wall_banner", "_banner");
  if (blockName.endsWith("_wall_head")) return blockName.replace("_wall_head", "_head");
  if (blockName.endsWith("_wall_skull")) return blockName.replace("_wall_skull", "_skull");
  if (blockName.endsWith("_wall_fan")) return blockName.replace("_wall_fan", "_fan");
  return blockName;
}

const WALL_ATTACHED_EXACT = new Set([
  "wall_torch",
  "soul_wall_torch",
  "redstone_wall_torch",
  "ladder",
  "tripwire_hook",
  "cocoa",
  "painting",
]);

const WALL_PREFERRED_EXACT = new Set(["item_frame", "glow_item_frame"]);

const FLOOR_REQUIRED_EXACT = new Set([
  "torch",
  "soul_torch",
  "redstone_torch",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "redstone_wire",
  "repeater",
  "comparator",
  "cake",
  "flower_pot",
  "campfire",
  "soul_campfire",
  "brewing_stand",
  "enchanting_table",
  "snow",
  "sugar_cane",
  "bamboo",
  "scaffolding",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "nether_wart",
  "lectern",
  "stonecutter",
  "armor_stand",
]);

const GRAVITY_BLOCKS_EXACT = new Set([
  "sand",
  "red_sand",
  "gravel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "dragon_egg",
  "suspicious_sand",
  "suspicious_gravel",
]);

const SIX_DIRECTION_TOWARD_BLOCKS = new Set([
  "piston",
  "sticky_piston",
  "observer",
  "dispenser",
  "dropper",
  "barrel",
  "crafter",
]);

const AXIS_ORIENTED_EXACT = new Set([
  "basalt",
  "polished_basalt",
  "quartz_pillar",
  "purpur_pillar",
  "hay_block",
  "bone_block",
  "chain",
  "ochre_froglight",
  "verdant_froglight",
  "pearlescent_froglight",
  "muddy_mangrove_roots",
  "bamboo_block",
  "stripped_bamboo_block",
  "deepslate",
]);

export type PlacementFamily =
  | "wall_attached"
  | "wall_preferred"
  | "ceiling_attached"
  | "floor_required"
  | "gravity"
  | "axis_oriented"
  | "half_oriented"
  | "generic";

function isWallAttachedBlock(
  blockName: string,
  properties: BlockStateProperties = {},
): boolean {
  if (
    WALL_ATTACHED_EXACT.has(blockName) ||
    blockName.endsWith("_wall_sign") ||
    blockName.endsWith("_wall_hanging_sign") ||
    blockName.endsWith("_wall_banner") ||
    blockName.endsWith("_wall_head") ||
    blockName.endsWith("_wall_skull") ||
    blockName.endsWith("_wall_fan")
  ) {
    return true;
  }
  if (blockName.endsWith("_button") || blockName === "lever") {
    return properties.face === "wall" || (properties.face === undefined && properties.facing !== undefined);
  }
  if (blockName === "bell") {
    return properties.attachment === "single_wall" || properties.attachment === "double_wall";
  }
  return false;
}

function isCeilingAttachedBlock(
  blockName: string,
  properties: BlockStateProperties = {},
): boolean {
  if ((blockName === "lantern" || blockName === "soul_lantern") && String(properties.hanging) === "true") {
    return true;
  }
  if (blockName.endsWith("_hanging_sign") && !blockName.endsWith("_wall_hanging_sign")) {
    return true;
  }
  if ((blockName.endsWith("_button") || blockName === "lever") && properties.face === "ceiling") {
    return true;
  }
  if (blockName === "bell" && properties.attachment === "ceiling") {
    return true;
  }
  return blockName === "spore_blossom" || blockName === "hanging_roots";
}

function isFloorRequiredBlock(
  blockName: string,
  properties: BlockStateProperties = {},
): boolean {
  if (isCeilingAttachedBlock(blockName, properties) || isWallAttachedBlock(blockName, properties)) {
    return false;
  }
  if (
    FLOOR_REQUIRED_EXACT.has(blockName) ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_bed") ||
    blockName.endsWith("_carpet") ||
    blockName.endsWith("_pressure_plate") ||
    blockName.endsWith("_sapling") ||
    (blockName.endsWith("_sign") && !blockName.includes("_wall_") && !blockName.includes("_hanging_")) ||
    (blockName.endsWith("_banner") && !blockName.endsWith("_wall_banner"))
  ) {
    return true;
  }
  if (blockName === "lantern" || blockName === "soul_lantern") {
    return String(properties.hanging) !== "true";
  }
  if ((blockName.endsWith("_button") || blockName === "lever") && properties.face === "floor") {
    return true;
  }
  if (blockName === "bell" && properties.attachment === "floor") {
    return true;
  }
  return false;
}

export function isGravityBlock(blockName: string): boolean {
  return GRAVITY_BLOCKS_EXACT.has(blockName) || blockName.endsWith("_concrete_powder");
}

function isAxisOrientedBlock(blockName: string): boolean {
  return (
    AXIS_ORIENTED_EXACT.has(blockName) ||
    blockName.endsWith("_log") ||
    blockName.endsWith("_wood") ||
    blockName.endsWith("_stem") ||
    blockName.endsWith("_hyphae")
  );
}

function isHalfOrientedBlock(blockName: string): boolean {
  return (
    blockName.endsWith("_stairs") ||
    blockName.endsWith("_slab") ||
    blockName.endsWith("_trapdoor")
  );
}

export function classifyPlacementFamily(
  blockName: string,
  properties: BlockStateProperties = {},
): PlacementFamily {
  if (isWallAttachedBlock(blockName, properties)) return "wall_attached";
  if (WALL_PREFERRED_EXACT.has(blockName)) return "wall_preferred";
  if (isCeilingAttachedBlock(blockName, properties)) return "ceiling_attached";
  if (isFloorRequiredBlock(blockName, properties)) return "floor_required";
  if (isGravityBlock(blockName)) return "gravity";
  if (isHalfOrientedBlock(blockName)) return "half_oriented";
  if (isAxisOrientedBlock(blockName)) return "axis_oriented";
  return "generic";
}

/** A temporary click face cannot keep an attached or falling block in place. */
export function requiresPermanentSupport(name: string, properties?: BlockStateProperties): boolean {
  const family = classifyPlacementFamily(name, properties);
  return family === "gravity" || family.endsWith("_attached") || family === "floor_required";
}

function directionForFacing(facing: unknown): PlacementDirection | undefined {
  if (typeof facing !== "string") return undefined;
  return HORIZONTAL_DIRECTIONS.find((d) => d.name === facing);
}

/**
 * Selects the exact legal support-block neighbor offset and click face normal for placing
 * `blockName` with `properties`, using pure `isSupportAt(dx, dy, dz)`.
 *
 * Returns `null` when no physically valid support neighbor currently exists.
 */
export function selectPlacementFace(
  blockName: string,
  properties: BlockStateProperties,
  isSupportAt: (dx: number, dy: number, dz: number) => boolean,
): SelectedPlacementFace | null {
  const family = classifyPlacementFamily(blockName, properties);
  const facingDir = directionForFacing(properties.facing);
  const halfRaw = properties.half ?? properties.type;
  const desiredHalf: "top" | "bottom" | undefined =
    halfRaw === "top" || halfRaw === "bottom" ? halfRaw : undefined;

  // 1. Wall-attached blocks MUST click the exact face matching `facing` (neighbor at `-facing`).
  if (family === "wall_attached") {
    // Double wall mounts can retain the opposite anchor. Wall hanging signs
    // hang along the axis perpendicular to their display direction.
    if (
      facingDir &&
      (properties.attachment === "double_wall" || blockName.endsWith("_wall_hanging_sign"))
    ) {
      const perpendicular = blockName.endsWith("_wall_hanging_sign");
      const dx = perpendicular ? facingDir.dz : facingDir.dx;
      const dz = perpendicular ? facingDir.dx : facingDir.dz;
      for (const sign of [-1, 1]) {
        const x = sign * dx || 0;
        const z = sign * dz || 0;
        if (isSupportAt(x, 0, z)) return { offset: [x, 0, z], face: [-x || 0, 0, -z || 0] };
      }
      return null;
    }
    if (facingDir) {
      const ox = facingDir.dx === 0 ? 0 : -facingDir.dx;
      const oz = facingDir.dz === 0 ? 0 : -facingDir.dz;
      if (isSupportAt(ox, 0, oz)) {
        return { offset: [ox, 0, oz], face: [facingDir.dx, 0, facingDir.dz] };
      }
      return null;
    }
    for (const candidate of ALL_PLACEMENT_FACES) {
      if (candidate.face[1] !== 0) continue;
      if (isSupportAt(candidate.offset[0], candidate.offset[1], candidate.offset[2])) {
        return { ...candidate };
      }
    }
    return null;
  }

  // 1b. Wall-preferred entities (`item_frame`, `glow_item_frame`): honor explicit 6-way `facing`,
  //     otherwise prefer horizontal wall backing before falling back to floor (+Y) or ceiling (-Y).
  if (family === "wall_preferred") {
    const rawFacing = typeof properties.facing === "string" ? properties.facing.toLowerCase() : undefined;
    if (rawFacing === "up") {
      return isSupportAt(0, -1, 0) ? { offset: [0, -1, 0], face: [0, 1, 0] } : null;
    }
    if (rawFacing === "down") {
      return isSupportAt(0, 1, 0) ? { offset: [0, 1, 0], face: [0, -1, 0] } : null;
    }
    if (facingDir) {
      const ox = facingDir.dx === 0 ? 0 : -facingDir.dx;
      const oz = facingDir.dz === 0 ? 0 : -facingDir.dz;
      return isSupportAt(ox, 0, oz)
        ? { offset: [ox, 0, oz], face: [facingDir.dx, 0, facingDir.dz] }
        : null;
    }
    for (const candidate of WALL_PREFERRED_FACES) {
      if (isSupportAt(candidate.offset[0], candidate.offset[1], candidate.offset[2])) {
        return { ...candidate };
      }
    }
    return null;
  }

  // 2. Ceiling-attached blocks (hanging lanterns, hanging signs, ceiling buttons/bells).
  if (family === "ceiling_attached") {
    return isSupportAt(0, 1, 0) ? { offset: [0, 1, 0], face: [0, -1, 0] } : null;
  }

  // 3. Floor-required and gravity blocks MUST have solid support directly underneath.
  if (family === "floor_required" || family === "gravity") {
    return isSupportAt(0, -1, 0) ? { offset: [0, -1, 0], face: [0, 1, 0] } : null;
  }

  // 4. Trapdoors: side-face clicks orient `facing` along the click normal; floor/ceiling uses yaw.
  if (blockName.endsWith("_trapdoor") && facingDir) {
    const ox = facingDir.dx === 0 ? 0 : -facingDir.dx;
    const oz = facingDir.dz === 0 ? 0 : -facingDir.dz;
    if (isSupportAt(ox, 0, oz)) {
      return {
        offset: [ox, 0, oz],
        face: [facingDir.dx, 0, facingDir.dz],
        half: desiredHalf,
      };
    }
    // Fallback to floor/ceiling if compatible with `half` (yaw will orient `facing`).
    if (desiredHalf !== "top" && isSupportAt(0, -1, 0)) {
      return { offset: [0, -1, 0], face: [0, 1, 0] };
    }
    if (desiredHalf !== "bottom" && isSupportAt(0, 1, 0)) {
      return { offset: [0, 1, 0], face: [0, -1, 0] };
    }
    return null;
  }

  // 5. Axis-oriented blocks (logs/pillars/chains) and half-oriented blocks (stairs/slabs) + generic.
  const requiredAxis = typeof properties.axis === "string" ? properties.axis : undefined;
  for (const candidate of ALL_PLACEMENT_FACES) {
    const [fx, fy, fz] = candidate.face;
    if (requiredAxis) {
      const faceAxis = fx !== 0 ? "x" : fy !== 0 ? "y" : "z";
      if (faceAxis !== requiredAxis) continue;
    }
    if (desiredHalf === "top" && fy > 0) continue;
    if (desiredHalf === "bottom" && fy < 0) continue;
    if (isSupportAt(candidate.offset[0], candidate.offset[1], candidate.offset[2])) {
      return {
        ...candidate,
        half: fy === 0 ? desiredHalf : undefined,
      };
    }
  }
  return null;
}

/**
 * Computes the Mineflayer `(yaw, pitch)` look angles required BEFORE placing `blockName` against
 * `selectedFace` so Minecraft assigns the requested `properties.facing`.
 *
 * Returns `null` when look orientation does not affect block placement (e.g., wall-attached blocks
 * whose facing is determined purely by the clicked face normal).
 */
export function computePlacementLookAngles(
  blockName: string,
  properties: BlockStateProperties,
  selectedFace: SelectedPlacementFace,
): { yaw: number; pitch: number } | null {
  if (properties.facing === undefined) return null;
  const facing = String(properties.facing);

  // Wall-attached & wall-preferred entities derive facing strictly from clicked face normal.
  if (isWallAttachedBlock(blockName, properties) || WALL_PREFERRED_EXACT.has(blockName)) return null;

  // Trapdoor placed on a side face derives facing from clicked face normal; floor/ceiling uses yaw.
  if (blockName.endsWith("_trapdoor")) {
    if (selectedFace.face[1] === 0) return null;
    const dir = directionForFacing(facing);
    return dir ? { yaw: dir.yaw + Math.PI, pitch: 0 } : null;
  }

  // 6-directional blocks (`piston`, `observer`, `dispenser`, `dropper`, `barrel`, `crafter`).
  if (SIX_DIRECTION_TOWARD_BLOCKS.has(blockName)) {
    if (facing === "up") return { yaw: 0, pitch: -Math.PI / 2 };
    if (facing === "down") return { yaw: 0, pitch: Math.PI / 2 };
    const dir = directionForFacing(facing);
    return dir ? { yaw: dir.yaw + Math.PI, pitch: 0 } : null;
  }

  const dir = directionForFacing(facing);
  if (!dir) return null;

  if (
    blockName.endsWith("_stairs") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_bed") ||
    blockName.endsWith("_fence_gate") ||
    blockName === "repeater" ||
    blockName === "comparator" ||
    blockName === "lectern" ||
    blockName === "loom" ||
    blockName === "end_portal_frame"
  ) {
    return { yaw: dir.yaw, pitch: 0 };
  }
  if (blockName === "anvil" || blockName.endsWith("_anvil")) {
    return { yaw: dir.yaw + Math.PI / 2, pitch: 0 };
  }
  return { yaw: dir.yaw + Math.PI, pitch: 0 };
}

/**
 * Verifies whether `actualBlockName` and `actualProperties` satisfy `expectedBlockName` and all
 * explicitly requested `expectedProperties`. Unspecified auto-computed neighbor states (such as
 * fence/pane connections, stair corner shapes, `waterlogged`, `lit`, `powered`) are intentionally
 * ignored so valid builds never trigger false-positive conflict-and-clear loops.
 */
export function matchesExpectedBlockState(
  actualBlockName: string | null | undefined,
  actualProperties: Record<string, unknown> | undefined,
  expectedBlockName: string,
  expectedProperties?: BlockStateProperties,
): boolean {
  if (!actualBlockName) return false;
  if (expectedBlockName === "air") {
    return isAirBlock(actualBlockName);
  }
  if (actualBlockName !== expectedBlockName) return false;
  if (!expectedProperties) return true;
  const props = actualProperties ?? {};
  // Block-state literals in a design may be textual. Mineflayer decodes the same
  // NBT values as booleans or integers. Missing properties must still fail.
  return Object.entries(expectedProperties).every(
    ([key, value]) => props[key] != null && String(props[key]) === String(value),
  );
}

export const PREFERRED_SCAFFOLD_MATERIALS: readonly string[] = [
  "scaffolding",
  "dirt",
  "cobblestone",
  "cobbled_deepslate",
  "netherrack",
  "andesite",
  "diorite",
  "granite",
  "stone",
  "sandstone",
  "terracotta",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "acacia_planks",
  "jungle_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "bamboo_planks",
  "pale_oak_planks",
  "crimson_planks",
  "warped_planks",
];

/** True for any cheap solid non-gravity material suitable for temporary scaffolding (incl. any `*_planks`). */
export function isScaffoldMaterial(name: string): boolean {
  if (!name || isGravityBlock(name)) return false;
  return PREFERRED_SCAFFOLD_MATERIALS.includes(name) || name.endsWith("_planks");
}

export function hasScaffoldBlockInInventory(
  inventoryCounts: Record<string, number>,
  reserve: Record<string, number> = {},
): boolean {
  return Object.entries(inventoryCounts).some(
    ([material, count]) => isScaffoldMaterial(material) && count - (reserve[material] ?? 0) > 0,
  );
}
