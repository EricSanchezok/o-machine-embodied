"""Unified `om-body/0-beta` Body Adapter runtime supporting `reverse-ws` and `stdio` transports."""

from __future__ import annotations

import abc
import asyncio
import base64
import contextlib
import json
import logging
import os
import sys
import time
from dataclasses import dataclass
from typing import Any

import websockets
from websockets.asyncio.client import ClientConnection

from om_body_sdk.contract import (
    BodyActivityEvent,
    BodyAlertEvent,
    BodyControlCommand,
    BodyControlMode,
    BodyEmergencyEvent,
    BodyEvent,
    BodyExecuteAck,
    BodyExecuteCommand,
    BodyExecuteStatus,
    BodyHandshake,
    BodyHandshakeAck,
    BodyInvokeToolCommand,
    BodyPerceptionFrame,
    BodyProjectionContext,
    BodySenseRequest,
    BodyToolCancelCommand,
    BodyToolPart,
    BodyToolResult,
    MediaFrameRef,
)
from om_body_sdk.ombf import MediaFrameHeader, MediaKindByte, encode_ombf_frame

logger = logging.getLogger(__name__)


def unix_now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True, slots=True)
class BinaryMediaAttachment:
    """Raw binary frame sent ahead of a referencing perception/sense/tool envelope."""

    frame_id: str
    stream_id: str
    sequence: int
    timestamp_ms: int
    mime: str
    payload: bytes
    media_kind: MediaKindByte = MediaKindByte.IMAGE
    width: int | None = None
    height: int | None = None

    def to_ref(self, *, inline_base64: bool) -> MediaFrameRef:
        return MediaFrameRef(
            frame_id=self.frame_id,
            stream_id=self.stream_id,
            mime=self.mime,
            width=self.width,
            height=self.height,
            data_base64=(base64.b64encode(self.payload).decode("ascii") if inline_base64 else None),
        )

    def to_ombf_bytes(self) -> bytes:
        hdr = MediaFrameHeader(
            frame_id=self.frame_id,
            stream_id=self.stream_id,
            sequence=self.sequence,
            timestamp_ms=self.timestamp_ms,
            mime=self.mime,
            width=self.width,
            height=self.height,
        )
        return encode_ombf_frame(self.media_kind, hdr, self.payload)


