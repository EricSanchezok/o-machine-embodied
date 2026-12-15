# Minecraft private whisper isolation and pre-commit `checkAction` guard

Artifact-Version: 1
Status: Implemented

## Intent

Deliver private Minecraft whispers to System-2 Brain without leaking private text into public channels or System-1 cues, and intercept stale world/inventory-mutating Brain actions (`checkAction`) when newer relevant player dialogue arrives — while keeping S0 survival reflexes, S1 Cerebellum motion, combat primitives (`shoot`, `melee`, `reposition`, `retreat`), movement, chat, and distant unrelated chatter uninterrupted.

## Contract

1. **Private whisper ingestion & zero leakage**:
   - Parse vanilla `whisper` events and Paper / EssentialsX / CMI / localized whisper lines in `observation/decode/chat.ts`, strictly rejecting outgoing whisper echoes (`[me -> ...]`, `You whisper to ...`), neutralizing Mineflayer's `LEGACY_VANILLA_CHAT_REGEX` double-emission of EssentialsX whispers onto the public `chat` event, and deduplicating hybrid events within `250ms`.
   - Never write whisper text to `eventLog`, `commandCaptures`, or S1 perception cues; emit only a text-free nearby glance stimulus (`"<speaker> whispered"`) when visible.
   - Flush channel-pure `BodyEvent::Dialogue` batches (`channel: "public"` vs `channel: "whisper"`, `peer`, `relevant`).
2. **Structured outgoing whisper & anti-leakage guardrail**:
   - Extend `chat` tool with `whisper_to` (validated single player username, routed via server-advertised `msg` > `tell` > `w` > `whisper` > `minecraft:msg` > `minecraft:tell` > `minecraft:w`, never allowing arbitrary slash commands) and `confirm_public`.
   - Deterministically block accidental public `chat` (`[whisper_privacy_guard]`) whenever the latest unread conversation is a private whisper unless `whisper_to` is provided or `confirm_public: true` is explicitly set.
3. **Pre-commit `checkAction` dialogue watermark gate**:
   - Compute `Utterance.relevant` once in `observation/ingest/chat.ts` (whisper, active `partner`, bot name mention, intimate 2-player session, or speaker within `<= 24m`).
   - Gate mutating `act` sub-actions (`mine`, `place`, `craft`, `smelt`, `chest`, `give`, `drop`, `interact`, `use`, `window`) and `command` when `store.dialogue.latestRelevantSeq > command.dialogue_watermark`, immediately flushing `BodyReporter` and returning `is_error: true` + `dialogue_watermark` + new lines.
   - Explicitly exempt `shoot`, `melee`, `reposition`, `retreat`, `move_to`, `look`, `equip`, `dismount`, `chat`, read-only tools, and all S0/S1 control loops.
4. **Single-track cleanup**:
   - Remove obsolete `private_notice` alerts and dead `chatRevision` fields.

## Plan

Implement pure chat/whisper decoders in `observation/decode/chat.ts`, session-aligned watermark & privacy tracking in `observation/record/dialogue.ts`, ingest & relevance scoring in `observation/ingest/chat.ts`, channel-pure batching + immediate flush in `interface/reporting.ts`, and unified `checkAction` + whisper routing in `policy/brain/tools.ts` / `action/skills/chat.ts`.

## Verification

- `node protocol/validate-catalog.mjs`
- `npm run check` (TS SDK + Minecraft unit/POMDP architecture tests + `om-body-check`)
- `cd sdks/python && pytest && ruff check .`
- `node scripts/run-gates.mjs`
- Live Paper 1.21.4 + EssentialsX acceptance test (real `/msg` round-trip, zero public leakage, mid-debounce block-preservation intercept, distant stranger non-interference, and live Creeper escape + combat primitive exemption).

## Evidence

- Dialogue parser, whisper isolation, anti-leakage guardrail, and `checkAction` suite: [dialogue_guard.test.ts](../../bodies/minecraft/tests/dialogue_guard.test.ts)
- POMDP boundary gate: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- SDK contract tests: [runtime.test.ts](../../sdks/typescript/tests/runtime.test.ts), [test_sdk.py](../../sdks/python/tests/test_sdk.py)
- Protocol reference & vectors: [om-body-0-beta.md](../../protocol/om-body-0-beta.md), [dialogue.json](../../protocol/vectors/dialogue.json), [dialogue_whisper.json](../../protocol/vectors/dialogue_whisper.json)
- Decision rationale: [ADR 0013](../decisions/0013-minecraft-whisper-channel-and-check-action-guard.md)
