/**
 * Policy — System-2 Brain (`policy/brain/tool_blueprint.ts`) — Handles `design_blueprint`,
 * `inspect_blueprint`, and `materials` supply-chain planning tools.
 */

import {
  type BodyInvokeToolCommand,
  type BodyToolPart,
  type BodyToolResult,
  jsonPart,
  mediaPart,
  readToolBlobJson,
  textPart,
} from "@omachine/body-sdk";

import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import { summarizeCarriedToolCapabilities } from "../../action/skills/primitives/loadout.js";
import { getReverseSmeltingMap } from "../../knowledge/items.js";
import { estimateMaterials } from "../../knowledge/materials.js";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { readInventory } from "../../observation/read/inventory.js";
import { scanResourcesForQuery } from "../../observation/read/resources.js";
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

export async function handleBlueprintTool(
  command: BodyInvokeToolCommand,
  args: Record<string, unknown>,
  host: MinecraftToolHost,
): Promise<BodyToolResult> {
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
    return okToolResult(
      command.call_id,
      "Estimated multi-stage supply route (deducting carried inventory and known containers, plus acquisition routes and tool prerequisites).",
      {
        ...estimate,
        nearby_availability: nearbyAvailability,
        unknown: plan?.unknown,
        revision: plan?.revision,
      },
    );
  }

  if (command.tool_name === "inspect_blueprint") {
    const builder = host.getBlueprints();
    const plan = builder.getActive();
    if (!plan) {
      const archived = builder.getLastCompleted();
      if (!archived) throw new Error("No design is active.");
      return okToolResult(
        command.call_id,
        `Last blueprint '${archived.name}' (rev ${archived.revision}, ${archived.voxels.length} cells) is completed and archived; live diffing is off.`,
        {
          status: "completed",
          name: archived.name,
          revision: archived.revision,
          mode: archived.mode,
          origin: { x: archived.origin.x, y: archived.origin.y, z: archived.origin.z },
          total: archived.voxels.length,
          placed: archived.voxels.length,
          complete: true,
          completed_at_ms: archived.completedAtMs ?? null,
        },
      );
    }
    const offset = Math.max(0, Number(args.offset ?? 0));
    const limit = Math.min(128, Math.max(1, Number(args.limit ?? 32)));
    const progress = builder.evaluateProgress(bot, store, { offset, limit })!;
    const lint = builder.lintActive(bot, store)!;
    const {
      footprint: _omitFootprint,
      solidFootprint: _omitSolidFootprint,
      ...progressRest
    } = progress;
    const summaryText = `${progress.placed}/${progress.total} match. ${progress.unknown} unknown. ${progress.scaffoldCount} temporary scaffold(s) active.`;
    const parts: BodyToolPart[] = [textPart(summaryText)];
    if (args.include_preview === true) {
      const preview = renderBlueprintPreviewPng({
        name: plan.name,
        revision: plan.revision,
        mode: plan.mode,
        voxels: plan.voxels,
      });
      parts.push(
        mediaPart({
          frame_id: `blueprint_inspect_rev_${plan.revision}_${Date.now()}`,
          stream_id: "blueprint_preview",
          mime: "image/png",
          width: preview.width,
          height: preview.height,
          data_base64: preview.png.toString("base64"),
        }),
      );
    }
    parts.push(
      jsonPart({
        ...progressRest,
        lint,
        offset,
        expected: plan.voxels.slice(offset, offset + limit),
        next_offset: offset + limit < progress.total ? offset + limit : null,
      }),
    );
    return { call_id: command.call_id, parts, is_error: false };
  }

  // `design_blueprint`
  const origin = parseCoordinateArgument(args.origin);
  if (!origin) {
    throw new Error("Provide 'origin' as an integer coordinate object { x, y, z }.");
  }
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
  const plan = builder.registerBlueprint(bot, {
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
  } as Parameters<BlueprintBuilder["registerBlueprint"]>[1]);
  host.project.saveDesign(builder);
  const progress = builder.evaluateProgress(bot, store)!;
  const lint = builder.lintActive(bot, store)!;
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
  const materialsSummary =
    shortageEntries.length === 0
      ? "All required materials covered by carried inventory, known chests, or craftables."
      : `Raw shortage: ${shortageEntries.map(([k, v]) => `${k}×${v}`).join(", ")}`;
  const summaryLines = [
    `Saved ${plan.name}, revision ${plan.revision}. ${progress.total} cells (${plan.mode}, ${dimW}W×${dimH}H×${dimD}D). No blocks changed yet.`,
    lintSummary,
    materialsSummary,
    `To execute, call set_directive with params={ build_revision: ${plan.revision}, until: { built: true } } (omit allowed unless restricting actions; temporary scaffolding, chest restock, and multi-sector travel run automatically).`,
    "",
    asciiPreview,
  ];

  const parts: BodyToolPart[] = [textPart(redactor.scrub(summaryLines.join("\n")))];
  if (args.preview !== false) {
    const preview = renderBlueprintPreviewPng(previewInput);
    parts.push(
      mediaPart({
        frame_id: `blueprint_rev_${plan.revision}_${Date.now()}`,
        stream_id: "blueprint_preview",
        mime: "image/png",
        width: preview.width,
        height: preview.height,
        data_base64: preview.png.toString("base64"),
      }),
    );
  }
  parts.push(
    jsonPart({
      ...progressRest,
      cells: progress.cells.slice(0, 12),
      lint,
    }),
  );
  return { call_id: command.call_id, parts, is_error: false };
}