class BodySessionHandle:
    """Thread-safe outbound handle passed to a `BodyAdapter` for emitting perceptions and events."""

    def __init__(
        self,
        *,
        supports_binary: bool,
        handshake: BodyHandshake | None = None,
    ) -> None:
        self.supports_binary = supports_binary
        self._queue: asyncio.Queue[str | bytes] = asyncio.Queue(maxsize=256)
        self._send_lock = asyncio.Lock()
        self.last_command_sequence = -1
        self._sent_perceptions: dict[int, int] = {}
        self.directive_revision = 0
        self.execution: asyncio.Task[None] | None = None
        self.tools: dict[str, asyncio.Task[None]] = {}
        self.read_only_tool_tasks: dict[str, asyncio.Task[None]] = {}
        self.reads: set[asyncio.Task[None]] = set()
        self.read_only_tools: frozenset[str] = (
            frozenset(
                tool.name
                for tool in handshake.domain_tools
                if tool.effect is not None and tool.effect.type == "read_only"
            )
            if handshake is not None
            else frozenset()
        )
        self.non_actuating_tools: frozenset[str] = (
            frozenset(handshake.non_actuating_tools) if handshake is not None else frozenset()
        )
        self._closed = False

    def record_perception(self, frame: BodyPerceptionFrame) -> None:
        self._sent_perceptions[frame.sequence] = frame.control_revision
        if len(self._sent_perceptions) > 256:
            del self._sent_perceptions[next(iter(self._sent_perceptions))]

    def cancel_work(self) -> None:
        if self.execution:
            self.execution.cancel()
        for task in self.tools.values():
            task.cancel()

    async def close(self) -> None:
        self._closed = True
        self.cancel_work()
        for task in self.read_only_tool_tasks.values():
            task.cancel()
        for task in self.reads:
            task.cancel()
        pending = [*self.tools.values(), *self.read_only_tool_tasks.values(), *self.reads]
        if self.execution:
            pending.append(self.execution)
        await asyncio.gather(*pending, return_exceptions=True)

    async def send_json(self, envelope: dict[str, Any]) -> None:
        if self._closed:
            return
        text = json.dumps(envelope, separators=(",", ":"), ensure_ascii=False)
        await self._queue.put(text)

    async def send_media(self, attachment: BinaryMediaAttachment) -> MediaFrameRef:
        if self.supports_binary:
            if not self._closed:
                await self._queue.put(attachment.to_ombf_bytes())
            return attachment.to_ref(inline_base64=False)
        return attachment.to_ref(inline_base64=True)

    async def emit_perception(
        self,
        frame: BodyPerceptionFrame,
        attachments: list[BinaryMediaAttachment] | None = None,
    ) -> None:
        async with self._send_lock:
            refs = list(frame.frames)
            for att in attachments or ():
                refs.append(await self.send_media(att))
            outbound = frame.model_copy(update={"frames": refs})
            self.record_perception(outbound)
            await self.send_json(outbound.to_wire_dict())

    async def emit_event(
        self,
        event: BodyEvent,
        attachment: BinaryMediaAttachment | None = None,
    ) -> None:
        async with self._send_lock:
            if attachment is not None and isinstance(event, (BodyEmergencyEvent, BodyAlertEvent)):
                ref = await self.send_media(attachment)
                updates: dict[str, Any] = {"frame_id": ref.frame_id}
                if not self.supports_binary:
                    updates["frame"] = ref
                event = event.model_copy(update=updates)
            await self.send_json(event.to_wire_dict())

    async def emit_sense_result(
        self,
        request_id: str,
        frame: BodyPerceptionFrame,
        attachments: list[BinaryMediaAttachment] | None = None,
    ) -> None:
        async with self._send_lock:
            refs = list(frame.frames)
            for att in attachments or ():
                refs.append(await self.send_media(att))
            perception = frame.model_copy(update={"frames": refs})
            self.record_perception(perception)
            await self.send_json(
                {
                    "type": "body.sense_result",
                    "request_id": request_id,
                    "perception": perception.model_dump(mode="json", exclude_none=True),
                }
            )

    async def emit_tool_result(
        self,
        result: BodyToolResult,
        attachments: list[BinaryMediaAttachment] | None = None,
    ) -> None:
        async with self._send_lock:
            att_list = list(attachments or ())
            if self.supports_binary:
                for att in att_list:
                    await self.send_media(att)
                outbound_result = result
            elif att_list:
                by_id = {att.frame_id: att for att in att_list}
                updated_parts: list[BodyToolPart] = []
                for part in result.parts:
                    if (
                        part.kind == "media"
                        and part.frame is not None
                        and not part.frame.data_base64
                        and part.frame.frame_id in by_id
                    ):
                        att = by_id[part.frame.frame_id]
                        updated_parts.append(
                            part.model_copy(update={"frame": att.to_ref(inline_base64=True)})
                        )
                    else:
                        updated_parts.append(part)
                outbound_result = result.model_copy(update={"parts": updated_parts})
            else:
                outbound_result = result
            await self.send_json(outbound_result.to_wire_dict())

    async def emit_tool_progress(self, call_id: str, message: str | None = None) -> None:
        payload: dict[str, Any] = {"type": "body.tool_progress", "call_id": call_id}
        if message is not None:
            payload["message"] = message
        await self.send_json(payload)

    async def next_outbound(self) -> str | bytes:
        return await self._queue.get()


class BodyAdapter(abc.ABC):
    """Abstract base class implemented by every Python O-Machine Body Adapter."""

    def __init__(self) -> None:
        self.control_revision = 0
        self.remote_hold = False
        self._local_interlock = False

    @property
    def held(self) -> bool:
        return self.remote_hold or self._local_interlock

    def set_local_interlock(self, locked: bool) -> None:
        if self._local_interlock != locked:
            self._local_interlock = locked
            self.invalidate_control()

    def invalidate_control(self) -> None:
        self.control_revision += 1

    @abc.abstractmethod
    def build_handshake(self) -> BodyHandshake:
        """Returns the `body.handshake` declaration sent immediately on connect."""

    async def on_connected(
        self,
        ack: BodyHandshakeAck,
        session: BodySessionHandle,
    ) -> None:
        """Called once `body.handshake_ack` succeeds."""
        _ = (ack, session)

    async def on_disconnected(self, reason: str) -> None:
        """Called when transport drops; S0 actuation should pause safely."""
        _ = reason

    @abc.abstractmethod
    async def on_execute(self, cmd: BodyExecuteCommand) -> BodyExecuteAck:
        """Handles a System-1 Cerebellum `body.execute` command."""

    async def on_projection_context(self, context: BodyProjectionContext) -> None:
        """Required when advertising `supports_projection_context=True`."""
        raise NotImplementedError("Unexpected projection context")

    @abc.abstractmethod
    async def on_control(self, cmd: BodyControlCommand) -> None:
        """Apply the authority change before acknowledging it."""

    @abc.abstractmethod
    async def on_sense(
        self,
        req: BodySenseRequest,
    ) -> tuple[BodyPerceptionFrame, list[BinaryMediaAttachment]]:
        """Handles pull-based `body.sense` snapshot requests."""

    async def on_invoke_tool(
        self,
        cmd: BodyInvokeToolCommand,
        session: BodySessionHandle,
    ) -> tuple[BodyToolResult, list[BinaryMediaAttachment]]:
        """Handles a System-2 domain tool invocation (`body.invoke_tool`)."""
        _ = session
        return (
            BodyToolResult(
                call_id=cmd.call_id,
                parts=[BodyToolPart.text_part(f"unknown domain tool '{cmd.tool_name}'")],
                is_error=True,
            ),
            [],
        )

    async def on_tool_cancel(self, cmd: BodyToolCancelCommand) -> None:
        """Handles cooperative cancellation of an in-flight `body.invoke_tool`."""
        _ = cmd

    async def on_activity(self, event: BodyActivityEvent) -> None:
        """Optional fire-and-forget System-2 Brain activity sideband hook (`body.activity`)."""
        _ = event

    async def run_background(
        self,
        ack: BodyHandshakeAck,
        session: BodySessionHandle,
        stop_event: asyncio.Event,
    ) -> None:
        """Optional background task (e.g. perception push loop) cancelled on disconnect."""
        _ = (ack, session)
        await stop_event.wait()


