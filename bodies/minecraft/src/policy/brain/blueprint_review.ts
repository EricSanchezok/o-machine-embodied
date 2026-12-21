import { createHash } from "node:crypto";
import {
  MAX_MEDIA_FRAME_BYTES,
  MediaKindByte,
  mediaPart,
  type BinaryMediaAttachment,
  type BodyToolPart,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { BlueprintDefinition } from "../../action/skills/building/building_compiler.js";
import { plannedCollisions } from "../../knowledge/collision.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { isSignBlock } from "../../knowledge/blocks.js";
import { readBlockSignText } from "../../observation/decode/signs.js";

function ordered(values: Record<string, unknown> | undefined) {
  return values
    ? Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
}

/** Bind review to the resolved geometry, project generation and observed site, never inventory or clock. */
export function reviewPlan(bot: Bot, plan: BlueprintDefinition, exportCompiled: boolean) {
  const { name, origin, revision, mode } = plan;
  const header = {
    kind: "compiled_blueprint",
    name,
    revision,
    dimension: bot.game.dimension,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    mode,
    total: plan.voxels.length,
  };
  const site = createHash("sha256");
  const collision = plannedCollisions(getMinecraftRegistry(bot));
  const voxels = plan.voxels.map(({ dx, dy, dz, block, properties, phase, signText }) => {
    const cell = origin.offset(dx, dy, dz);
    const live = bot.blockAt(cell);
    site.update(
      JSON.stringify(
        live
          ? [
              live.name,
              ordered(live.getProperties?.()),
              isSignBlock(live.name) ? readBlockSignText(live) : null,
            ]
          : null,
      ),
    );
    const state = ordered(properties);
    return {
      dx,
      dy,
      dz,
      block,
      properties: state,
      phase: phase ?? 0,
      sign_text: signText,
      collision: collision.index(block, state, cell),
    };
  });
  const payload = Buffer.from(
    JSON.stringify({ ...header, voxels, collision_palette: collision.palette.shapes }),
  );
  const plan_hash = createHash("sha256").update(payload).digest("hex");
  const review_hash = site.update(plan_hash).digest("hex");
  if (exportCompiled && payload.byteLength > MAX_MEDIA_FRAME_BYTES) {
    throw new Error(
      "Compiled file exceeds 16 MiB. Divide the project into smaller independently reviewed sections.",
    );
  }
  return {
    metadata: { plan_hash, review_hash, exported_as_blob: exportCompiled },
    attach(parts: BodyToolPart[], attachments: BinaryMediaAttachment[], timestampMs: number) {
      if (!exportCompiled) return;
      const frameId = "compiled_" + revision + "_" + timestampMs;
      const streamId = "compiled_blueprint";
      const mime = "application/json";
      attachments.push({
        frameId,
        streamId,
        sequence: revision,
        timestampMs,
        mime,
        mediaKind: MediaKindByte.Custom,
        payload,
      });
      parts.push(mediaPart({ frame_id: frameId, stream_id: streamId, mime }));
    },
  };
}
