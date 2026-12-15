/**
 * Observation Read (`observation/read/volume.ts`) — Compact, lossless 3D voxel + blockstate +
 * light + biome + block-entity snapshot (`query(kind="volume")`) with automatic OMBF JSON Blob
 * spillover when serialized size exceeds 128 KiB (or `export_blob=true`).
 *
 * Boundary: Pure read-only observation; imports only `knowledge/`, `observation/`, and SDK types.
 */

import { type BinaryMediaAttachment, MediaKindByte } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isAirBlock, isContainerBlock, isSignBlock } from "../../knowledge/blocks.js";
import { CollisionPalette } from "../../knowledge/collision.js";
import { publicEvidence } from "../decode/evidence.js";
import { readBlockSignText } from "../decode/signs.js";
import type { ObservationStore } from "../record/store.js";
import type { QueryParams } from "./query_params.js";
import { detectBiomeName, readLight } from "./sensors.js";
import { pointToVec3 } from "./spatial.js";

export const MAX_VOLUME_VOXELS = 65_536;
export const VOLUME_INLINE_MAX_BYTES = 128 * 1024;
export const TERRAIN_GRID_INLINE_MAX_BYTES = 256 * 1024;

type Fields = Record<string, unknown>;

export interface VolumeSnapshotOutput {
  summary: string;
  data: Fields;
  attachments?: BinaryMediaAttachment[];
  rawJsonOnly: true;
}

function pushRle(out: number[], value: number): void {
  const len = out.length;
  if (len >= 2 && out[len - 2] === value) {
    out[len - 1] = out[len - 1]! + 1;
  } else {
    out.push(value, 1);
  }
}

function canonicalStateKey(props: Record<string, unknown>): {
  key: string;
  clean: Record<string, string | boolean | number>;
} | null {
  const entries = Object.entries(props)
    .filter(
      ([, v]) =>
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v)),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return null;
  const clean: Record<string, string | boolean | number> = {};
  for (const [k, v] of entries) {
    clean[k] = v as string | boolean | number;
  }
  return { key: JSON.stringify(clean), clean };
}