async def _dispatch_outbound_message(
    adapter: BodyAdapter,
    session: BodySessionHandle,
    raw: dict[str, Any],
) -> None:
    msg_type = raw.get("type")
    if msg_type == "body.ping":
        await session.send_json({"type": "body.pong", "timestamp_ms": raw.get("timestamp_ms", 0)})
    elif msg_type == "body.execute":
        cmd = BodyExecuteCommand.model_validate(raw)
        stale = (
            cmd.sequence <= session.last_command_sequence
            or cmd.directive_revision < session.directive_revision
            or cmd.control_revision != adapter.control_revision
            or session._sent_perceptions.get(cmd.source_perception_sequence) != cmd.control_revision
            or (cmd.valid_until_ms > 0 and unix_now_ms() > cmd.valid_until_ms)
        )
        session.last_command_sequence = max(cmd.sequence, session.last_command_sequence)
        if stale or adapter.held or (session.execution and not session.execution.done()):
            status = (
                BodyExecuteStatus.STALE_DROPPED
                if stale
                else BodyExecuteStatus.SAFETY_REJECTED
                if adapter.held
                else BodyExecuteStatus.DEFERRED
            )
            await session.send_json(
                BodyExecuteAck(sequence=cmd.sequence, status=status).to_wire_dict()
            )
            return
        session.directive_revision = cmd.directive_revision

        async def execute() -> None:
            try:
                ack = await adapter.on_execute(cmd)
            except asyncio.CancelledError:
                ack = BodyExecuteAck(
                    sequence=cmd.sequence,
                    status=BodyExecuteStatus.STALE_DROPPED,
                    reason="Interrupted",
                )
            except Exception:
                logger.exception("Local execution failed")
                ack = BodyExecuteAck(
                    sequence=cmd.sequence,
                    status=BodyExecuteStatus.SAFETY_REJECTED,
                    reason="Local execution failed",
                )
            await session.send_json(ack.to_wire_dict())

        session.execution = asyncio.create_task(execute())
        await asyncio.sleep(0)
    elif msg_type == "body.projection_context":
        context = BodyProjectionContext.model_validate(raw)
        if context.directive_revision < session.directive_revision or adapter.held:
            return
        session.directive_revision = context.directive_revision
        await adapter.on_projection_context(context)
    elif msg_type == "body.control":
        control = BodyControlCommand.model_validate(raw)
        if (
            control.mode == BodyControlMode.RELEASE
            and control.directive_revision < session.directive_revision
        ):
            return
        session.directive_revision = max(session.directive_revision, control.directive_revision)
        if control.mode != BodyControlMode.SOFT_PAUSE:
            adapter.remote_hold = control.mode != BodyControlMode.RELEASE
        adapter.invalidate_control()
        session.cancel_work()
        await adapter.on_control(control)
        await session.send_json(
            {
                "type": "body.control_ack",
                "directive_revision": control.directive_revision,
                "mode": control.mode.value,
                "control_revision": adapter.control_revision,
                "held": adapter.held,
            }
        )
    elif msg_type == "body.sense":
        req = BodySenseRequest.model_validate(raw)

        async def capture() -> None:
            # The world lock can belong to a running action chunk. A pending
            # camera request must never hold up the next takeover command.
            try:
                frame, attachments = await adapter.on_sense(req)
                await session.emit_sense_result(req.request_id, frame, attachments)
            except Exception:
                logger.exception("Observation failed")

        task = asyncio.create_task(capture())
        session.reads.add(task)
        task.add_done_callback(session.reads.discard)
    elif msg_type == "body.invoke_tool":
        tool = BodyInvokeToolCommand.model_validate(raw)
        is_read_only = tool.tool_name in session.read_only_tools
        is_non_actuating = tool.tool_name in session.non_actuating_tools

        async def invoke() -> None:
            attachments: list[BinaryMediaAttachment] = []
            blocked_by_hold = (not is_read_only) and adapter.held
            blocked_by_revision = (
                (not is_read_only)
                and (not is_non_actuating)
                and tool.control_revision != adapter.control_revision
            )
            if blocked_by_hold or blocked_by_revision:
                result = BodyToolResult(
                    call_id=tool.call_id,
                    is_error=True,
                    parts=[
                        BodyToolPart.text_part(
                            "Control changed. Check the current situation before acting."
                        )
                    ],
                )
            else:
                try:
                    result, attachments = await adapter.on_invoke_tool(tool, session)
                except asyncio.CancelledError:
                    result = BodyToolResult(
                        call_id=tool.call_id,
                        is_error=True,
                        parts=[
                            BodyToolPart.text_part(
                                "Interrupted. Verify any effects before retrying."
                            )
                        ],
                    )
                except Exception:
                    logger.exception("Domain tool failed")
                    result = BodyToolResult(
                        call_id=tool.call_id,
                        is_error=True,
                        parts=[
                            BodyToolPart.text_part(
                                "Action failed. Check the result before retrying."
                            )
                        ],
                    )
            await session.emit_tool_result(result, attachments)

        task = asyncio.create_task(invoke())
        if is_read_only:
            session.read_only_tool_tasks[tool.call_id] = task
            task.add_done_callback(lambda _: session.read_only_tool_tasks.pop(tool.call_id, None))
        else:
            session.tools[tool.call_id] = task
            task.add_done_callback(lambda _: session.tools.pop(tool.call_id, None))
        await asyncio.sleep(0)
    elif msg_type == "body.tool_cancel":
        cmd = BodyToolCancelCommand.model_validate(raw)
        task = session.tools.get(cmd.call_id) or session.read_only_tool_tasks.get(cmd.call_id)
        if task:
            task.cancel()
        await adapter.on_tool_cancel(cmd)
    elif msg_type == "body.activity":
        try:
            event = BodyActivityEvent.model_validate(raw)
            await adapter.on_activity(event)
        except Exception:
            logger.debug("ignoring invalid or failing body.activity sideband frame", exc_info=True)
    else:
        logger.debug("ignoring unknown outbound message type: %s", msg_type)


