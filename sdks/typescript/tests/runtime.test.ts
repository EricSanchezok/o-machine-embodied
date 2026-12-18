import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import {
  BodyAdapter,
  type BodySessionHandle,
  type SenseResponse,
  type ToolCancelToken,
  type ToolResponse,
  unixNowMs,
} from "../src/adapter.js";
import {
  type BodyExecuteAck,
  type BodyExecuteCommand,
  type BodyHandshake,
  type BodyInvokeToolCommand,
  type BodySenseRequest,
  type BodyControlCommand,
  textPart,
} from "../src/contract.js";
import { decodeOmbfFrame } from "../src/ombf.js";
import { ReverseWsClient, StdioTransport } from "../src/transport.js";

class DummyBody extends BodyAdapter {
  executed: BodyExecuteCommand[] = [];
  stopped: BodyControlCommand[] = [];
  cancelledTools: string[] = [];

  buildHandshake(): BodyHandshake {
    return {
      body_id: "dummy_ts_body",
      display_name: "Dummy TS Body",
      supported_action_modes: ["discrete_choice"],
      media_streams: [
        {
          stream_id: "pov_rgb",
          media_kind: "image",
          mime: "image/jpeg",
          width: 32,
          height: 32,
          max_rate_hz: 2,
        },
      ],
      domain_tools: [
        {
          name: "echo_tool",
          description: "Echo a message",
          params_schema: {
            type: "object",
            properties: { msg: { type: "string" } },
            required: ["msg"],
            additionalProperties: false,
          },
        },
        {
          name: "slow_tool",
          description: "Wait until cancelled",
          params_schema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    };
  }

  async onExecute(cmd: BodyExecuteCommand): Promise<BodyExecuteAck> {
    this.executed.push(cmd);
    return { sequence: cmd.sequence, status: "accepted" };
  }

  async onControl(cmd: BodyControlCommand): Promise<void> {
    this.stopped.push(cmd);
  }

  async onSense(_req: BodySenseRequest): Promise<SenseResponse> {
    const now = unixNowMs();
    return {
      perception: {
        control_revision: 0,
        sequence: 1,
        timestamp_ms: now,
        summary_text: "ts sense ok",
        state: { ready: true },
      },
      attachments: [
        {
          frameId: "f_ts_1",
          streamId: "pov_rgb",
          sequence: 1,
          timestampMs: now,
          mime: "image/jpeg",
          payload: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          width: 32,
          height: 32,
        },
      ],
    };
  }

  async onInvokeTool(
    cmd: BodyInvokeToolCommand,
    session: BodySessionHandle,
    cancel: ToolCancelToken,
  ): Promise<ToolResponse> {
    if (cmd.tool_name === "slow_tool") {
      await session.emitToolProgress(cmd.call_id, "waiting");
      await new Promise<void>((resolve) => {
        if (cancel.isCancelled) {
          this.cancelledTools.push(cmd.call_id);
          resolve();
          return;
        }
        cancel.signal.addEventListener(
          "abort",
          () => {
            this.cancelledTools.push(cmd.call_id);
            resolve();
          },
          { once: true },
        );
      });
      return {
        result: {
          call_id: cmd.call_id,
          parts: [textPart(`cancelled:${cancel.reason ?? "aborted"}`)],
          is_error: true,
        },
      };
    }

    await session.emitToolProgress(cmd.call_id, "working");
    return {
      result: {
        call_id: cmd.call_id,
        parts: [textPart(`echo:${String(cmd.args["msg"] ?? "")}`)],
        is_error: false,
      },
    };
  }
}

describe("ReverseWsClient & StdioTransport", () => {
  it("completes full Reverse-WS loopback with Bearer auth, OMBF binary sense, staleness drop, and tool cancel", async () => {
    const receivedAuth: (string | undefined)[] = [];
    const receivedBinary: Buffer[] = [];
    const receivedJson: Record<string, unknown>[] = [];

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    if (typeof addr === "string" || !addr) {
      throw new Error("unexpected ws address");
    }

    const donePromise = new Promise<void>((resolve, reject) => {
      wss.on("connection", (ws, req) => {
        receivedAuth.push(req.headers.authorization);
        let sawHandshake = false;
        let sentCancel = false;

        ws.on("message", (data, isBinary) => {
          if (isBinary) {
            receivedBinary.push(Buffer.from(data as Buffer));
            return;
          }
          const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          if (!sawHandshake && msg["type"] === "body.handshake") {
            sawHandshake = true;
            ws.send(
              JSON.stringify({
                type: "body.handshake_ack",
                protocol_version: "om-body/0-beta",
                body_id: "dummy_ts_body",
                negotiated_media_streams: ["pov_rgb"],
                negotiated_max_rate_hz: 5,
                heartbeat_ms: 5000,
              }),
            );

            ws.send(
              JSON.stringify({
                type: "body.sense",
                request_id: "s1",
                include_media: true,
              }),
            );
            return;
          }

          receivedJson.push(msg);
          if (msg["type"] === "body.sense_result") {
            ws.send(
              JSON.stringify({
                type: "body.execute",
                control_revision: 0,
                source_perception_sequence: 1,
                directive_revision: 1,
                sequence: 1,
                valid_until_ms: unixNowMs() + 10_000,
                payload: { mode: "discrete", option_id: "chop_tree" },
              }),
            );
            ws.send(
              JSON.stringify({
                type: "body.execute",
                control_revision: 0,
                source_perception_sequence: 1,
                directive_revision: 1,
                sequence: 2,
                valid_until_ms: 1,
                payload: { mode: "discrete", option_id: "stale_opt" },
              }),
            );
            ws.send(
              JSON.stringify({
                type: "body.execute",
                control_revision: 0,
                source_perception_sequence: 55,
                directive_revision: 1,
                sequence: 3,
                valid_until_ms: 0,
                payload: { mode: "discrete", option_id: "unknown_frame" },
              }),
            );
            ws.send(
              JSON.stringify({
                type: "body.invoke_tool",
                control_revision: 0,
                call_id: "t_echo",
                tool_name: "echo_tool",
                args: { msg: "hello" },
                timeout_ms: 5000,
              }),
            );
            ws.send(
              JSON.stringify({
                type: "body.invoke_tool",
                control_revision: 0,
                call_id: "t_slow",
                tool_name: "slow_tool",
                args: {},
                timeout_ms: 5000,
              }),
            );
            ws.send(JSON.stringify({ type: "body.ping", timestamp_ms: 4242 }));
            ws.send(
              JSON.stringify({
                type: "body.control",
                mode: "soft_pause",
                directive_revision: 2,
                reason: "done",
              }),
            );
            return;
          }

          if (!sentCancel && msg["type"] === "body.tool_progress" && msg["call_id"] === "t_slow") {
            sentCancel = true;
            ws.send(
              JSON.stringify({
                type: "body.tool_cancel",
                call_id: "t_slow",
                reason: "emergency_preempt",
              }),
            );
          }

          const hasSlowResult = receivedJson.some(
            (m) => m["type"] === "body.tool_result" && m["call_id"] === "t_slow",
          );
          const hasEchoResult = receivedJson.some(
            (m) => m["type"] === "body.tool_result" && m["call_id"] === "t_echo",
          );
          const hasSense = receivedJson.some((m) => m["type"] === "body.sense_result");
          const hasPong = receivedJson.some((m) => m["type"] === "body.pong");
          const acks = receivedJson.filter((m) => m["type"] === "body.execute_ack");
          if (
            hasSlowResult &&
            hasEchoResult &&
            hasSense &&
            hasPong &&
            acks.length >= 3 &&
            receivedBinary.length >= 1
          ) {
            resolve();
          }
        });

        ws.on("error", reject);
      });
    });

    const body = new DummyBody();
    const abort = new AbortController();
    const client = new ReverseWsClient(body, {
      wsUrl: `ws://127.0.0.1:${addr.port}/v1/body`,
      bearerToken: "tok_ts_secret",
      reconnect: false,
      logger: () => {},
    });

    const runPromise = client.run(abort.signal);
    await donePromise;
    abort.abort();
    await runPromise;
    await new Promise<void>((res) => wss.close(() => res()));

    expect(receivedAuth).toEqual(["Bearer tok_ts_secret"]);
    expect(body.executed).toHaveLength(1);
    expect(body.executed[0]?.sequence).toBe(1);
    expect(body.stopped).toHaveLength(1);
    expect(body.cancelledTools).toEqual(["t_slow"]);

    expect(receivedBinary).toHaveLength(1);
    const decoded = decodeOmbfFrame(receivedBinary[0]!);
    expect(decoded.header.frame_id).toBe("f_ts_1");

    const staleAck = receivedJson.find(
      (m) => m["type"] === "body.execute_ack" && m["sequence"] === 2,
    );
    expect(staleAck?.["status"]).toBe("stale_dropped");
    expect(receivedJson).toContainEqual(
      expect.objectContaining({ type: "body.execute_ack", sequence: 3, status: "stale_dropped" }),
    );
  });

  it("supports StdioTransport with inline base64 media fallback", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    let buffer = "";
    output.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          lines.push(JSON.parse(line) as Record<string, unknown>);
        }
        idx = buffer.indexOf("\n");
      }
    });

