import { z } from "zod/v4";
import { regionShapes, type Point } from "./spatial.js";

const coord = z.number().min(-30000000).max(30000000);
const point = z
  .strictObject({
    x: coord,
    y: coord,
    z: coord,
  })
  .transform((coordinates) => coordinates as Point);

/** One definition drives both the published input schema and runtime validation. */
export const queryParams = z.strictObject({
  kind: z
    .enum([
      "self",
      "world",
      "terrain",
      "slice",
      "volume",
      "players",
      "entities",
      "villagers",
      "blocks",
      "containers",
      "resources",
      "inventory",
      "window",
      "hud",
      "commands",
      "recipes",
      "server",
      "changes",
    ])
    .describe(
      "What to inspect: terrain (elevation heightmap + flat build pads), slice (compact 2D ASCII horizontal/vertical cross-sections), volume (compact lossless 3D voxel + blockstate + light + biome + sign/container snapshot, auto-spilling to a JSON attachment above 128 KiB), resources (loaded-chunk ore veins, connected trunks, stationary level=0 fluid sources, and huntable prey with dimension/Y hints), villagers (nearby villagers & wandering traders with decoded professions, career levels, and cached trade offers searchable by item or enchantment name such as 'mending'), blocks, containers, entities, players, inventory, recipes, self, world, window, hud, commands, server, or changes.",
    ),
  query: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      "Filter names or text. For changes, match the event name. For server, match the section name.",
    ),
  limit: z
    .int()
    .min(1)
    .max(150)
    .optional()
    .describe("Maximum rows per page. Defaults to 40. Long rows can reduce the page size."),
  cursor: z
    .string()
    .max(128)
    .min(1)
    .optional()
    .describe(
      "Continue the same search with its next_cursor, the same kind and optionally a limit. Leave out other filters.",
    ),
  since_revision: z
    .int()
    .nonnegative()
    .optional()
    .describe(
      "For changes, return events after this observation revision. Omit to read retained events.",
    ),
  ref: z
    .string()
    .min(1)
    .max(220)
    .optional()
    .describe(
      "Read a block, container or entity by the ref returned in a previous search, or filter changes to that instance.",
    ),
  detail: z
    .boolean()
    .optional()
    .describe(
      "Request block geometry, entity metadata, command paths and arguments, item slots, recipe variants, maps or full HUD fields.",
    ),
  format: z
    .enum(["summary", "grid"])
    .optional()
    .describe(
      "For terrain only: 'summary' (default: compact ASCII heightmap + spans + flattest_origins) or 'grid' (machine-readable 2D numeric heights[dz][dx] and surface_blocks[dz][dx] JSON matrices with origin={x,z}, width, depth, and flattest_origins for scripts).",
    ),
  axis: z
    .enum(["y", "x", "z"])
    .optional()
    .describe(
      "For slice only: 'y' = horizontal floorplan stacked upward from center.y (default); 'x' = vertical N-S cross-section; 'z' = vertical W-E cross-section.",
    ),
  layers: z
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe("For slice only: number of consecutive layers to render (1..8, default 1)."),
  shape: z
    .enum(regionShapes)
    .optional()
    .describe(
      "For blocks, containers or entities. Default sphere. Changes accept spatial filters. Use world with slice for raw cell names, or kind='slice' for compact 2D ASCII architectural views.",
    ),
  center: point
    .optional()
    .describe(
      "World coordinates { x, y, z } for the center, start, or minimum corner. Defaults to your position.",
    ),
  end: point
    .optional()
    .describe(
      "For a box, upper corner { x, y, z } strictly greater on all three axes, excluded. Otherwise end of ray or path, or point facing forward for sector and frustum.",
    ),
  radius: z
    .number()
    .positive()
    .optional()
    .describe(
      "Radius in blocks (default 16; slice/volume default 8, max 24; terrain 1..64; world slice up to 255).",
    ),
  height: z
    .number()
    .positive()
    .optional()
    .describe(
      "Height of the moving body for path, vertical reach above and below a cylinder/ring/sector/terrain (terrain 1..32, default 8), or total upward Y span starting at center.y for volume when end is omitted (1..32, default 12). Omit for box and column.",
    ),
  width: z.number().positive().optional().describe("Body width for a path in blocks, default 0.6."),
  inner_radius: z
    .number()
    .nonnegative()
    .optional()
    .describe("Inner radius of a ring, cylinder or sector in blocks."),
  angle: z
    .number()
    .positive()
    .max(360)
    .optional()
    .describe("Full opening angle in degrees for a sector or frustum, default 90."),
  path: z
    .array(point)
    .min(1)
    .max(64)
    .optional()
    .describe("Ordered { x, y, z } waypoints after the start for a path."),
  include_air: z
    .boolean()
    .optional()
    .describe("Include known air in block matches. Unloaded space stays unknown."),
  interactable_only: z
    .boolean()
    .optional()
    .describe("For blocks, include only recognized interactable blocks."),
  craftable_only: z
    .boolean()
    .optional()
    .describe("For recipes, show only currently craftable results."),
  export_blob: z
    .boolean()
    .optional()
    .describe(
      "For volume or terrain(format='grid'): force exporting the full JSON matrix/snapshot as a binary JSON attachment instead of inlining it.",
    ),
  include_states: z
    .boolean()
    .optional()
    .describe("For volume: include sparse blockstate properties (default true)."),
  include_light: z
    .boolean()
    .optional()
    .describe("For volume: include packed sky/block light levels per voxel (default true)."),
  include_biomes: z
    .boolean()
    .optional()
    .describe("For volume: include per-column biome palette and indices (default true)."),
  include_block_entities: z
    .boolean()
    .optional()
    .describe("For volume: include sparse sign texts and known container stock (default true)."),
});
export type QueryParams = z.output<typeof queryParams>;
export type QueryKind = QueryParams["kind"];