class ReverseWsClient:
    """Outbound-dialing `ReverseWsTransport` client connecting into `oms-ext-embodied`."""

    def __init__(
        self,
        adapter: BodyAdapter,
        ws_url: str,
        bearer_token: str,
        *,
        reconnect: bool = True,
        max_backoff_secs: float = 10.0,
    ) -> None:
        self.adapter = adapter
        self.ws_url = ws_url
        self.bearer_token = bearer_token
        self.reconnect = reconnect
        self.max_backoff_secs = max_backoff_secs

    async def run(self, stop_event: asyncio.Event | None = None) -> None:
        stop = stop_event or asyncio.Event()
        backoff = 0.5
        while not stop.is_set():
            try:
                await self._run_single_session(stop)
                backoff = 0.5
            except asyncio.CancelledError:
                raise
            except Exception as err:
                logger.warning("ReverseWsClient disconnected (%s); retrying in %.1fs", err, backoff)
            if not self.reconnect or stop.is_set():
                break
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=backoff)
            backoff = min(backoff * 2.0, self.max_backoff_secs)

    async def _run_single_session(self, stop: asyncio.Event) -> None:
        headers = {"Authorization": f"Bearer {self.bearer_token}"}
        async with websockets.connect(
            self.ws_url,
            additional_headers=headers,
            max_size=16 * 1024 * 1024,
            ping_interval=None,
        ) as ws:
            handshake = self.adapter.build_handshake()
            await ws.send(
                json.dumps(handshake.to_wire_dict(), separators=(",", ":"), ensure_ascii=False)
            )
            raw_ack = await asyncio.wait_for(ws.recv(), timeout=10.0)
            if not isinstance(raw_ack, str):
                raise RuntimeError("expected JSON text handshake_ack frame")
            ack_doc = json.loads(raw_ack)
            if ack_doc.get("type") == "body.handshake_error":
                raise RuntimeError(
                    f"handshake rejected ({ack_doc.get('code')}): {ack_doc.get('message')}"
                )
            if ack_doc.get("type") != "body.handshake_ack":
                raise RuntimeError(f"unexpected handshake reply: {ack_doc.get('type')}")

            ack = BodyHandshakeAck.model_validate(ack_doc)
            session = BodySessionHandle(supports_binary=True, handshake=handshake)
            session_stop = asyncio.Event()
            self.adapter.remote_hold |= handshake.require_safety_unlock
            await self.adapter.on_connected(ack, session)

            writer_task = asyncio.create_task(self._writer_loop(ws, session, session_stop))
            bg_task = asyncio.create_task(self.adapter.run_background(ack, session, session_stop))
            reason = "connection closed"
            try:
                async for message in ws:
                    if stop.is_set():
                        reason = "shutdown requested"
                        break
                    if isinstance(message, str):
                        try:
                            doc = json.loads(message)
                            await _dispatch_outbound_message(self.adapter, session, doc)
                        except Exception:
                            logger.exception("Failed to process inbound WS message")
            finally:
                session_stop.set()
                writer_task.cancel()
                bg_task.cancel()
                self.adapter.invalidate_control()
                await session.close()
                await asyncio.gather(writer_task, bg_task, return_exceptions=True)
                await self.adapter.on_disconnected(reason)

    async def _writer_loop(
        self,
        ws: ClientConnection,
        session: BodySessionHandle,
        stop: asyncio.Event,
    ) -> None:
        while not stop.is_set():
            item = await session.next_outbound()
            await ws.send(item)


