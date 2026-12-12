import { z } from "zod/v4";
import { regionShapes, type Point } from "./spatial.js";

const point = z
  .array(z.number().min(-30000000).max(30000000))
  .length(3)
  .transform((coordinates) => coordinates as Point);

/** One definition drives both the published input schema and runtime validation. */
export const queryParams = z.strictObject({
  kind: z
    .enum([
      "self",
      "world",
      "terrain",
      "players",
      "entities",
      "blocks",
      "containers",
      "inventory",
      "window",
      "hud",
      "commands",
      "recipes",
      "server",
      "changes",
    ])
    .describe(
      "Use terrain to survey the highest non-air cells in a square band. Inspect yourself, the world, listed players, tracked objects, possessions, displays, server features or recent changes.",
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
  shape: z
    .enum(regionShapes)
    .optional()
    .describe(
      "For blocks, containers or entities. Default sphere. Changes accept spatial filters. Use world with slice for a horizontal map, and blocks for surface or connected cells.",
    ),
  center: point
    .optional()
    .describe(
      "World coordinates [x,y,z] for the center, start, or minimum corner. Defaults to your position.",
    ),
  end: point
    .optional()
    .describe(
      "For a box, upper corner [x,y,z] strictly greater on all three axes, excluded. Otherwise end of ray or path, or point facing forward for sector and frustum.",
    ),
  radius: z
    .number()
    .positive()
    .optional()
    .describe(
      "Radius in blocks, default 16. Use a focused area for more complete results. World slices allow up to 255. Terrain uses a horizontal half-width of 1 to 64.",
    ),
  height: z
    .number()
    .positive()
    .optional()
    .describe(
      "Height of the moving body for path, or vertical reach above and below a cylinder, ring or sector. For terrain use 1 to 32 above and below the center, default 8. Omit for box and column.",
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
    .describe("Ordered [x,y,z] waypoints after the start for a path."),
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
});
export type QueryParams = z.output<typeof queryParams>;
export type QueryKind = QueryParams["kind"];

export const querySchema = z.toJSONSchema(queryParams, { target: "draft-7", io: "input" });
delete querySchema.$schema;

export function parseQuery(input: unknown): QueryParams {
  const result = queryParams.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new Error("Check " + (issue.path.join(".") || "query") + " — " + issue.message);
  }
  const params = result.data;
  const shape = params.shape ?? "sphere";
  if (params.cursor) {
    if (Object.keys(params).some((k) => !["kind", "limit", "cursor"].includes(k)))
      throw new Error("Continue with kind, cursor and optional limit only.");
    return params;
  }
  const allowed: Record<string, boolean> = {
    since_revision: params.kind === "changes",
    craftable_only: params.kind === "recipes",
    include_air: params.kind === "blocks",
    interactable_only: params.kind === "blocks",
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
    query: !["self", "hud", "world", "terrain"].includes(params.kind),
    shape:
      ["blocks", "containers", "entities", "changes"].includes(params.kind) ||
      (params.kind === "world" && params.shape === "slice"),
    center: true,
    radius: !["point", "column", "box", "ray", "path"].includes(shape),
    end: ["box", "ray", "path", "sector", "frustum"].includes(shape),
    height: params.kind === "terrain" || ["cylinder", "ring", "sector", "path"].includes(shape),
    width: shape === "path",
    angle: shape === "frustum" || shape === "sector",
    inner_radius: ["ring", "sector", "cylinder"].includes(shape),
    path: shape === "path",
  };
  for (const field of Object.keys(params)) {
    if (
      allowed[field] === false ||
      (["center", "radius"].includes(field) && !allowed.shape && params.kind !== "terrain")
    )
      throw new Error("Omit " + field + " for this search or choose a matching kind and shape.");
  }
  if (
    params.kind === "terrain" &&
    ((params.radius ?? 16) > 64 ||
      (params.height ?? 8) > 32 ||
      !Number.isInteger(params.radius ?? 16) ||
      !Number.isInteger(params.height ?? 8))
  )
    throw new Error("Survey terrain with a whole radius of 1 to 64 and height of 1 to 32.");
  if (["entities", "changes"].includes(params.kind) && ["surface", "connected"].includes(shape))
    throw new Error("Use blocks or containers for surface and connected searches.");
  if (
    params.ref &&
    params.kind !== "changes" &&
    (params.shape || params.radius || params.center || params.query)
  )
    throw new Error("Look up a ref without a spatial or text filter.");
  if (params.inner_radius !== undefined && params.inner_radius >= (params.radius ?? 16))
    throw new Error("Use an inner radius smaller than the outer radius.");
  if (shape === "frustum" && (params.angle ?? 90) >= 180)
    throw new Error("Use a frustum angle below 180 degrees.");
  return params;
}