export const querySchema = z.toJSONSchema(queryParams, { target: "draft-7", io: "input" });
delete querySchema.$schema;

export function parseQuery(input: unknown): QueryParams {
  const result = queryParams.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issue.path.join(".") || "query";
    const coordHint =
      path === "center" || path === "end" || path.startsWith("path")
        ? " Use an object { x, y, z } (for example { x: 10, y: 64, z: -20 })."
        : "";
    throw new Error(`Invalid query parameter '${path}': ${issue.message}.${coordHint}`);
  }
  const params = result.data;
  const shape = params.shape ?? "sphere";
  if (params.cursor) {
    if (Object.keys(params).some((k) => !["kind", "limit", "cursor"].includes(k)))
      throw new Error(
        "Continue pagination with only kind, cursor, and optional limit; omit other filters.",
      );
    return params;
  }
  const allowed: Record<string, boolean> = {
    since_revision: params.kind === "changes",
    craftable_only: params.kind === "recipes",
    include_air: params.kind === "blocks",
    interactable_only: params.kind === "blocks",
    axis: params.kind === "slice",
    layers: params.kind === "slice",
    format: params.kind === "terrain",
    export_blob:
      params.kind === "volume" || (params.kind === "terrain" && params.format === "grid"),
    include_states: params.kind === "volume",
    include_light: params.kind === "volume",
    include_biomes: params.kind === "volume",
    include_block_entities: params.kind === "volume",
    ref: ["blocks", "containers", "entities", "changes"].includes(params.kind),
    detail: [
      "blocks",
      "containers",
      "entities",
      "commands",
      "recipes",
      "inventory",
      "window",
      "hud",
      "server",
    ].includes(params.kind),
    query: !["self", "hud", "world", "terrain", "slice", "volume"].includes(params.kind),
    shape:
      ["blocks", "containers", "entities", "changes"].includes(params.kind) ||
      (params.kind === "world" && params.shape === "slice"),
    center: true,
    radius:
      params.kind === "volume"
        ? !params.end
        : !["point", "column", "box", "ray", "path"].includes(shape),
    end: params.kind === "volume" || ["box", "ray", "path", "sector", "frustum"].includes(shape),
    height:
      (params.kind === "volume" && !params.end) ||
      params.kind === "terrain" ||
      ["cylinder", "ring", "sector", "path"].includes(shape),
    width: shape === "path",
    angle: shape === "frustum" || shape === "sector",
    inner_radius: ["ring", "sector", "cylinder"].includes(shape),
    path: shape === "path",
  };
  for (const field of Object.keys(params)) {
    if (
      allowed[field] === false ||
      (["center", "radius"].includes(field) &&
        !allowed.shape &&
        params.kind !== "terrain" &&
        params.kind !== "slice" &&
        params.kind !== "volume" &&
        params.kind !== "resources" &&
        params.kind !== "villagers")
    )
      throw new Error(
        `Omit '${field}' when querying kind='${params.kind}' (shape='${shape}'), or switch to a matching kind/shape.`,
      );
  }
  if (
    params.kind === "terrain" &&
    ((params.radius ?? 16) > 64 ||
      (params.height ?? 8) > 32 ||
      !Number.isInteger(params.radius ?? 16) ||
      !Number.isInteger(params.height ?? 8))
  )
    throw new Error("Survey terrain with a whole radius of 1 to 64 and height of 1 to 32.");
  if (
    params.kind === "slice" &&
    ((params.radius ?? 8) > 24 || !Number.isInteger(params.radius ?? 8))
  )
    throw new Error("Render kind='slice' with a whole radius of 1 to 24 and layers of 1 to 8.");
  if (["entities", "changes"].includes(params.kind) && ["surface", "connected"].includes(shape))
    throw new Error("Use kind='blocks' or kind='containers' for surface and connected searches.");
  if (
    params.ref &&
    params.kind !== "changes" &&
    (params.shape || params.radius || params.center || params.query)
  )
    throw new Error("Look up a ref without spatial or text filters.");
  if (params.inner_radius !== undefined && params.inner_radius >= (params.radius ?? 16))
    throw new Error("Use an inner_radius smaller than radius.");
  if (shape === "frustum" && (params.angle ?? 90) >= 180)
    throw new Error("Use a frustum angle below 180 degrees.");
  return params;
}