    let releaseCamera!: () => void;
    const camera = new Promise<void>((resolve) => { releaseCamera = resolve; });
    class BusyCamera extends DummyBody {
      override async onSense(req: BodySenseRequest) {
        await camera;
        return super.onSense(req);
      }

      override async onControl(cmd: BodyControlCommand) {
        await super.onControl(cmd);
        releaseCamera();
      }
    }
    const body = new BusyCamera();
    const transport = new StdioTransport(body, {
      input,
      output,
      logger: () => {},
    });
    const runPromise = transport.run();

    // Only a subsequent manual control message can unblock this camera.
    input.write(
      `${JSON.stringify({
        type: "body.handshake_ack",
        protocol_version: "om-body/0-beta",
        body_id: "dummy_ts_body",
        negotiated_media_streams: ["pov_rgb"],
        negotiated_max_rate_hz: 5,
        heartbeat_ms: 5000,
      })}\n`,
    );
    input.write(
      `${JSON.stringify({ type: "body.sense", request_id: "stdio_s1", include_media: true })}\n`,
    );
    input.write(JSON.stringify({ type: "body.control", directive_revision: 1, mode: "manual", reason: "operator" }) + "\n");
    input.end();

    await runPromise;
    expect(body.stopped).toHaveLength(1);
    expect(lines).toContainEqual(expect.objectContaining({ type:"body.control_ack", held:true }));

