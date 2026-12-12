"""Public facade for `om-body-sdk`."""

from typing import TYPE_CHECKING, Any

from om_body_sdk.body_runtime import (
    BinaryMediaAttachment,
    BodyAdapter,
    BodySessionHandle,
    ReverseWsClient,
    StdioRunner,
    resolve_bearer_token,
    unix_now_ms,
)
from om_body_sdk.conformance import validate_handshake, verify_ombf_self_test
from om_body_sdk.contract import (
    BODY_PROTOCOL_VERSION,
    MAX_MEDIA_FRAME_BYTES,
    ActionChunkStepRequest,
    ActionChunkStepResponse,
    ActionDimensionSpec,
    ActionMode,
    ActionSpaceSpec,
    ActiveExecution,
    BodyControlCommand,
    BodyControlMode,
    BodyEvent,
    BodyExecuteAck,
    BodyExecuteActionChunkPayload,
    BodyExecuteCommand,
    BodyExecuteDiscretePayload,
    BodyExecuteStatus,
    BodyHandshake,
    BodyHandshakeAck,
    BodyInvokeToolCommand,
    BodyPerceptionFrame,
    BodyProjection,
    BodySenseRequest,
    BodySkillSpec,
    BodyToolCancelCommand,
    BodyToolPart,
    BodyToolResult,
    CapabilitySpec,
    CerebellumChunkSpec,
    CerebellumConfidence,
    CerebellumDirectiveInput,
    CerebellumEscalation,
    CerebellumMediaFrame,
    CerebellumPerceptionPayload,
    CerebellumResetRequest,
    DecisionAxisSpec,
    DiscreteOption,
    EscalationUrgency,
    HysteresisHint,
    InterruptPolicy,
    MediaFrameRef,
    MediaStreamSpec,
    NamedTensor,
    ProjectionContext,
    SensoryCue,
)
from om_body_sdk.ombf import (
    OMBF_MAGIC,
    OMBF_VERSION,
    DecodedMediaFrame,
    MediaFrameHeader,
    MediaKindByte,
    decode_ombf_frame,
    encode_ombf_frame,
)

if TYPE_CHECKING:
    from om_body_sdk.cerebellum_server import ActionChunkPolicy, create_action_chunk_app
    from om_body_sdk.video import DualBrainHudState, DualBrainVideoRecorder


def __getattr__(name: str) -> Any:
    if name in ("ActionChunkPolicy", "create_action_chunk_app"):
        from om_body_sdk import cerebellum_server

        return getattr(cerebellum_server, name)
    if name in ("DualBrainHudState", "DualBrainVideoRecorder"):
        from om_body_sdk import video

        return getattr(video, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "BODY_PROTOCOL_VERSION",
    "MAX_MEDIA_FRAME_BYTES",
    "OMBF_MAGIC",
    "OMBF_VERSION",
    "ActionChunkPolicy",
    "ActionChunkStepRequest",
    "ActionChunkStepResponse",
    "ActionDimensionSpec",
    "ActionMode",
    "ActionSpaceSpec",
    "ActiveExecution",
    "BinaryMediaAttachment",
    "BodyAdapter",
    "BodyEvent",
    "BodyExecuteAck",
    "BodyExecuteActionChunkPayload",
    "BodyExecuteCommand",
    "BodyExecuteDiscretePayload",
    "BodyExecuteStatus",
    "BodyHandshake",
    "BodyHandshakeAck",
    "BodyInvokeToolCommand",
    "BodyPerceptionFrame",
    "BodyProjection",
    "ProjectionContext",
    "BodySenseRequest",
    "BodySessionHandle",
    "BodySkillSpec",
    "BodyControlCommand",
    "BodyControlMode",
    "BodyToolCancelCommand",
    "BodyToolPart",
    "BodyToolResult",
    "CapabilitySpec",
    "CerebellumChunkSpec",
    "CerebellumConfidence",
    "CerebellumDirectiveInput",
    "CerebellumEscalation",
    "CerebellumMediaFrame",
    "CerebellumPerceptionPayload",
    "CerebellumResetRequest",
    "DecisionAxisSpec",
    "DecodedMediaFrame",
    "DiscreteOption",
    "DualBrainHudState",
    "DualBrainVideoRecorder",
    "EscalationUrgency",
    "HysteresisHint",
    "InterruptPolicy",
    "MediaFrameHeader",
    "MediaFrameRef",
    "MediaKindByte",
    "MediaStreamSpec",
    "NamedTensor",
    "ReverseWsClient",
    "SensoryCue",
    "StdioRunner",
    "create_action_chunk_app",
    "decode_ombf_frame",
    "encode_ombf_frame",
    "resolve_bearer_token",
    "unix_now_ms",
    "validate_handshake",
    "verify_ombf_self_test",
]
