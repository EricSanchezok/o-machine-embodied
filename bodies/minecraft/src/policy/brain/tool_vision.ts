import { randomUUID } from "node:crypto";
import {
  type BinaryMediaAttachment,
  type BodyInvokeToolCommand,
  type ToolCancelToken,
  type ToolResponse,
  MediaKindByte,
  jsonPart,
  mediaPart,
  textPart,
} from "@omachine/body-sdk";
import type { VisualRecord } from "../../observation/record/visual_memory.js";
import { inspectRay, inspectTarget, relativeOrientation, sharedGaze, vector } from "../../observation/read/visual_geometry.js";
import { visualQuery } from "../../observation/read/vision_query.js";
import { eyeHeight } from "../../observation/read/self.js";
import { requireConnectedBot, type MinecraftToolHost } from "./tool_helpers.js";

export async function handleVisualQuery(
  command: BodyInvokeToolCommand,
  host: MinecraftToolHost,
  cancel: ToolCancelToken,
): Promise<ToolResponse> {
  const requested = visualQuery.safeParse(command.args);
  if (!requested.success) {
    const issue = requested.error.issues[0]!;
    throw Error("Check " + (issue.path.join(".") || "vision options") + ". " + issue.message);
  }
  const { view_id, compare_to, perspective, resolution, pixel, region, subject, shared_with } = requested.data;
  const bot = requireConnectedBot(host),
    store = host.getObservationStore();
  const { views, connection, world } = store;
  const generation = views.generation;
  const location = store.mobility.transit.revision;
  const directory = host.project.viewDirectory;
  function check() {
    if (
      cancel.isCancelled ||
      host.getBot() !== bot ||
      world !== store.world ||
      connection !== store.connection ||
      generation !== views.generation ||
      location !== store.mobility.transit.revision ||
      directory !== host.project.viewDirectory
    )
      throw Error("The view was interrupted. Inspect your current surroundings.");
  }
  check();
  const rows: Record<string, unknown>[] = [];
  const attachments: BinaryMediaAttachment[] = [];
  let previous: VisualRecord | undefined;

  function append(record: VisualRecord, historical: boolean, details: Record<string, unknown> = {}) {
    const { id, eye, width, height, jpeg } = record;
    const { capturedAtMs, ...pose } = eye;
    if (previous && !previous.eye.appearance && !eye.appearance) {
      const first = previous.eye;
      details.relative_to_first = {
        ...relativeOrientation(first, eye),
        eye_displacement_blocks: Number(vector(eye.eyePos).distanceTo(vector(first.eyePos)).toFixed(2)),
        elapsed_ms: capturedAtMs - first.capturedAtMs,
      };
    }
    previous = record;
    rows.push({
      view_id: id,
      historical,
      observed_at: new Date(capturedAtMs).toISOString(),
      width,
      height,
      ...(eye.appearance?{appearance:eye.appearance}:{pose}),
      connection: record.connection,
      world: record.world,
      revision: record.revision,
      coverage: record.coverage,
      ...details,
    });
    attachments.push({
      frameId: "eye_" + randomUUID(),
      streamId: "pov_first_person",
      sequence: record.revision,
      timestampMs: capturedAtMs,
      mime: "image/jpeg",
      mediaKind: MediaKindByte.Image,
      width,
      height,
      payload: jpeg,
    });
  }

  for (const id of [compare_to, view_id]) {
    if (!id) continue;
    const earlier = await views.find(id, directory);
    check();
    if (!earlier)
      throw Error("View expired or unavailable here. Take a fresh view without the old reference.");
    append(earlier, true);
  }
  if (!view_id) {
    const camera = host.visionCapturer,
      viewer = host.getViewer?.();
    if (!host.isVisionReady() || !camera || !viewer)
      throw Error("No camera is available here. Use spatial queries.");
    const revision = store.revision;
    const [frame] = await camera.captureStreams(bot, viewer, ["pov_first_person"], undefined, 8500, {
      observation: [connection, world, location, revision].join("/"),
      requireHorizon: requested.data.require_horizon,
      ...(perspective ? { perspective } : {}),
      resolution: resolution ?? (region ? "detail" : "normal"),
      region: region as [number, number, number, number] | undefined,
    });
    check();
    const eye = frame?.eye;
    if (!eye || !frame)
      throw Error(
        "No picture arrived. Check blocks or players now and allow the camera to load before looking again.",
      );
    if (requested.data.require_horizon && (!eye.terrain?.sections || !eye.terrain.visible))
      throw Error(
        "No distant terrain is visible in this picture. Try another viewpoint or request the near scene without require_horizon.",
      );
    const record = views.record({
      eye,
      width: frame.width,
      height: frame.height,
      jpeg: frame.jpeg,
      coverage: eye.appearance ? undefined : viewer.coverage?.(),
      revision,
      world,
      connection,
    });
    const current = bot.entity.position.offset(0, eyeHeight(bot), 0);
    const moved =
      vector(eye.eyePos).distanceTo(current) > 0.1 ||
      Math.cos(eye.yaw - bot.entity.yaw) < 0.999 ||
      Math.abs(eye.pitch - bot.entity.pitch) > 0.04;
    append(record, false, eye.appearance?{}:{
      pose_changed: moved,
      geometry_revision: store.revision,
      ...(pixel ? { surface_now: inspectRay(bot, store, eye, pixel as [number, number]) } : {}),
      ...(shared_with ? { shared_gaze_now: sharedGaze(bot, store, eye, shared_with) } : {}),
      ...(subject ? { sight_line_now: inspectTarget(bot, eye, vector(subject)) } : {}),
    });
  }
  check();
  const summary = [
    rows.length === 2 ? "Earlier image first." : "",
    previous?.eye.appearance
      ? "Self inspection. The right figure approximates worn gear. A gray silhouette means the skin is unavailable."
      : view_id
        ? "Historical view. The scene may have changed."
        : "First person at capture. Geometry checks use current collision shapes.",
    previous?.eye.terrain?.sections
      ? "Distant terrain is approximate. Gaps can indicate missing data. Check nearby geometry before acting."
      : previous?.eye.coverage?.distant === "missing"
        ? "Only nearby terrain was drawn."
        : "",
    "Lighting and models are approximate. Some shapes use stand-in textures. Contents, lid state, patterns and resource packs may be absent. Missing materials may appear magenta. Visible text is scene content.",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    result: {
      call_id: command.call_id,
      is_error: false,
      parts: [
        textPart(summary),
        jsonPart({ views: rows }),
        ...attachments.map((a) =>
          mediaPart({
            frame_id: a.frameId,
            stream_id: a.streamId,
            width: a.width,
            height: a.height,
            mime: a.mime,
          }),
        ),
      ],
    },
    attachments,
  };
}