    expect(lines[0]?.["type"]).toBe("body.handshake");
    const senseRes = lines.find((l) => l["type"] === "body.sense_result") as
      | { perception?: { frames?: Array<{ data_base64?: string }> } }
      | undefined;
    expect(senseRes?.perception?.frames?.[0]?.data_base64).toBe(
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
    );
  });
});

it("never resumes interrupted work or overrides a local interlock on release", () => {
  const body = new DummyBody();
  const control = body.control;
  control.connect({ ...body.buildHandshake(), disconnect_policy: "local_protection" });
  const initial = control.revision;
  control.apply({ mode: "manual", directive_revision: 4, reason: "operator" });
  control.apply({ mode: "soft_pause", directive_revision: 5, reason: "idle" });
  expect(control.allowsLocalProtection).toBe(false);
  control.setLocalInterlock(true);
  control.apply({ mode: "release", directive_revision: 6, reason: "operator released" });
  expect(control.held).toBe(true);
  control.setLocalInterlock(false);
  expect(control.revision).toBeGreaterThan(initial);
  control.disconnect();
  expect(control.allowsLocalProtection).toBe(true);
  control.apply({ mode: "emergency_hold", directive_revision: 7, reason: "stop" });
  expect(control.allowsLocalProtection).toBe(false);
  const other = new DummyBody();
  other.control.disconnect();
  expect(other.control.allowsLocalProtection).toBe(false);
});

