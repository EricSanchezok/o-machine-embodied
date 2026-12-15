/**
 * Action Skill (`action/skills/building/building_compiler.ts`) — High-level architectural geometry,
 * 2D ASCII floorplan, physical construction phasing (`phase`), native fluid voxels (`water`/`lava`),
 * and sign text (`sign_text`) compiler for `@omachine/body-minecraft`.
 *
 * Delegates pure geometric shape expansion to `./building_shapes.ts`.
 * Non-responsibility: Does NOT mutate world blocks, manage scaffolding, or hold arbiter locks.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { isSignBlock } from "../../../knowledge/blocks.js";
import type { BlockStateProperties } from "../../../knowledge/placement.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { sanitizeSignLines, SIGN_MAX_LINE_LENGTH, SIGN_MAX_LINES } from "../../../observation/decode/signs.js";
import { expandBlueprintShape } from "./building_shapes.js";

const integer = z.number().int().min(-30000000).max(30000000);
const coordinate = z.tuple([integer, integer, integer]);
const relative = z.number().int().min(-4096).max(4096);
const phaseSchema = z.number().int().min(0).max(16);
const signTextSchema = z.array(z.string().max(SIGN_MAX_LINE_LENGTH)).min(1).max(SIGN_MAX_LINES);
const blockNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(96);
const stateSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]*$/),
  z.union([z.string().max(48), z.number().int(), z.boolean()]),
);

const cellSchema = z
  .object({
    dx: relative,
    dy: relative,
    dz: relative,
    block: blockNameSchema.optional(),
    properties: stateSchema.optional(),
    phase: phaseSchema.optional(),
    sign_text: signTextSchema.optional(),
  })
  .strict();

const shapeSchema = z
  .object({
    shape: z.enum([
      "box",
      "shell",
      "walls",
      "line",
      "cylinder",
      "ellipse",
      "cone",
      "dome",
      "foundation",
      "pitched_roof",
      "arch",
      "opening",
      "staircase",
    ]),
    from: coordinate,
    to: coordinate,
    block: blockNameSchema.optional(),
    properties: stateSchema.optional(),
    phase: phaseSchema.optional(),
    repeat: z.number().int().positive().max(4096).optional(),
    step: coordinate.optional(),
    mirror: z.enum(["x", "z", "xz"]).optional(),
    mirror_pivot: z.tuple([z.number(), z.number()]).optional(),
    hollow: z.boolean().optional(),
    corner_block: blockNameSchema.optional(),
    max_depth: z.number().int().min(1).max(64).optional(),
    style: z.enum(["gable", "hip", "shed", "pyramid", "straight", "spiral"]).optional(),
    ridge_axis: z.enum(["x", "z"]).optional(),
    overhang: z.number().int().min(0).max(4).optional(),
    ridge_block: blockNameSchema.optional(),
    gable_block: blockNameSchema.optional(),
    trim_block: blockNameSchema.optional(),
    tip_block: blockNameSchema.optional(),
    axis: z.enum(["x", "z"]).optional(),
    thickness: z.number().int().min(1).max(8).optional(),
    spandrel_block: blockNameSchema.optional(),
    arch_top: z.boolean().optional(),
    frame_block: blockNameSchema.optional(),
    fill_block: blockNameSchema.optional(),
    door_block: blockNameSchema.optional(),
    door_facing: z.enum(["north", "south", "east", "west"]).optional(),
    sill_block: blockNameSchema.optional(),
    support_block: blockNameSchema.optional(),
    railing_block: blockNameSchema.optional(),
    clear_headroom: z.boolean().optional(),
  })
  .strict();

const paletteEntrySchema = z.union([
  z.null(),
  blockNameSchema,
  z
    .object({
      block: blockNameSchema,
      properties: stateSchema.optional(),
      phase: phaseSchema.optional(),
      sign_text: signTextSchema.optional(),
    })
    .strict(),
]);

const layerSchema = z
  .object({
    y: relative,
    origin_xz: z.tuple([relative, relative]).optional(),
    phase: phaseSchema.optional(),
    palette: z.record(z.string().min(1).max(1), paletteEntrySchema),
    grid: z.array(z.string().min(1).max(256)).min(1).max(256),
    mirror: z.enum(["x", "z", "xz"]).optional(),
    mirror_pivot: z.tuple([z.number(), z.number()]).optional(),
  })
  .strict();

export const designInputSchema = z
  .object({
    name: z.string().trim().min(1).max(48),
    originX: integer,
    originY: integer,
    originZ: integer,
    material: blockNameSchema.optional(),
    mode: z.enum(["build", "demolish"]).optional(),
    voxels: z.array(cellSchema).max(100000).optional(),
    shapes: z.array(shapeSchema).max(8192).optional(),
    layers: z.array(layerSchema).max(256).optional(),
    editRevision: z.number().int().positive().optional(),
  })
  .strict();

export type DesignInput = z.infer<typeof designInputSchema>;
export type BlueprintShapeSpec = z.infer<typeof shapeSchema>;
export type BlueprintLayerSpec = z.infer<typeof layerSchema>;

export interface VoxelSpec {
  dx: number;
  dy: number;
  dz: number;
  block: string;
  properties?: BlockStateProperties;
  phase?: number;
  signText?: string[];
}

export interface BlueprintDefinition {
  name: string;
  origin: Vec3;
  material?: string;
  mode: "build" | "demolish";
  revision: number;
  status?: "active" | "completed";
  completedAtMs?: number;
  voxels: VoxelSpec[];
  scaffoldCells?: string[];
}

const cellKey = (dx: number, dy: number, dz: number) => `${dx},${dy},${dz}`;

function flipFacing(
  properties: BlockStateProperties | undefined,
  flipX: boolean,
  flipZ: boolean,
): BlockStateProperties | undefined {
  if (!properties || (!flipX && !flipZ)) return properties;
  let next: BlockStateProperties | undefined;
  const set = (k: string, v: string | number | boolean) => {
    next ??= { ...properties };
    next[k] = v;
  };
  if (typeof properties.facing === "string") {
    let f = properties.facing;
    if (flipX && f === "east") f = "west";
    else if (flipX && f === "west") f = "east";
    if (flipZ && f === "north") f = "south";
    else if (flipZ && f === "south") f = "north";
    if (f !== properties.facing) set("facing", f);
  }
  if (typeof properties.hinge === "string" && flipX !== flipZ) {
    set("hinge", properties.hinge === "left" ? "right" : "left");
  }
  return next ?? properties;
}

function normalizeCompiledSignText(lines: readonly string[] | undefined): string[] | undefined {
  if (!lines || lines.length === 0) return undefined;
  const sanitized = [...sanitizeSignLines(lines)];
  while (sanitized.length > 0 && sanitized[sanitized.length - 1] === "") {
    sanitized.pop();
  }
  return sanitized.length > 0 ? sanitized : [""];
}

/**
 * Compiles high-level architectural shapes, 2D ASCII layers, and explicit voxel overrides
 * (supporting construction `phase`, fluid voxels, and `sign_text`) into a sorted, validated
 * `BlueprintDefinition` ready for linting, previewing, and execution.
 */
