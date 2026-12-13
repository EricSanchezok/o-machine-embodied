# 0013 — Structured Minecraft whisper channel and single-point pre-commit `checkAction` guard

## Status

Accepted
Class: feature

## Context and Problem Statement

Previously, `@omachine/body-minecraft` dropped all incoming private whisper content behind a placeholder `private_notice` alert, carried dead `chatRevision` counters across snapshot and menu types, and lacked a pre-commit dialogue gate for mutating Brain tool calls (`act`, `command`) when a player changed instructions during LLM inference or inside the 300ms chat debounce window.

## Decision Drivers

- **Zero private leakage into public channels or System-1 cues**: Private whispers must never enter `eventLog`, `commandCaptures`, S1 perception cues, or accidental public chat replies.
- **No arbitrary command smuggling through `chat`**: Supporting private replies must not re-open `chat` to arbitrary `/`-prefixed server commands.
- **Survival and multi-player friendliness**: Fleeing a Creeper (S0/S1), self-defense (`act(defend)`), positioning (`move_to`/`look`), and distant unrelated server chatter must never be falsely blocked.
- **Single-track POMDP cleanliness**: Keep pure parsers in `observation/decode/chat.ts`, state in `observation/record/dialogue.ts`, and delete obsolete `chatRevision` / `private_notice` paths cleanly.

## Considered Options

1. **Structured `chat(whisper_to, confirm_public)` + `DialogueTracker` + single-point `checkAction` pre-commit gate with relevance filtering (Chosen)**.
2. **Use the generic `command` tool (`/msg <player> <text>`) for private replies**: Require the Brain to construct server-specific whisper slash commands manually.
3. **Mid-execution abort of running `act` calls on any chat line (legacy `chatRevision` style)**: Cancel in-flight locomotion and actions whenever any player speaks.

## Decision Outcome

Chosen option: **Option 1 — Structured `chat(whisper_to, confirm_public)` + `DialogueTracker` + single-point `checkAction`**.

- Gives the Brain a clean, server-agnostic private reply surface while letting `policy/brain/tools.ts` enforce `[whisper_privacy_guard]` deterministically before sending any public packet.
- Enforces `checkAction` once at pre-commit for mutating `act` sub-actions and `command`, flushing `BodyReporter` immediately and returning the updated `dialogue_watermark` so `oms-ext-embodied` advances cleanly without retry loops.
- Removes obsolete `chatRevision` and `private_notice` dead code in the same change.

## Pros and Cons of the Options

### Option 1 — Structured `whisper_to` + `DialogueTracker` + pre-commit `checkAction`

- Good, because `chat` remains immune to arbitrary `/` command injection while adapting automatically to each server's advertised whisper command (`msg`/`tell`/`w`/`whisper`).
- Good, because deterministic `[whisper_privacy_guard]` catches accidental public replies to unread whispers before transmission.
- Good, because `checkAction` protects blocks/items from stale pre-interruption plans without disturbing S0/S1 fleeing, `defend`, or distant unrelated players.
- Bad, because servers with non-standard custom chat plugins may require adding a line pattern to `observation/decode/chat.ts`.

### Option 2 — Raw `command("/msg ...")` for whispers

- Good, because it requires no schema addition to `chat`.
- Bad, because it forces the LLM to guess server command syntax, incurs the `650ms` command-capture wait on every reply, and prevents deterministic unread-whisper anti-leakage checks on `chat`.

### Option 3 — Abort in-flight actions on any public chat (`chatRevision`)

- Good, because it stops long actions mid-way.
- Bad, because unrelated server banter aborts normal walking, gathering, and fleeing repeatedly, degrading gameplay responsiveness.

## Links

- Spec: [0008-minecraft-whisper-isolation-and-check-action.md](../specs/0008-minecraft-whisper-isolation-and-check-action.md)
- Implementation: [chat.ts (decode)](../../bodies/minecraft/src/observation/decode/chat.ts), [dialogue.ts](../../bodies/minecraft/src/observation/record/dialogue.ts), [chat.ts (ingest)](../../bodies/minecraft/src/observation/ingest/chat.ts), [tools.ts](../../bodies/minecraft/src/policy/brain/tools.ts)
- Tests: [dialogue_guard.test.ts](../../bodies/minecraft/tests/dialogue_guard.test.ts)
