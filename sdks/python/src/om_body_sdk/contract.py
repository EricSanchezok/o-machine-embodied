"""1:1 wire contract models for O-Machine `om-body/0-beta` and remote Cerebellum APIs.

Mirrors `o-machine/extensions/embodied/src/contract/mod.rs` and
`o-machine/extensions/embodied/src/cerebellum/driver/action_chunk.rs`.
"""

from __future__ import annotations

import base64
import json
from enum import Enum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, TypeAdapter

BODY_PROTOCOL_VERSION = "om-body/0-beta"
MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024
MAX_CEREBELLUM_GUIDANCE_BYTES = 16 * 1024
MAX_TOOL_BLOB_INPUT_BYTES = 8 * 1024 * 1024
MAX_TOTAL_TOOL_BLOB_INPUT_BYTES = 16 * 1024 * 1024
MAX_HANDSHAKE_SCHEMA_BYTES = 64 * 1024
SKILL_ENTRY_FILE = "SKILL.md"
MAX_SKILL_PATH_LEN = 256
MAX_SKILL_FILES = 256
MAX_SKILL_TOTAL_BYTES = 64 * 1024 * 1024
MAX_REMOTE_SKILLS_PER_EXTENSION = 256
INTERFACE_CONTRACT_PATTERN = r"^[a-z0-9-]+@[0-9]+\.[0-9]+$"


class ActionMode(str, Enum):
    DISCRETE_CHOICE = "discrete_choice"
    STRUCTURED_COMMAND = "structured_command"
    ACTION_CHUNK = "action_chunk"


class InterruptPolicy(str, Enum):
    CANCEL = "cancel"
    ATOMIC = "atomic"


class BodyExecuteStatus(str, Enum):
    ACCEPTED = "accepted"
    DEFERRED = "deferred"
    STALE_DROPPED = "stale_dropped"
    SAFETY_REJECTED = "safety_rejected"


class BodyControlMode(str, Enum):
    SOFT_PAUSE = "soft_pause"
    EMERGENCY_HOLD = "emergency_hold"
    MANUAL = "manual"
    SAFETY_LOCK = "safety_lock"
    RELEASE = "release"


class EscalationUrgency(str, Enum):
    NORMAL = "normal"
    HIGH = "high"
    URGENT = "urgent"


class NamedTensor(BaseModel):
    name: str
    shape: list[int]
    values: list[float]


class SensoryCue(BaseModel):
    source: str
    text: str
    age_ms: int = 0


class ActiveExecution(BaseModel):
    action_id: str
    elapsed_ms: int = 0
    progress: float | None = None
    interruptible: bool = True
    stalled: bool = False


class DiscreteOption(BaseModel):
    id: str
    label: str
    tags: list[str] = Field(default_factory=list)
    target_ref: str | None = None
    interruptible: bool = True
    preempt_hysteresis: bool = False
    estimated_duration_ms: int | None = None


class DecisionAxisSpec(BaseModel):
    name: str
    instructions: str
    choices: dict[str, str]
    min_hold_ms: int | None = Field(default=None, ge=0)
    switch_margin: float | None = Field(default=None, ge=0.0, le=1.0)


class ActionDimensionSpec(BaseModel):
    name: str
    unit: str
    min: float
    max: float


class ActionSpaceSpec(BaseModel):
    action_space_id: str
    coordinate_frame: str | None = None
    dt_ms: int
    horizon: int
    dimensions: list[ActionDimensionSpec]


class MediaStreamSpec(BaseModel):
    stream_id: str
    media_kind: str
    mime: str
    width: int | None = None
    height: int | None = None
    max_rate_hz: int = 5


class ReadOnlyEffect(BaseModel):
    type: Literal["read_only"] = "read_only"
    reads: list[str] = Field(default_factory=list)


class DeferrableEffect(BaseModel):
    type: Literal["deferrable"] = "deferrable"
    reads: list[str] = Field(default_factory=list)
    writes: list[str] = Field(default_factory=list)


class ImmediateEffect(BaseModel):
    type: Literal["immediate"] = "immediate"
    reads: list[str] = Field(default_factory=list)
    writes: list[str] = Field(default_factory=list)


CapabilityEffect = Annotated[
    ReadOnlyEffect | DeferrableEffect | ImmediateEffect,
    Field(discriminator="type"),
]


InvocationSurface = Literal["direct", "cli_only"]


