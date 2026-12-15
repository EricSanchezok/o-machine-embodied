/**
 * `ReverseWsClient` and `StdioTransport` runners for `om-body/0-beta` Body Adapters.
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import WebSocket from "ws";

import {
  attachmentToFrameRef,
  type BinaryMediaAttachment,
  type BodyAdapter,
  type BodySessionHandle,
  type ToolCancelToken,
  unixNowMs,
} from "./adapter.js";
import {
  BodyActivityEventSchema,
  BodyExecuteCommandSchema,
  BodyHandshakeAckSchema,
  BodyInvokeToolCommandSchema,
  BodyPerceptionFrameSchema,
  BodySenseRequestSchema,
  BodyControlCommandSchema,
  BodyProjectionContextSchema,
  BodyToolCancelCommandSchema,
  type BodyEvent,
  type BodyHandshake,
  type BodyHandshakeAck,
  type BodyPerceptionFrame,
  textPart,
  toEventWire,
  toExecuteAckWire,
  toHandshakeWire,
  toPerceptionWire,
  toToolResultWire,
} from "./contract.js";
import { encodeOmbfFrame, MediaKindByte } from "./ombf.js";

interface WireSender {
  readonly supportsBinary: boolean;
  sendJson(payload: Record<string, unknown>): Promise<void>;
  sendBinary(data: Buffer): Promise<void>;
}

function makeCancelToken(controller: AbortController): {
  token: ToolCancelToken;
  cancel: (reason: string) => void;
} {
  let cancelReason: string | undefined;
  return {
    token: {
      get signal() {
        return controller.signal;
      },
      get isCancelled() {
        return controller.signal.aborted;
      },
      get reason() {
        return cancelReason;
      },
    },
    cancel(reason: string) {
      cancelReason = reason;
      if (!controller.signal.aborted) {
        controller.abort(new Error(reason));
      }
    },
  };
}

function attachMediaToFrame(
  frame: BodyPerceptionFrame,
  attachments: readonly BinaryMediaAttachment[] | undefined,
  inlineBase64: boolean,
): BodyPerceptionFrame {
  if (!attachments || attachments.length === 0) {
    return frame;
  }
  const existing = new Set((frame.frames ?? []).map((f) => f.frame_id));
  const merged = [...(frame.frames ?? [])];
  for (const att of attachments) {
    if (!existing.has(att.frameId)) {
      merged.push(attachmentToFrameRef(att, inlineBase64));
      existing.add(att.frameId);
    }
  }
  return { ...frame, frames: merged };
}

class SessionController implements BodySessionHandle {
  readonly negotiatedRateHz: number;
  readonly negotiatedStreams: readonly string[];
  private lastCommandSequence = -1;
  private readonly sentPerceptions = new Map<number, number>();

  private directiveRevision = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private controlChain: Promise<void> = Promise.resolve();
  private readonly activeTools = new Map<string, (reason: string) => void>();
  private readonly pendingToolCancels = new Map<string, string | null>();
  private readonly readOnlyTools: ReadonlySet<string>;
  private readonly nonActuatingTools: ReadonlySet<string>;

  constructor(
    private readonly adapter: BodyAdapter,
    private readonly sender: WireSender,
    handshake: BodyHandshake,
    ack: BodyHandshakeAck,
  ) {
    adapter.control.connect(handshake);
    this.negotiatedRateHz = ack.negotiated_max_rate_hz;
    this.negotiatedStreams = ack.negotiated_media_streams;
    this.readOnlyTools = new Set(
      (handshake.domain_tools ?? [])
        .filter((tool) => tool.effect?.type === "read_only")
        .map((tool) => tool.name),
    );
    this.nonActuatingTools = new Set(handshake.non_actuating_tools ?? []);
  }

  private enqueueOrdered(fn: () => Promise<void>): Promise<void> {
    const next = this.controlChain.then(fn, fn);
    this.controlChain = next.catch(() => {});
    return next;
  }

  private recordPerception(frame: BodyPerceptionFrame): void {
    this.sentPerceptions.set(frame.sequence, frame.control_revision);
    if (this.sentPerceptions.size > 256) {
      this.sentPerceptions.delete(this.sentPerceptions.keys().next().value!);
    }
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => {});
    return next;
  }

  private async writeAttachments(attachments?: readonly BinaryMediaAttachment[]): Promise<void> {
    if (!attachments || attachments.length === 0 || !this.sender.supportsBinary) {
      return;
    }
    for (const att of attachments) {
      const bin = encodeOmbfFrame(
        att.mediaKind ?? MediaKindByte.Image,
        {
          frame_id: att.frameId,
          stream_id: att.streamId,
          sequence: att.sequence,
          timestamp_ms: att.timestampMs,
          mime: att.mime,
          width: att.width,
          height: att.height,
        },
        att.payload,
      );
      await this.sender.sendBinary(bin);
    }
  }

  emitPerception(
    frame: BodyPerceptionFrame,
    attachments?: readonly BinaryMediaAttachment[],
  ): Promise<void> {
    const inlineBase64 = !this.sender.supportsBinary;
    const prepared = attachMediaToFrame(frame, attachments, inlineBase64);
    const wire = toPerceptionWire(prepared);
    return this.enqueueWrite(async () => {
      this.recordPerception(prepared);
      await this.writeAttachments(attachments);
      await this.sender.sendJson(wire);
    });
  }

  emitEvent(event: BodyEvent, attachments?: readonly BinaryMediaAttachment[]): Promise<void> {
    let preparedEvent: BodyEvent = event;
    if (
      !this.sender.supportsBinary &&
      attachments &&
      attachments.length > 0 &&
      (event.event_kind === "emergency" || event.event_kind === "alert")
    ) {
      const matched = event.frame_id
        ? attachments.find((a) => a.frameId === event.frame_id) ?? attachments[0]
        : attachments[0];
      if (matched) {
        preparedEvent = {
          ...event,
          frame_id: event.frame_id ?? matched.frameId,
          frame: attachmentToFrameRef(matched, true),
        };
      }
    }
    const wire = toEventWire(preparedEvent);
    return this.enqueueWrite(async () => {
      await this.writeAttachments(attachments);
      await this.sender.sendJson(wire);
    });
  }

  emitToolProgress(callId: string, message?: string): Promise<void> {
    const payload: Record<string, unknown> = {
      type: "body.tool_progress",
      call_id: callId,
    };
    if (message !== undefined) {
      payload["message"] = message;
    }
    return this.enqueueWrite(() => this.sender.sendJson(payload));
  }

  cancelAllTools(reason: string): void {
    for (const [, cancel] of this.activeTools) {
      cancel(reason);
    }
    this.activeTools.clear();
  }

  async handleOutboundMessage(msg: Record<string, unknown>): Promise<void> {
    const msgType = msg["type"];
    switch (msgType) {
      case "body.ping": {
        const ts = typeof msg["timestamp_ms"] === "number" ? msg["timestamp_ms"] : unixNowMs();
        await this.enqueueWrite(() =>
          this.sender.sendJson({ type: "body.pong", timestamp_ms: ts }),
        );
        return;
      }

      case "body.projection_context": {
        const context = BodyProjectionContextSchema.parse(msg);
        await this.enqueueOrdered(async () => {
          if (context.directive_revision < this.directiveRevision || this.adapter.control.held) {
            return;
          }
          if (!this.adapter.onProjectionContext) throw new Error("Unexpected projection context");
          this.directiveRevision = context.directive_revision;
          await this.adapter.onProjectionContext(context);
        });
        return;
      }

      case "body.execute": {
        const cmd = BodyExecuteCommandSchema.parse(msg);
        await this.enqueueOrdered(async () => {
          const stale =
            cmd.sequence <= this.lastCommandSequence ||
            cmd.directive_revision < this.directiveRevision ||
            cmd.control_revision !== this.adapter.control.revision ||
            this.sentPerceptions.get(cmd.source_perception_sequence) !== cmd.control_revision ||
            (cmd.valid_until_ms > 0 && unixNowMs() > cmd.valid_until_ms);
          this.lastCommandSequence = Math.max(cmd.sequence, this.lastCommandSequence);
          if (stale || this.adapter.control.held) {
            await this.enqueueWrite(() =>
              this.sender.sendJson(
                toExecuteAckWire({
                  sequence: cmd.sequence,
                  status: stale ? "stale_dropped" : "safety_rejected",
                  reason: stale ? "Expired or superseded command" : "Control is held",
                }),
              ),
            );
            return;
          }
          this.directiveRevision = cmd.directive_revision;
          const ack = await this.adapter.onExecute(cmd);
          await this.enqueueWrite(() => this.sender.sendJson(toExecuteAckWire(ack)));
        });
        return;
      }

      case "body.control": {
        const cmd = BodyControlCommandSchema.parse(msg);
        await this.enqueueOrdered(async () => {
          if (cmd.directive_revision < this.directiveRevision && cmd.mode === "release") return;
          this.directiveRevision = Math.max(cmd.directive_revision, this.directiveRevision);
          this.adapter.control.apply(cmd);
          this.cancelAllTools(cmd.reason);
          await this.adapter.onControl(cmd);
          const ack = {
            type: "body.control_ack",
            directive_revision: cmd.directive_revision,
            mode: cmd.mode,
            control_revision: this.adapter.control.revision,
            held: this.adapter.control.held,
          };
          await this.enqueueWrite(() => this.sender.sendJson(ack));
        });
        return;
      }

      case "body.sense": {
        const req = BodySenseRequestSchema.parse(msg);
        const { perception, attachments } = await this.adapter.onSense(req);
        const inlineBase64 = !this.sender.supportsBinary;
        const prepared = BodyPerceptionFrameSchema.parse(
          attachMediaToFrame(perception, attachments, inlineBase64),
        );
        await this.enqueueWrite(async () => {
          this.recordPerception(prepared);
          await this.writeAttachments(attachments);
          await this.sender.sendJson({
            type: "body.sense_result",
            request_id: req.request_id,
            perception: prepared,
          });
        });
        return;
      }

      case "body.invoke_tool": {
        const cmd = BodyInvokeToolCommandSchema.parse(msg);
        const isReadOnly = this.readOnlyTools.has(cmd.tool_name);
        const isNonActuating = this.nonActuatingTools.has(cmd.tool_name);
        const admitAndStart = async (): Promise<void> => {
          const earlyCancelReason = this.pendingToolCancels.get(cmd.call_id);
          this.pendingToolCancels.delete(cmd.call_id);
          if (earlyCancelReason !== undefined && earlyCancelReason !== null) {
            await this.enqueueWrite(() =>
              this.sender.sendJson(
                toToolResultWire({
                  call_id: cmd.call_id,
                  is_error: true,
                  parts: [textPart(earlyCancelReason)],
                }),
              ),
            );
            return;
          }
          const blockedByHold = !isReadOnly && this.adapter.control.held;
          const blockedByRevision =
            !isReadOnly &&
            !isNonActuating &&
            cmd.control_revision !== this.adapter.control.revision;
          if (blockedByHold || blockedByRevision) {
            await this.enqueueWrite(() =>
              this.sender.sendJson(
                toToolResultWire({
                  call_id: cmd.call_id,
                  is_error: true,
                  parts: [
                    {
                      kind: "text",
                      text: "Control changed. Check the current situation before acting.",
                    },
                  ],
                }),
              ),
            );
            return;
          }
          const controller = new AbortController();
          const { token, cancel } = makeCancelToken(controller);
          this.activeTools.set(cmd.call_id, cancel);

          const timeoutHandle = setTimeout(() => {
            cancel(`tool timeout after ${cmd.timeout_ms}ms`);
          }, cmd.timeout_ms);

          // Run asynchronously so concurrent ping/stop/tool_cancel frames are never blocked!
          void (async () => {
            try {
              const { result, attachments } = await this.adapter.onInvokeTool(cmd, this, token);
              const inlineBase64 = !this.sender.supportsBinary;
              const finalParts = [...(result.parts ?? [])];
              if (inlineBase64 && attachments && attachments.length > 0) {
                for (const part of finalParts) {
                  if (part.kind === "media" && !part.frame.data_base64) {
                    const found = attachments.find((a) => a.frameId === part.frame.frame_id);
                    if (found) {
                      part.frame = attachmentToFrameRef(found, true);
                    }
                  }
                }
              }
              const wire = toToolResultWire({
                call_id: cmd.call_id,
                parts: finalParts,
                is_error: result.is_error ?? false,
                ...(result.dialogue_watermark !== undefined
                  ? { dialogue_watermark: result.dialogue_watermark }
                  : {}),
              });
              await this.enqueueWrite(async () => {
                await this.writeAttachments(attachments);
                await this.sender.sendJson(wire);
              });
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              const wire = toToolResultWire({
                call_id: cmd.call_id,
                parts: [textPart(errMsg)],
                is_error: true,
              });
              await this.enqueueWrite(() => this.sender.sendJson(wire)).catch(() => {});
            } finally {
              clearTimeout(timeoutHandle);
              this.activeTools.delete(cmd.call_id);
            }
          })();
        };

        if (isReadOnly) {
          await admitAndStart();
        } else {
          // Serialize mutating tool admission strictly in receive order behind prior `body.control`
          // frames so a queued `soft_pause`/`release` finishes before admission (and cannot cancel
          // a newer tool), while tool execution itself stays detached so later controls preempt it.
          this.pendingToolCancels.set(cmd.call_id, null);
          await this.enqueueOrdered(admitAndStart);
        }
        return;
      }

      case "body.tool_cancel": {
        const cmd = BodyToolCancelCommandSchema.parse(msg);
        const cancelFn = this.activeTools.get(cmd.call_id);
        if (cancelFn) {
          cancelFn(cmd.reason);
        } else if (this.pendingToolCancels.has(cmd.call_id)) {
          this.pendingToolCancels.set(cmd.call_id, cmd.reason);
        }
        return;
      }

      case "body.activity": {
        if (!this.adapter.onActivity) return;
        const parsed = BodyActivityEventSchema.safeParse(msg);
        if (!parsed.success) return;
        try {
          await this.adapter.onActivity(parsed.data);
        } catch {
          // Sideband telemetry is strictly best-effort and never breaks transport ordering.
        }
        return;
      }

      default:
        return;
    }
  }
}

export interface ReverseWsOptions {
  wsUrl: string;
  bearerToken: string;
  reconnect?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  handshakeTimeoutMs?: number;
  logger?: (msg: string) => void;
}

export class ReverseWsClient {
  private readonly reconnect: boolean;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly adapter: BodyAdapter,
    private readonly options: ReverseWsOptions,
  ) {
    this.reconnect = options.reconnect ?? true;
    this.initialBackoffMs = options.initialBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
    this.log = options.logger ?? ((m) => console.error(`[om-body-sdk] ${m}`));
  }

  async run(stopSignal?: AbortSignal): Promise<void> {
    let backoffMs = this.initialBackoffMs;

    while (!stopSignal?.aborted) {
      try {
        await this.runSingleConnection(stopSignal);
        backoffMs = this.initialBackoffMs;
      } catch (err) {
        if (stopSignal?.aborted) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        this.log(`Reverse-WS session ended: ${message}`);
      }

      if (!this.reconnect || stopSignal?.aborted) {
        return;
      }

      this.log(`Reconnecting to ${this.options.wsUrl} in ${backoffMs}ms...`);
      await sleepAbortable(backoffMs, stopSignal);
      backoffMs = Math.min(backoffMs * 2, this.maxBackoffMs);
    }
  }

  private async runSingleConnection(stopSignal?: AbortSignal): Promise<void> {
    const ws = new WebSocket(this.options.wsUrl, {
      headers: {
        Authorization: `Bearer ${this.options.bearerToken}`,
      },
    });

    // Attach a single persistent error listener for the full WebSocket lifetime so
    // transient socket errors during handshake or teardown never become uncaught exceptions.
    let activeErrorHandler: ((err: Error) => void) | null = null;
    ws.on("error", (err: Error) => {
      if (activeErrorHandler) {
        activeErrorHandler(err);
      } else {
        this.log(`WebSocket error: ${err.message}`);
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        cleanup();
        ws.terminate();
        reject(new Error("aborted before open"));
      };
      const cleanup = () => {
        ws.off("open", onOpen);
        if (activeErrorHandler === onError) activeErrorHandler = null;
        stopSignal?.removeEventListener("abort", onAbort);
      };
      ws.once("open", onOpen);
      activeErrorHandler = onError;
      stopSignal?.addEventListener("abort", onAbort, { once: true });
    });

    const sender: WireSender = {
      supportsBinary: true,
      sendJson(payload) {
        return new Promise<void>((resolve, reject) => {
          if (ws.readyState !== WebSocket.OPEN) {
            reject(new Error("WebSocket not open"));
            return;
          }
          ws.send(JSON.stringify(payload), (err) => (err ? reject(err) : resolve()));
        });
      },
      sendBinary(data) {
        return new Promise<void>((resolve, reject) => {
          if (ws.readyState !== WebSocket.OPEN) {
            reject(new Error("WebSocket not open"));
            return;
          }
          ws.send(data, { binary: true }, (err) => (err ? reject(err) : resolve()));
        });
      },
    };

    // Attach a single message listener BEFORE sending `body.handshake` so frames
    // arriving in the same TCP segment immediately after `body.handshake_ack` are never lost.
    let session: SessionController | null = null;
    const queuedAfterAck: Record<string, unknown>[] = [];
    const dispatchParsed = (parsed: Record<string, unknown>) => {
      if (!session) {
        queuedAfterAck.push(parsed);
        return;
      }
      void session.handleOutboundMessage(parsed).catch((err) => {
        this.log(
          `outbound dispatch error (${String(parsed["type"])}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    };

    const handshake = this.adapter.buildHandshake();
    const handshakeWire = toHandshakeWire(handshake);
    let ackResolved = false;
    const ackPromise = new Promise<BodyHandshakeAck>((resolve, reject) => {
      const failAck = (err: Error) => {
        if (ackResolved) return;
        ackResolved = true;
        clearTimeout(timer);
        ws.off("close", onEarlyClose);
        if (activeErrorHandler === failAck) activeErrorHandler = null;
        reject(err);
      };
      const onEarlyClose = (code: number, reasonBuf: Buffer) => {
        const reason = reasonBuf.toString("utf8") || `code=${code}`;
        failAck(new Error(`ws closed before handshake_ack: ${reason}`));
      };
      const timer = setTimeout(() => {
        failAck(new Error(`handshake_ack timeout after ${this.handshakeTimeoutMs}ms`));
      }, this.handshakeTimeoutMs);

      activeErrorHandler = failAck;
      ws.once("close", onEarlyClose);

      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        } catch (err) {
          this.log(`invalid inbound JSON: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (!ackResolved) {
          ackResolved = true;
          clearTimeout(timer);
          ws.off("close", onEarlyClose);
          if (activeErrorHandler === failAck) activeErrorHandler = null;
          if (parsed["type"] === "body.handshake_error") {
            reject(
              new Error(
                `handshake rejected (${String(parsed["code"])}): ${String(parsed["message"])}`,
              ),
            );
            return;
          }
          if (parsed["type"] !== "body.handshake_ack") {
            reject(new Error(`expected body.handshake_ack, got ${String(parsed["type"])}`));
            return;
          }
          try {
            resolve(BodyHandshakeAckSchema.parse(parsed));
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }
        dispatchParsed(parsed);
      });
    });

    try {
      await sender.sendJson(handshakeWire);
    } catch (err) {
      ws.terminate();
      throw err;
    }
    const ack = await ackPromise;

    session = new SessionController(this.adapter, sender, handshake, ack);
    for (const queued of queuedAfterAck.splice(0)) {
      dispatchParsed(queued);
    }

    const bgAbort = new AbortController();

    const onOuterAbort = () => {
      bgAbort.abort();
      ws.close(1000, "shutdown");
    };
    stopSignal?.addEventListener("abort", onOuterAbort, { once: true });

    const bgPromise = this.adapter.runBackground(ack, session, bgAbort.signal).catch((err) => {
      this.log(`runBackground error: ${err instanceof Error ? err.message : String(err)}`);
    });

    let disconnected = false;
    const disconnectOnce = (reason: string): Promise<void> => {
      if (disconnected) return Promise.resolve();
      disconnected = true;
      bgAbort.abort();
      session?.cancelAllTools(reason);
      this.adapter.control.disconnect();
      return this.adapter.onDisconnected(reason).catch((err) => {
        this.log(`onDisconnected error: ${err instanceof Error ? err.message : String(err)}`);
      });
    };

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onClose = (code: number, reasonBuf: Buffer) => {
          if (settled) return;
          settled = true;
          activeErrorHandler = null;
          const reason = reasonBuf.toString("utf8") || `code=${code}`;
          void disconnectOnce(`ws closed: ${reason}`).finally(() => resolve());
        };
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          activeErrorHandler = null;
          ws.off("close", onClose);
          void disconnectOnce(`ws error: ${err.message}`).finally(() => reject(err));
        };
        activeErrorHandler = onError;
        ws.once("close", onClose);
      });
    } finally {
      activeErrorHandler = null;
      stopSignal?.removeEventListener("abort", onOuterAbort);
      bgAbort.abort();
      await bgPromise;
    }
  }
}

export interface StdioTransportOptions {
  input?: Readable;
  output?: Writable;
  logger?: (msg: string) => void;
}

/**
 * Line-delimited NDJSON `stdio` transport for local managed subprocesses.
 * Uses inline base64 fallback for media frames and logs strictly to `stderr`.
 */