class StdioRunner:
    """Line-delimited NDJSON `StdioTransport` runner for `oms-ext-embodied` managed subprocesses."""

    def __init__(self, adapter: BodyAdapter) -> None:
        self.adapter = adapter

    async def run(self, stop_event: asyncio.Event | None = None) -> None:
        stop = stop_event or asyncio.Event()
        loop = asyncio.get_running_loop()
        reader = asyncio.StreamReader()
        protocol = asyncio.StreamReaderProtocol(reader)
        await loop.connect_read_pipe(lambda: protocol, sys.stdin)

        def write_line(text: str) -> None:
            sys.stdout.write(text + "\n")
            sys.stdout.flush()

        handshake = self.adapter.build_handshake()
        write_line(json.dumps(handshake.to_wire_dict(), separators=(",", ":"), ensure_ascii=False))

        raw_line = await asyncio.wait_for(reader.readline(), timeout=10.0)
        if not raw_line:
            raise RuntimeError("EOF before body.handshake_ack")
        ack_doc = json.loads(raw_line.decode("utf-8"))
        if ack_doc.get("type") != "body.handshake_ack":
            raise RuntimeError(f"handshake rejected: {ack_doc}")
        ack = BodyHandshakeAck.model_validate(ack_doc)

        session = BodySessionHandle(supports_binary=False, handshake=handshake)
        session_stop = asyncio.Event()
        self.adapter.remote_hold |= handshake.require_safety_unlock
        await self.adapter.on_connected(ack, session)

        async def writer_loop() -> None:
            while not session_stop.is_set():
                item = await session.next_outbound()
                if isinstance(item, str):
                    write_line(item)

        writer_task = asyncio.create_task(writer_loop())
        bg_task = asyncio.create_task(self.adapter.run_background(ack, session, session_stop))
        try:
            while not stop.is_set():
                line = await reader.readline()
                if not line:
                    break
                text = line.decode("utf-8").strip()
                if not text:
                    continue
                try:
                    doc = json.loads(text)
                    await _dispatch_outbound_message(self.adapter, session, doc)
                except Exception:
                    logger.exception("Failed to process inbound stdio message")
        finally:
            session_stop.set()
            writer_task.cancel()
            bg_task.cancel()
            await asyncio.gather(writer_task, bg_task, return_exceptions=True)
            self.adapter.invalidate_control()
            await session.close()
            await self.adapter.on_disconnected("stdio EOF")


def resolve_bearer_token(token: str | None, token_env: str | None) -> str:
    """Resolves a Body Bearer token from `--token-env` (preferred) or `--token`."""
    if token_env:
        val = os.environ.get(token_env, "").strip()
        if not val:
            raise RuntimeError(f"environment variable '{token_env}' is not set or empty")
        return val
    if token and token.strip():
        return token.strip()
    raise RuntimeError("reverse-ws transport requires --token-env <VAR> or --token <TOKEN>")
