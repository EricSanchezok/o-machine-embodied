/**
 * Domain-agnostic Body Adapter interface, session handle, and helpers for `om-body/0-alpha`.
 */

import type {
  BodyEvent,
  BodyExecuteAck,
  BodyExecuteCommand,
  BodyHandshake,
  BodyHandshakeAck,
  BodyInvokeToolCommand,
  BodyPerceptionFrame,
  BodySenseRequest,
  BodyStopCommand,
  BodyToolResult,
  MediaFrameRef,
} from "./contract.js";
import { MediaKindByte } from "./ombf.js";

export function unixNowMs(): number {
  return Date.now();
}

export function resolveBearerToken(tokenEnv?: string, explicitToken?: string): string {
  if (explicitToken && explicitToken.trim()) {
    return explicitToken.trim();
  }
  if (tokenEnv) {
    const val = process.env[tokenEnv];
    if (val && val.trim()) {
      return val.trim();
    }
    throw new Error(`Bearer token env var '${tokenEnv}' is empty or unset`);
  }
  throw new Error("A Bearer token or tokenEnv is required for Reverse-WS transport");
}

export interface BinaryMediaAttachment {
  frameId: string;
  streamId: string;
  sequence: number;
  timestampMs: number;
  mime: string;
  payload: Uint8Array;
  width?: number;
  height?: number;
  mediaKind?: MediaKindByte;
}

export function attachmentToFrameRef(
  att: BinaryMediaAttachment,
  inlineBase64: boolean,
): MediaFrameRef {
  return {
    frame_id: att.frameId,
    stream_id: att.streamId,
    mime: att.mime,
    width: att.width,
    height: att.height,
    data_base64: inlineBase64 ? Buffer.from(att.payload).toString("base64") : undefined,
  };
}

export interface ToolCancelToken {
  readonly signal: AbortSignal;
  readonly isCancelled: boolean;
  readonly reason: string | undefined;
}

export interface BodySessionHandle {
  readonly negotiatedRateHz: number;
  readonly negotiatedStreams: readonly string[];
  emitPerception(
    frame: BodyPerceptionFrame,
    attachments?: readonly BinaryMediaAttachment[],
  ): Promise<void>;
  emitEvent(
    event: BodyEvent,
    attachments?: readonly BinaryMediaAttachment[],
  ): Promise<void>;
  emitToolProgress(callId: string, message?: string): Promise<void>;
}

export interface SenseResponse {
  perception: BodyPerceptionFrame;
  attachments?: BinaryMediaAttachment[];
}

export interface ToolResponse {
  result: BodyToolResult;
  attachments?: BinaryMediaAttachment[];
}

/**
 * Abstract base class implemented by TypeScript / Node.js Body Adapters.
 */
export abstract class BodyAdapter {
  abstract buildHandshake(): BodyHandshake;

  abstract onExecute(cmd: BodyExecuteCommand): Promise<BodyExecuteAck>;

  abstract onStop(cmd: BodyStopCommand): Promise<void>;

  abstract onSense(req: BodySenseRequest): Promise<SenseResponse>;

  abstract onInvokeTool(
    cmd: BodyInvokeToolCommand,
    session: BodySessionHandle,
    cancel: ToolCancelToken,
  ): Promise<ToolResponse>;

  /**
   * Optional background perception/event publisher active while connected.
   * Should exit promptly when `stopSignal` aborts.
   */
  async runBackground(
    _ack: BodyHandshakeAck,
    _session: BodySessionHandle,
    _stopSignal: AbortSignal,
  ): Promise<void> {
    // Default no-op for sense/tool-only bodies.
  }

  /**
   * Optional hook invoked when transport disconnects (safe-stop local actuators/pathfinding).
   */
  async onDisconnected(_reason: string): Promise<void> {
    // Default no-op.
  }
}
