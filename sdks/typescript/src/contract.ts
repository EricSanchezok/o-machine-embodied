/**
 * 1:1 wire contract schemas and types for O-Machine `om-body/0-beta`.
 *
 * Mirrors `o-machine/extensions/embodied/src/contract/mod.rs` and
 * `protocol/schemas/{body_handshake,body_perception}.schema.json`.
 */

import { z } from "zod";

export const BODY_PROTOCOL_VERSION = "om-body/0-beta" as const;
export const MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_CEREBELLUM_GUIDANCE_BYTES = 16 * 1024; // 16 KiB

export const ActionModeSchema = z.enum(["discrete_choice", "structured_command", "action_chunk"]);
export type ActionMode = z.infer<typeof ActionModeSchema>;

export const InterruptPolicySchema = z.enum(["cancel", "atomic"]);
export type InterruptPolicy = z.infer<typeof InterruptPolicySchema>;

export const BodyExecuteStatusSchema = z.enum([
  "accepted",
  "deferred",
  "stale_dropped",
  "safety_rejected",
]);
export type BodyExecuteStatus = z.infer<typeof BodyExecuteStatusSchema>;

export const BodyControlModeSchema = z.enum([
  "soft_pause",
  "emergency_hold",
  "manual",
  "safety_lock",
  "release",
]);
export type BodyControlMode = z.infer<typeof BodyControlModeSchema>;

export const EscalationUrgencySchema = z.enum(["normal", "high", "urgent"]);
export type EscalationUrgency = z.infer<typeof EscalationUrgencySchema>;

export const NamedTensorSchema = z.object({
  name: z.string().min(1),
  shape: z.array(z.number().int().nonnegative()),
  values: z.array(z.number()),
});
export type NamedTensor = z.infer<typeof NamedTensorSchema>;

export const SensoryCueSchema = z.object({
  source: z.string().min(1),
  text: z.string(),
  age_ms: z.number().int().nonnegative().default(0),
});
export type SensoryCue = z.infer<typeof SensoryCueSchema>;

export const ActiveExecutionSchema = z.object({
  action_id: z.string().min(1),
  elapsed_ms: z.number().int().nonnegative().default(0),
  progress: z.number().min(0).max(1).optional(),
  interruptible: z.boolean().default(true),
  stalled: z.boolean().default(false),
});
export type ActiveExecution = z.infer<typeof ActiveExecutionSchema>;

export const DiscreteOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  tags: z.array(z.string()).optional(),
  target_ref: z.string().optional(),
  interruptible: z.boolean().default(true),
  preempt_hysteresis: z.boolean().default(false),
  estimated_duration_ms: z.number().int().nonnegative().optional(),
});
export type DiscreteOption = z.infer<typeof DiscreteOptionSchema>;

export const DecisionAxisSpecSchema = z.object({
  name: z.string().min(1),
  instructions: z.string().min(1),
  choices: z.record(z.string(), z.string()),
  min_hold_ms: z.number().int().nonnegative().optional(),
  switch_margin: z.number().min(0).max(1).optional(),
});
export type DecisionAxisSpec = z.infer<typeof DecisionAxisSpecSchema>;

export const ActionDimensionSpecSchema = z.object({
  name: z.string().min(1),
  unit: z.string(),
  min: z.number(),
  max: z.number(),
});
export type ActionDimensionSpec = z.infer<typeof ActionDimensionSpecSchema>;

export const ActionSpaceSpecSchema = z.object({
  action_space_id: z.string().min(1),
  coordinate_frame: z.string().optional(),
  dt_ms: z.number().int().positive(),
  horizon: z.number().int().positive(),
  dimensions: z.array(ActionDimensionSpecSchema).min(1),
});
export type ActionSpaceSpec = z.infer<typeof ActionSpaceSpecSchema>;

export const MediaStreamSpecSchema = z.object({
  stream_id: z.string().min(1),
  media_kind: z.string().min(1),
  mime: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  max_rate_hz: z.number().int().positive().default(5),
});
export type MediaStreamSpec = z.infer<typeof MediaStreamSpecSchema>;

