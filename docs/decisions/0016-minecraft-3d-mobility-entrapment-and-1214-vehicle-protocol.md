# Adopt Zero-Heuristic 4-Layer Entrapment Escape, Client-Chunk Macro Routing, and Native Java 1.21.4 Vehicle/Flight Protocol

## Status

Accepted

Class: architecture

## Context and Problem Statement

Long-distance travel, underground exploration, vehicles, aviation, and cross-dimension navigation in `@omachine/body-minecraft` previously suffered from four structural gaps:

1. **Fragile local navigation**: `computeChunkSafeTravelRelay` only projected straight-line 48m relays, causing the bot to walk into oceans, cliffs, and sealed pockets instead of routing across already-loaded client chunks.
2. **All-or-nothing digging vs. brittle house classifiers**: Keeping `canDig = false` permanently left the bot trapped in gravel cave-ins, cobwebs, or 0-exit underground caverns, while heuristic "is this a player house?" detectors break on cobble/stone-brick bases or natural ruins.
3. **Three real Java 1.21.4 protocol bugs in Mineflayer 4.39.0**: `bot.dismount()` transmits `player_input { jump: true }` instead of `shift: true`; `bot.moveVehicle()` omits client-authoritative `vehicle_move` and `steer_boat`; and `bot.elytraFly()` sends `actionId: "start_elytra_flying"` which `minecraft-protocol` 1.21.4 serializes as `0x00` (`start_sneaking`) instead of `0x08` (`start_fall_flying`).
4. **Missing cross-dimension continuity**: `WorldRecord.reset()` discarded portal coordinates on dimension `respawn`, breaking `8:1` Overworld↔Nether return navigation.

## Decision Drivers

1. **Zero-Heuristic Physical Invariants**: Never guess whether an area is "man-made" using brittle heuristics; derive excavation safety strictly from exact topology (loaded-chunk 3D BFS zero-exit proof) and block material ontology (`isRawNaturalTerrainBlock` strictly disjoint from `isBuiltBlockName`).
2. **Protocol-Native 1.21.4 Fidelity**: Emit exact Java 1.21.4 packets (`player_input`, `vehicle_move`, `steer_boat`, `entity_action` 5/6/8) directly inside `action/skills/{vehicles,flight}.ts` rather than wrapping broken high-level helpers or maintaining dual-track fallbacks.
3. **Fluid Autonomous Mobility (Decision 2A)**: Automatically deploy and reclaim carried boats across wide water (`>= 20–24m`) and auto-glide with Elytra + safe non-explosive fireworks on long outdoor expeditions (`>= 60m`) while exposing explicit `mount`, `dismount`, `pearl`, `glide`, and `portal` verbs for Brain S2.

## Considered Options

1. Add a heuristic "player-built area classifier" and toggle `canDig = true` outside detected buildings, keeping Mineflayer's built-in `bot.dismount()` / `bot.moveVehicle()` / `bot.elytraFly()`.
2. Keep `canDig = false` unconditionally and force Brain S2 to manually mine every cave-in, deploy every boat, and initiate every Elytra flight step-by-step.
3. **Adopt Zero-Heuristic 4-Layer Entrapment Escape + Self-Cleaning Temporary Blocks + 5ms Client-Chunk Macro A* + Native 1.21.4 Vehicle/Flight Protocol + Decision 2A Auto-Boat/Auto-Elytra.**

## Decision Outcome

Chosen option: **Option 3**.

- Implemented pure Java 1.21.4 mobility physics, all 18 boat/raft entity names, discrete-tick Ender Pearl ballistics, safe firework component inspection, and disjoint raw-terrain classification in `bodies/minecraft/src/knowledge/mobility.ts`.
- Replaced legacy `computeChunkSafeTravelRelay` with 5ms 2.5D loaded-chunk A* (`planMacroTerrainRoute`), bounded 3D zero-exit cavity proof (`detectSealedCavity`), and portal scanning (`findNearbyPortals`) in `observation/read/terrain_graph.ts`, with cross-dimension `PortalLinkRecord` preservation in `observation/record/world_record.ts` and `observation/ingest/packets.ts`.
- Replaced broken Mineflayer vehicle/dismount/elytra helpers with native Java 1.21.4 protocol drivers in `action/skills/vehicles.ts` and `action/skills/flight.ts`, unified under `travelToTarget` in `action/skills/traversal.ts`.

## Pros and Cons of the Options

- **Option 1 (Heuristic house classifier + stock Mineflayer helpers)**:
  - Good: Smaller initial diff.
  - Bad: Inevitably destroys cobblestone/stone-brick player builds or traps the bot in natural structures; fails outright on Java 1.21.4 Paper servers due to broken Mineflayer dismount, boat movement, and Elytra packets.
- **Option 2 (Pure manual S2 orchestration + never dig)**:
  - Good: Zero autonomous block breaks.
  - Bad: Strands the bot in simple gravel cave-ins or cobwebs waiting on high-latency S2 turns, and forces excessive tool chatter for routine river crossings and long-distance flights.
- **Option 3 (Zero-heuristic 4-layer entrapment + macro A* + native 1.21.4 vehicles/flight + Decision 2A)**:
  - Good: Guarantees zero accidental damage to player structures without brittle classifiers, solves cave/suffocation traps automatically, works natively on Paper 1.21.4, and lays clean underground escape seams for Substrate C.
  - Bad: Direct 1.21.4 packet writers must be kept aligned with protocol upgrades via unit tests (`mobility_physics.test.ts`, `terrain_vehicles_recovery.test.ts`).

## Links

- [Spec 0011 — 3D Mobility, Vehicles, Aviation & Portals (Substrate B)](../specs/0011-minecraft-mobility-vehicles-and-3d-traversal-substrate.md)
- [ADR 0015 — Dual-Posture Protocol-Native Precision & Tier-0 Primitives](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)
- [ADR 0006 — POMDP Module Boundaries](0006-minecraft-body-source-follows-pomdp-boundaries.md)