export class StdioTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly adapter: BodyAdapter,
    options: StdioTransportOptions = {},
  ) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.log = options.logger ?? ((m) => console.error(`[om-body-sdk:stdio] ${m}`));
  }

  async run(stopSignal?: AbortSignal): Promise<void> {
    const sender: WireSender = {
      supportsBinary: false,
      sendJson: (payload) =>
        new Promise<void>((resolve, reject) => {
          this.output.write(`${JSON.stringify(payload)}\n`, "utf8", (err) =>
            err ? reject(err) : resolve(),
          );
        }),
      sendBinary: async () => {
        // Stdio uses inline base64 inside JSON envelopes.
      },
    };

    const rl = createInterface({ input: this.input, crlfDelay: Infinity });
    const lineIterator = rl[Symbol.asyncIterator]();

    const handshake = this.adapter.buildHandshake();
    await sender.sendJson(toHandshakeWire(handshake));

    const first = await lineIterator.next();
    if (first.done) {
      rl.close();
      throw new Error("stdio closed before body.handshake_ack");
    }
    const firstMsg = JSON.parse(first.value) as Record<string, unknown>;
    if (firstMsg["type"] === "body.handshake_error") {
      rl.close();
      throw new Error(
        `handshake rejected (${String(firstMsg["code"])}): ${String(firstMsg["message"])}`,
      );
    }
    if (firstMsg["type"] !== "body.handshake_ack") {
      rl.close();
      throw new Error(`expected body.handshake_ack, got ${String(firstMsg["type"])}`);
    }
    const ack = BodyHandshakeAckSchema.parse(firstMsg);

    const session = new SessionController(this.adapter, sender, handshake, ack);
    const bgAbort = new AbortController();
    const onAbort = () => {
      bgAbort.abort();
      rl.close();
    };
    stopSignal?.addEventListener("abort", onAbort, { once: true });

    const bgPromise = this.adapter.runBackground(ack, session, bgAbort.signal).catch((err) => {
      this.log(`runBackground error: ${err instanceof Error ? err.message : String(err)}`);
    });

    try {
      while (!stopSignal?.aborted) {
        const next = await lineIterator.next();
        if (next.done) break;
        const trimmed = next.value.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          // A slow camera read must leave the control channel responsive.
          const pending = session.handleOutboundMessage(parsed);
          if (parsed["type"] === "body.sense") {
            void pending.catch((error) => this.log(`sense error: ${String(error)}`));
          } else {
            await pending;
          }
        } catch (err) {
          this.log(`stdio dispatch error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      stopSignal?.removeEventListener("abort", onAbort);
      bgAbort.abort();
      session.cancelAllTools("stdio closed");
      rl.close();
      this.adapter.control.disconnect();
      await this.adapter.onDisconnected("stdio closed");
      await bgPromise;
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