export const INTERFACE_CONTRACT_RE = /^[a-z0-9-]+@[0-9]+\.[0-9]+$/;
export const MAX_TOOL_BLOB_INPUT_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_TOOL_BLOB_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_HANDSHAKE_SCHEMA_BYTES = 64 * 1024;
export const SKILL_ENTRY_FILE = "SKILL.md";
export const MAX_SKILL_PATH_LEN = 256;
export const MAX_SKILL_FILES = 256;
export const MAX_SKILL_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_SKILLS_PER_EXTENSION = 256;

export const CapabilityEffectSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("read_only"),
    reads: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("deferrable"),
    reads: z.array(z.string()).optional(),
    writes: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("immediate"),
    reads: z.array(z.string()).optional(),
    writes: z.array(z.string()).optional(),
  }),
]);
export type CapabilityEffect = z.infer<typeof CapabilityEffectSchema>;

export const InvocationSurfaceSchema = z.enum(["direct", "cli_only"]);
export type InvocationSurface = z.infer<typeof InvocationSurfaceSchema>;

export const CapabilitySpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  params_schema: z.record(z.string(), z.unknown()),
  interrupt_policy: InterruptPolicySchema.default("cancel"),
  effect: CapabilityEffectSchema.optional(),
  surface: InvocationSurfaceSchema.optional(),
});
export type CapabilitySpec = z.infer<typeof CapabilitySpecSchema>;

export const InterfaceRequirementSchema = z.object({
  interface: z.string().regex(INTERFACE_CONTRACT_RE),
  operations: z.array(z.string().min(1)).min(1).max(64),
});
export type InterfaceRequirement = z.infer<typeof InterfaceRequirementSchema>;

export const ToolBlobInputSpecSchema = z.object({
  tool_name: z.string().min(1),
  arg_name: z.string().min(1),
  max_bytes: z.number().int().min(1).max(MAX_TOOL_BLOB_INPUT_BYTES).optional(),
  allowed_mimes: z.array(z.string().min(1)).optional(),
});
export type ToolBlobInputSpec = z.infer<typeof ToolBlobInputSpecSchema>;

export const BodyBlobAttachmentSchema = z.object({
  blob_id: z.string().min(1),
  mime: z.string().min(1),
  name: z.string().optional(),
  size_bytes: z.number().int().nonnegative(),
  data_base64: z.string(),
});
export type BodyBlobAttachment = z.infer<typeof BodyBlobAttachmentSchema>;

export const BodySkillFileSpecSchema = z.object({
  path: z.string().min(1).max(MAX_SKILL_PATH_LEN),
  content: z.string(),
  executable: z.boolean().default(false),
});
export type BodySkillFileSpec = z.input<typeof BodySkillFileSpecSchema>;
export type ParsedBodySkillFileSpec = z.infer<typeof BodySkillFileSpecSchema>;

export const BodySkillSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  content: z.string().default(""),
  files: z.array(BodySkillFileSpecSchema).max(MAX_SKILL_FILES).default([]),
  requires: z.array(InterfaceRequirementSchema).max(32).optional(),
});
export type BodySkillSpec = z.input<typeof BodySkillSpecSchema>;
export type ParsedBodySkillSpec = z.infer<typeof BodySkillSpecSchema>;

export const HysteresisHintSchema = z.object({
  switch_margin: z.number().min(0).max(1).optional(),
  min_commit_ms: z.number().int().nonnegative().optional(),
});
export type HysteresisHint = z.infer<typeof HysteresisHintSchema>;

export const BodyProjectionContextSchema = z.object({
  directive_revision: z.number().int().nonnegative(),
  intent: z.string().trim().min(1),
  rules: z.array(z.string()).default([]),
  params: z.record(z.string(), z.unknown()).default({}),
  created_at_ms: z.number().int(),
  expires_at_ms: z.number().int().optional(),
});
export type BodyProjectionContext = z.infer<typeof BodyProjectionContextSchema>;

