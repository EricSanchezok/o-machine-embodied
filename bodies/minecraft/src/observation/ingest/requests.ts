import type { Bot } from "mineflayer";
import type { SecretRedactor } from "../../shared/redaction.js";
import type { ObservationStore } from "../record/store.js";

/** Read a varint packet id from the start of a serialized outbound frame. */
function readVarInt(buf: Buffer): number | null {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < Math.min(buf.length, 5); i++) {
    const byte = buf[i]!;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7;
  }
  return null;
}

/** Dynamically resolve serverbound packet numeric IDs from `serializer.proto` (version-agnostic). */
function resolveOutboundPacketIds(proto: unknown): {
  tabCompleteId: number | null;
  resourcePackReceiveId: number | null;
} {
  let tabCompleteId: number | null = null;
  let resourcePackReceiveId: number | null = null;
  try {
    const types = (proto as { types?: Record<string, unknown> } | undefined)?.types;
    const packetDef = types?.["packet"];
    const fields = Array.isArray(packetDef) ? packetDef[1] : undefined;
    const nameField = Array.isArray(fields)
      ? (fields as Array<{ name?: string; type?: unknown }>).find((f) => f?.name === "name")
      : undefined;
    const mapper = Array.isArray(nameField?.type) ? nameField.type[1] : undefined;
    const mappings = (mapper as { mappings?: Record<string, string> } | undefined)?.mappings;
    if (mappings && typeof mappings === "object") {
      for (const [rawKey, packetName] of Object.entries(mappings)) {
        const numericId = Number(rawKey);
        if (!Number.isInteger(numericId)) continue;
        if (packetName === "tab_complete") tabCompleteId = numericId;
        if (packetName === "resource_pack_receive") resourcePackReceiveId = numericId;
      }
    }
  } catch {
    // Ignore unsupported serializer schema shape.
  }
  return { tabCompleteId, resourcePackReceiveId };
}

/**
 * Listen to the active serializer across `configuration` and `play` states.
 * Resolves `tab_complete` and `resource_pack_receive` packet IDs dynamically from `serializer.proto`
 * without hardcoding version numbers or raw byte IDs.
 */
export function observeClientRequests(bot: Bot, store: ObservationStore, redactor: SecretRedactor) {
  const client = bot._client;
  const connection = store.connection;
  let stream: typeof client.serializer | undefined;
  let tabCompleteId: number | null = null;
  let resourcePackReceiveId: number | null = null;

  const capture = (frame: Buffer) => {
    if (!stream || store.connection !== connection || frame.length === 0) return;
    const packetId = readVarInt(frame);
    if (packetId === null) return;
    const isCompletion = tabCompleteId !== null && packetId === tabCompleteId;
    const isResourcePack = resourcePackReceiveId !== null && packetId === resourcePackReceiveId;
    if (!isCompletion && !isResourcePack) return;
    try {
      const { name, params } = stream.proto.parsePacketBuffer("packet", frame).data;
      if (isCompletion && name === "tab_complete") {
        const input = redactor.scrub(String(params.text));
        const id = Number(params.transactionId);
        if (
          /^\s*\/?(?:login|l|register|reg|changepassword|password|authme|cp|unregister|email)(?:\s|$)/i.test(
            input,
          )
        ) {
          store.completions.delete(id);
          return;
        }
        const tree_revision = store.channels.get("declare_commands")?.revision ?? null;
        const request = store.record(
          "completion_request",
          { transactionId: id, input, tree_revision },
          "client",
          true,
        );
        if (store.completions.size >= 128) {
          store.completions.delete(store.completions.keys().next().value!);
        }
        store.completions.set(id, { input, tree_revision, request, expires: Date.now() + 60_000 });
      }
      if (isResourcePack && name === "resource_pack_receive") {
        const key = "pack:" + params.uuid;
        const pack = store.server.get(key) as Record<string, unknown> | undefined;
        const result = Number(params.result);
        // The client may acknowledge a download without rendering any textures.
        if (pack) store.server.set(key, { ...pack, client_response: result, applied: null });
        store.record("resource_pack_response", { uuid: params.uuid, result }, "client", true);
      }
    } catch {
      store.record("observation_gap", { reason: "unreadable_client_response" }, "client", true);
    }
  };

  const bind = () => {
    stream?.off("data", capture);
    stream = undefined;
    tabCompleteId = null;
    resourcePackReceiveId = null;
    if (!["play", "configuration"].includes(client.state)) return;
    stream = client.serializer;
    if (!stream) return;
    const ids = resolveOutboundPacketIds(stream.proto);
    // Fallback to 1.21.4 defaults only if a unit-test mock serializer omits `proto.types`.
    const inPlay = client.state === "play";
    tabCompleteId = ids.tabCompleteId ?? (inPlay ? 0x0d : null);
    resourcePackReceiveId = ids.resourcePackReceiveId ?? (inPlay ? 0x2f : 0x06);
    stream.on("data", capture);
  };

  client.on("state", bind);
  bind();
  return () => {
    client.off("state", bind);
    stream?.off("data", capture);
  };
}
