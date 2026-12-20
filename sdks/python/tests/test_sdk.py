"""Unit and loopback protocol tests for `om-body-sdk`."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
import websockets
from PIL import Image
from pydantic import ValidationError
from websockets.asyncio.server import ServerConnection

from om_body_sdk import (
    ActionChunkPolicy,
    ActionChunkStepRequest,
    ActionChunkStepResponse,
    ActionDimensionSpec,
    ActionMode,
    ActionSpaceSpec,
    BinaryMediaAttachment,
    BodyAdapter,
    BodyControlCommand,
    BodyExecuteAck,
    BodyExecuteCommand,
    BodyExecuteStatus,
    BodyHandshake,
    BodyInvokeToolCommand,
    BodyPerceptionFrame,
    BodySenseRequest,
    BodySessionHandle,
    BodySkillSpec,
    BodyToolPart,
    BodyToolResult,
    CapabilitySpec,
    DualBrainHudState,
    DualBrainVideoRecorder,
    MediaFrameHeader,
    MediaKindByte,
    MediaStreamSpec,
    ReverseWsClient,
    create_action_chunk_app,
    decode_ombf_frame,
    encode_ombf_frame,
    unix_now_ms,
    validate_handshake,
)


def test_ombf_canonical_vector_round_trip() -> None:
    vec_path = Path(__file__).resolve().parents[3] / "protocol" / "vectors" / "ombf_sample.json"
    vec = json.loads(vec_path.read_text(encoding="utf-8"))
    header = MediaFrameHeader.model_validate(vec["header"])
    payload = bytes.fromhex(vec["payload_hex"])

    encoded = encode_ombf_frame(MediaKindByte(vec["media_kind"]), header, payload)
    assert encoded[:4] == b"OMBF"
    assert encoded[4] == 1
    assert encoded[5] == 1

    decoded = decode_ombf_frame(encoded)
    assert decoded.media_kind == MediaKindByte.IMAGE
    assert decoded.header == header
    assert decoded.payload == payload

    with pytest.raises(ValueError, match="invalid OMBF magic"):
        decode_ombf_frame(b"NOPE\x01\x01\x00\x02{}")


def test_handshake_and_perception_golden_vectors() -> None:
    vectors_dir = Path(__file__).resolve().parents[3] / "protocol" / "vectors"
    hs_raw = json.loads((vectors_dir / "handshake_sample.json").read_text(encoding="utf-8"))
    assert hs_raw["type"] == "body.handshake"
    hs = BodyHandshake.model_validate(hs_raw)
    assert validate_handshake(hs) == []
    assert hs.to_wire_dict()["type"] == "body.handshake"

    perc_raw = json.loads((vectors_dir / "perception_sample.json").read_text(encoding="utf-8"))
    assert perc_raw["type"] == "body.perception"
    perc = BodyPerceptionFrame.model_validate(perc_raw)
    assert perc.sequence == 42
    assert len(perc.options) == 2
    assert perc.to_wire_dict()["type"] == "body.perception"


def test_conformance_validator_enforces_schema_and_skill_rules() -> None:
    valid = BodyHandshake(
        body_id="arm_01",
        display_name="Test Arm",
        supported_action_modes=[ActionMode.ACTION_CHUNK],
        action_space_spec=ActionSpaceSpec(
            action_space_id="arm_7dof",
            dt_ms=50,
            horizon=20,
            dimensions=[ActionDimensionSpec(name="dx", unit="m", min=-1.0, max=1.0)],
        ),
        domain_tools=[
            CapabilitySpec(
                name="reset_scene",
                description="Reset simulation scene",
                params_schema={"type": "object", "properties": {}, "additionalProperties": False},
            )
        ],
        skills=[BodySkillSpec(name="arm-ops", description="Guide", content="Use safely.")],
    )
    assert validate_handshake(valid) == []

    bad = valid.model_copy(
        update={
            "action_space_spec": None,
            "domain_tools": [
                CapabilitySpec(
                    name="unsafe_tool",
                    description="Missing additionalProperties",
                    params_schema={"type": "object", "properties": {}},
                )
            ],
            "skills": [BodySkillSpec(name="Bad_Name", description="x", content="")],
        }
    )
    errs = validate_handshake(bad)
    assert any("action_space_spec" in e for e in errs)
    assert any("additionalProperties" in e for e in errs)
    assert any("Bad_Name" in e for e in errs)


class _DummyBody(BodyAdapter):
    def __init__(self) -> None:
        super().__init__()
        self.executed: list[BodyExecuteCommand] = []
        self.stopped: list[BodyControlCommand] = []

    def build_handshake(self) -> BodyHandshake:
        return BodyHandshake(
            body_id="dummy_body",
            display_name="Dummy Loopback Body",
            supported_action_modes=[ActionMode.DISCRETE_CHOICE],
            media_streams=[
                MediaStreamSpec(
                    stream_id="front",
                    media_kind="image",
                    mime="image/jpeg",
                    width=16,
                    height=16,
                )
            ],
            domain_tools=[
                CapabilitySpec(
                    name="echo_tool",
                    description="Echo text",
                    params_schema={
                        "type": "object",
                        "properties": {"msg": {"type": "string"}},
                        "required": ["msg"],
                        "additionalProperties": False,
                    },
                )
            ],
        )

    async def on_execute(self, cmd: BodyExecuteCommand) -> BodyExecuteAck:
        self.executed.append(cmd)
        return BodyExecuteAck(sequence=cmd.sequence, status=BodyExecuteStatus.ACCEPTED)

    async def on_control(self, cmd: BodyControlCommand) -> None:
        self.stopped.append(cmd)

    async def on_sense(
        self,
        req: BodySenseRequest,
    ) -> tuple[BodyPerceptionFrame, list[BinaryMediaAttachment]]:
        _ = req
        att = BinaryMediaAttachment(
            frame_id="f_sense_1",
            stream_id="front",
            sequence=1,
            timestamp_ms=unix_now_ms(),
            mime="image/jpeg",
            payload=b"\xff\xd8\xff\xd9",
            width=16,
            height=16,
        )
        frame = BodyPerceptionFrame(
            control_revision=self.control_revision,
            sequence=1,
            timestamp_ms=unix_now_ms(),
            summary_text="ok",
        )
        return frame, [att]

    async def on_invoke_tool(
        self,
        cmd: BodyInvokeToolCommand,
        session: BodySessionHandle,
    ) -> tuple[BodyToolResult, list[BinaryMediaAttachment]]:
        await session.emit_tool_progress(cmd.call_id, "working")
        return (
            BodyToolResult(
                call_id=cmd.call_id,
                parts=[BodyToolPart.text_part(f"echo:{cmd.args.get('msg')}")],
            ),
            [],
        )


async def test_reverse_ws_client_full_loopback() -> None:
    received_auth: list[str | None] = []
    received_binary: list[bytes] = []
    received_json: list[dict[str, object]] = []
    done = asyncio.Event()

    async def handler(ws: ServerConnection) -> None:
        received_auth.append(ws.request.headers.get("Authorization"))
        hs_raw = await ws.recv()
        assert isinstance(hs_raw, str)
        hs = json.loads(hs_raw)
        assert hs["type"] == "body.handshake"
        await ws.send(
            json.dumps(
                {
                    "type": "body.handshake_ack",
                    "protocol_version": "om-body/0-beta",
                    "body_id": "dummy_body",
                    "negotiated_media_streams": ["front"],
                    "negotiated_max_rate_hz": 10,
                    "heartbeat_ms": 5000,
                }
            )
        )

        await ws.send(json.dumps({"type": "body.sense", "request_id": "s1", "include_media": True}))
        received_binary.append(await asyncio.wait_for(ws.recv(), timeout=5.0))
        received_json.append(json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0)))
        assert received_json[-1]["type"] == "body.sense_result"
        # A valid command and an expired one reference the same frame.
        await ws.send(
            json.dumps(
                {
                    "type": "body.execute",
                    "control_revision": 0,
                    "source_perception_sequence": 1,
                    "directive_revision": 1,
                    "sequence": 1,
                    "valid_until_ms": unix_now_ms() + 10_000,
                    "payload": {"mode": "discrete", "option_id": "go"},
                }
            )
        )
        await ws.send(
            json.dumps(
                {
                    "type": "body.execute",
                    "control_revision": 0,
                    "source_perception_sequence": 1,
                    "directive_revision": 1,
                    "sequence": 2,
                    "valid_until_ms": 1,
                    "payload": {"mode": "discrete", "option_id": "stale"},
                }
            )
        )
        # Tool call, ping and pause.
        await ws.send(
            json.dumps(
                {
                    "type": "body.invoke_tool",
                    "control_revision": 0,
                    "call_id": "t1",
                    "tool_name": "echo_tool",
                    "args": {"msg": "hi"},
                    "timeout_ms": 5000,
                }
            )
        )
        await ws.send(json.dumps({"type": "body.ping", "timestamp_ms": 12345}))
        await ws.send(
            json.dumps(
                {
                    "type": "body.control",
                    "mode": "soft_pause",
                    "directive_revision": 2,
                    "reason": "test done",
                }
            )
        )

        while len(received_json) < 6 or len(received_binary) < 1:
            msg = await asyncio.wait_for(ws.recv(), timeout=5.0)
            if isinstance(msg, bytes):
                received_binary.append(msg)
            else:
                received_json.append(json.loads(msg))
        done.set()

    body = _DummyBody()
    stop = asyncio.Event()
    async with websockets.serve(handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        client = ReverseWsClient(
            body, f"ws://127.0.0.1:{port}/v1/body", "tok_secret", reconnect=False
        )
        task = asyncio.create_task(client.run(stop))
        await asyncio.wait_for(done.wait(), timeout=5.0)
        stop.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert received_auth == ["Bearer tok_secret"]
    assert len(body.executed) == 1
    assert body.executed[0].sequence == 1
    assert len(body.stopped) == 1
    assert decode_ombf_frame(received_binary[0]).header.frame_id == "f_sense_1"
    types = [m["type"] for m in received_json]
    assert "body.execute_ack" in types
    assert "body.sense_result" in types
    assert "body.tool_result" in types
    assert "body.pong" in types


class _DummyPolicy(ActionChunkPolicy):
    def __init__(self) -> None:
        self.reset_sessions: list[str] = []

    def predict_chunk(self, req: ActionChunkStepRequest) -> ActionChunkStepResponse:
        return ActionChunkStepResponse(
            chunk_id=f"chk_{req.step_sequence}",
            dt_ms=req.chunk_spec.dt_ms,
            action_space_id=req.chunk_spec.action_space_id,
            steps=[[0.1] * 7 for _ in range(3)],
            stop_probability=0.05,
        )

    def reset_session(self, session_id: str) -> None:
        self.reset_sessions.append(session_id)

    def health_metadata(self) -> dict[str, object]:
        return {"device": "cpu", "model": "dummy"}


async def test_action_chunk_fastapi_shell() -> None:
    policy = _DummyPolicy()
    app = create_action_chunk_app(policy)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        h = await client.get("/health")
        assert h.status_code == 200
        assert h.json()["ok"] is True

        step_resp = await client.post(
            "/step",
            json={
                "request_id": "r1",
                "session_id": "s1",
                "body_id": "libero_kitchen",
                "directive_revision": 1,
                "step_sequence": 1,
                "directive": {"intent": "pick up the black bowl"},
                "perception": {"sequence": 1, "timestamp_ms": 1000},
                "chunk_spec": {
                    "action_space_id": "libero_7dof_ee",
                    "dt_ms": 50,
                    "horizon": 3,
                },
            },
        )
        assert step_resp.status_code == 200
        assert len(step_resp.json()["steps"]) == 3

        rst = await client.post("/reset", json={"session_id": "s1"})
        assert rst.status_code == 200
        assert policy.reset_sessions == ["s1"]


def test_dual_brain_video_recorder_produces_mp4(tmp_path: Path) -> None:
    out_mp4 = tmp_path / "sample.mp4"
    key_png = tmp_path / "key.png"
    rec = DualBrainVideoRecorder(out_mp4, fps=10)
    primary = Image.new("RGB", (256, 256), (40, 90, 140))
    wrist = Image.new("RGB", (256, 256), (120, 60, 40))
    hud = DualBrainHudState(
        task_name="kitchen_bowl",
        brain_directive="pick up the black bowl and place it on the plate",
        directive_revision=2,
        chunk_id="chk_1",
        cerebellum_latency_ms=145,
        chunk_step_idx=5,
        chunk_len=20,
        sim_step=12,
        actuator_state="closed",
        status_badge="ACTIVE",
    )
    for i in range(5):
        rec.write_frame(primary, wrist, hud, save_keyframe_path=key_png if i == 0 else None)
    rec.close()

    assert out_mp4.exists() and out_mp4.stat().st_size > 1000
    assert key_png.exists() and key_png.stat().st_size > 1000


@pytest.mark.asyncio
async def test_control_interrupts_chunk_before_next_step_and_rejects_old_observation():
    from om_body_sdk.body_runtime import BodySessionHandle, _dispatch_outbound_message

    started = asyncio.Event()
    progress = []

    class Arm(_DummyBody):
        async def on_execute(self, cmd: BodyExecuteCommand) -> BodyExecuteAck:
            progress.append(cmd.sequence)
            started.set()
            await asyncio.Event().wait()
            raise AssertionError("interrupted command resumed")

    body = Arm()
    session = BodySessionHandle(supports_binary=False)
    move = dict(
        type="body.execute",
        sequence=1,
        directive_revision=1,
        control_revision=0,
        source_perception_sequence=7,
        valid_until_ms=0,
        payload=dict(
            mode="action_chunk",
            chunk_id="one",
            dt_ms=20,
            action_space_id="test",
            steps=[[0.1], [0.2]],
        ),
    )
    frame = BodyPerceptionFrame(
        sequence=7, control_revision=0, timestamp_ms=unix_now_ms(), summary_text="ready"
    )
    await session.emit_perception(frame)
    await session.next_outbound()
    await _dispatch_outbound_message(body, session, move)
    await asyncio.wait_for(started.wait(), timeout=1)
    for mode in ("manual", "release"):
        await _dispatch_outbound_message(
            body, session, dict(type="body.control", mode=mode, directive_revision=1, reason=mode)
        )
    await asyncio.sleep(0)
    await _dispatch_outbound_message(body, session, {**move, "sequence": 2})
    # Rebinding an old frame to the latest revision must also fail.
    await _dispatch_outbound_message(
        body, session, {**move, "sequence": 3, "control_revision": body.control_revision}
    )
    replies = [
        json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1)) for _ in range(5)
    ]
    assert [r["held"] for r in replies if r["type"] == "body.control_ack"] == [True, False]
    assert {r["sequence"]: r["status"] for r in replies if r["type"] == "body.execute_ack"} == {
        1: "stale_dropped",
        2: "stale_dropped",
        3: "stale_dropped",
    }
    assert progress == [1]
    await session.close()


@pytest.mark.asyncio
async def test_control_preempts_a_chunk_even_while_a_camera_read_is_waiting():
    from om_body_sdk.body_runtime import BodySessionHandle, _dispatch_outbound_message

    waiting = asyncio.Event()
    stopped = asyncio.Event()

    class BusyCamera(_DummyBody):
        async def on_sense(self, req):
            waiting.set()
            await stopped.wait()
            return await super().on_sense(req)

    body = BusyCamera()
    session = BodySessionHandle(supports_binary=False)
    await asyncio.wait_for(
        _dispatch_outbound_message(
            body, session, dict(type="body.sense", request_id="camera", include_media=True)
        ),
        timeout=1,
    )
    await asyncio.wait_for(waiting.wait(), timeout=1)
    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.control", directive_revision=4, mode="manual", reason="operator"),
    )
    ack = json.loads(await session.next_outbound())
    assert ack["type"] == "body.control_ack" and ack["held"]
    stopped.set()
    frame = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1))
    assert frame["perception"]["control_revision"] == ack["control_revision"]
    await session.close()


def test_local_interlock_invalidates_both_ends_of_an_override():
    body = _DummyBody()
    body.set_local_interlock(True)
    assert body.held
    body.set_local_interlock(True)
    body.set_local_interlock(False)
    assert not body.held and body.control_revision == 2


@pytest.mark.asyncio
async def test_projection_context_rejects_superseded_assignment():
    from om_body_sdk.body_runtime import BodySessionHandle, _dispatch_outbound_message

    installed = []

    class Companion(_DummyBody):
        async def on_projection_context(self, context):
            installed.append(
                (context.directive_revision, context.params["partner"], context.created_at_ms)
            )

    adapter = Companion()
    session = BodySessionHandle(supports_binary=False)
    for revision in (3, 2):
        await _dispatch_outbound_message(
            adapter,
            session,
            {
                "type": "body.projection_context",
                "directive_revision": revision,
                "intent": "Walk together",
                "params": {"partner": "Eric"},
                "created_at_ms": 1_797_095_708_000,
            },
        )
    assert installed == [(3, "Eric", 1_797_095_708_000)]


def test_directive_resumption_is_optional_and_strictly_boolean() -> None:
    from om_body_sdk import BodyProjection

    proj = BodyProjection(directive_revision=2)
    assert "request_directive_resume" not in proj.model_dump(exclude_none=True)
    for request in (True, False):
        sample = BodyProjection(directive_revision=2, request_directive_resume=request)
        assert sample.model_dump(exclude_none=True)["request_directive_resume"] is request
    with pytest.raises(ValidationError):
        BodyProjection.model_validate(
            {"directive_revision": 2, "request_directive_resume": "false"}
        )


def test_tool_blob_helpers_and_strict_event_urgency():
    import base64
    import json

    from om_body_sdk import (
        BodyAlertEvent,
        BodyBlobAttachment,
        BodyEventAdapter,
        BodyInvokeToolCommand,
        BodyProjection,
        BodyProjectionTopic,
        read_tool_blob_json,
    )

    payload = {"shapes": [{"shape": "box"}]}
    raw = json.dumps(payload).encode("utf-8")
    cmd = BodyInvokeToolCommand(
        control_revision=1,
        call_id="call_1",
        tool_name="design_blueprint",
        args={"name": "tower", "blueprint_blob": "sha256:abc"},
        blobs={
            "sha256:abc": BodyBlobAttachment(
                blob_id="sha256:abc",
                mime="application/json",
                size_bytes=len(raw),
                data_base64=base64.b64encode(raw).decode("ascii"),
            )
        },
    )
    assert cmd.args["blueprint_blob"] == "sha256:abc"
    assert read_tool_blob_json(cmd, cmd.args["blueprint_blob"]) == payload

    with pytest.raises(ValidationError):
        BodyAlertEvent(code="x", urgency="low", summary="invalid")  # type: ignore[arg-type]

    turn_alert = BodyAlertEvent(
        code="interactive_turn",
        urgency="high",
        halt_cerebellum=False,
        cooldown_secs=1,
        summary="It's your turn.",
    )
    assert turn_alert.cooldown_secs == 1
    assert turn_alert.model_dump(exclude_none=True)["cooldown_secs"] == 1
    with pytest.raises(ValidationError):
        BodyAlertEvent(code="x", cooldown_secs=-1, summary="neg")

    with pytest.raises(ValidationError):
        BodyEventAdapter.validate_python(
            {"event_kind": "dialogue", "batch_id": "b1", "lines": [], "pending": False}
        )

    proj = BodyProjection(
        directive_revision=2,
        topics={
            "danger": BodyProjectionTopic(
                summary="Low oxygen", urgency="urgent", halt_cerebellum=True
            )
        },
    )
    assert proj.topics["danger"].halt_cerebellum is True

    from om_body_sdk import BodyDialogueEvent, BodyToolResult, DialogueChannel, Utterance

    pub_ev = BodyEventAdapter.validate_python(
        {
            "event_kind": "dialogue",
            "batch_id": "b_pub",
            "pending": False,
            "lines": [
                {
                    "sequence": 1,
                    "received_at_ms": 100,
                    "speaker": "Eric",
                    "text": "Hi",
                    "scene": {},
                }
            ],
        }
    )
    assert isinstance(pub_ev, BodyDialogueEvent)
    assert pub_ev.lines[0].channel == DialogueChannel.PUBLIC
    assert pub_ev.lines[0].relevant is True
    assert pub_ev.lines[0].peer is None

    whisper = Utterance(
        sequence=2,
        received_at_ms=200,
        channel=DialogueChannel.WHISPER,
        peer="Eric",
        speaker="Eric",
        text="Secret",
        relevant=True,
        scene={},
    )
    assert whisper.channel == DialogueChannel.WHISPER
    cmd_wm = BodyInvokeToolCommand(
        control_revision=1, call_id="c2", tool_name="act", args={}, dialogue_watermark=2
    )
    assert cmd_wm.dialogue_watermark == 2
    res_wm = BodyToolResult(call_id="c2", is_error=True, dialogue_watermark=3)
    assert res_wm.to_wire_dict()["dialogue_watermark"] == 3


@pytest.mark.asyncio
async def test_stdio_inlines_tool_and_event_media_and_interlock_blocks_projection_context():
    import base64
    import json

    from om_body_sdk import (
        BinaryMediaAttachment,
        BodyAlertEvent,
        BodyToolPart,
        BodyToolResult,
        MediaFrameRef,
    )
    from om_body_sdk.body_runtime import BodySessionHandle, _dispatch_outbound_message

    installed: list[int] = []

    class InterlockedBody(_DummyBody):
        async def on_projection_context(self, context):
            installed.append(context.directive_revision)

    body = InterlockedBody()
    body.set_local_interlock(True)
    session = BodySessionHandle(supports_binary=False)
    await _dispatch_outbound_message(
        body,
        session,
        {
            "type": "body.projection_context",
            "directive_revision": 5,
            "intent": "Should be ignored while locally interlocked",
            "created_at_ms": 1_797_095_708_000,
        },
    )
    assert installed == []

    att = BinaryMediaAttachment(
        frame_id="f_inline",
        stream_id="cam",
        sequence=1,
        timestamp_ms=100,
        mime="image/jpeg",
        payload=b"\x01\x02\x03",
    )
    await session.emit_event(
        BodyAlertEvent(code="notice", summary="hi"),
        attachment=att,
    )
    ev_wire = json.loads(await session.next_outbound())
    assert ev_wire["frame"]["data_base64"] == base64.b64encode(b"\x01\x02\x03").decode("ascii")

    await session.emit_tool_result(
        BodyToolResult(
            call_id="c1",
            parts=[
                BodyToolPart.media_part(
                    MediaFrameRef(frame_id="f_inline", stream_id="cam", mime="image/jpeg")
                )
            ],
        ),
        attachments=[att],
    )
    tool_wire = json.loads(await session.next_outbound())
    assert tool_wire["parts"][0]["frame"]["data_base64"] == base64.b64encode(
        b"\x01\x02\x03"
    ).decode("ascii")


def test_handshake_requires_and_cli_only_validation() -> None:
    from om_body_sdk import InterfaceRequirement

    cli_tool = CapabilitySpec(
        name="design_plan",
        description="CLI-only design tool",
        params_schema={"type": "object", "properties": {}, "additionalProperties": False},
        surface="cli_only",
    )
    missing_req = BodyHandshake(
        body_id="cli_body",
        display_name="CLI Body",
        supported_action_modes=[ActionMode.DISCRETE_CHOICE],
        domain_tools=[cli_tool],
    )
    errs = validate_handshake(missing_req)
    assert any("workspace@1.0" in e for e in errs)

    valid = BodyHandshake(
        body_id="cli_body",
        display_name="CLI Body",
        domain_interface="craft@1.0",
        requires=[InterfaceRequirement(interface="workspace@1.0", operations=["exec"])],
        supported_action_modes=[ActionMode.DISCRETE_CHOICE],
        domain_tools=[cli_tool],
    )
    assert validate_handshake(valid) == []
    wire = valid.to_wire_dict()
    assert wire["requires"] == [{"interface": "workspace@1.0", "operations": ["exec"]}]
    assert wire["domain_tools"][0]["surface"] == "cli_only"


def test_handshake_multifile_skills_guidance_and_non_actuating_validation() -> None:
    from om_body_sdk import BodySkillFileSpec, ReadOnlyEffect

    hs = BodyHandshake(
        body_id="rich_body",
        display_name="Rich Body",
        supported_action_modes=[ActionMode.DISCRETE_CHOICE],
        cerebellum_guidance="Stay safe and respect barriers.",
        domain_tools=[
            CapabilitySpec(
                name="inspect",
                description="Read-only query",
                effect=ReadOnlyEffect(),
                params_schema={"type": "object", "properties": {}, "additionalProperties": False},
            ),
            CapabilitySpec(
                name="note",
                description="Non-actuating note",
                params_schema={"type": "object", "properties": {}, "additionalProperties": False},
            ),
        ],
        non_actuating_tools=["note"],
        skills=[
            BodySkillSpec(
                name="rich-ops",
                description="Multi-file skill",
                files=[
                    BodySkillFileSpec(path="SKILL.md", content="# Entry\n"),
                    BodySkillFileSpec(path="references/guide.md", content="# Guide\n"),
                    BodySkillFileSpec(
                        path="scripts/helper.py",
                        content="#!/usr/bin/env python3\n",
                        executable=True,
                    ),
                ],
            )
        ],
    )
    assert validate_handshake(hs) == []

    bad = hs.model_copy(
        update={
            "cerebellum_guidance": "   ",
            "non_actuating_tools": ["missing_tool", "note", "note"],
            "skills": [
                BodySkillSpec(
                    name="rich-ops",
                    description="Conflicting and traversing",
                    content="# Duplicate",
                    files=[
                        BodySkillFileSpec(path="SKILL.md", content="# Also here"),
                        BodySkillFileSpec(path="../bad.md", content="nope"),
                    ],
                )
            ],
        }
    )
    errs = validate_handshake(bad)
    assert any("cerebellum_guidance must not be blank" in e for e in errs)
    assert any("unknown domain_tool 'missing_tool'" in e for e in errs)
    assert any("duplicate non_actuating_tools entry 'note'" in e for e in errs)
    assert any("must not provide both" in e for e in errs)
    assert any("invalid skill 'rich-ops' file path '../bad.md'" in e for e in errs)


@pytest.mark.asyncio
async def test_python_runtime_read_only_and_non_actuating_bypass_hold_and_revision() -> None:
    from om_body_sdk import ReadOnlyEffect
    from om_body_sdk.body_runtime import BodySessionHandle, _dispatch_outbound_message

    read_started = asyncio.Event()
    read_release = asyncio.Event()

    class GuardedBody(_DummyBody):
        def build_handshake(self) -> BodyHandshake:
            return BodyHandshake(
                body_id="guarded_body",
                display_name="Guarded Body",
                supported_action_modes=[ActionMode.DISCRETE_CHOICE],
                domain_tools=[
                    CapabilitySpec(
                        name="query",
                        description="Read-only inspection",
                        effect=ReadOnlyEffect(),
                        params_schema={
                            "type": "object",
                            "properties": {},
                            "additionalProperties": False,
                        },
                    ),
                    CapabilitySpec(
                        name="chat",
                        description="Non-actuating message",
                        params_schema={
                            "type": "object",
                            "properties": {},
                            "additionalProperties": False,
                        },
                    ),
                    CapabilitySpec(
                        name="act",
                        description="Actuating motor command",
                        params_schema={
                            "type": "object",
                            "properties": {},
                            "additionalProperties": False,
                        },
                    ),
                ],
                non_actuating_tools=["chat"],
            )

        async def on_invoke_tool(
            self,
            cmd: BodyInvokeToolCommand,
            session: BodySessionHandle,
        ) -> tuple[BodyToolResult, list[BinaryMediaAttachment]]:
            _ = session
            if cmd.tool_name == "query":
                read_started.set()
                await read_release.wait()
            return (
                BodyToolResult(
                    call_id=cmd.call_id,
                    parts=[BodyToolPart.text_part(f"ok:{cmd.tool_name}")],
                ),
                [],
            )

    body = GuardedBody()
    hs = body.build_handshake()
    session = BodySessionHandle(supports_binary=False, handshake=hs)

    # Start an in-flight read_only query, then enter manual hold (bumps control_revision -> 1).
    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.invoke_tool", control_revision=0, call_id="q1", tool_name="query", args={}),
    )
    await asyncio.wait_for(read_started.wait(), timeout=1.0)
    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.control", mode="manual", directive_revision=1, reason="hold"),
    )
    ack_hold = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert ack_hold["type"] == "body.control_ack" and ack_hold["held"] is True

    # Release the read_only query: it MUST NOT have been cancelled by body.control!
    read_release.set()
    q1_res = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert q1_res["call_id"] == "q1" and q1_res["is_error"] is False

    # A new read_only query while held + stale control_revision=0 MUST succeed.
    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.invoke_tool", control_revision=0, call_id="q2", tool_name="query", args={}),
    )
    q2_res = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert q2_res["call_id"] == "q2" and q2_res["is_error"] is False

    # Release hold (control_revision -> 2). A non_actuating tool with stale control_revision=0
    # succeeds, whereas an actuating tool with stale control_revision=0 fails.
    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.control", mode="release", directive_revision=2, reason="resume"),
    )
    ack_rel = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert ack_rel["type"] == "body.control_ack" and ack_rel["held"] is False

    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.invoke_tool", control_revision=0, call_id="c1", tool_name="chat", args={}),
    )
    c1_res = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert c1_res["call_id"] == "c1" and c1_res["is_error"] is False

    await _dispatch_outbound_message(
        body,
        session,
        dict(type="body.invoke_tool", control_revision=0, call_id="a1", tool_name="act", args={}),
    )
    a1_res = json.loads(await asyncio.wait_for(session.next_outbound(), timeout=1.0))
    assert a1_res["call_id"] == "a1" and a1_res["is_error"] is True

    await session.close()


async def test_body_activity_sideband_dispatch() -> None:
    from om_body_sdk import BodyActivityEvent, BodyActivityPhase
    from om_body_sdk.body_runtime import _dispatch_outbound_message

    received: list[BodyActivityEvent] = []

    class ActivityBody(_DummyBody):
        async def on_activity(self, event: BodyActivityEvent) -> None:
            received.append(event)

    body = ActivityBody()
    session = BodySessionHandle(supports_binary=False)
    await _dispatch_outbound_message(
        body,
        session,
        {
            "type": "body.activity",
            "phase": "tool_running",
            "turn_id": 5,
            "tool_name": "ext_workspace_ws__exec",
            "tool_hint": "python3 mc_toolkit.py",
            "timestamp_ms": 1_700_000_000_000,
        },
    )
    await _dispatch_outbound_message(
        body,
        session,
        {"type": "body.activity", "phase": "idle", "timestamp_ms": 1_700_000_001_000},
    )
    # Malformed sideband payload is swallowed silently without breaking transport.
    await _dispatch_outbound_message(
        body,
        session,
        {"type": "body.activity", "phase": "invalid_phase", "timestamp_ms": 1},
    )
    assert len(received) == 2
    assert received[0].phase == BodyActivityPhase.TOOL_RUNNING
    assert received[0].tool_hint == "python3 mc_toolkit.py"
    assert received[1].phase == BodyActivityPhase.IDLE
    await session.close()
