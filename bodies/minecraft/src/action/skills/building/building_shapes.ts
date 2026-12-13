/**
 * Action Skill (`action/skills/building/building_shapes.ts`) — Pure geometric architectural
 * primitive expanders extracted from `building_compiler.ts` so both modules stay concise and
 * maintainable well below the 960-line architectural ceiling.
 *
 * Covers: `line`, `box`, `shell`, `walls`, `cylinder`, `ellipse`, `cone`, `dome`, `foundation`,
 * `pitched_roof`, `arch`, `opening`, and `staircase` (straight + spiral).
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { REPLACEABLE_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import type { BlockStateProperties } from "../../../knowledge/placement.js";

export interface ShapeExpansionSpec {
  shape:
    | "box"
    | "shell"
    | "walls"
    | "line"
    | "cylinder"
    | "ellipse"
    | "cone"
    | "dome"
    | "foundation"
    | "pitched_roof"
    | "arch"
    | "opening"
    | "staircase";
  from: [number, number, number];
  to: [number, number, number];
  block?: string;
  properties?: BlockStateProperties;
  phase?: number;
  repeat?: number;
  step?: [number, number, number];
  mirror?: "x" | "z" | "xz";
  mirror_pivot?: [number, number];
  hollow?: boolean;
  corner_block?: string;
  max_depth?: number;
  style?: "gable" | "hip" | "shed" | "pyramid" | "straight" | "spiral";
  ridge_axis?: "x" | "z";
  overhang?: number;
  ridge_block?: string;
  gable_block?: string;
  trim_block?: string;
  tip_block?: string;
  axis?: "x" | "z";
  thickness?: number;
  spandrel_block?: string;
  arch_top?: boolean;
  frame_block?: string;
  fill_block?: string;
  door_block?: string;
  door_facing?: "north" | "south" | "east" | "west";
  sill_block?: string;
  support_block?: string;
  railing_block?: string;
  clear_headroom?: boolean;
}

export interface ShapeExpansionContext {
  bot: Bot;
  origin: Vec3;
  minWorldY: number;
  registryBlocks: Record<string, unknown>;
  consumeBudget: (samples: number) => void;
  resolveBlock: (candidate?: string) => string;
  putMirrored: (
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
  ) => void;
}

function defaultSlabForBlock(blockName: string): string {
  if (blockName.endsWith("_stairs")) return blockName.replace(/_stairs$/, "_slab");
  if (blockName.endsWith("_planks")) return blockName.replace(/_planks$/, "_slab");
  if (blockName.endsWith("_bricks")) return blockName.replace(/_bricks$/, "_brick_slab");
  return blockName;
}

function defaultFullBlockForStair(stairName: string): string {
  if (stairName.endsWith("_stairs")) {
    const stem = stairName.replace(/_stairs$/, "");
    if (
      [
        "oak",
        "spruce",
        "birch",
        "jungle",
        "acacia",
        "dark_oak",
        "mangrove",
        "cherry",
        "crimson",
        "warped",
        "bamboo",
        "pale_oak",
      ].includes(stem)
    ) {
      return `${stem}_planks`;
    }
    if (stem.endsWith("_brick") || stem.endsWith("_tile")) return `${stem}s`;
    return stem;
  }
  return stairName;
}

/** Expands one declarative shape (including `repeat`, `step`, `mirror`, and `phase`) into voxels. */
export function expandBlueprintShape(s: ShapeExpansionSpec, ctx: ShapeExpansionContext): void {
  const { bot, origin, minWorldY, registryBlocks, consumeBudget, resolveBlock, putMirrored } = ctx;
  const [x1, y1, z1] = s.from;
  const [x2, y2, z2] = s.to;
  const [sx, sy, sz] = s.step ?? [0, 0, 0];
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  const minZ = Math.min(z1, z2);
  const maxZ = Math.max(z1, z2);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const copies = s.repeat ?? 1;
  const basePivotX = s.mirror_pivot?.[0] ?? (minX + maxX) / 2;
  const basePivotZ = s.mirror_pivot?.[1] ?? (minZ + maxZ) / 2;

  for (let copy = 0; copy < copies; copy++) {
    const ox = sx * copy;
    const oy = sy * copy;
    const oz = sz * copy;
    const pivotX = basePivotX + ox;
    const pivotZ = basePivotZ + oz;
    const write = (
      dx: number,
      dy: number,
      dz: number,
      blk?: string,
      props?: BlockStateProperties,
    ) =>
      putMirrored(
        dx + ox,
        dy + oy,
        dz + oz,
        blk ?? s.block,
        props ?? s.properties,
        s.mirror,
        pivotX,
        pivotZ,
        s.phase,
      );

    switch (s.shape) {
      case "line": {
        const length = Math.max(1, spanX, spanY, spanZ);
        consumeBudget(length + 1);
        for (let h = 0; h <= length; h++) {
          write(
            Math.round(x1 + ((x2 - x1) * h) / length),
            Math.round(y1 + ((y2 - y1) * h) / length),
            Math.round(z1 + ((z2 - z1) * h) / length),
          );
        }
        break;
      }

      case "box":
      case "shell":
      case "walls":
      case "cylinder":
      case "ellipse": {
        consumeBudget((spanX + 1) * (spanY + 1) * (spanZ + 1));
        const isHollowCyl = s.shape === "ellipse" || (s.shape === "cylinder" && s.hollow === true);
        const inside = (i: number, k: number) =>
          ((2 * i - spanX) / (spanX + 1)) ** 2 + ((2 * k - spanZ) / (spanZ + 1)) ** 2 <= 1;
        for (let i = 0; i <= spanX; i++) {
          for (let j = 0; j <= spanY; j++) {
            for (let k = 0; k <= spanZ; k++) {
              if (
                s.shape === "shell" &&
                i > 0 &&
                i < spanX &&
                j > 0 &&
                j < spanY &&
                k > 0 &&
                k < spanZ
              ) {
                continue;
              }
              if (s.shape === "walls" && i > 0 && i < spanX && k > 0 && k < spanZ) {
                continue;
              }
              if (s.shape === "cylinder" || s.shape === "ellipse") {
                if (!inside(i, k)) continue;
                if (
                  isHollowCyl &&
                  inside(i + 1, k) &&
                  inside(i - 1, k) &&
                  inside(i, k + 1) &&
                  inside(i, k - 1)
                ) {
                  continue;
                }
              }
              write(minX + i, minY + j, minZ + k);
            }
          }
        }
        break;
      }

      case "cone": {
        consumeBudget((spanX + 1) * (spanY + 1) * (spanZ + 1));
        const rx0 = Math.max(0.5, spanX / 2);
        const rz0 = Math.max(0.5, spanZ / 2);
        const cx = (minX + maxX) / 2;
        const cz = (minZ + maxZ) / 2;
        const hollow = s.hollow ?? true;
        for (let j = 0; j <= spanY; j++) {
          const t = spanY === 0 ? 1 : j / spanY;
          const scale = Math.max(0.05, 1 - t * 0.96);
          const rx = rx0 * scale + 0.35;
          const rz = rz0 * scale + 0.35;
          const isTop = j === spanY;
          const layerBlock = isTop && s.tip_block ? s.tip_block : s.block;
          const inLayer = (px: number, pz: number) =>
            ((px - cx) / rx) ** 2 + ((pz - cz) / rz) ** 2 <= 1;
          for (let x = minX; x <= maxX; x++) {
            for (let z = minZ; z <= maxZ; z++) {
              if (!inLayer(x, z)) continue;
              if (
                hollow &&
                !isTop &&
                inLayer(x + 1, z) &&
                inLayer(x - 1, z) &&
                inLayer(x, z + 1) &&
                inLayer(x, z - 1)
              ) {
                continue;
              }
              write(x, minY + j, z, layerBlock);
            }
          }
        }
        break;
      }

      case "dome": {
        consumeBudget((spanX + 1) * (spanY + 1) * (spanZ + 1));
        const rx = Math.max(0.5, spanX / 2 + 0.35);
        const ry = Math.max(0.5, spanY + 0.35);
        const rz = Math.max(0.5, spanZ / 2 + 0.35);
        const cx = (minX + maxX) / 2;
        const cz = (minZ + maxZ) / 2;
        const hollow = s.hollow ?? true;
        const inDome = (x: number, y: number, z: number) =>
          ((x - cx) / rx) ** 2 + ((y - minY) / ry) ** 2 + ((z - cz) / rz) ** 2 <= 1;
        for (let x = minX; x <= maxX; x++) {
          for (let y = minY; y <= maxY; y++) {
            for (let z = minZ; z <= maxZ; z++) {
              if (!inDome(x, y, z)) continue;
              if (
                hollow &&
                inDome(x + 1, y, z) &&
                inDome(x - 1, y, z) &&
                inDome(x, y + 1, z) &&
                inDome(x, y, z + 1) &&
                inDome(x, y, z - 1)
              ) {
                continue;
              }
              write(x, y, z);
            }
          }
        }
        break;
      }

      case "foundation": {
        const maxDepth = s.max_depth ?? 20;
        const fillBlock = resolveBlock(s.block);
        const cornerBlock = s.corner_block ? resolveBlock(s.corner_block) : fillBlock;
        consumeBudget((spanX + 1) * (spanZ + 1) * (spanY + maxDepth + 1));
        for (let x = minX; x <= maxX; x++) {
          for (let z = minZ; z <= maxZ; z++) {
            const isCorner = (x === minX || x === maxX) && (z === minZ || z === maxZ);
            const blk = isCorner ? cornerBlock : fillBlock;
            for (let y = minY; y <= maxY; y++) {
              write(x, y, z, blk);
            }
            for (let depth = 1; depth <= maxDepth; depth++) {
              const dy = minY - depth;
              const worldPos = origin.offset(x + ox, dy + oy, z + oz);
              if (worldPos.y < minWorldY) break;
              const live = typeof bot.blockAt === "function" ? bot.blockAt(worldPos) : null;
              if (live && !REPLACEABLE_BLOCK_NAMES.has(live.name)) {
                break;
              }
              write(x, dy, z, blk);
            }
          }
        }
        break;
      }

      case "pitched_roof": {
        const roofStyle =
          s.style === "hip" || s.style === "shed" || s.style === "pyramid" ? s.style : "gable";
        const overhang = s.overhang ?? 1;
        const stairBlock = resolveBlock(s.block);
        const ridgeBlock = s.ridge_block
          ? resolveBlock(s.ridge_block)
          : Object.hasOwn(registryBlocks, defaultSlabForBlock(stairBlock))
            ? defaultSlabForBlock(stairBlock)
            : stairBlock;
        const trimBlock = s.trim_block ? resolveBlock(s.trim_block) : stairBlock;
        const gableBlock = s.gable_block
          ? resolveBlock(s.gable_block)
          : Object.hasOwn(registryBlocks, defaultFullBlockForStair(stairBlock))
            ? defaultFullBlockForStair(stairBlock)
            : undefined;
        const ridgeAxis: "x" | "z" = s.ridge_axis ?? (spanX >= spanZ ? "x" : "z");

        const xLo = minX - overhang;
        const xHi = maxX + overhang;
        const zLo = minZ - overhang;
        const zHi = maxZ + overhang;
        const wX = xHi - xLo;
        const wZ = zHi - zLo;

        if (roofStyle === "gable") {
          const halfSpan = Math.floor((ridgeAxis === "z" ? wX : wZ) / 2);
          consumeBudget((wX + 1) * (wZ + 1) * 3);
          if (ridgeAxis === "z") {
            for (let step = 0; step <= halfSpan; step++) {
              const dy = minY + step;
              const leftX = xLo + step;
              const rightX = xHi - step;
              for (let z = zLo; z <= zHi; z++) {
                const isTrim = z === zLo || z === zHi;
                const mat = isTrim ? trimBlock : stairBlock;
                if (leftX === rightX) {
                  write(
                    leftX,
                    dy,
                    z,
                    ridgeBlock,
                    ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                  );
                } else {
                  write(
                    leftX,
                    dy,
                    z,
                    mat,
                    mat.endsWith("_stairs") ? { facing: "east", half: "bottom" } : undefined,
                  );
                  write(
                    rightX,
                    dy,
                    z,
                    mat,
                    mat.endsWith("_stairs") ? { facing: "west", half: "bottom" } : undefined,
                  );
                }
              }
              if (gableBlock && step > 0) {
                for (let gx = leftX + 1; gx <= rightX - 1; gx++) {
                  if (gx < minX || gx > maxX) continue;
                  write(gx, dy - 1, minZ, gableBlock, {});
                  write(gx, dy - 1, maxZ, gableBlock, {});
                }
              }
            }
            if (wX % 2 === 1) {
              const topY = minY + halfSpan + 1;
              const midL = xLo + halfSpan;
              const midR = xHi - halfSpan;
              for (let z = zLo; z <= zHi; z++) {
                write(
                  midL,
                  topY,
                  z,
                  ridgeBlock,
                  ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                );
                write(
                  midR,
                  topY,
                  z,
                  ridgeBlock,
                  ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                );
              }
              if (gableBlock) {
                for (const mx of [midL, midR]) {
                  if (mx >= minX && mx <= maxX) {
                    write(mx, topY - 1, minZ, gableBlock, {});
                    write(mx, topY - 1, maxZ, gableBlock, {});
                  }
                }
              }
            }
          } else {
            for (let step = 0; step <= halfSpan; step++) {
              const dy = minY + step;
              const northZ = zLo + step;
              const southZ = zHi - step;
              for (let x = xLo; x <= xHi; x++) {
                const isTrim = x === xLo || x === xHi;
                const mat = isTrim ? trimBlock : stairBlock;
                if (northZ === southZ) {
                  write(
                    x,
                    dy,
                    northZ,
                    ridgeBlock,
                    ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                  );
                } else {
                  write(
                    x,
                    dy,
                    northZ,
                    mat,
                    mat.endsWith("_stairs") ? { facing: "south", half: "bottom" } : undefined,
                  );
                  write(
                    x,
                    dy,
                    southZ,
                    mat,
                    mat.endsWith("_stairs") ? { facing: "north", half: "bottom" } : undefined,
                  );
                }
              }
              if (gableBlock && step > 0) {
                for (let gz = northZ + 1; gz <= southZ - 1; gz++) {
                  if (gz < minZ || gz > maxZ) continue;
                  write(minX, dy - 1, gz, gableBlock, {});
                  write(maxX, dy - 1, gz, gableBlock, {});
                }
              }
            }
            if (wZ % 2 === 1) {
              const topY = minY + halfSpan + 1;
              const midN = zLo + halfSpan;
              const midS = zHi - halfSpan;
              for (let x = xLo; x <= xHi; x++) {
                write(
                  x,
                  topY,
                  midN,
                  ridgeBlock,
                  ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                );
                write(
                  x,
                  topY,
                  midS,
                  ridgeBlock,
                  ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                );
              }
              if (gableBlock) {
                for (const mz of [midN, midS]) {
                  if (mz >= minZ && mz <= maxZ) {
                    write(minX, topY - 1, mz, gableBlock, {});
                    write(maxX, topY - 1, mz, gableBlock, {});
                  }
                }
              }
            }
          }
        } else if (roofStyle === "hip" || roofStyle === "pyramid") {
          const rings = Math.floor(Math.min(wX, wZ) / 2);
          consumeBudget((wX + 1) * (wZ + 1) * 2);
          for (let step = 0; step <= rings; step++) {
            const dy = minY + step;
            const xl = xLo + step;
            const xh = xHi - step;
            const zl = zLo + step;
            const zh = zHi - step;
            const mat = step === 0 ? trimBlock : stairBlock;
            if (xl === xh && zl === zh) {
              write(
                xl,
                dy,
                zl,
                ridgeBlock,
                ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
              );
              break;
            }
            if (xl === xh || zl === zh) {
              for (let x = xl; x <= xh; x++) {
                for (let z = zl; z <= zh; z++) {
                  write(
                    x,
                    dy,
                    z,
                    ridgeBlock,
                    ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                  );
                }
              }
              break;
            }
            for (let x = xl; x <= xh; x++) {
              write(
                x,
                dy,
                zl,
                mat,
                mat.endsWith("_stairs") ? { facing: "south", half: "bottom" } : undefined,
              );
              write(
                x,
                dy,
                zh,
                mat,
                mat.endsWith("_stairs") ? { facing: "north", half: "bottom" } : undefined,
              );
            }
            for (let z = zl + 1; z <= zh - 1; z++) {
              write(
                xl,
                dy,
                z,
                mat,
                mat.endsWith("_stairs") ? { facing: "east", half: "bottom" } : undefined,
              );
              write(
                xh,
                dy,
                z,
                mat,
                mat.endsWith("_stairs") ? { facing: "west", half: "bottom" } : undefined,
              );
            }
            if (step === rings && (xh - xl >= 1 || zh - zl >= 1)) {
              for (let x = xl + 1; x <= xh - 1; x++) {
                for (let z = zl + 1; z <= zh - 1; z++) {
                  write(
                    x,
                    dy + 1,
                    z,
                    ridgeBlock,
                    ridgeBlock.endsWith("_slab") ? { type: "bottom" } : undefined,
                  );
                }
              }
            }
          }
        } else {
          const steps = ridgeAxis === "z" ? wX : wZ;
          consumeBudget((wX + 1) * (wZ + 1) * 2);
          for (let step = 0; step <= steps; step++) {
            const dy = minY + Math.floor(step / 2);
            const useSlab = step % 2 === 0 && ridgeBlock.endsWith("_slab");
            if (ridgeAxis === "z") {
              const x = xLo + step;
              for (let z = zLo; z <= zHi; z++) {
                write(
                  x,
                  dy,
                  z,
                  useSlab ? ridgeBlock : stairBlock,
                  useSlab
                    ? { type: "bottom" }
                    : stairBlock.endsWith("_stairs")
                      ? { facing: "east", half: "bottom" }
                      : undefined,
                );
              }
            } else {
              const z = zLo + step;
              for (let x = xLo; x <= xHi; x++) {
                write(
                  x,
                  dy,
                  z,
                  useSlab ? ridgeBlock : stairBlock,
                  useSlab
                    ? { type: "bottom" }
                    : stairBlock.endsWith("_stairs")
                      ? { facing: "south", half: "bottom" }
                      : undefined,
                );
              }
            }
          }
        }
        break;
      }

      case "arch": {
        const axis: "x" | "z" = s.axis ?? (spanX >= spanZ ? "x" : "z");
        const thickness = s.thickness ?? 1;
        const archBlock = resolveBlock(s.block);
        const spandrelBlock = s.spandrel_block ? resolveBlock(s.spandrel_block) : undefined;
        const halfSpan = Math.max(1, (axis === "x" ? spanX : spanZ) / 2);
        const centerSpan = axis === "x" ? (minX + maxX) / 2 : (minZ + maxZ) / 2;
        const rise = Math.max(1, spanY);
        consumeBudget((spanX + 1) * (spanY + 1) * (spanZ + 1));

        for (let x = minX; x <= maxX; x++) {
          for (let z = minZ; z <= maxZ; z++) {
            const u = ((axis === "x" ? x : z) - centerSpan) / halfSpan;
            const archTopY = minY + Math.round(rise * Math.sqrt(Math.max(0, 1 - u * u)));
            for (let y = minY; y <= maxY; y++) {
              if (y < archTopY - (thickness - 1)) {
                write(x, y, z, "air", {});
              } else if (y <= archTopY) {
                write(x, y, z, archBlock, s.properties);
              } else if (spandrelBlock) {
                write(x, y, z, spandrelBlock, {});
              }
            }
          }
        }
        break;
      }

      case "opening": {
        consumeBudget((spanX + 3) * (spanY + 3) * (spanZ + 3));
        const frameBlock = s.frame_block ? resolveBlock(s.frame_block) : undefined;
        const fillBlock = s.fill_block ? resolveBlock(s.fill_block) : undefined;
        const doorBlock = s.door_block ? resolveBlock(s.door_block) : undefined;
        const sillBlock = s.sill_block ? resolveBlock(s.sill_block) : undefined;
        const flatX = spanX === 0;
        const flatZ = spanZ === 0;

        for (let x = minX; x <= maxX; x++) {
          for (let y = minY; y <= maxY; y++) {
            for (let z = minZ; z <= maxZ; z++) {
              const isTopCorner =
                s.arch_top &&
                y === maxY &&
                ((spanX >= 2 && (x === minX || x === maxX)) ||
                  (spanZ >= 2 && (z === minZ || z === maxZ)));
              if (isTopCorner && frameBlock) {
                write(x, y, z, frameBlock, {});
              } else if (fillBlock && !doorBlock) {
                write(x, y, z, fillBlock, {});
              } else {
                write(x, y, z, "air", {});
              }
            }
          }
        }
        if (frameBlock) {
          if (flatZ) {
            for (let y = minY; y <= maxY + 1; y++) {
              write(minX - 1, y, minZ, frameBlock, {});
              write(maxX + 1, y, minZ, frameBlock, {});
            }
            for (let x = minX; x <= maxX; x++) {
              write(x, maxY + 1, minZ, frameBlock, {});
            }
          } else if (flatX) {
            for (let y = minY; y <= maxY + 1; y++) {
              write(minX, y, minZ - 1, frameBlock, {});
              write(minX, y, maxZ + 1, frameBlock, {});
            }
            for (let z = minZ; z <= maxZ; z++) {
              write(minX, maxY + 1, z, frameBlock, {});
            }
          }
        }
        if (sillBlock) {
          for (let x = minX; x <= maxX; x++) {
            for (let z = minZ; z <= maxZ; z++) {
              write(x, minY - 1, z, sillBlock, {});
            }
          }
        }
        if (doorBlock) {
          const doorX = Math.floor((minX + maxX) / 2);
          const doorZ = Math.floor((minZ + maxZ) / 2);
          const doorFacing = s.door_facing ?? (flatZ ? "north" : "east");
          write(doorX, minY, doorZ, doorBlock, { facing: doorFacing, half: "lower" });
          write(doorX, minY + 1, doorZ, doorBlock, { facing: doorFacing, half: "upper" });
        }
        break;
      }

      case "staircase": {
        const stairBlock = resolveBlock(s.block);
        const supportBlock = s.support_block ? resolveBlock(s.support_block) : undefined;
        const railingBlock = s.railing_block ? resolveBlock(s.railing_block) : undefined;
        const clearHeadroom = s.clear_headroom ?? true;
        const dxTotal = x2 - x1;
        const dyTotal = y2 - y1;
        const dzTotal = z2 - z1;
        const steps = Math.max(1, Math.abs(dyTotal));
        consumeBudget(steps * 12);

        if (s.style === "spiral") {
          const cx = Math.round((x1 + x2) / 2);
          const cz = Math.round((z1 + z2) / 2);
          const radius = Math.max(1, Math.min(3, Math.round(Math.max(spanX, spanZ) / 2)));
          const ringDirs: Array<{
            dx: number;
            dz: number;
            facing: "north" | "south" | "east" | "west";
          }> = [
            { dx: 0, dz: -radius, facing: "east" },
            { dx: radius, dz: -radius, facing: "south" },
            { dx: radius, dz: 0, facing: "south" },
            { dx: radius, dz: radius, facing: "west" },
            { dx: 0, dz: radius, facing: "west" },
            { dx: -radius, dz: radius, facing: "north" },
            { dx: -radius, dz: 0, facing: "north" },
            { dx: -radius, dz: -radius, facing: "east" },
          ];
          for (let step = 0; step <= steps; step++) {
            const y = y1 + (dyTotal >= 0 ? step : -step);
            if (supportBlock) write(cx, y, cz, supportBlock, {});
            const slot = ringDirs[step % ringDirs.length]!;
            const sxPos = cx + slot.dx;
            const szPos = cz + slot.dz;
            write(
              sxPos,
              y,
              szPos,
              stairBlock,
              stairBlock.endsWith("_stairs") ? { facing: slot.facing, half: "bottom" } : undefined,
            );
            if (clearHeadroom) {
              write(sxPos, y + 1, szPos, "air", {});
              write(sxPos, y + 2, szPos, "air", {});
              write(sxPos, y + 3, szPos, "air", {});
            }
          }
        } else {
          const runAlongX = Math.abs(dxTotal) >= Math.abs(dzTotal);
          const stepDir = runAlongX ? (dxTotal >= 0 ? 1 : -1) : dzTotal >= 0 ? 1 : -1;
          const facing: "north" | "south" | "east" | "west" = runAlongX
            ? stepDir > 0
              ? "east"
              : "west"
            : stepDir > 0
              ? "south"
              : "north";
          const widthMin = runAlongX ? minZ : minX;
          const widthMax = runAlongX ? maxZ : maxX;
          for (let step = 0; step <= steps; step++) {
            const y = y1 + (dyTotal >= 0 ? step : -step);
            const coord = (runAlongX ? x1 : z1) + step * stepDir;
            for (let w = widthMin; w <= widthMax; w++) {
              const bx = runAlongX ? coord : w;
              const bz = runAlongX ? w : coord;
              write(
                bx,
                y,
                bz,
                stairBlock,
                stairBlock.endsWith("_stairs") ? { facing, half: "bottom" } : undefined,
              );
              if (supportBlock && y > minY) {
                write(bx, y - 1, bz, supportBlock, {});
              }
              if (clearHeadroom) {
                write(bx, y + 1, bz, "air", {});
                write(bx, y + 2, bz, "air", {});
                write(bx, y + 3, bz, "air", {});
              }
            }
            if (railingBlock) {
              const sideLo = widthMin - 1;
              const sideHi = widthMax + 1;
              write(runAlongX ? coord : sideLo, y + 1, runAlongX ? sideLo : coord, railingBlock, {});
              write(runAlongX ? coord : sideHi, y + 1, runAlongX ? sideHi : coord, railingBlock, {});
            }
          }
        }
        break;
      }
    }
  }
}
