"""1:1 wire contract models for O-Machine `om-body/0-beta` and remote Cerebellum APIs.

Mirrors `o-machine/extensions/embodied/src/contract/mod.rs` and
`o-machine/extensions/embodied/src/cerebellum/driver/action_chunk.rs`.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, Field

BODY_PROTOCOL_VERSION = "om-body/0-beta"
MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024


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


class CapabilitySpec(BaseModel):
    effect: dict[str, Any] | None = None
    name: str
    description: str
    params_schema: dict[str, Any]
    locks: list[str] = Field(default_factory=list)
    interrupt_policy: InterruptPolicy = InterruptPolicy.CANCEL


class SkillRequirement(BaseModel):
    interface: str = Field(pattern=r"^[a-z0-9-]+@[0-9]+[.][0-9]+$")
    operations: list[str] = Field(min_length=1, max_length=64)


class BodySkillSpec(BaseModel):
    requires: list[SkillRequirement] = Field(default_factory=list, max_length=32)
    name: str
    description: str
    content: str


class HysteresisHint(BaseModel):
    switch_margin: float | None = None
    min_commit_ms: int | None = None


class ProjectionContext(BaseModel):
    directive_revision: int = Field(ge=0)
    intent: str = Field(min_length=1)
    rules: list[str] = Field(default_factory=list)
    params: dict[str, Any] = Field(default_factory=dict)
    expires_at_ms: int | None = None


class BodyProjection(BaseModel):
    directive_revision: int = Field(ge=0)
    decision_axes: list[DecisionAxisSpec] = Field(default_factory=list)
    topics: dict[str, str] = Field(default_factory=dict)


class BodyHandshake(BaseModel):
    default_activity: str | None = None
    protocol_version: str = BODY_PROTOCOL_VERSION
    body_id: str
    display_name: str
    kind_label: str | None = None
    description: str | None = None
    supported_action_modes: list[ActionMode]
    observation_schema: dict[str, Any] | None = None
    action_space_spec: ActionSpaceSpec | None = None
    directive_params_schema: dict[str, Any] | None = None
    media_streams: list[MediaStreamSpec] = Field(default_factory=list)
    decision_axes: list[DecisionAxisSpec] = Field(default_factory=list)
    escalation_codes: list[str] = Field(default_factory=list)
    domain_tools: list[CapabilitySpec] = Field(default_factory=list)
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
    projection: BodyProjection | None = None
    control_revision: int = Field(ge=0)
    sequence: int
    timestamp_ms: int
    summary_text: str
    state: dict[str, Any] = Field(default_factory=dict)
    tensors: list[NamedTensor] = Field(default_factory=list)
    frames: list[MediaFrameRef] = Field(default_factory=list)
    cues: list[SensoryCue] = Field(default_factory=list)
    active_execution: ActiveExecution | None = None
    options: list[DiscreteOption] = Field(default_factory=list)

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
    timeout_ms: int = 60_000


class BodyToolCancelCommand(BaseModel):
    call_id: str
    reason: str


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

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.tool_result", **data}


class Utterance(BaseModel):
    sequence: int
    received_at_ms: int
    speaker: str
    text: str
    scene: dict[str, object]


class BodyEvent(BaseModel):
    batch_id: str | None = None
    lines: list[Utterance] | None = None
    pending: bool | None = None
    event_kind: Literal[
        "dialogue",
        "emergency",
        "alert",
        "execution_stuck",
        "human_takeover",
        "safety_lock_changed",
    ]
    code: str | None = None
    urgency: Literal["low", "normal", "high", "urgent"] | None = None
    halt_cerebellum: bool | None = None
    summary: str | None = None
    frame_id: str | None = None
    action_id: str | None = None
    elapsed_ms: int | None = None
    active: bool | None = None
    holder: str | None = None
    locked: bool | None = None
    reason: str | None = None

    def to_wire_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode="json", exclude_none=True)
        return {"type": "body.event", **data}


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