class CapabilitySpec(BaseModel):
    name: str
    description: str
    params_schema: dict[str, Any]
    interrupt_policy: InterruptPolicy = InterruptPolicy.CANCEL
    effect: CapabilityEffect | None = None
    surface: InvocationSurface | None = None


class InterfaceRequirement(BaseModel):
    interface: str = Field(pattern=INTERFACE_CONTRACT_PATTERN)
    operations: list[str] = Field(min_length=1, max_length=64)


class ToolBlobInputSpec(BaseModel):
    tool_name: str = Field(min_length=1)
    arg_name: str = Field(min_length=1)
    max_bytes: int | None = Field(default=None, ge=1, le=MAX_TOOL_BLOB_INPUT_BYTES)
    allowed_mimes: list[str] = Field(default_factory=list)


class BodyBlobAttachment(BaseModel):
    blob_id: str = Field(min_length=1)
    mime: str = Field(min_length=1)
    name: str | None = None
    size_bytes: int = Field(ge=0)
    data_base64: str


class BodySkillFileSpec(BaseModel):
    path: str = Field(min_length=1, max_length=MAX_SKILL_PATH_LEN)
    content: str
    executable: bool = False


class BodySkillSpec(BaseModel):
    name: str
    description: str
    content: str = ""
    files: list[BodySkillFileSpec] = Field(default_factory=list, max_length=MAX_SKILL_FILES)
    requires: list[InterfaceRequirement] = Field(default_factory=list, max_length=32)


class HysteresisHint(BaseModel):
    switch_margin: float | None = None
    min_commit_ms: int | None = None


class BodyProjectionContext(BaseModel):
    directive_revision: int = Field(ge=0)
    intent: str = Field(min_length=1)
    rules: list[str] = Field(default_factory=list)
    params: dict[str, Any] = Field(default_factory=dict)
    created_at_ms: int
    expires_at_ms: int | None = None


class BodyProjectionTopic(BaseModel):
    summary: str = Field(min_length=1)
    urgency: EscalationUrgency = EscalationUrgency.NORMAL
    halt_cerebellum: bool = False


class BodyProjection(BaseModel):
    directive_revision: int = Field(ge=0)
    decision_axes: list[DecisionAxisSpec] = Field(default_factory=list)
    topics: dict[str, BodyProjectionTopic] = Field(default_factory=dict)
    suppress_confidence_escalation: bool = False
    request_directive_resume: bool | None = Field(default=None, strict=True)


class BodyHandshake(BaseModel):
    protocol_version: str = BODY_PROTOCOL_VERSION
    body_id: str
    display_name: str
    kind_label: str | None = None
    description: str | None = None
    domain_interface: str | None = Field(default=None, pattern=INTERFACE_CONTRACT_PATTERN)
    requires: list[InterfaceRequirement] = Field(default_factory=list, max_length=32)
    supported_action_modes: list[ActionMode]
    supports_projection_context: bool = False
    default_activity: str | None = None
    cerebellum_guidance: str | None = None
    observation_schema: dict[str, Any] | None = None
    action_space_spec: ActionSpaceSpec | None = None
    directive_params_schema: dict[str, Any] | None = None
    media_streams: list[MediaStreamSpec] = Field(default_factory=list)
    decision_axes: list[DecisionAxisSpec] = Field(default_factory=list)
    escalation_codes: list[str] = Field(default_factory=list)
    domain_tools: list[CapabilitySpec] = Field(default_factory=list)
    non_actuating_tools: list[str] = Field(default_factory=list)
    tool_blob_inputs: list[ToolBlobInputSpec] = Field(default_factory=list)
    skills: list[BodySkillSpec] = Field(default_factory=list)
    disconnect_policy: Literal["stop", "local_protection"] = "stop"
    require_safety_unlock: bool = False
    watchdog_ms: int | None = None
    hysteresis_hint: HysteresisHint | None = None
    max_rate_hz: int = 10

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.handshake", **data}


class BodyHandshakeAck(BaseModel):
    protocol_version: Literal["om-body/0-beta"]
    body_id: str
    negotiated_media_streams: list[str] = Field(default_factory=list)
    negotiated_max_rate_hz: int = 10
    heartbeat_ms: int = 5000


class MediaFrameRef(BaseModel):
    frame_id: str
    stream_id: str
    mime: str
    width: int | None = None
    height: int | None = None
    data_base64: str | None = None