export function compileBlueprintDesign(
  bot: Bot,
  input: DesignInput,
  base?: BlueprintDefinition,
): Omit<BlueprintDefinition, "revision"> {
  const cells = new Map<string, VoxelSpec>(
    base?.voxels.map((v) => [cellKey(v.dx, v.dy, v.dz), v]),
  );
  const origin = new Vec3(input.originX, input.originY, input.originZ);
  if (base && (!base.origin.equals(origin) || input.name !== base.name)) {
    throw new Error("An edit must keep the design name and origin.");
  }

  const registryBlocks = (bot.registry ?? getMinecraftRegistry(bot)).blocksByName;
  const game = bot.game as { minY?: number; height?: number } | undefined;
  const minWorldY = game?.minY ?? -64;
  const maxWorldY = minWorldY + (game?.height ?? 384) - 1;
  let budget = 650_000;

  const consumeBudget = (samples: number) => {
    budget -= samples;
    if (budget < 0) {
      throw new Error("Design expansion exceeds 650000 samples. Split the design into sections.");
    }
  };

  const resolveBlock = (candidate?: string): string => {
    const material = candidate ?? input.material;
    if (!material || !Object.hasOwn(registryBlocks, material)) {
      throw new Error("Unknown block: " + (material ?? "missing material"));
    }
    return material;
  };

  const putRaw = (
    dx: number,
    dy: number,
    dz: number,
    blockName?: string,
    properties?: BlockStateProperties,
    phase?: number,
    signText?: string[],
  ) => {
    const material = resolveBlock(blockName);
    if (signText && !isSignBlock(material)) {
      throw new Error(`sign_text is only valid on sign blocks, not '${material}'.`);
    }
    const y = origin.y + dy;
    if (
      ![dx, dy, dz].every((n) => Number.isInteger(n) && Math.abs(n) <= 4096) ||
      Math.abs(origin.x + dx) >= 30000000 ||
      Math.abs(origin.z + dz) >= 30000000 ||
      y < minWorldY ||
      y > maxWorldY
    ) {
      throw new Error("A cell exceeds the local design or world bounds.");
    }
    const cleanSignText = normalizeCompiledSignText(signText);
    const spec: VoxelSpec = {
      dx,
      dy,
      dz,
      block: material,
      ...(properties ? { properties: { ...properties } } : {}),
      ...(phase !== undefined && phase > 0 ? { phase } : {}),
      ...(cleanSignText ? { signText: cleanSignText } : {}),
    };
    cells.set(cellKey(dx, dy, dz), spec);
    if (cells.size > 100_000) {
      throw new Error("Split designs larger than 100000 cells into sections.");
    }
  };

  const putMirrored = (
    dx: number,
    dy: number,
    dz: number,
    blockName: string | undefined,
    properties: BlockStateProperties | undefined,
    mirror: "x" | "z" | "xz" | undefined,
    pivotX: number,
    pivotZ: number,
    phase: number | undefined,
    signText?: string[],
  ) => {
    putRaw(dx, dy, dz, blockName, properties, phase, signText);
    if (!mirror) return;
    const mx = Math.round(2 * pivotX - dx);
    const mz = Math.round(2 * pivotZ - dz);
    if (mirror === "x" || mirror === "xz") {
      putRaw(mx, dy, dz, blockName, flipFacing(properties, true, false), phase, signText);
    }
    if (mirror === "z" || mirror === "xz") {
      putRaw(dx, dy, mz, blockName, flipFacing(properties, false, true), phase, signText);
    }
    if (mirror === "xz") {
      putRaw(mx, dy, mz, blockName, flipFacing(properties, true, true), phase, signText);
    }
  };

  const shapeCtx = {
    bot,
    origin,
    minWorldY,
    registryBlocks,
    consumeBudget,
    resolveBlock,
    putMirrored,
  };
  for (const s of input.shapes ?? []) {
    expandBlueprintShape(s, shapeCtx);
  }

  // Compile 2D ASCII floorplan layers (space = untouched, '.' = explicit air unless mapped).
  for (const layer of input.layers ?? []) {
    const [ox, oz] = layer.origin_xz ?? [0, 0];
    const maxCols = Math.max(...layer.grid.map((row) => row.length));
    consumeBudget(layer.grid.length * maxCols);
    const pivotX = layer.mirror_pivot?.[0] ?? ox + (maxCols - 1) / 2;
    const pivotZ = layer.mirror_pivot?.[1] ?? oz + (layer.grid.length - 1) / 2;
    for (let rz = 0; rz < layer.grid.length; rz++) {
      const row = layer.grid[rz]!;
      for (let rx = 0; rx < row.length; rx++) {
        const ch = row[rx]!;
        if (ch === " " && !Object.hasOwn(layer.palette, " ")) continue;
        let entry = Object.hasOwn(layer.palette, ch) ? layer.palette[ch] : undefined;
        if (entry === undefined && ch === ".") {
          entry = "air";
        }
        if (entry === undefined || entry === null) continue;
        const block = typeof entry === "string" ? entry : entry.block;
        const props = typeof entry === "string" ? undefined : entry.properties;
        const phase = typeof entry === "string" ? layer.phase : (entry.phase ?? layer.phase);
        const signText = typeof entry === "string" ? undefined : entry.sign_text;
        putMirrored(
          ox + rx,
          layer.y,
          oz + rz,
          block,
          props,
          layer.mirror,
          pivotX,
          pivotZ,
          phase,
          signText,
        );
      }
    }
  }

  for (const v of input.voxels ?? []) {
    putRaw(v.dx, v.dy, v.dz, v.block, v.properties, v.phase, v.sign_text);
  }

  if (
    !cells.size ||
    (!input.voxels?.length && !input.shapes?.length && !input.layers?.length)
  ) {
    throw new Error("Supply at least one shape, layer, or voxel.");
  }

  const allVoxels = [...cells.values()];
  const mode: "build" | "demolish" =
    input.mode ?? (allVoxels.every((v) => v.block === "air") ? "demolish" : "build");

  // Sort by phase ascending first; within each phase, demolish top-down or clear air then build bottom-up.
  const sorted = allVoxels.sort((a, b) => {
    const phaseDiff = (a.phase ?? 0) - (b.phase ?? 0);
    if (phaseDiff !== 0) return phaseDiff;
    if (mode === "demolish") {
      return b.dy - a.dy || a.dz - b.dz || a.dx - b.dx;
    }
    if (a.block === "air") return b.block === "air" ? b.dy - a.dy : -1;
    return b.block === "air" ? 1 : a.dy - b.dy || a.dz - b.dz || a.dx - b.dx;
  });

  return {
    name: input.name,
    origin,
    material: input.material,
    mode,
    voxels: sorted,
    scaffoldCells: base?.scaffoldCells,
  };
}