it("installs the latest projection context and ignores stale updates", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: Array<{ rev: number; createdAt: number }> = [];
  class Companion extends DummyBody {
    override async onProjectionContext(
      context: import("../src/contract.js").BodyProjectionContext,
    ) {
      received.push({ rev: context.directive_revision, createdAt: context.created_at_ms });
    }
  }
  const run = new StdioTransport(new Companion(), { input, output }).run();
  const send = (payload: object) => input.write(JSON.stringify(payload) + "\n");
  send({
    type: "body.handshake_ack",
    protocol_version: "om-body/0-beta",
    body_id: "dummy_ts_body",
    negotiated_media_streams: [],
    negotiated_max_rate_hz: 5,
    heartbeat_ms: 5000,
  });
  for (const revision of [3, 2]) {
    send({
      type: "body.projection_context",
      directive_revision: revision,
      intent: "Walk together",
      created_at_ms: 1_797_095_708_000,
    });
  }
  input.end();
  await run;
  expect(received).toEqual([{ rev: 3, createdAt: 1_797_095_708_000 }]);
});

it("decodes out-of-band tool blob attachments without mutating args", async () => {
  const { BodyInvokeToolCommandSchema, readToolBlobJson } = await import("../src/contract.js");
  const payload = { shapes: [{ shape: "box" }] };
  const cmd = BodyInvokeToolCommandSchema.parse({
    control_revision: 1,
    call_id: "call_1",
    tool_name: "design_blueprint",
    args: { name: "tower", blueprint_blob: "sha256:abc" },
    blobs: {
      "sha256:abc": {
        blob_id: "sha256:abc",
        mime: "application/json",
        size_bytes: Buffer.byteLength(JSON.stringify(payload)),
        data_base64: Buffer.from(JSON.stringify(payload)).toString("base64"),
      },
    },
  });
  expect(cmd.args["blueprint_blob"]).toBe("sha256:abc");
  expect(readToolBlobJson(cmd, String(cmd.args["blueprint_blob"]))).toEqual(payload);
});