class BodyPerceptionFrame(BaseModel):
    sequence: int
    control_revision: int = Field(ge=0)
    timestamp_ms: int
    summary_text: str
    state: Any = Field(default_factory=dict)
    tensors: list[NamedTensor] = Field(default_factory=list)
    frames: list[MediaFrameRef] = Field(default_factory=list)
    cues: list[SensoryCue] = Field(default_factory=list)
    active_execution: ActiveExecution | None = None
    options: list[DiscreteOption] = Field(default_factory=list)
    projection: BodyProjection | None = None

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.perception", **data}


class BodyExecuteDiscretePayload(BaseModel):
    mode: Literal["discrete"] = "discrete"
    option_id: str
    axis_choices: dict[str, str] = Field(default_factory=dict)
    params: dict[str, Any] = Field(default_factory=dict)


class BodyExecuteActionChunkPayload(BaseModel):
    mode: Literal["action_chunk"] = "action_chunk"
    chunk_id: str
    dt_ms: int
    action_space_id: str
    steps: list[list[float]]


class BodyExecuteCommand(BaseModel):
    control_revision: int = Field(ge=0)
    source_perception_sequence: int = Field(ge=0)
    directive_revision: int
    sequence: int
    valid_until_ms: int
    payload: BodyExecuteDiscretePayload | BodyExecuteActionChunkPayload = Field(
        discriminator="mode"
    )


class BodyExecuteAck(BaseModel):
    sequence: int
    status: BodyExecuteStatus
    reason: str | None = None

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.execute_ack", **data}


class BodyControlCommand(BaseModel):
    mode: BodyControlMode
    directive_revision: int
    reason: str


class BodySenseRequest(BaseModel):
    request_id: str
    include_media: bool = False
    stream_ids: list[str] = Field(default_factory=list)


class BodyInvokeToolCommand(BaseModel):
    control_revision: int = Field(ge=0)
    call_id: str
    tool_name: str
    args: dict[str, Any] = Field(default_factory=dict)
    blobs: dict[str, BodyBlobAttachment] = Field(default_factory=dict)
    dialogue_watermark: int | None = Field(default=None, ge=0)
    timeout_ms: int = 60_000


def read_tool_blob_bytes(cmd: BodyInvokeToolCommand, blob_id: str) -> bytes:
    att = cmd.blobs.get(blob_id)
    if att is None:
        raise ValueError(f"Missing resolved blob attachment for '{blob_id}'.")
    return base64.b64decode(att.data_base64)


def read_tool_blob_text(cmd: BodyInvokeToolCommand, blob_id: str) -> str:
    return read_tool_blob_bytes(cmd, blob_id).decode("utf-8")


def read_tool_blob_json(cmd: BodyInvokeToolCommand, blob_id: str) -> Any:
    try:
        return json.loads(read_tool_blob_text(cmd, blob_id))
    except json.JSONDecodeError as err:
        raise ValueError(f"Attachment '{blob_id}' is not valid JSON: {err}") from err


class BodyToolCancelCommand(BaseModel):
    call_id: str
    reason: str


class BodyActivityPhase(str, Enum):
    THINKING = "thinking"
    TOOL_RUNNING = "tool_running"
    RESPONDING = "responding"
    IDLE = "idle"


class BodyActivityEvent(BaseModel):
    phase: BodyActivityPhase
    turn_id: int | None = Field(default=None, ge=0)
    tool_name: str | None = Field(default=None, min_length=1)
    tool_hint: str | None = Field(default=None, max_length=80)
    started_at_ms: int | None = None
    timestamp_ms: int


class BodyToolPart(BaseModel):
    kind: Literal["text", "media", "json"]
    text: str | None = None
    frame: MediaFrameRef | None = None
    value: Any = None

    @classmethod
    def text_part(cls, text: str) -> BodyToolPart:
        return cls(kind="text", text=text)

    @classmethod
    def json_part(cls, value: Any) -> BodyToolPart:
        return cls(kind="json", value=value)

    @classmethod
    def media_part(cls, frame: MediaFrameRef) -> BodyToolPart:
        return cls(kind="media", frame=frame)


class BodyToolResult(BaseModel):
    call_id: str
    parts: list[BodyToolPart] = Field(default_factory=list)
    is_error: bool = False
    dialogue_watermark: int | None = Field(default=None, ge=0)

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.tool_result", **data}


class DialogueChannel(str, Enum):
    PUBLIC = "public"
    WHISPER = "whisper"


