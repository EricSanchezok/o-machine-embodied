# Minecraft observation fidelity

Artifact-Version: 1
Status: Approved

The owner confirmed the scope on 2026-12-12 after reviewing the remaining observation work, caller wiring and action-side refresh ownership.

## Intent
A Minecraft character can recover the world it has actually observed, including changes between reads. Keep decision rules, action priorities, kernel and om-body/0-alpha unchanged. See the [observation design and acceptance cases](https://app.notion.com/p/434d59e86a7481358a3cc50446022ab3).

## Contract
- Connect before spawn. Attribute each fact to its connection, applicable world, object lifetime, source and time. Invalidate replaced objects on removal and reset only affected scopes on respawn, dimension change or reconfiguration. Do not invent values from missing fields.
- Retain the precision and coverage of received terrain, entities, self, players, windows, inventory, commands, recipes, cues, server and extension data. Keep histories separate from current facts. Exclude credentials, private payloads and transport traffic.
- Read observation versions independently of frame sequence. Repeated reads must not modify facts, send clicks, request completions, execute commands or change player inputs. Keep active inventory refresh on the action path.
- Provide snapshot, spatial and object detail, ordered changes and optional camera views. Return exact counts only where evidence supports them, including omissions and continuation. Detached results do not track mutable bot objects. Expired cursors and history gaps require a fresh read.
- Preserve existing query kinds and add self, world, players, server and changes. Keep inputs and output sizes usable through the current Body tools. Shared facts agree across projections and queries at the same version.
- Keep persistent domain behavior in observation. Other changes are limited to necessary lifecycle, type, schema and data-source wiring. No policy redesign or deployment.

## Plan
Implement self and identity, windows and items, space and entities, server and events, then unified reads and rendering. Reuse correct Mineflayer data and decode missing evidence at receipt.

## Verification
Typecheck, characterization, protocol conformance, architecture and regression tests. Classify all 148 inbound messages for Java 1.21.4. Run the 25 scenarios in the design with real Paper and deterministic replay. Compare independent server facts, wire evidence, readings, timing and memory on clean local servers. Use the existing cloud world for passive sampling only.

## Evidence
Implemented and exercised in the local working tree on 2026-12-12. Release and the cloud client comparison remain outstanding. An unlisted client was disconnected before entering the private world. No cloud settings were changed.

- [Observation regression tests](../../bodies/minecraft/tests/observation.test.ts) cover identity, inventory, changes, command replies, server reconfiguration and privacy. [Spatial tests](../../bodies/minecraft/tests/spatial.test.ts) and [page tests](../../bodies/minecraft/tests/pages.test.ts) check geometry, missing cells, counts and continuations.
- [Characterization tests](../../bodies/minecraft/tests/characterization.test.ts) exercise the 13 query kinds, handshake and detached projection. [Protocol inventory](../../bodies/minecraft/tests/protocol_coverage.test.ts) checks names and classification of 131 play and 17 configuration messages. It does not certify behavioral coverage of every field.
- Local Paper 1.21.4 build 232, with and without GSit and a test market plugin, exercised server changes, commands, menus, world switches and optional camera views. [Read semantics](../../bodies/minecraft/README.md#reading-a-world) describe retention, partial scans, object identity and pagination.