export function readVolumeSnapshot(
  bot: Bot,
  store: ObservationStore,
  params: QueryParams,
  version: Fields,
  nowMs = Date.now(),
): VolumeSnapshotOutput {
  let origin: Vec3;
  let width: number;
  let height: number;
  let depth: number;

  if (params.end) {
    origin = (params.center ? pointToVec3(params.center) : bot.entity.position).floored();
    const end = pointToVec3(params.end).floored();
    if (end.x <= origin.x || end.y <= origin.y || end.z <= origin.z) {
      throw new Error(
        "For kind='volume' with 'end', every coordinate of 'end' must be strictly greater than 'center' (half-open box [center, end)).",
      );
    }
    width = end.x - origin.x;
    height = end.y - origin.y;
    depth = end.z - origin.z;
  } else {
    const center = (params.center ? pointToVec3(params.center) : bot.entity.position).floored();
    const radius = params.radius ?? 8;
    const spanY = params.height ?? 12;
    if (!Number.isInteger(radius) || radius < 1 || radius > 24) {
      throw new Error("Query kind='volume' with an integer radius of 1 to 24 (or specify end).");
    }
    if (!Number.isInteger(spanY) || spanY < 1 || spanY > 32) {
      throw new Error("Query kind='volume' with an integer height of 1 to 32 (or specify end).");
    }
    origin = new Vec3(center.x - radius, center.y, center.z - radius);
    width = radius * 2 + 1;
    height = spanY;
    depth = radius * 2 + 1;
  }

  const voxelCount = width * height * depth;
  if (voxelCount > MAX_VOLUME_VOXELS) {
    throw new Error(
      `Requested volume ${width}×${height}×${depth} (${voxelCount} voxels) exceeds the ${MAX_VOLUME_VOXELS}-voxel per-call limit; tile into smaller boxes.`,
    );
  }

  const includeStates = params.include_states !== false;
  const includeLight = params.include_light !== false;
  const includeBiomes = params.include_biomes !== false;
  const includeBlockEntities = params.include_block_entities !== false;

  const palette: Array<string | null> = [null, "air"];
  const paletteIndex = new Map<string | null, number>([
    [null, 0],
    ["air", 1],
  ]);
  const voxelsRle: number[] = [];
  const lightRle: number[] = [];
  const collisions = new CollisionPalette();
  const collisionRle: number[] = [];
  const statePalette: Array<Record<string, string | boolean | number>> = [];
  const stateIndex = new Map<string, number>();
  const stateOverrides: Record<string, number> = {};
  const blockCountsRaw = new Map<string, number>();
  const blockEntities: Array<Record<string, unknown>> = [];
  let unknownCells = 0;

  for (let dy = 0; dy < height; dy++) {
    const wy = origin.y + dy;
    for (let dz = 0; dz < depth; dz++) {
      const wz = origin.z + dz;
      for (let dx = 0; dx < width; dx++) {
        const wx = origin.x + dx;
        const pos = new Vec3(wx, wy, wz);
        const block = bot.blockAt(pos);
        if (!block) {
          unknownCells++;
          if (includeStates) pushRle(collisionRle, 0);
          pushRle(voxelsRle, 0);
          if (includeLight) pushRle(lightRle, -1);
          continue;
        }
        const name = block.name;
        if (includeStates) pushRle(collisionRle, collisions.index(block.shapes));
        let idx = paletteIndex.get(name);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(name);
          paletteIndex.set(name, idx);
        }
        pushRle(voxelsRle, idx);
        if (!isAirBlock(name)) {
          blockCountsRaw.set(name, (blockCountsRaw.get(name) ?? 0) + 1);
        }

        if (includeStates && !isAirBlock(name)) {
          const props = block.getProperties?.();
          if (props && typeof props === "object") {
            const canon = canonicalStateKey(props as Record<string, unknown>);
            if (canon) {
              let sIdx = stateIndex.get(canon.key);
              if (sIdx === undefined) {
                sIdx = statePalette.length;
                statePalette.push(canon.clean);
                stateIndex.set(canon.key, sIdx);
              }
              stateOverrides[`${dx},${dy},${dz}`] = sIdx;
            }
          }
        }

        if (includeLight) {
          const { light, skyLight } = readLight(bot, store, pos, block);
          const packed =
            light === null && skyLight === null
              ? -1
              : ((skyLight ?? 0) << 4) | (light ?? 0) |
                (skyLight === null ? 0x100 : 0) | (light === null ? 0x200 : 0);
          pushRle(lightRle, packed);
        }

        if (includeBlockEntities) {
          if (isSignBlock(name)) {
            const sign = readBlockSignText(block);
            const hasFront = sign.front.some((line) => line.length > 0);
            const hasBack = sign.back.some((line) => line.length > 0);
            if (hasFront || hasBack) {
              blockEntities.push(
                publicEvidence(
                  {
                    dx,
                    dy,
                    dz,
                    block: name,
                    sign_text: sign.front,
                    ...(hasBack ? { sign_back_text: sign.back } : {}),
                  },
                  store.redactor,
                ) as Record<string, unknown>,
              );
            }
          } else if (isContainerBlock(name)) {
            const known = store.worldRecord.getContainerAt(pos);
            if (known) {
              blockEntities.push(
                publicEvidence(
                  {
                    dx,
                    dy,
                    dz,
                    block: name,
                    known_items: { ...known.items },
                  },
                  store.redactor,
                ) as Record<string, unknown>,
              );
            }
          }
        }
      }
    }
  }

  const biomePalette: string[] = [];
  const biomeIndex = new Map<string, number>();
  const columnBiomes: number[] = [];
  if (includeBiomes) {
    for (let dz = 0; dz < depth; dz++) {
      const wz = origin.z + dz;
      for (let dx = 0; dx < width; dx++) {
        const wx = origin.x + dx;
        const name = detectBiomeName(bot, new Vec3(wx, origin.y, wz), store);
        let bIdx = biomeIndex.get(name);
        if (bIdx === undefined) {
          bIdx = biomePalette.length;
          biomePalette.push(name);
          biomeIndex.set(name, bIdx);
        }
        columnBiomes.push(bIdx);
      }
    }
  }

  const topBlockCounts = Object.fromEntries(
    [...blockCountsRaw.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24),
  );
  const originObj = { x: origin.x, y: origin.y, z: origin.z };
  const fullPayload: Fields = {
    ...version,
    kind: "volume",
    source: "terrain",
    origin: originObj,
    size: [width, height, depth],
    order: "y_z_x",
    voxel_count: voxelCount,
    unknown_cells: unknownCells,
    palette,
    voxels_rle: voxelsRle,
    ...(includeStates ? { state_palette: statePalette, state_overrides: stateOverrides,
      collision_palette: collisions.shapes, collision_rle: collisionRle } : {}),
    ...(includeLight ? { light_rle: lightRle } : {}),
    ...(includeBiomes ? { biome_palette: biomePalette, column_biomes: columnBiomes } : {}),
    ...(includeBlockEntities ? { block_entities: blockEntities } : {}),
    block_counts: topBlockCounts,
  };

  const encoded = JSON.stringify(fullPayload);
  const byteLength = Buffer.byteLength(encoded, "utf8");
  const shouldSpill = params.export_blob === true || byteLength > VOLUME_INLINE_MAX_BYTES;
  const summaryBase = `volume ${width}×${height}×${depth} (${voxelCount} voxels, ${palette.length} palette entries, ${unknownCells} unknown) at revision ${String(version.revision)}.`;

  if (shouldSpill) {
    const frameId = `world_volume_r${String(version.revision)}_${nowMs}`;
    const attachment: BinaryMediaAttachment = {
      frameId,
      streamId: "world_volume",
      sequence: Number(version.revision ?? 0),
      timestampMs: nowMs,
      mime: "application/json",
      mediaKind: MediaKindByte.Custom,
      payload: Buffer.from(encoded, "utf8"),
    };
    return {
      summary: `${summaryBase} Exported full snapshot (${byteLength} bytes) as JSON attachment '${frameId}'.`,
      data: {
        ...version,
        kind: "volume",
        source: "terrain",
        exported_as_blob: true,
        blob_frame_id: frameId,
        blob_stream_id: "world_volume",
        blob_mime: "application/json",
        blob_bytes: byteLength,
        origin: originObj,
        size: [width, height, depth],
        order: "y_z_x",
        voxel_count: voxelCount,
        palette_size: palette.length,
        unknown_cells: unknownCells,
        block_entity_count: blockEntities.length,
        block_counts: topBlockCounts,
      },
      attachments: [attachment],
      rawJsonOnly: true,
    };
  }

  return {
    summary: summaryBase,
    data: { ...fullPayload, exported_as_blob: false },
    rawJsonOnly: true,
  };
}