class Utterance(BaseModel):
    sequence: int = Field(ge=1)
    received_at_ms: int
    channel: DialogueChannel = DialogueChannel.PUBLIC
    peer: str | None = Field(default=None, min_length=1)
    speaker: str = Field(min_length=1)
    text: str = Field(min_length=1)
    relevant: bool = True
    scene: dict[str, object]


class _BodyEventBase(BaseModel):
    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.event", **data}


class BodyDialogueEvent(_BodyEventBase):
    event_kind: Literal["dialogue"] = "dialogue"
    batch_id: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    lines: list[Utterance] = Field(min_length=1, max_length=12)
    pending: bool


class BodyEmergencyEvent(_BodyEventBase):
    event_kind: Literal["emergency"] = "emergency"
    code: str = Field(min_length=1)
    summary: str
    frame_id: str | None = None
    frame: MediaFrameRef | None = None


class BodyAlertEvent(_BodyEventBase):
    event_kind: Literal["alert"] = "alert"
    code: str = Field(min_length=1)
    urgency: EscalationUrgency = EscalationUrgency.NORMAL
    halt_cerebellum: bool = False
    cooldown_secs: int | None = Field(default=None, ge=0, le=3600)
    summary: str
    frame_id: str | None = None
    frame: MediaFrameRef | None = None


class BodyHumanTakeoverEvent(_BodyEventBase):
    event_kind: Literal["human_takeover"] = "human_takeover"
    active: bool
    holder: str | None = None


class BodySafetyLockChangedEvent(_BodyEventBase):
    event_kind: Literal["safety_lock_changed"] = "safety_lock_changed"
    locked: bool
    reason: str


class BodyExecutionStuckEvent(_BodyEventBase):
    event_kind: Literal["execution_stuck"] = "execution_stuck"
    action_id: str = Field(min_length=1)
    elapsed_ms: int = Field(ge=0)


BodyEvent = Annotated[
    BodyDialogueEvent
    | BodyEmergencyEvent
    | BodyAlertEvent
    | BodyHumanTakeoverEvent
    | BodySafetyLockChangedEvent
    | BodyExecutionStuckEvent,
    Field(discriminator="event_kind"),
]
BodyEventAdapter: TypeAdapter[BodyEvent] = TypeAdapter(BodyEvent)


# ---------------------------------------------------------------------------
# Remote Cerebellum `action_chunk` HTTP wire models
# ---------------------------------------------------------------------------


class CerebellumDirectiveInput(BaseModel):
    intent: str
    rules: list[str] = Field(default_factory=list)
    params: dict[str, Any] = Field(default_factory=dict)


class CerebellumMediaFrame(BaseModel):
    stream_id: str
    mime: str
    width: int | None = None
    height: int | None = None
    data_base64: str


class CerebellumPerceptionPayload(BaseModel):
    sequence: int
    timestamp_ms: int
    summary_text: str = ""
    state: Any = None
    tensors: list[NamedTensor] = Field(default_factory=list)
    frames: list[CerebellumMediaFrame] = Field(default_factory=list)
    cues: list[SensoryCue] = Field(default_factory=list)


class CerebellumChunkSpec(BaseModel):
    action_space_id: str
    dt_ms: int
    horizon: int
    rtc_frozen_prefix: list[list[float]] = Field(default_factory=list)


class ActionChunkStepRequest(BaseModel):
    request_id: str
    session_id: str | None = None
    body_id: str
    directive_revision: int
    step_sequence: int
    model: str | None = None
    directive: CerebellumDirectiveInput
    perception: CerebellumPerceptionPayload
    chunk_spec: CerebellumChunkSpec


class CerebellumConfidence(BaseModel):
    top1_probability: float | None = None
    normalized_entropy: float | None = None
    candidate_mass: float | None = None
    distribution: dict[str, float] = Field(default_factory=dict)


class CerebellumEscalation(BaseModel):
    code: str | None = None
    urgency: EscalationUrgency = EscalationUrgency.NORMAL
    halt_cerebellum: bool = False
    confidence: float | None = None
    reason: str | None = None


class ActionChunkStepResponse(BaseModel):
    chunk_id: str
    dt_ms: int
    action_space_id: str
    steps: list[list[float]]
    stop_probability: float | None = None
    confidence: CerebellumConfidence | None = None
    escalation: CerebellumEscalation | None = None


class CerebellumResetRequest(BaseModel):
    session_id: str