export const BodyProjectionTopicSchema = z.object({
  summary: z.string().min(1),
  urgency: EscalationUrgencySchema.default("normal"),
  halt_cerebellum: z.boolean().default(false),
});
export type BodyProjectionTopic = z.input<typeof BodyProjectionTopicSchema>;
export type ParsedBodyProjectionTopic = z.infer<typeof BodyProjectionTopicSchema>;

export const BodyProjectionSchema = z.object({
  directive_revision: z.number().int().nonnegative(),
  decision_axes: z.array(DecisionAxisSpecSchema).default([]),
  topics: z.record(z.string(), BodyProjectionTopicSchema).default({}),
  suppress_confidence_escalation: z.boolean().default(false),
  request_directive_resume: z.boolean().optional(),
});
export type BodyProjection = z.input<typeof BodyProjectionSchema>;

export const BodyHandshakeSchema = z.object({
  protocol_version: z.string().default(BODY_PROTOCOL_VERSION),
  body_id: z.string().min(1),
  display_name: z.string().min(1),
  kind_label: z.string().optional(),
  description: z.string().optional(),
  domain_interface: z.string().regex(INTERFACE_CONTRACT_RE).optional(),
  requires: z.array(InterfaceRequirementSchema).max(32).optional(),
  supported_action_modes: z.array(ActionModeSchema).min(1),
  supports_projection_context: z.boolean().default(false),
  default_activity: z.string().trim().min(1).optional(),
  cerebellum_guidance: z
    .string()
    .refine((v) => v.trim().length > 0, "cerebellum_guidance must not be blank")
    .refine(
      (v) => Buffer.byteLength(v, "utf8") <= MAX_CEREBELLUM_GUIDANCE_BYTES,
      `cerebellum_guidance exceeds ${MAX_CEREBELLUM_GUIDANCE_BYTES} bytes`,
    )
    .optional(),
  observation_schema: z.record(z.string(), z.unknown()).optional(),
  action_space_spec: ActionSpaceSpecSchema.optional(),
  directive_params_schema: z.record(z.string(), z.unknown()).optional(),
  media_streams: z.array(MediaStreamSpecSchema).default([]),
  decision_axes: z.array(DecisionAxisSpecSchema).default([]),
  escalation_codes: z.array(z.string()).default([]),
  domain_tools: z.array(CapabilitySpecSchema).default([]),
  non_actuating_tools: z.array(z.string().min(1)).optional(),
  tool_blob_inputs: z.array(ToolBlobInputSpecSchema).default([]),
  skills: z.array(BodySkillSpecSchema).default([]),
  disconnect_policy: z.enum(["stop", "local_protection"]).default("stop"),
  require_safety_unlock: z.boolean().default(false),
  watchdog_ms: z.number().int().positive().optional(),
  hysteresis_hint: HysteresisHintSchema.optional(),
  max_rate_hz: z.number().int().positive().default(10),
});
export type BodyHandshake = z.input<typeof BodyHandshakeSchema>;
export type ParsedBodyHandshake = z.infer<typeof BodyHandshakeSchema>;

export const BodyHandshakeAckSchema = z.object({
  protocol_version: z.literal(BODY_PROTOCOL_VERSION),
  body_id: z.string(),
  negotiated_media_streams: z.array(z.string()).default([]),
  negotiated_max_rate_hz: z.number().int().positive().default(10),
  heartbeat_ms: z.number().int().positive().default(5000),
});
export type BodyHandshakeAck = z.infer<typeof BodyHandshakeAckSchema>;

export const MediaFrameRefSchema = z.object({
  frame_id: z.string().min(1),
  stream_id: z.string().min(1),
  mime: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  data_base64: z.string().optional(),
});
export type MediaFrameRef = z.infer<typeof MediaFrameRefSchema>;

