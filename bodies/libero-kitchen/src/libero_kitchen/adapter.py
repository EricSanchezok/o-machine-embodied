"""`BodyAdapter` protocol bridge for `bodies/libero-kitchen`."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from pathlib import Path

from om_body_sdk import (
    ActionDimensionSpec,
    ActionMode,
    ActionSpaceSpec,
    ActiveExecution,
    BinaryMediaAttachment,
    BodyAdapter,
    BodyControlCommand,
    BodyEvent,
    BodyExecuteAck,
    BodyExecuteActionChunkPayload,
    BodyExecuteCommand,
    BodyExecuteStatus,
    BodyHandshake,
    BodyHandshakeAck,
    BodyInvokeToolCommand,
    BodyPerceptionFrame,
    BodySenseRequest,
    BodySessionHandle,
    BodySkillSpec,
    BodyToolResult,
    MediaStreamSpec,
    NamedTensor,
    unix_now_ms,
)

from libero_kitchen.tools import domain_tool_specs, handle_domain_tool
from libero_kitchen.world import LiberoKitchenWorld

logger = logging.getLogger(__name__)
_SKILL_PATH = Path(__file__).resolve().parents[2] / "SKILL.md"


def build_handshake(
    body_id: str = "libero_kitchen",
    *,
    require_safety_unlock: bool = False,
    chunk_horizon: int = 10,
) -> BodyHandshake:
    """Builds the canonical `body.handshake` payload (also invoked by `om-body-check`)."""
    skill_text = (
        _SKILL_PATH.read_text(encoding="utf-8")
        if _SKILL_PATH.exists()
        else "LIBERO household kitchen robot operating manual."
    )
    dims = [
        ActionDimensionSpec(name="dx", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="dy", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="dz", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="droll", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="dpitch", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="dyaw", unit="normalized", min=-1.0, max=1.0),
        ActionDimensionSpec(name="gripper", unit="normalized", min=-1.0, max=1.0),
    ]
    return BodyHandshake(
        body_id=body_id,
        display_name="LIBERO 3D Household Kitchen Robot",
        kind_label="manipulator_sim",
        description=(
            "7-DoF Franka Panda robot arm in a 3D MuJoCo LIBERO household kitchen/study "
            "environment with dual RGB cameras (agentview + eye_in_hand) and MP4 HUD recording."
        ),
        supported_action_modes=[ActionMode.ACTION_CHUNK],
        action_space_spec=ActionSpaceSpec(
            action_space_id="libero_7dof_ee",
            coordinate_frame="base_link",
            dt_ms=50,
            horizon=chunk_horizon,
            dimensions=dims,
        ),
        media_streams=[
            MediaStreamSpec(
                stream_id="agentview",
                media_kind="image",
                mime="image/jpeg",
                width=256,
                height=256,
                max_rate_hz=10,
            ),
            MediaStreamSpec(
                stream_id="eye_in_hand",
                media_kind="image",
                mime="image/jpeg",
                width=256,
                height=256,
                max_rate_hz=10,
            ),
        ],
        escalation_codes=["subtask_succeeded", "execution_stuck", "safety_limit"],
        domain_tools=domain_tool_specs(),
        skills=[
            BodySkillSpec(
                name="libero-kitchen-ops",
                description="Operating manual for the 3D LIBERO household kitchen robot.",
                content=skill_text,
            )
        ],
        require_safety_unlock=require_safety_unlock,
        max_rate_hz=10,
    )


class LiberoKitchenAdapter(BodyAdapter):
    """Bridges `om-body/0-beta` with `LiberoKitchenWorld` using chunk-synced closed-loop ticks."""

    def __init__(
        self,
        world: LiberoKitchenWorld,
        *,
        body_id: str = "libero_kitchen",
        require_safety_unlock: bool = False,
        chunk_horizon: int = 10,
    ) -> None:
        self.world = world
        super().__init__()
        self.body_id = body_id
        self.require_safety_unlock = require_safety_unlock
        self.chunk_horizon = chunk_horizon
        self._seq = 0
        self._world_lock = asyncio.Lock()
        self._session: BodySessionHandle | None = None
        self._last_perception_sent_at: float = 0.0
        self._active_chunk_id: str | None = None
        self._notified_success = False
        self._notified_stuck = False

    def build_handshake(self) -> BodyHandshake:
        return build_handshake(
            self.body_id,
            require_safety_unlock=self.require_safety_unlock,
            chunk_horizon=self.chunk_horizon,
        )

    async def on_connected(
        self,
        ack: BodyHandshakeAck,
        session: BodySessionHandle,
    ) -> None:
        _ = ack
        self._session = session
        await self._emit_fresh_perception()

    async def on_disconnected(self, reason: str) -> None:
        self._session = None
        async with self._world_lock:
            self.world.stop("soft_pause", f"disconnected: {reason}")

    def _capture_perception_locked(
        self,
        *,
        include_media: bool = True,
    ) -> tuple[BodyPerceptionFrame, list[BinaryMediaAttachment]]:
        self._seq += 1
        now_ms = unix_now_ms()
        status = self.world.status_dict()
        proprio = self.world.proprioception_8dof()

        attachments: list[BinaryMediaAttachment] = []
        if include_media:
            primary_jpg, wrist_jpg = self.world.render_jpeg_frames()
            attachments.append(
                BinaryMediaAttachment(
                    frame_id=f"ag_{self._seq}",
                    stream_id="agentview",
                    sequence=self._seq,
                    timestamp_ms=now_ms,
                    mime="image/jpeg",
                    payload=primary_jpg,
                    width=self.world.camera_size,
                    height=self.world.camera_size,
                )
            )
            attachments.append(
                BinaryMediaAttachment(
                    frame_id=f"wr_{self._seq}",
                    stream_id="eye_in_hand",
                    sequence=self._seq,
                    timestamp_ms=now_ms,
                    mime="image/jpeg",
                    payload=wrist_jpg,
                    width=self.world.camera_size,
                    height=self.world.camera_size,
                )
            )

        summary = (
            f"LIBERO {status['suite']}[{status['task_id']}] "
            f"step={status['sim_step']}/{status['max_episode_steps']} "
            f"succeeded={status['succeeded']} eef={status['eef_pos']} "
            f"instruction={status['canonical_instruction']}"
        )
        frame = BodyPerceptionFrame(
            control_revision=self.control_revision,
            sequence=self._seq,
            timestamp_ms=now_ms,
            summary_text=summary,
            state=status,
            tensors=[NamedTensor(name="observation.state", shape=[8], values=proprio)],
            active_execution=(
                ActiveExecution(action_id=self._active_chunk_id, interruptible=True)
                if self._active_chunk_id
                else None
            ),
        )
        return frame, attachments

    async def _emit_fresh_perception(self) -> None:
        session = self._session
        if session is None:
            return
        async with self._world_lock:
            frame, attachments = self._capture_perception_locked(include_media=True)
        self._last_perception_sent_at = time.monotonic()
        await session.emit_perception(frame, attachments)

    async def on_execute(self, cmd: BodyExecuteCommand) -> BodyExecuteAck:
        if not isinstance(cmd.payload, BodyExecuteActionChunkPayload):
            return BodyExecuteAck(
                sequence=cmd.sequence,
                status=BodyExecuteStatus.SAFETY_REJECTED,
                reason="libero_kitchen only accepts action_chunk commands",
            )
        payload = cmd.payload
        if payload.action_space_id != "libero_7dof_ee":
            return BodyExecuteAck(
                sequence=cmd.sequence,
                status=BodyExecuteStatus.SAFETY_REJECTED,
                reason=f"incompatible action_space_id '{payload.action_space_id}'",
            )

        rtt_ms = (
            int((time.monotonic() - self._last_perception_sent_at) * 1000)
            if self._last_perception_sent_at > 0
            else 0
        )
        self._active_chunk_id = payload.chunk_id

        # Execute directly on the main thread so macOS OpenGL (`MUJOCO_GL=cgl`) never crosses
        # thread boundaries from the thread that created the OffScreenRenderEnv context.
        async with self._world_lock:
            _, succeeded, reached_limit = await self.world.execute_action_chunk(
                chunk_id=payload.chunk_id,
                steps=payload.steps,
                directive_revision=cmd.directive_revision,
                estimated_rtt_ms=rtt_ms,
            )
            status = self.world.status_dict()
            frame_for_event: BinaryMediaAttachment | None = None
            if (succeeded and not self._notified_success) or (
                reached_limit and not self._notified_stuck
            ):
                primary_jpg, _ = self.world.render_jpeg_frames()
                self._seq += 1
                frame_for_event = BinaryMediaAttachment(
                    frame_id=f"evt_{self._seq}",
                    stream_id="agentview",
                    sequence=self._seq,
                    timestamp_ms=unix_now_ms(),
                    mime="image/jpeg",
                    payload=primary_jpg,
                    width=self.world.camera_size,
                    height=self.world.camera_size,
                )

        session = self._session
        if session is not None:
            # Always push fresh post-chunk dual-camera perception so `BeforeInfer` and the next
            # SmolVLA tick observe the updated state immediately (including `succeeded=True`).
            await self._emit_fresh_perception()
            if succeeded and not self._notified_success:
                self._notified_success = True
                self._active_chunk_id = None
                await session.emit_event(
                    BodyEvent(
                        event_kind="alert",
                        code="subtask_succeeded",
                        urgency="high",
                        halt_cerebellum=True,
                        summary=(
                            f"LIBERO task succeeded at step {status['sim_step']}! "
                            f"Task: {status['canonical_instruction']} "
                            f"(video: {status['video_path']})"
                        ),
                    ),
                    attachment=frame_for_event,
                )
            elif reached_limit and not self._notified_stuck:
                self._notified_stuck = True
                self._active_chunk_id = None
                await session.emit_event(
                    BodyEvent(
                        event_kind="alert",
                        code="execution_stuck",
                        urgency="high",
                        halt_cerebellum=True,
                        summary=(
                            f"LIBERO reached step limit {status['sim_step']}/{status['max_episode_steps']} "
                            f"without check_success() on task: {status['canonical_instruction']} "
                            f"(video: {status['video_path']})"
                        ),
                    ),
                    attachment=frame_for_event,
                )

        return BodyExecuteAck(sequence=cmd.sequence, status=BodyExecuteStatus.ACCEPTED)

    async def on_control(self, cmd: BodyControlCommand) -> None:
        self._active_chunk_id = None
        if cmd.mode.value == "release":
            return
        async with self._world_lock:
            self.world.stop(cmd.mode.value, cmd.reason)

    async def on_sense(
        self,
        req: BodySenseRequest,
    ) -> tuple[BodyPerceptionFrame, list[BinaryMediaAttachment]]:
        async with self._world_lock:
            return self._capture_perception_locked(include_media=req.include_media)

    async def on_invoke_tool(
        self,
        cmd: BodyInvokeToolCommand,
        session: BodySessionHandle,
    ) -> tuple[BodyToolResult, list[BinaryMediaAttachment]]:
        await session.emit_tool_progress(cmd.call_id, f"running {cmd.tool_name}...")
        # Run directly on the main thread to preserve macOS CGL OpenGL context thread affinity.
        async with self._world_lock:
            parts, is_error = handle_domain_tool(
                self.world,
                cmd.tool_name,
                cmd.args,
            )
            if cmd.tool_name in ("load_task", "reset_task") and not is_error:
                self._notified_success = False
                self._notified_stuck = False
                self._active_chunk_id = None
        if cmd.tool_name in ("load_task", "reset_task") and not is_error:
            await self._emit_fresh_perception()
        return BodyToolResult(call_id=cmd.call_id, parts=parts, is_error=is_error), []

    async def run_background(
        self,
        ack: BodyHandshakeAck,
        session: BodySessionHandle,
        stop_event: asyncio.Event,
    ) -> None:
        _ = (ack, session)
        # Gentle 1 Hz keepalive perception when idle so BeforeInfer always sees live telemetry
        # without injecting redundant frames mid-trajectory while a chunk is executing.
        while not stop_event.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop_event.wait(), timeout=1.0)
            if stop_event.is_set():
                break
            if (
                self._active_chunk_id is None
                and time.monotonic() - self._last_perception_sent_at >= 1.0
            ):
                await self._emit_fresh_perception()
