/**
 * Policy — System-2 Brain (`policy/brain/tool_blueprint.ts`) — Handles `design_blueprint`,
 * `inspect_blueprint`, and `materials` supply-chain planning tools with zero-Base64 OMBF binary
 * PNG attachments, zero-mutation `dry_run` validation, and interior cutaway + floorplan previews.
 */

import {
  type BinaryMediaAttachment,
  type BodyInvokeToolCommand,
  type BodyToolPart,
  MediaKindByte,
  type ToolResponse,
  jsonPart,
  mediaPart,
  readToolBlobJson,
  textPart,
} from "@omachine/body-sdk";

import { reviewPlan } from "./blueprint_review.js";
import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import { summarizeCarriedToolCapabilities } from "../../action/skills/primitives/loadout.js";
import { getReverseSmeltingMap } from "../../knowledge/items.js";
import { estimateMaterials } from "../../knowledge/materials.js";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { sampleBlueprintSite } from "../../observation/read/blueprint_site.js";
import { readInventory } from "../../observation/read/inventory.js";
import { scanResourcesForQuery } from "../../observation/read/resources.js";
import { renderBlueprintInteriorPng } from "../../observation/view/blueprint_interior_preview.js";
import {
  renderBlueprintAsciiSummary,
  renderBlueprintPreviewPng,
} from "../../observation/view/blueprint_preview.js";
import {
  okToolResult,
  parseCoordinateArgument,
  requireConnectedBot,
  type MinecraftToolHost,
} from "./tool_helpers.js";

function parseOptionalInt(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new Error(`'${field}' must be an integer.`);
  }
  return raw;
}

function parseOptionalFloorYs(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) {
    throw new Error("'floor_ys' must be an array of 1 to 4 integer relative Y levels.");
  }
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item)) {
      throw new Error("Every entry in 'floor_ys' must be an integer.");
    }
    out.push(item);
  }
  return out;
}

function attachPng(
  parts: BodyToolPart[],
  attachments: BinaryMediaAttachment[],
  spec: {
    frameId: string;
    streamId: string;
    sequence: number;
    timestampMs: number;
    width: number;
    height: number;
    png: Buffer;
  },
): void {
  attachments.push({
    frameId: spec.frameId,
    streamId: spec.streamId,
    sequence: spec.sequence,
    timestampMs: spec.timestampMs,
    mime: "image/png",
    mediaKind: MediaKindByte.Image,
    width: spec.width,
    height: spec.height,
    payload: spec.png,
  });
  parts.push(
    mediaPart({
      frame_id: spec.frameId,
      stream_id: spec.streamId,
      mime: "image/png",
      width: spec.width,
      height: spec.height,
    }),
  );
}