export const BodyPerceptionFrameSchema = z.object({
  sequence: z.number().int().nonnegative(),
  control_revision: z.number().int().nonnegative(),
  timestamp_ms: z.number().int(),
  summary_text: z.string(),
  state: z.unknown().default({}),
  tensors: z.array(NamedTensorSchema).default([]),
  frames: z.array(MediaFrameRefSchema).default([]),
  cues: z.array(SensoryCueSchema).default([]),
  active_execution: ActiveExecutionSchema.optional(),
  options: z.array(DiscreteOptionSchema).default([]),
  projection: BodyProjectionSchema.optional(),
});
export type BodyPerceptionFrame = z.input<typeof BodyPerceptionFrameSchema>;
export type ParsedBodyPerceptionFrame = z.infer<typeof BodyPerceptionFrameSchema>;

export const BodyExecuteDiscretePayloadSchema = z.object({
  mode: z.literal("discrete"),
  option_id: z.string().min(1),
  axis_choices: z.record(z.string(), z.string()).default({}),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type BodyExecuteDiscretePayload = z.infer<typeof BodyExecuteDiscretePayloadSchema>;

export const BodyExecuteActionChunkPayloadSchema = z.object({
  mode: z.literal("action_chunk"),
  chunk_id: z.string().min(1),
  dt_ms: z.number().int().positive(),
  action_space_id: z.string().min(1),
  steps: z.array(z.array(z.number())),
});
export type BodyExecuteActionChunkPayload = z.infer<typeof BodyExecuteActionChunkPayloadSchema>;

export const BodyExecuteCommandSchema = z.object({
  control_revision: z.number().int().nonnegative(),
  source_perception_sequence: z.number().int().nonnegative(),
  directive_revision: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  valid_until_ms: z.number().int(),
  payload: z.discriminatedUnion("mode", [
    BodyExecuteDiscretePayloadSchema,
    BodyExecuteActionChunkPayloadSchema,
  ]),
});
export type BodyExecuteCommand = z.infer<typeof BodyExecuteCommandSchema>;

export const BodyExecuteAckSchema = z.object({
  sequence: z.number().int().nonnegative(),
  status: BodyExecuteStatusSchema,
  reason: z.string().optional(),
});
export type BodyExecuteAck = z.infer<typeof BodyExecuteAckSchema>;

export const BodyControlCommandSchema = z.object({
  mode: BodyControlModeSchema,
  directive_revision: z.number().int().nonnegative(),
  reason: z.string(),
});
export type BodyControlCommand = z.infer<typeof BodyControlCommandSchema>;

export const BodySenseRequestSchema = z.object({
  request_id: z.string().min(1),
  include_media: z.boolean().default(false),
  stream_ids: z.array(z.string()).default([]),
});
export type BodySenseRequest = z.infer<typeof BodySenseRequestSchema>;

export const BodyInvokeToolCommandSchema = z.object({
  control_revision: z.number().int().nonnegative(),
  call_id: z.string().min(1),
  tool_name: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  blobs: z.record(z.string(), BodyBlobAttachmentSchema).default({}),
  dialogue_watermark: z.number().int().nonnegative().optional(),
  timeout_ms: z.number().int().positive().default(60_000),
});
export type BodyInvokeToolCommand = z.infer<typeof BodyInvokeToolCommandSchema>;

export function readToolBlobBytes(
  command: Pick<BodyInvokeToolCommand, "blobs">,
  blobId: string,
): Buffer {
  const att = command.blobs?.[blobId];
  if (!att) {
    throw new Error(`Missing resolved blob attachment for '${blobId}'.`);
  }
  return Buffer.from(att.data_base64, "base64");
}

export function readToolBlobText(
  command: Pick<BodyInvokeToolCommand, "blobs">,
  blobId: string,
): string {
  return readToolBlobBytes(command, blobId).toString("utf8");
}

export function readToolBlobJson<T = unknown>(
  command: Pick<BodyInvokeToolCommand, "blobs">,
  blobId: string,
): T {
  const raw = readToolBlobText(command, blobId);
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(
      `Attachment '${blobId}' is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export const BodyToolCancelCommandSchema = z.object({
  call_id: z.string().min(1),
  reason: z.string(),
});
export type BodyToolCancelCommand = z.infer<typeof BodyToolCancelCommandSchema>;

export const BodyActivityPhaseSchema = z.enum(["thinking", "tool_running", "responding", "idle"]);
export type BodyActivityPhase = z.infer<typeof BodyActivityPhaseSchema>;

export const BodyActivityEventSchema = z.object({
  phase: BodyActivityPhaseSchema,
  turn_id: z.number().int().nonnegative().optional(),
  tool_name: z.string().min(1).optional(),
  tool_hint: z.string().max(80).optional(),
  started_at_ms: z.number().int().optional(),
  timestamp_ms: z.number().int(),
});
export type BodyActivityEvent = z.infer<typeof BodyActivityEventSchema>;

export const BodyToolPartSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("media"), frame: MediaFrameRefSchema }),
  z.object({ kind: z.literal("json"), value: z.unknown() }),
]);
export type BodyToolPart = z.infer<typeof BodyToolPartSchema>;

export const BodyToolResultSchema = z.object({
  call_id: z.string().min(1),
  parts: z.array(BodyToolPartSchema).default([]),
  is_error: z.boolean().default(false),
  dialogue_watermark: z.number().int().nonnegative().optional(),
});
export type BodyToolResult = z.input<typeof BodyToolResultSchema>;

export const DialogueChannelSchema = z.enum(["public", "whisper"]);
export type DialogueChannel = z.infer<typeof DialogueChannelSchema>;

export const UtteranceSchema = z.object({
  sequence: z.number().int().positive(),
  received_at_ms: z.number().int(),
  channel: DialogueChannelSchema.default("public"),
  peer: z.string().min(1).optional(),
  speaker: z.string().min(1),
  text: z.string().min(1),
  relevant: z.boolean().default(true),
  scene: z.record(z.unknown()),
});
export type Utterance = z.input<typeof UtteranceSchema>;
export const BodyEventSchema = z.discriminatedUnion("event_kind", [
  z.object({
    event_kind: z.literal("dialogue"),
    batch_id: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
    lines: z.array(UtteranceSchema).min(1).max(12),
    pending: z.boolean(),
  }),
  z.object({
    event_kind: z.literal("emergency"),
    code: z.string().min(1),
    summary: z.string(),
    frame_id: z.string().optional(),
    frame: MediaFrameRefSchema.optional(),
  }),
  z.object({
    event_kind: z.literal("alert"),
    code: z.string().min(1),
    urgency: EscalationUrgencySchema.default("normal"),
    halt_cerebellum: z.boolean().default(false),
    cooldown_secs: z.number().int().min(0).max(3600).optional(),
    summary: z.string(),
    frame_id: z.string().optional(),
    frame: MediaFrameRefSchema.optional(),
  }),
  z.object({
    event_kind: z.literal("human_takeover"),
    active: z.boolean(),
    holder: z.string().optional(),
  }),
  z.object({
    event_kind: z.literal("safety_lock_changed"),
    locked: z.boolean(),
    reason: z.string(),
  }),
  z.object({
    event_kind: z.literal("execution_stuck"),
    action_id: z.string().min(1),
    elapsed_ms: z.number().int().nonnegative(),
  }),
]);
export type BodyEvent = z.input<typeof BodyEventSchema>;

export function textPart(text: string): BodyToolPart {
  return { kind: "text", text };
}

export function jsonPart(value: unknown): BodyToolPart {
  return { kind: "json", value };
}

export function mediaPart(frame: MediaFrameRef): BodyToolPart {
  return { kind: "media", frame };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function toHandshakeWire(handshake: BodyHandshake): Record<string, unknown> {
  const parsed = BodyHandshakeSchema.parse(handshake);
  return { type: "body.handshake", ...stripUndefined(parsed) };
}

export function toPerceptionWire(frame: BodyPerceptionFrame): Record<string, unknown> {
  const parsed = BodyPerceptionFrameSchema.parse(frame);
  return { type: "body.perception", ...stripUndefined(parsed) };
}

export function toExecuteAckWire(ack: BodyExecuteAck): Record<string, unknown> {
  const parsed = BodyExecuteAckSchema.parse(ack);
  return { type: "body.execute_ack", ...stripUndefined(parsed) };
}

export function toToolResultWire(result: BodyToolResult): Record<string, unknown> {
  const parsed = BodyToolResultSchema.parse(result);
  return { type: "body.tool_result", ...stripUndefined(parsed) };
}

export function toEventWire(event: BodyEvent): Record<string, unknown> {
  const parsed = BodyEventSchema.parse(event);
  return { type: "body.event", ...stripUndefined(parsed) };
}

const BODY_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

/** Validates a normalized POSIX relative path inside a Body skill directory tree. */
export function isValidSkillFilePath(filePath: string): boolean {
  if (
    !filePath ||
    Buffer.byteLength(filePath, "utf8") > MAX_SKILL_PATH_LEN ||
    filePath.startsWith("/") ||
    filePath.endsWith("/") ||
    filePath.includes("\\")
  ) {
    return false;
  }
  for (const segment of filePath.split("/")) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(" ") ||
      segment.endsWith(".")
    ) {
      return false;
    }
    for (let i = 0; i < segment.length; i++) {
      const code = segment.charCodeAt(i);
      if (
        code < 0x20 ||
        code === 0x7f ||
        segment[i] === ":" ||
        segment[i] === "*" ||
        segment[i] === "?" ||
        segment[i] === '"' ||
        segment[i] === "<" ||
        segment[i] === ">" ||
        segment[i] === "|"
      ) {
        return false;
      }
    }
    const stem = segment.split(".")[0]?.toLowerCase() ?? "";
    if (WINDOWS_RESERVED_NAMES.has(stem)) {
      return false;
    }
  }
  return true;
}

/**
 * Statically validates a `BodyHandshake` against `oms-ext-embodied` server rules.
 * Returns an empty array when 100% compliant.
 */
export function validateHandshake(raw: BodyHandshake): string[] {
  const parsedRes = BodyHandshakeSchema.safeParse(raw);
  if (!parsedRes.success) {
    return parsedRes.error.issues.map((i) => `${i.path.join(".") || "handshake"}: ${i.message}`);
  }
  const hs = parsedRes.data;
  const errors: string[] = [];

  if (hs.protocol_version !== BODY_PROTOCOL_VERSION) {
    errors.push(
      `protocol_version must be '${BODY_PROTOCOL_VERSION}', got '${hs.protocol_version}'`,
    );
  }
  const bodyId = hs.body_id.trim();
  if (
    !BODY_ID_RE.test(bodyId) ||
    bodyId.toLowerCase() === "none" ||
    bodyId.startsWith(".") ||
    bodyId.endsWith(".") ||
    bodyId.includes("..")
  ) {
    errors.push(`invalid body_id '${hs.body_id}'`);
  }
  if (!hs.display_name.trim()) {
    errors.push("display_name must not be empty");
  }
  if (hs.max_rate_hz < 1) {
    errors.push(`max_rate_hz must be >= 1, got ${hs.max_rate_hz}`);
  }
  if (hs.supported_action_modes.includes("action_chunk")) {
    if (!hs.action_space_spec) {
      errors.push("action_space_spec is required when supporting action_chunk");
    } else {
      for (const dim of hs.action_space_spec.dimensions) {
        if (dim.min >= dim.max) {
          errors.push(
            `dimension '${dim.name}' has invalid bounds min=${dim.min} >= max=${dim.max}`,
          );
        }
      }
    }
  }

  if (
    hs.cerebellum_guidance !== undefined &&
    Buffer.byteLength(hs.cerebellum_guidance, "utf8") > MAX_CEREBELLUM_GUIDANCE_BYTES
  ) {
    errors.push(`cerebellum_guidance exceeds ${MAX_CEREBELLUM_GUIDANCE_BYTES} bytes`);
  }
  if (
    hs.directive_params_schema &&
    Buffer.byteLength(JSON.stringify(hs.directive_params_schema), "utf8") > MAX_HANDSHAKE_SCHEMA_BYTES
  ) {
    errors.push(`directive_params_schema exceeds ${MAX_HANDSHAKE_SCHEMA_BYTES} bytes`);
  }
  if (
    hs.observation_schema &&
    Buffer.byteLength(JSON.stringify(hs.observation_schema), "utf8") > MAX_HANDSHAKE_SCHEMA_BYTES
  ) {
    errors.push(`observation_schema exceeds ${MAX_HANDSHAKE_SCHEMA_BYTES} bytes`);
  }

  const seenGroupReqs = new Set<string>();
  let requiresWorkspaceExec = false;
  for (const req of hs.requires ?? []) {
    if (seenGroupReqs.has(req.interface)) {
      errors.push(`requires lists duplicate interface requirement '${req.interface}'`);
    }
    seenGroupReqs.add(req.interface);
    if (hs.domain_interface && req.interface.split("@")[0] === hs.domain_interface.split("@")[0]) {
      errors.push(`requires cannot self-depend on domain_interface '${hs.domain_interface}'`);
    }
    const seenOps = new Set<string>();
    for (const op of req.operations) {
      if (!TOOL_NAME_RE.test(op)) {
        errors.push(`requires '${req.interface}' has invalid operation '${op}'`);
      }
      if (seenOps.has(op)) {
        errors.push(`requires '${req.interface}' lists duplicate operation '${op}'`);
      }
      seenOps.add(op);
    }
    if (req.interface.startsWith("workspace@1.") && req.operations.includes("exec")) {
      requiresWorkspaceExec = true;
    }
  }

  const seenTools = new Set<string>();
  for (const tool of hs.domain_tools) {
    if (!TOOL_NAME_RE.test(tool.name)) {
      errors.push(`invalid domain_tool name '${tool.name}'`);
    }
    if (seenTools.has(tool.name)) {
      errors.push(`duplicate domain_tool name '${tool.name}'`);
    }
    seenTools.add(tool.name);
    if (tool.surface === "cli_only" && !requiresWorkspaceExec) {
      errors.push(
        `domain_tool '${tool.name}' with surface 'cli_only' requires body.handshake.requires to include 'workspace@1.0' with operation 'exec'`,
      );
    }
    if (tool.params_schema["additionalProperties"] !== false) {
      errors.push(
        `domain_tool '${tool.name}' params_schema must declare "additionalProperties": false`,
      );
    }
    if (Buffer.byteLength(JSON.stringify(tool.params_schema), "utf8") > MAX_HANDSHAKE_SCHEMA_BYTES) {
      errors.push(
        `domain_tool '${tool.name}' params_schema exceeds ${MAX_HANDSHAKE_SCHEMA_BYTES} bytes`,
      );
    }
  }

  const seenNonActuating = new Set<string>();
  for (const toolName of hs.non_actuating_tools ?? []) {
    if (!seenTools.has(toolName)) {
      errors.push(`non_actuating_tools references unknown domain_tool '${toolName}'`);
    }
    if (seenNonActuating.has(toolName)) {
      errors.push(`duplicate non_actuating_tools entry '${toolName}'`);
    }
    seenNonActuating.add(toolName);
  }

  const seenBlobInputs = new Set<string>();
  for (const spec of hs.tool_blob_inputs) {
    const tool = hs.domain_tools.find((t) => t.name === spec.tool_name);
    if (!tool) {
      errors.push(`tool_blob_inputs references unknown domain_tool '${spec.tool_name}'`);
      continue;
    }
    const key = `${spec.tool_name}.${spec.arg_name}`;
    if (seenBlobInputs.has(key)) {
      errors.push(`duplicate tool_blob_inputs binding for '${key}'`);
    }
    seenBlobInputs.add(key);
    const props = tool.params_schema["properties"] as Record<string, Record<string, unknown>> | undefined;
    const propType = props?.[spec.arg_name]?.["type"];
    const isStringType =
      propType === "string" ||
      (Array.isArray(propType) &&
        propType.includes("string") &&
        propType.every((t) => t === "string" || t === "null"));
    if (!isStringType) {
      errors.push(`tool_blob_inputs '${key}' must match a string property in params_schema`);
    }
  }

  if (hs.skills.length > MAX_REMOTE_SKILLS_PER_EXTENSION) {
    errors.push(
      `skills declares ${hs.skills.length} skills exceeding limit (${MAX_REMOTE_SKILLS_PER_EXTENSION})`,
    );
  }
  const seenSkills = new Set<string>();
  for (const skill of hs.skills) {
    if (!SKILL_NAME_RE.test(skill.name) || skill.name.length > 64) {
      errors.push(`invalid skill name '${skill.name}' (expected lowercase kebab-case [a-z0-9-])`);
    }
    if (seenSkills.has(skill.name)) {
      errors.push(`duplicate skill name '${skill.name}'`);
    }
    seenSkills.add(skill.name);
    if (skill.description.length > 1024) {
      errors.push(`skill '${skill.name}' description exceeds 1024 chars`);
    }
    const hasTopContent = skill.content.trim().length > 0;
    const seenPaths = new Set<string>();
    let totalFiles = hasTopContent ? 1 : 0;
    let totalBytes = hasTopContent ? Buffer.byteLength(skill.content, "utf8") : 0;
    let hasEntryInFiles = false;
    for (const file of skill.files ?? []) {
      if (!isValidSkillFilePath(file.path)) {
        errors.push(`invalid skill '${skill.name}' file path '${file.path}'`);
      }
      if (seenPaths.has(file.path)) {
        errors.push(`skill '${skill.name}' declares duplicate file path '${file.path}'`);
      }
      seenPaths.add(file.path);
      if (file.path === SKILL_ENTRY_FILE) {
        if (hasTopContent) {
          errors.push(
            `skill '${skill.name}' must not provide both top-level content and files['${SKILL_ENTRY_FILE}']`,
          );
        }
        if (!file.content.trim()) {
          errors.push(`skill '${skill.name}' entry file '${SKILL_ENTRY_FILE}' must not be empty`);
        }
        hasEntryInFiles = true;
      }
      totalFiles += 1;
      totalBytes += Buffer.byteLength(file.content, "utf8");
    }
    if (!hasTopContent && !hasEntryInFiles) {
      errors.push(
        `skill '${skill.name}' must provide non-empty content or files['${SKILL_ENTRY_FILE}']`,
      );
    }
    if (totalFiles > MAX_SKILL_FILES) {
      errors.push(`skill '${skill.name}' declares ${totalFiles} files exceeding limit (${MAX_SKILL_FILES})`);
    }
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      errors.push(
        `skill '${skill.name}' total size ${totalBytes} bytes exceeds limit (${MAX_SKILL_TOTAL_BYTES})`,
      );
    }
    const seenIfaces = new Set<string>();
    for (const req of skill.requires ?? []) {
      if (seenIfaces.has(req.interface)) {
        errors.push(`skill '${skill.name}' lists duplicate interface requirement '${req.interface}'`);
      }
      seenIfaces.add(req.interface);
      const seenOps = new Set<string>();
      for (const op of req.operations) {
        if (!TOOL_NAME_RE.test(op)) {
          errors.push(`skill '${skill.name}' requirement '${req.interface}' has invalid operation '${op}'`);
        }
        if (seenOps.has(op)) {
          errors.push(`skill '${skill.name}' requirement '${req.interface}' lists duplicate operation '${op}'`);
        }
        seenOps.add(op);
      }
    }
  }

  const seenAxes = new Set<string>();
  for (const axis of hs.decision_axes) {
    if (seenAxes.has(axis.name)) {
      errors.push(`duplicate decision_axis name '${axis.name}'`);
    }
    seenAxes.add(axis.name);
    if (Object.keys(axis.choices).length === 0) {
      errors.push(`decision_axis '${axis.name}' must declare at least one choice`);
    }
  }

  const seenStreams = new Set<string>();
  for (const stream of hs.media_streams) {
    if (seenStreams.has(stream.stream_id)) {
      errors.push(`duplicate media stream_id '${stream.stream_id}'`);
    }
    seenStreams.add(stream.stream_id);
  }

  return errors;
}
