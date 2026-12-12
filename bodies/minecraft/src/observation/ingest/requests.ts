import type { Bot } from "mineflayer";
import type { SecretRedactor } from "../../shared/redaction.js";
import type { ObservationStore } from "../record/store.js";

/**
 * Listen to the existing serializer, which changes between configuration and play.
 * Java 1.21.4 has one-byte packet ids for these two replies. Inspect only these
 * messages, without replacing write(), sending a request or retaining buffers.
 */
export function observeClientRequests(bot: Bot, store: ObservationStore, redactor: SecretRedactor) {
  const client = bot._client;
  const connection = store.connection;
  let stream: typeof client.serializer | undefined;
  let inPlay = false;
  const capture = (frame: Buffer) => {
    if (!stream || store.connection !== connection) return;
    const completion = inPlay && frame[0] === 0x0d;
    const response = frame[0] === (inPlay ? 0x2f : 0x06);
    if (!completion && !response) return;
    try {
      const { name, params } = stream.proto.parsePacketBuffer("packet", frame).data;
      if (completion && name === "tab_complete") {
        const input = redactor.scrub(String(params.text));
        const id = Number(params.transactionId);
        if (/^\s*\/?(?:login|l|register|reg|changepassword|password)(?:\s|$)/i.test(input)) {
          store.completions.delete(id);
          return;
        }
        const tree_revision = store.channels.get("declare_commands")?.revision ?? null;
        const request = store.record(
          "completion_request",
          { transactionId: id, input, tree_revision },
          "client",
        );
        if (store.completions.size >= 128)
          store.completions.delete(store.completions.keys().next().value!);
        store.completions.set(id, { input, tree_revision, request, expires: Date.now() + 60_000 });
      }
      if (response && name === "resource_pack_receive") {
        const key = "pack:" + params.uuid;
        const pack = store.server.get(key);
        const result = Number(params.result);
        // The client may acknowledge a download without rendering any textures.
        if (pack) store.server.set(key, { ...pack, client_response: result, applied: null });
        store.record("resource_pack_response", { uuid: params.uuid, result }, "client");
      }
    } catch {
      store.record("observation_gap", { reason: "unreadable_client_response" }, "client");
    }
  };
  const bind = () => {
    stream?.off("data", capture);
    stream = undefined;
    if (bot.version !== "1.21.4" || !["play", "configuration"].includes(client.state)) return;
    inPlay = client.state === "play";
    stream = client.serializer;
    stream?.on("data", capture);
  };
  client.on("state", bind);
  bind();
  return () => {
    client.off("state", bind);
    stream?.off("data", capture);
  };
}
