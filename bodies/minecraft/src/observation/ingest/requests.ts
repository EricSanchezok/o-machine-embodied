import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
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

/** Compiled serializers need not expose their schema. Use the negotiated protocol
 * mapping in that case. Unknown opcodes are ignored rather than decoded by guesswork. */
function outboundNames(bot: Bot, serializer: unknown, state: string) {
  type Schema = { types?: { packet?: unknown } };
  const protocol = getMinecraftRegistry(bot).protocol as Record<string, { toServer?: Schema }>;
  const packet = (serializer as Schema)?.types?.packet ?? protocol?.[state]?.toServer?.types?.packet;
  const names = new Map<number, string>();
  const fields = Array.isArray(packet) ? packet[1] : null;
  if (!Array.isArray(fields)) return names;
  const mapping = fields.find((f) => f?.name === "name")?.type?.[1]?.mappings;
  for (const [id, name] of Object.entries(mapping ?? {})) {
    if (typeof name === "string" && Number.isInteger(Number(id))) names.set(Number(id), name);
  }
  return names;
}

export function observeClientRequests(bot: Bot, store: ObservationStore, redactor: SecretRedactor) {
  const client = bot._client;
  const connection = store.connection;
  let stream: typeof client.serializer | undefined;
  let names = new Map<number, string>();

  const capture = (frame: Buffer) => {
    if (!stream || store.connection !== connection || frame.length === 0) return;
    const packetId = readVarInt(frame);
    if (packetId === null) return;
    const kind = names.get(packetId);
    if (kind !== "tab_complete" && kind !== "resource_pack_receive" && kind !== "window_click") return;
    try {
      const { name, params } = stream.proto.parsePacketBuffer("packet", frame).data;
      if (kind !== name) return;
      if (name === "window_click") {
        const active = bot.currentWindow;
        if (!active || active.id !== params.windowId || !Array.isArray(params.changedSlots)) return;
        const locations = params.changedSlots.map((slot: { location: number }) => slot.location);
        store.inventory.predictClick(active.id, locations);
        store.record("window_prediction", { windowId: active.id, slots: locations }, "client", true);
        return;
      }
      if (name === "tab_complete") {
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
      if (name === "resource_pack_receive") {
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
    names.clear();
    if (!["play", "configuration"].includes(client.state)) return;
    stream = client.serializer;
    if (!stream) return;
    names = outboundNames(bot, stream.proto, client.state);
    stream.on("data", capture);
  };

  client.on("state", bind);
  bind();
  return () => {
    client.off("state", bind);
    stream?.off("data", capture);
  };
}
