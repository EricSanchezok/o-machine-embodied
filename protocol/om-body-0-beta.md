# `om-body/0-beta` Wire Protocol Reference

Language-agnostic reference for implementing an external **O-Machine Body Adapter** in any language (Python, TypeScript/Node, Java Minecraft Fabric Mod, C# Terraria tModLoader, C++ ROS 2, Rust).

Authoritative Rust source: `o-machine/extensions/embodied/src/contract/mod.rs` and `src/body/transport/frame.rs`.

## 1. Transports & Authentication

| Transport | Direction | Framing | Best For |
| --- | --- | --- | --- |
| **`reverse-ws`** (Primary) | Body dials `ws://<host>:9470/v1/body` with `Authorization: Bearer <token>` | Text JSON + Binary `OMBF` v1 | Game clients behind NAT, physical robots, remote simulators, browser apps |
| **`stdio`** | `oms-ext-embodied` spawns Body subprocess | Line-delimited NDJSON (inline base64 media fallback) | Local scripts, `uvx`/`npx` one-line managed Bodies |
| **`forward-ws`** | `oms-ext-embodied` dials `ws://<lan-body-url>` | Text JSON + Binary `OMBF` v1 | Always-on LAN simulator/robot servers |

## 2. JSON envelopes (`type`-tagged)

### Body -> `oms-ext-embodied`
1. `body.handshake` — First message after connect. Declares `protocol_version: "om-body/0-beta"`, `body_id` (`1..=64` ASCII `[a-zA-Z0-9._-]`, not `"none"`), `display_name`, optional `domain_interface` (`<name>@<major>.<minor>`, e.g. `"minecraft@1.0"`), optional `requires` (`InterfaceRequirement[]`, capability interface prerequisites required on the same Bot for this Body's dynamic domain-tool group; MUST include `workspace@1.0` with `"exec"` whenever any tool uses `surface: "cli_only"`), `supported_action_modes` (`discrete_choice` / `structured_command` / `action_chunk`), optional `supports_projection_context` (`bool`), optional `default_activity`, optional `cerebellum_guidance` (`1..=16_384` UTF-8 bytes, static Body-level domain intuition prepended verbatim to the KV-cached Cerebellum prompt prefix outside `<untrusted_body_telemetry>`), optional `action_space_spec`, `observation_schema`, `directive_params_schema` (`<= 64 KiB` valid JSON Schema object), `media_streams`, `decision_axes`, `escalation_codes`, `domain_tools` (each `params_schema` MUST declare `"additionalProperties": false` and may declare `effect` and `surface: "direct" | "cli_only"`), optional `non_actuating_tools` (names of declared `domain_tools` that mutate non-physical state without actuating Body motors and therefore do not suspend S1 motion or fail on motor-control revision changes), optional `tool_blob_inputs` (declarative `{ tool_name, arg_name, max_bytes?, allowed_mimes? }` bindings for host blob attachments), `skills` (`name` matching `^[a-z0-9]+(-[a-z0-9]+)*$`, `description`, single-file `content` and/or multi-file `files: Array<{ path, content, executable? }>` up to 256 files / 64 MiB total with a single unambiguous non-empty `SKILL.md` entry synced lexicographically into `$OMACHINE_SKILLS_DIR/<name>/`, plus optional `requires: InterfaceRequirement[]`), `disconnect_policy` (`stop` or `local_protection`), `require_safety_unlock`, optional `watchdog_ms`, optional `hysteresis_hint`, and `max_rate_hz`.
2. `body.perception` — Same-tick atomic observation: `{ type: "body.perception", sequence, control_revision, timestamp_ms, summary_text, state, tensors[], frames[], cues[], active_execution?, options[], projection? }`.
   - **Lobby / empty `options[]` behavior**: In `discrete_choice` mode, if a Body is temporarily in a lobby, menu, or scene transition and emits `options: []`, `oms-ext-embodied` cleanly skips remote Cerebellum invocation for that tick without recording `StepFailed` or tripping the circuit breaker.
   - **Optional `projection`**: `{ directive_revision, decision_axes[], topics: Record<string, BodyProjectionTopic>, suppress_confidence_escalation, request_directive_resume? }`, where each `BodyProjectionTopic` is `{ summary: string, urgency?: "normal"|"high"|"urgent", halt_cerebellum?: boolean }`.
   - A Body with `supports_projection_context` can set `projection.request_directive_resume` to true on a pushed frame after local actuation has settled. Use this for a time-sensitive response already permitted by the current directive when the Brain may still be reading results. Include live options and no active execution. The request expires with this frame. It grants no new permission, selects no action and never interrupts a running tool.
   - The receiver may release the reservation between physical calls for a current control and directive, a newer sequence and a sample captured after tool completion within two negotiated periods of the receiver clock. Clock mismatch can delay the handoff. Keep publishing fresh evidence. A hold or revoked assignment always wins. Absence, false and legacy receivers retain ordinary turn behavior. A read through `body.sense` cannot request a handoff.
3. `body.sense_result` — `{ type: "body.sense_result", request_id, perception }` replying to `body.sense`.
4. `body.execute_ack` — `{ type: "body.execute_ack", sequence, status: "accepted"|"deferred"|"stale_dropped"|"safety_rejected", reason? }`.
5. `body.tool_progress` / `body.tool_result` — Progress & multimodal parts (`{ kind: "text"|"media"|"json", ... }`, `is_error`, optional `dialogue_watermark` when Body's pre-commit `checkAction` gate surfaced newer dialogue) for `body.invoke_tool`.
6. `body.event` — Attributed `dialogue` carries a stable `batch_id` (`1..=64` ASCII `[a-zA-Z0-9._-]`), `pending` and 1–12 ordered `lines` with positive `sequence`, `received_at_ms`, `channel` (`"public"|"whisper"`, default `"public"`), optional `peer` (counterparty when `channel == "whisper"`), `speaker`, `text`, `relevant` (`bool`, default `true`, governing pre-commit `checkAction` dialogue gating), and `scene` (4 KiB per line). Keep public and whisper lines in separate batches and never leak whisper content into public logs or S1 cues. Pending means hold irreversible changes until the tail arrives. See [example](vectors/dialogue.json). Asynchronous hard events (`event_kind`: `emergency`, `alert` [supports `urgency`: `normal|high|urgent`, optional `halt_cerebellum: bool` to soft-pause `CerebellumActive -> ReadyIdle` without entering `EmergencyHold`, and optional `cooldown_secs: 0..=3600` to override the global per-code `escalation_cooldown_secs` for discrete turn/notice events], `execution_stuck`, `human_takeover`, `safety_lock_changed`).
7. `body.pong` — `{ type: "body.pong", timestamp_ms }` echoing `body.ping`.
8. `body.control_ack` — `{ type: "body.control_ack", mode, directive_revision, control_revision, held }` confirming effective local control.

### `oms-ext-embodied` -> Body
1. `body.handshake_ack` / `body.handshake_error`
2. `body.sense` — `{ type: "body.sense", request_id, include_media, stream_ids[] }`
3. `body.execute` — `{ type: "body.execute", directive_revision, control_revision, source_perception_sequence, sequence, valid_until_ms, payload: { mode: "discrete"|"action_chunk", ... } }`
4. `body.control` — `{ type: "body.control", mode: "soft_pause"|"emergency_hold"|"manual"|"safety_lock"|"release", directive_revision, reason }`
5. `body.invoke_tool` carries `call_id`, `tool_name`, schema-faithful `args`, optional out-of-band `blobs` map (`Record<BlobId, { blob_id, mime, name?, size_bytes, data_base64 }>` resolved from handshake `tool_blob_inputs` without mutating `args`), `control_revision`, optional `dialogue_watermark` (highest `Utterance.sequence` already visible to the Brain when this call was generated, enabling local pre-commit `checkAction` gating), and `timeout_ms`. `body.tool_cancel` addresses one call by `call_id`.
6. `body.ping` — `{ type: "body.ping", timestamp_ms }`
7. `body.projection_context` — `{ type: "body.projection_context", directive_revision, intent, rules[], params, created_at_ms, expires_at_ms? }` (sent only to Bodies advertising `supports_projection_context: true`).
8. `body.activity` — Optional fire-and-forget System-2 Brain activity milestone (`{ type: "body.activity", phase: "thinking"|"tool_running"|"responding"|"idle", turn_id?, tool_name?, tool_hint?, started_at_ms?, timestamp_ms }`) pushed strictly as one-way sideband telemetry (no acknowledgement, no control revision, no raw reasoning/transcript content). Bodies that omit `onActivity` ignore it silently.

### Control and evidence

Each Body supplies `control_revision` in every perception. Advance it when control passes to or returns from an override, on a control command, when local authority changes and on loss of the connection. Ordinary sensor updates retain the revision. The extension preserves the original revision and `source_perception_sequence` on each discrete or continuous decision. A tool invocation carries the revision current when dispatched. Command sequence, expiry and directive checks apply independently. Both SDKs verify the original sequence and revision against the last 256 published frame references in this connection, including sense replies. Unknown references yield `stale_dropped`. No media or perception contents are retained for this check.

Apply a control command in receive order. Report `body.control_ack` with the requested `mode` and `directive_revision`, resulting `control_revision` and effective `held`. A soft pause cancels work without clearing a hold. Manual control, safety lock and emergency hold prohibit autonomous input. Release leaves local interlocks in force. Cancel remote work on disconnect. Only a Body declaring local protection can initiate a protective action while disconnected, and only without a hold. Hardware protection always remains local.

A deferred command has not started and must not be queued. An accepted command alone proves no world effect. After interruption use the next observation to check the result before taking further action.

## 3. Zero-Base64 Binary Media Frame (`OMBF` v1)

Send binary WebSocket frames **before** the referencing `body.perception` / `body.sense_result` / `body.tool_result` JSON envelope:

```text
Offset  Size  Field
0..4    4 B   magic       = ASCII "OMBF" (0x4F 0x4D 0x42 0x46)
4       1 B   version     = 1 (uint8)
5       1 B   media_kind  = 1=Image, 2=Audio, 3=PointCloud, 4=Depth, 255=Custom
6..8    2 B   header_len  = big-endian uint16 (byte length of header_json)
8..8+H  H B   header_json = UTF-8 JSON MediaFrameHeader:
                            { frame_id, stream_id, sequence, timestamp_ms, mime, width?, height? }
8+H..   N B   payload     = raw binary media bytes (JPEG/PNG/WebP/etc., <= 16 MiB)
```

Canonical schemas & test vectors:
- Handshake schema: [schemas/body_handshake.schema.json](schemas/body_handshake.schema.json)
- Perception schema: [schemas/body_perception.schema.json](schemas/body_perception.schema.json)
- Golden vectors: [vectors/ombf_sample.json](vectors/ombf_sample.json), [vectors/handshake_sample.json](vectors/handshake_sample.json), [vectors/perception_sample.json](vectors/perception_sample.json)
- Compatibility matrix: [compatibility.md](compatibility.md)

### Contextual discrete activity

A discrete Body sets `supports_projection_context: true` in its handshake to opt into `body.projection_context` ([sample](vectors/projection_context_sample.json)) and `perception.projection.directive_revision` synchronization. Independently, a Body may also supply a non-empty `default_activity`: with a bound policy, a fresh unlocked lease starts this default activity; a directive replaces it; expiry permits default activity again; stop, manual takeover, safety lock, lease loss, or disconnect never authorize restart.

The ordered `BodyProjectionContext` message supplies `directive_revision`, `intent`, `rules`, `params`, `created_at_ms`, and optional `expires_at_ms` (omitting internal extension scheduling fields). Install before sending matching frames and ignore older revisions. A matching `perception.projection` (`BodyProjection`) echoes `directive_revision`, supplies `decision_axes` (each axis may declare optional `min_hold_ms` and `switch_margin` in `[0, 1]` for extension-side per-axis hysteresis), maps `topics` (`Record<string, BodyProjectionTopic>` where each topic carries `{ summary, urgency, halt_cerebellum }`), and may set `suppress_confidence_escalation: true` when emitting wide equal-value menus. This metadata stays outside observed state. Contextual decisions require the matching echo, the original perception, and the same control revision. A retained command outcome is distinct from an observed world effect. The Body must bind effectful actions to the original menu and recheck each effect at use time.

A tool that only inspects current state can declare `effect: {"type":"read_only"}` (or `deferrable` / `immediate` per O-Machine `CapabilityEffect`). Read-only invocations do not pause the motor loop and remain callable while control is held or safety-locked so the Brain can inspect sensors and diagnose hazards; tools listed in `non_actuating_tools` also avoid pausing S1 or failing on motor-control revision changes; motor-actuating tools retain exclusive execution.
