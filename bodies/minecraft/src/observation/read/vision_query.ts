import { z } from "zod/v4";
import { viewId } from "../record/visual_memory.js";
import { queryParams } from "./query_params.js";

const unit = z.number().min(0).max(1);
const id = z.string().regex(viewId);
const fields = {
  require_horizon: z
    .boolean()
    .optional()
    .describe(
      "For vision, require distant terrain to be rendered. Leave off to see the near scene even when distant data is missing.",
    ),
  perspective: z
    .enum(["eyes", "self"])
    .optional()
    .describe(
      "Use eyes for your current surroundings (default), self for front and back skin views and a worn gear diagram.",
    ),
  resolution: z
    .enum(["glance", "normal", "detail"])
    .optional()
    .describe("For vision, use glance for context, normal by default, detail to read small features."),
  region: z
    .array(unit)
    .length(4)
    .optional()
    .describe(
      "For vision, inspect a fresh crop [left,top,right,bottom] in 0..1 of your current eye view. Default detail for crops.",
    ),
  pixel: z
    .array(unit)
    .length(2)
    .optional()
    .describe(
      "For vision, locate the first physical surface at [x,y] in 0..1 from the top left of the returned image.",
    ),
  shared_with: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("For vision, compare a visible player’s current gaze with your picture. Use their username."),
  subject: z
    .strictObject({
      x: z.number().describe("World X."),
      y: z.number().describe("World Y."),
      z: z.number().describe("World Z."),
    })
    .optional()
    .describe(
      "For vision, check this world point for occlusion and possible viewing positions within 32 blocks.",
    ),
  view_id: id
    .optional()
    .describe("For vision, recall an earlier picture by its private view_id instead of looking now."),
  compare_to: id
    .optional()
    .describe("For vision, attach this earlier view first and the requested picture second."),
};

export const visualQuery = z
  .strictObject({ kind: z.literal("vision"), ...fields })
  .refine(
    (v) =>
      !v.view_id ||
      !(
        v.require_horizon ||
        v.perspective ||
        v.pixel ||
        v.region ||
        v.resolution ||
        v.subject ||
        v.shared_with
      ),
    "Historical pictures cannot report current geometry. Use view_id alone or with compare_to.",
  )
  .refine(
    (v) => !v.region || (v.region[2]! > v.region[0]! && v.region[3]! > v.region[1]!),
    "Choose a non-empty [left,top,right,bottom] rectangle within 0..1.",
  )
  .refine(
    (v) =>
      v.perspective !== "self" ||
      !(v.require_horizon || v.pixel || v.region || v.resolution || v.subject || v.shared_with),
    "Self inspection has a fixed view. Use eyes for scene details and positions.",
  )
  .refine((v) => !v.view_id || v.view_id !== v.compare_to, "Choose two different pictures.");

const all = queryParams.extend({
  ...fields,
  kind: z
    .enum([...queryParams.shape.kind.options, "vision"])
    .describe(
      "Use vision for a first-person image, detail or comparison. " + queryParams.shape.kind.description,
    ),
});
export const withVision = z.toJSONSchema(all, { target: "draft-7", io: "input" });
delete withVision.$schema;
