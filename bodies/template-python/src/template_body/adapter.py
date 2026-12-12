"""`BodyAdapter` protocol bridge for `bodies/template-python`."""

from __future__ import annotations

import asyncio
import contextlib
from pathlib import Path

from om_body_sdk import (
    ActionMode,
    BinaryMediaAttachment,
    BodyAdapter,
    BodyControlCommand,
    BodyExecuteAck,
    BodyExecuteCommand,
    BodyExecuteDiscretePayload,
    BodyExecuteStatus,
    BodyHandshake,
    BodyHandshakeAck,
    BodyInvokeToolCommand,
    BodyPerceptionFrame,
    BodySenseRequest,
    BodySessionHandle,
    BodySkillSpec,
    BodyToolResult,
    DiscreteOption,
    unix_now_ms,
)

from template_body.tools import domain_tool_specs, handle_domain_tool
from template_body.world import TemplateWorld

_SKILL_PATH = Path(__file__).resolve().parents[2] / "SKILL.md"


def build_handshake(body_id: str = "template_body") -> BodyHandshake:
    """Builds the canonical `body.handshake` payload (also invoked by `om-body-check`)."""
    skill_text = (
        _SKILL_PATH.read_text(encoding="utf-8")
        if _SKILL_PATH.exists()
        else "Body guide."
    )
    return BodyHandshake(
        body_id=body_id,
        display_name="Template Starter Body",
        kind_label="starter_template",
        description="Minimal domain-agnostic starter Body implementing om-body/0-beta.",
        supported_action_modes=[ActionMode.DISCRETE_CHOICE],
        escalation_codes=["goal_reached", "obstacle_blocked"],
        domain_tools=domain_tool_specs(),
        skills=[
            BodySkillSpec(
                name="template-body-ops",
                description="Operating manual for the starter template Body.",
                content=skill_text,
            )
        ],
        require_safety_unlock=False,
        max_rate_hz=2,
    )


class TemplateBodyAdapter(BodyAdapter):
    def __init__(self, body_id: str = "template_body") -> None:
        super().__init__()
        self.body_id = body_id
        self.world = TemplateWorld()
        self._seq = 0

    def build_handshake(self) -> BodyHandshake:
        return build_handshake(self.body_id)

    def _build_perception(self) -> BodyPerceptionFrame:
        self._seq += 1
        snap = self.world.snapshot_dict()
        return BodyPerceptionFrame(
            control_revision=self.control_revision,
            sequence=self._seq,
            timestamp_ms=unix_now_ms(),
            summary_text=(
                f"pos_x={snap['position_x']} heading={snap['heading_deg']} "
                f"last_action={snap['last_action']}"
            ),
            state=snap,
            options=[
                DiscreteOption(id="move_forward", label="Advance forward 1 unit"),
                DiscreteOption(id="turn_left", label="Rotate left 45 degrees"),
                DiscreteOption(
                    id="hold", label="Hold current position", preempt_hysteresis=True
                ),
            ],
        )

    async def on_execute(self, cmd: BodyExecuteCommand) -> BodyExecuteAck:
        if isinstance(cmd.payload, BodyExecuteDiscretePayload):
            self.world.apply_discrete_action(cmd.payload.option_id)
            return BodyExecuteAck(
                sequence=cmd.sequence, status=BodyExecuteStatus.ACCEPTED
            )
        return BodyExecuteAck(
            sequence=cmd.sequence,
            status=BodyExecuteStatus.SAFETY_REJECTED,
            reason="template_body only supports discrete mode",
        )

    async def on_disconnected(self, reason: str) -> None:
        self.world.emergency_stop(reason)

    async def on_control(self, cmd: BodyControlCommand) -> None:
        if cmd.mode.value != "release":
            self.world.emergency_stop(cmd.reason)

    async def on_sense(
        self,
        req: BodySenseRequest,
    ) -> tuple[BodyPerceptionFrame, list[BinaryMediaAttachment]]:
        _ = req
        return self._build_perception(), []

    async def on_invoke_tool(
        self,
        cmd: BodyInvokeToolCommand,
        session: BodySessionHandle,
    ) -> tuple[BodyToolResult, list[BinaryMediaAttachment]]:
        _ = session
        parts, is_error = handle_domain_tool(self.world, cmd.tool_name, cmd.args)
        return BodyToolResult(call_id=cmd.call_id, parts=parts, is_error=is_error), []

    async def run_background(
        self,
        ack: BodyHandshakeAck,
        session: BodySessionHandle,
        stop_event: asyncio.Event,
    ) -> None:
        interval = 1.0 / max(1, ack.negotiated_max_rate_hz)
        while not stop_event.is_set():
            await session.emit_perception(self._build_perception())
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop_event.wait(), timeout=interval)