export async function handleBlueprintTool(
  command: BodyInvokeToolCommand,
  args: Record<string, unknown>,
  host: MinecraftToolHost,
): Promise<ToolResponse> {
  const redactor = host.getRedactor();
  const bot = requireConnectedBot(host);
  const store = host.getObservationStore();

  if (command.tool_name === "materials") {
    const plan = args.goals ? null : host.getBlueprints().evaluateProgress(bot, store);
    const goals = (args.goals ?? plan?.missing) as Record<string, number>;
    if (!goals) throw new Error("Supply item goals or save a design first.");
    const inventory = readInventory(bot, store.inventory, store.getServerItemRegistries()).totals;
    const serverRecipes = store.serverRecipes.list();
    const smelting = getReverseSmeltingMap(bot, serverRecipes);
    const tableId = getMinecraftRegistry(bot)?.blocksByName?.["crafting_table"]?.id;
    const hasNearbyCraftingTable = Boolean(
      tableId !== undefined && bot.findBlock({ matching: tableId, maxDistance: 8 }),
    );
    const { results } = searchAllRecipes(bot, serverRecipes, {
      inventoryCounts: inventory,
      detail: true,
      limit: Number.MAX_SAFE_INTEGER,
      hasNearbyCraftingTable,
      serverRecipesVersion: store.serverRecipes.version,
      itemTags: store.getItemTags(getMinecraftRegistry(bot)),
    });
    const serverRegistries = store.getServerItemRegistries();
    const warehouseStock = store.worldRecord.getAggregateContainerStock(bot.entity.position, 64);
    const carriedTools = summarizeCarriedToolCapabilities(bot, serverRegistries);
    const estimate = estimateMaterials(
      goals,
      inventory,
      (args.reserve ?? {}) as Record<string, number>,
      results,
      smelting,
      args.sources as string[] | undefined,
      {
        warehouseStock,
        carriedTools,
        currentDimension: String(bot.game?.dimension ?? ""),
      },
    );
    const nearbyAvailability = Object.fromEntries(
      Object.keys(estimate.missing)
        .slice(0, 6)
        .map((itemName) => {
          const r = scanResourcesForQuery(bot, itemName, { maxDistance: 48 });
          return [
            itemName,
            {
              veins: r.veins.length,
              trees: r.trees.length,
              fluids: r.fluids.length,
              prey: r.prey.length,
              hints: r.hints,
            },
          ];
        }),
    );
    return {
      result: okToolResult(
        command.call_id,
        "Estimated multi-stage supply route (deducting carried inventory and known containers, plus acquisition routes and tool prerequisites).",
        {
          ...estimate,
          nearby_availability: nearbyAvailability,
          unknown: plan?.unknown,
          revision: plan?.revision,
        },
      ),
    };
  }

  if (command.tool_name === "inspect_blueprint") {
    const builder = host.getBlueprints();
    const active = builder.getActive();
    const plan = active ?? builder.getLastCompleted();
    if (!plan) throw new Error("No saved design. Preview and save a blueprint first.");
    if (!active && args.recheck !== true && args.export_compiled !== true) {
      const archived = plan;
      return {
        result: okToolResult(
          command.call_id,
          `Last blueprint '${archived.name}' (rev ${archived.revision}, ${archived.voxels.length} cells) is completed and archived; live diffing is off.`,
          {
            status: "completed",
            name: archived.name,
            revision: archived.revision,
            mode: archived.mode,
            origin: { x: archived.origin.x, y: archived.origin.y, z: archived.origin.z },
            total: archived.voxels.length,
            evidence: "archive",
            completed_at_ms: archived.completedAtMs ?? null,
          },
        ),
      };
    }
    const offset = Math.max(0, Number(args.offset ?? 0));
    const limit = Math.min(128, Math.max(1, Number(args.limit ?? 32)));
    const review = reviewPlan(bot, plan, args.export_compiled === true);
    const progress = active ? builder.evaluateProgress(bot, store, { offset, limit })!
      : builder.evaluatePlanProgress(bot, store, plan, new Set(), { offset, limit });
    const lint = builder.lintPlan(bot, plan, store, progress);
    const {
      footprint: _omitFootprint,
      solidFootprint: _omitSolidFootprint,
      ...progressRest
    } = progress;
    const summaryText = `${progress.placed}/${progress.total} match. ${progress.unknown} unknown. ${progress.scaffoldCount} temporary scaffold(s) active.`;
    const parts: BodyToolPart[] = [textPart(summaryText)];
    const attachments: BinaryMediaAttachment[] = [];
    const nowMs = Date.now();
    const previewInput = {
      name: plan.name,
      revision: plan.revision,
      mode: plan.mode,
      voxels: plan.voxels,
    };
    if (args.include_preview === true) {
      const preview = renderBlueprintPreviewPng(previewInput);
      attachPng(parts, attachments, {
        frameId: `blueprint_inspect_rev_${plan.revision}_${nowMs}`,
        streamId: "blueprint_preview",
        sequence: plan.revision,
        timestampMs: nowMs,
        width: preview.width,
        height: preview.height,
        png: preview.png,
      });
    }
    let interiorMeta: { cutaway_y: number; floor_ys: number[] } | undefined;
    if (args.include_interior === true) {
      const interior = renderBlueprintInteriorPng(previewInput, {
        cutawayY: parseOptionalInt(args.cutaway_y, "cutaway_y"),
        floorYs: parseOptionalFloorYs(args.floor_ys),
      });
      interiorMeta = { cutaway_y: interior.cutawayY, floor_ys: interior.floorYs };
      attachPng(parts, attachments, {
        frameId: `blueprint_inspect_interior_rev_${plan.revision}_${nowMs}`,
        streamId: "blueprint_interior",
        sequence: plan.revision,
        timestampMs: nowMs,
        width: interior.width,
        height: interior.height,
        png: interior.png,
      });
    }
    review.attach(parts, attachments, nowMs);
    parts.push(
      jsonPart({
        ...progressRest,
        ...review.metadata,
        evidence: "live",
        archived: !active,
        lint,
        ...(interiorMeta ? { interior_preview: interiorMeta } : {}),
        offset,
        expected: plan.voxels.slice(offset, offset + limit),
        next_offset: offset + limit < progress.total ? offset + limit : null,
      }),
    );
    return {
      result: { call_id: command.call_id, parts, is_error: false },
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  // `design_blueprint`
  const origin = parseCoordinateArgument(args.origin);
  if (!origin) {
    throw new Error("Provide 'origin' as an integer coordinate object { x, y, z }.");
  }
  const dryRun = args.dry_run === true;
  const cutawayY = parseOptionalInt(args.cutaway_y, "cutaway_y");
  const floorYs = parseOptionalFloorYs(args.floor_ys);
  const blobId =
    typeof args.blueprint_blob === "string" && args.blueprint_blob.trim()
      ? args.blueprint_blob.trim()
      : null;
  if (blobId && (args.shapes || args.voxels || args.layers)) {
    throw new Error("Use either one attachment or inline geometry (shapes, layers, voxels).");
  }
  let geometry: Record<string, unknown> = args;
  if (blobId) {
    const decoded = readToolBlobJson<unknown>(command, blobId);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("The blueprint attachment must be a JSON object.");
    }
    geometry = decoded as Record<string, unknown>;
    const allowedBlobKeys = new Set(["shapes", "layers", "voxels", "mode", "material"]);
    if (Object.keys(geometry).some((key) => !allowedBlobKeys.has(key))) {
      throw new Error("The attachment may contain only shapes, layers, voxels, mode, and material.");
    }
  }
  const builder = host.getBlueprints();
  const designParams = {
    name: args.name,
    originX: origin.x,
    originY: origin.y,
    originZ: origin.z,
    mode: geometry.mode ?? args.mode,
    material: geometry.material ?? args.material,
    shapes: geometry.shapes,
    layers: geometry.layers,
    voxels: geometry.voxels,
    editRevision: args.edit_revision,
  } as Parameters<BlueprintBuilder["registerBlueprint"]>[1];

  const plan = builder.compileDraft(bot, designParams);
  const review = reviewPlan(bot, plan, args.export_compiled === true);
  const radius = parseOptionalInt(args.site_radius, "site_radius");
  if (radius !== undefined && (radius < 1 || radius > 24)) throw new Error("Use a site_radius between 1 and 24.");
  const site = radius && args.preview !== false ? sampleBlueprintSite(bot, plan.origin, plan.voxels, radius) : null;
  if (args.expected_review_hash !== undefined && args.expected_review_hash !== review.metadata.review_hash) {
    throw new Error("Design, revision or surveyed blocks changed. Run dry_run again and review the new site before saving. Nothing saved.");
  }
  const progress = builder.evaluatePlanProgress(bot, store, plan, new Set(plan.scaffoldCells));
  const lint = builder.lintPlan(bot, plan, store, progress);
  const previewInput = {
    name: plan.name,
    revision: plan.revision,
    mode: plan.mode,
    voxels: plan.voxels,
  };
  const asciiPreview = renderBlueprintAsciiSummary(previewInput);
  const {
    footprint: _omitFootprint,
    solidFootprint: _omitSolidFootprint,
    ...progressRest
  } = progress;

  const [dimW, dimH, dimD] = lint.metrics.bounds.size;
  const lintSummary =
    lint.errors.length > 0
      ? `LINT ERRORS (${lint.errors.length}): ${lint.errors.join(" | ")}`
      : lint.warnings.length > 0
        ? `Lint warnings (${lint.warnings.length}): ${lint.warnings.join(" | ")}`
        : "Lint clean (0 errors, 0 warnings).";
  const shortageEntries = Object.entries(lint.materials.raw_shortage);
  const stockSummary =
    shortageEntries.length === 0
      ? "Known remaining cells covered by inventory, recorded nearby stock or recipes. Verify access before using supplies."
      : `Raw shortage: ${shortageEntries.map(([k, v]) => `${k}×${v}`).join(", ")}`;
  const summaryLines = [
    dryRun
      ? `Dry-run validated ${plan.name} (NOT saved; next revision would be ${plan.revision}). ${progress.total} cells (${plan.mode}, ${dimW}W×${dimH}H×${dimD}D). No world or project state changed.`
      : `Saved ${plan.name}, revision ${plan.revision}. ${progress.total} cells (${plan.mode}, ${dimW}W×${dimH}H×${dimD}D). No blocks changed yet.`,
    lintSummary,
    stockSummary,
    ...(progress.unknown ? [`Unobserved cells excluded from material costs: ${progress.unknown}. Survey them before committing supplies.`] : []),
    dryRun
      ? "Review the plan, then save with expected_review_hash set to this review_hash."
      : `To execute, call set_directive with params={ build_revision: ${plan.revision}, until: { built: true } } (omit allowed unless restricting actions; temporary scaffolding, chest restock, and multi-sector travel run automatically).`,
    "",
    asciiPreview,
  ];

  const parts: BodyToolPart[] = [textPart(redactor.scrub(summaryLines.join("\n")))];
  const attachments: BinaryMediaAttachment[] = [];
  const nowMs = Date.now();
  let interiorMeta: { cutaway_y: number; floor_ys: number[] } | undefined;

  if (args.preview !== false) {
    const preview = renderBlueprintPreviewPng(previewInput, site?.terrain);
    attachPng(parts, attachments, {
      frameId: `blueprint_${dryRun ? "dry_" : ""}rev_${plan.revision}_${nowMs}`,
      streamId: "blueprint_preview",
      sequence: plan.revision,
      timestampMs: nowMs,
      width: preview.width,
      height: preview.height,
      png: preview.png,
    });

    const wantInterior =
      args.preview_interior === true ||
      (args.preview_interior !== false && plan.mode !== "demolish" && dimH >= 4);
    if (wantInterior) {
      const interior = renderBlueprintInteriorPng(previewInput, { cutawayY, floorYs });
      interiorMeta = { cutaway_y: interior.cutawayY, floor_ys: interior.floorYs };
      attachPng(parts, attachments, {
        frameId: `blueprint_${dryRun ? "dry_" : ""}interior_rev_${plan.revision}_${nowMs}`,
        streamId: "blueprint_interior",
        sequence: plan.revision,
        timestampMs: nowMs,
        width: interior.width,
        height: interior.height,
        png: interior.png,
      });
    }
  }

  review.attach(parts, attachments, nowMs);
  if (!dryRun) {
    builder.commitDraft(plan, designParams.editRevision);
    host.project.saveDesign(builder);
  }
  parts.push(
    jsonPart({
      ...progressRest,
      ...review.metadata,
      ...(site ? { site_unknown_columns: site.missing } : {}),
      dry_run: dryRun,
      saved: !dryRun,
      ...(interiorMeta ? { interior_preview: interiorMeta } : {}),
      cells: progress.cells.slice(0, 12),
      lint,
    }),
  );
  return {
    result: { call_id: command.call_id, parts, is_error: false },
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}