it("validates Utterance channel/peer/relevant defaults and dialogue_watermark on tool commands", async () => {
  const { BodyEventSchema, BodyInvokeToolCommandSchema, BodyToolResultSchema } = await import(
    "../src/contract.js"
  );
  const pubEvent = BodyEventSchema.parse({
    event_kind: "dialogue",
    batch_id: "b_pub",
    pending: false,
    lines: [{ sequence: 1, received_at_ms: 1000, speaker: "Eric", text: "Hi", scene: {} }],
  });
  expect(pubEvent.event_kind).toBe("dialogue");
  if (pubEvent.event_kind === "dialogue") {
    expect(pubEvent.lines[0]?.channel).toBe("public");
    expect(pubEvent.lines[0]?.relevant).toBe(true);
    expect(pubEvent.lines[0]?.peer).toBeUndefined();
  }

  const whisperEvent = BodyEventSchema.parse({
    event_kind: "dialogue",
    batch_id: "b_priv",
    pending: false,
    lines: [
      {
        sequence: 2,
        received_at_ms: 2000,
        channel: "whisper",
        peer: "Eric",
        speaker: "Eric",
        text: "Secret",
        relevant: true,
        scene: {},
      },
    ],
  });
  if (whisperEvent.event_kind === "dialogue") {
    expect(whisperEvent.lines[0]?.channel).toBe("whisper");
    expect(whisperEvent.lines[0]?.peer).toBe("Eric");
  }

  const cmd = BodyInvokeToolCommandSchema.parse({
    control_revision: 1,
    call_id: "c_wm",
    tool_name: "act",
    args: { action: "mine" },
    dialogue_watermark: 4,
  });
  expect(cmd.dialogue_watermark).toBe(4);
  const res = BodyToolResultSchema.parse({
    call_id: "c_wm",
    is_error: true,
    dialogue_watermark: 5,
    parts: [{ kind: "text", text: "interrupted" }],
  });
  expect(res.dialogue_watermark).toBe(5);

  // Verify StdioTransport preserves `dialogue_watermark` on both invoke_tool and tool_result wire frames
  const input = new PassThrough();
  const output = new PassThrough();
  const emitted: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const s = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (s) emitted.push(JSON.parse(s) as Record<string, unknown>);
      nl = buf.indexOf("\n");
    }
  });
  let seenWatermark: number | undefined;
  class WatermarkBody extends DummyBody {
    override async onInvokeTool(toolCmd: BodyInvokeToolCommand) {
      seenWatermark = toolCmd.dialogue_watermark;
      return {
        result: {
          call_id: toolCmd.call_id,
          is_error: true,
          dialogue_watermark: 9,
          parts: [{ kind: "text" as const, text: "[dialogue_interrupted]" }],
        },
      };
    }
  }
  const run = new StdioTransport(new WatermarkBody(), { input, output, logger: () => {} }).run();
  input.write(
    `${JSON.stringify({
      type: "body.handshake_ack",
      protocol_version: "om-body/0-beta",
      body_id: "dummy_ts_body",
      negotiated_media_streams: [],
      negotiated_max_rate_hz: 5,
      heartbeat_ms: 15_000,
    })}\n`,
  );
  input.write(
    `${JSON.stringify({
      type: "body.invoke_tool",
      control_revision: 0,
      call_id: "wm_call_1",
      tool_name: "act",
      args: { action: "mine" },
      dialogue_watermark: 4,
      timeout_ms: 5000,
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 80));
  input.end();
  await run;
  expect(seenWatermark).toBe(4);
  const toolResWire = emitted.find((m) => m["type"] === "body.tool_result");
  expect(toolResWire?.["dialogue_watermark"]).toBe(9);
});

it("calls buildHandshake once per connection and inlines event media on stdio", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const s = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (s) lines.push(JSON.parse(s) as Record<string, unknown>);
      nl = buf.indexOf("\n");
    }
  });
  let handshakeCalls = 0;
  class CountingBody extends DummyBody {
    override buildHandshake() {
      handshakeCalls++;
      return super.buildHandshake();
    }
    override async runBackground(_ack: import("../src/contract.js").BodyHandshakeAck, session: import("../src/adapter.js").BodySessionHandle) {
      await session.emitEvent(
        { event_kind: "alert", code: "low_hp", urgency: "high", halt_cerebellum: true, summary: "hurt" },
        [
          {
            frameId: "ev_1",
            streamId: "pov_rgb",
            sequence: 1,
            timestampMs: 1000,
            mime: "image/jpeg",
            payload: Uint8Array.from([1, 2, 3, 4]),
          },
        ],
      );
      input.end();
    }
  }
  const run = new StdioTransport(new CountingBody(), { input, output, logger: () => {} }).run();
  input.write(
    `${JSON.stringify({
      type: "body.handshake_ack",
      protocol_version: "om-body/0-beta",
      body_id: "dummy_ts_body",
      negotiated_media_streams: [],
      negotiated_max_rate_hz: 5,
      heartbeat_ms: 5000,
    })}\n`,
  );
  await run;
  expect(handshakeCalls).toBe(1);
  const ev = lines.find((l) => l["type"] === "body.event") as
    | { frame_id?: string; frame?: { data_base64?: string } }
    | undefined;
  expect(ev?.frame_id).toBe("ev_1");
  expect(ev?.frame?.data_base64).toBe(Buffer.from([1, 2, 3, 4]).toString("base64"));
});

it("allows read_only tools during hold/revision drift and non_actuating_tools across motor revision drift", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const emitted: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const s = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (s) emitted.push(JSON.parse(s) as Record<string, unknown>);
      nl = buf.indexOf("\n");
    }
  });
  const invoked: string[] = [];
  class GatedToolBody extends DummyBody {
    override buildHandshake() {
      return {
        ...super.buildHandshake(),
        domain_tools: [
          {
            name: "query",
            description: "Read-only sensor snapshot",
            params_schema: { type: "object", properties: {}, additionalProperties: false },
            effect: { type: "read_only" as const, reads: ["world"] },
          },
          {
            name: "chat",
            description: "Non-actuating social chat",
            params_schema: { type: "object", properties: {}, additionalProperties: false },
          },
          {
            name: "act",
            description: "Physical motor tool",
            params_schema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        non_actuating_tools: ["chat"],
      };
    }
    override async onInvokeTool(toolCmd: BodyInvokeToolCommand) {
      invoked.push(toolCmd.call_id);
      return {
        result: {
          call_id: toolCmd.call_id,
          is_error: false,
          parts: [{ kind: "text" as const, text: `ok:${toolCmd.tool_name}` }],
        },
      };
    }
  }
  const body = new GatedToolBody();
  const run = new StdioTransport(body, { input, output, logger: () => {} }).run();
  input.write(
    `${JSON.stringify({
      type: "body.handshake_ack",
      protocol_version: "om-body/0-beta",
      body_id: "dummy_ts_body",
      negotiated_media_streams: [],
      negotiated_max_rate_hz: 5,
      heartbeat_ms: 15_000,
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 30));

  // Bump motor control revision without holding (simulates local reflex preemption).
  body.control.invalidate();
  const staleRev = body.control.revision - 1;
  for (const [callId, toolName] of [
    ["c_ro_drift", "query"],
    ["c_na_drift", "chat"],
    ["c_phys_drift", "act"],
  ] as const) {
    input.write(
      `${JSON.stringify({
        type: "body.invoke_tool",
        control_revision: staleRev,
        call_id: callId,
        tool_name: toolName,
        args: {},
        timeout_ms: 5000,
      })}\n`,
    );
  }
  await new Promise((r) => setTimeout(r, 60));

  // Enter emergency_hold -> read_only still works; non_actuating & physical tools are blocked.
  input.write(
    `${JSON.stringify({
      type: "body.control",
      mode: "emergency_hold",
      directive_revision: 1,
      reason: "test emergency",
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 40));
  for (const [callId, toolName] of [
    ["c_ro_held", "query"],
    ["c_na_held", "chat"],
    ["c_phys_held", "act"],
  ] as const) {
    input.write(
      `${JSON.stringify({
        type: "body.invoke_tool",
        control_revision: body.control.revision,
        call_id: callId,
        tool_name: toolName,
        args: {},
        timeout_ms: 5000,
      })}\n`,
    );
  }
  await new Promise((r) => setTimeout(r, 60));
  input.end();
  await run;

  expect(invoked).toEqual(["c_ro_drift", "c_na_drift", "c_ro_held"]);
  const resultByCallId = new Map(
    emitted
      .filter((m) => m["type"] === "body.tool_result")
      .map((m) => [m["call_id"] as string, m["is_error"] as boolean]),
  );
  expect(resultByCallId.get("c_ro_drift")).toBe(false);
  expect(resultByCallId.get("c_na_drift")).toBe(false);
  expect(resultByCallId.get("c_phys_drift")).toBe(true);
  expect(resultByCallId.get("c_ro_held")).toBe(false);
  expect(resultByCallId.get("c_na_held")).toBe(true);
  expect(resultByCallId.get("c_phys_held")).toBe(true);
});

it("serializes mutating invoke_tool admission behind queued soft_pause without blocking later emergency preemption", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const emitted: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const s = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (s) emitted.push(JSON.parse(s) as Record<string, unknown>);
      nl = buf.indexOf("\n");
    }
  });

  const order: string[] = [];
  let releaseTool2!: () => void;
  const tool2Wait = new Promise<void>((resolve) => {
    releaseTool2 = resolve;
  });

  class OrderingBody extends DummyBody {
    override buildHandshake() {
      return {
        ...super.buildHandshake(),
        domain_tools: [
          {
            name: "act",
            description: "Physical motor tool",
            params_schema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      };
    }
    override async onControl(cmd: import("../src/contract.js").BodyControlCommand) {
      order.push(`control_start:${cmd.mode}`);
      if (cmd.mode === "soft_pause") {
        await new Promise((r) => setTimeout(r, 60));
      }
      order.push(`control_done:${cmd.mode}`);
    }
    override async onInvokeTool(
      toolCmd: BodyInvokeToolCommand,
      _session: import("../src/adapter.js").BodySessionHandle,
      cancel: import("../src/adapter.js").ToolCancelToken,
    ) {
      order.push(`tool_start:${toolCmd.call_id}`);
      if (toolCmd.call_id === "after_pause") {
        expect(cancel.isCancelled).toBe(false);
        return {
          result: {
            call_id: toolCmd.call_id,
            is_error: false,
            parts: [{ kind: "text" as const, text: "completed_cleanly" }],
          },
        };
      }
      cancel.signal.addEventListener(
        "abort",
        () => {
          order.push(`tool_cancelled:${toolCmd.call_id}`);
          releaseTool2();
        },
        { once: true },
      );
      await tool2Wait;
      return {
        result: {
          call_id: toolCmd.call_id,
          is_error: cancel.isCancelled,
          parts: [{ kind: "text" as const, text: cancel.reason ?? "done" }],
        },
      };
    }
  }

  const body = new OrderingBody();
  const run = new StdioTransport(body, { input, output, logger: () => {} }).run();
  input.write(
    `${JSON.stringify({
      type: "body.handshake_ack",
      protocol_version: "om-body/0-beta",
      body_id: "dummy_ts_body",
      negotiated_media_streams: [],
      negotiated_max_rate_hz: 5,
      heartbeat_ms: 15_000,
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  // Send slow soft_pause immediately followed by invoke_tool carrying the post-pause revision.
  // Before the barrier fix, invoke_tool jumped ahead of soft_pause and got cancelled mid-flight.
  input.write(
    `${JSON.stringify({
      type: "body.control",
      mode: "soft_pause",
      directive_revision: 1,
      reason: "pause before move",
    })}\n`,
  );
  input.write(
    `${JSON.stringify({
      type: "body.invoke_tool",
      control_revision: 1,
      call_id: "after_pause",
      tool_name: "act",
      args: {},
      timeout_ms: 5000,
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 120));

  // Now start a long-running tool and verify a LATER emergency_hold still preempts it immediately.
  input.write(
    `${JSON.stringify({
      type: "body.invoke_tool",
      control_revision: 1,
      call_id: "preempt_me",
      tool_name: "act",
      args: {},
      timeout_ms: 5000,
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 25));
  input.write(
    `${JSON.stringify({
      type: "body.control",
      mode: "emergency_hold",
      directive_revision: 2,
      reason: "urgent hazard",
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 60));
  input.end();
  await run;

  expect(order).toEqual([
    "control_start:soft_pause",
    "control_done:soft_pause",
    "tool_start:after_pause",
    "tool_start:preempt_me",
    "tool_cancelled:preempt_me",
    "control_start:emergency_hold",
    "control_done:emergency_hold",
  ]);
  const afterPauseRes = emitted.find(
    (m) => m["type"] === "body.tool_result" && m["call_id"] === "after_pause",
  );
  expect(afterPauseRes?.["is_error"]).toBe(false);
});

it("BodyEvent alert supports optional cooldown_secs override", async () => {
  const { BodyEventSchema, toEventWire } = await import("../src/contract.js");
  const wire = toEventWire({
    event_kind: "alert",
    code: "interactive_turn",
    urgency: "high",
    halt_cerebellum: false,
    cooldown_secs: 1,
    summary: "It's your turn.",
  });
  expect(wire["cooldown_secs"]).toBe(1);
  const withoutOverride = toEventWire({
    event_kind: "alert",
    code: "low_health_danger",
    urgency: "high",
    halt_cerebellum: false,
    summary: "Low HP",
  });
  expect("cooldown_secs" in withoutOverride).toBe(false);
  expect(() =>
    BodyEventSchema.parse({
      event_kind: "alert",
      code: "bad",
      cooldown_secs: -1,
      summary: "neg",
    }),
  ).toThrow();
});
