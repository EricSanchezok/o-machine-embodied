# Minecraft 3D Terrain Mobility, 4-Layer Entrapment Escape, Native 1.21.4 Vehicles, Aviation & Portals (Substrate B)

Artifact-Version: 1
Status: Implemented

## Intent

Upgrade `@omachine/body-minecraft` cross-world mobility from basic local walking to a unified, single-track 90-point 3D traversal substrate (**Substrate B**) built on the **Dual-Posture Protocol-Native Precision** principle ([ADR 0015](../decisions/0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)), while simultaneously laying zero-refactor underground escape seams for Substrate C (Resource Mining & Production). Approved by owner on 2026-12-13 (Zero-Heuristic 4-Layer Entrapment & Self-Cleaning Temporary Blocks + Decision 2A Auto-Boat & Auto-Elytra).

## Contract

1. **Static Java 1.21.4 Mobility Physics & Taxonomy (`knowledge/mobility.ts`, `knowledge/blocks.ts`, `knowledge/entities.ts`, `observation/decode/items.ts`)**:
   - Cover all 18 Java 1.21.4 boat/raft entity names (`*_boat`, `*_chest_boat`, `bamboo_raft`, `bamboo_chest_raft`), minecarts, horses/donkeys/mules/camels (`AbstractHorse` `flags` bitmask `0x02` tamed, `0x04` saddled), striders (`saddle`), and pigs (`saddle`).
   - Decode 1.21.4 `fireworks` component (`flight_duration`, `has_explosions`) on `ItemRichInfo` and strictly reject explosive firework stars for Elytra propulsion (`isSafeElytraFirework`).
   - Provide exact discrete-tick Ender Pearl ballistics (`v0=1.5`, `drag=0.99`, `g=-0.03`), Elytra flight guidance & minimum durability safety (`remaining_durability >= 21`), `8:1` Overworld↔Nether coordinate projection, and strict disjointness between `isRawNaturalTerrainBlock` (L3 sealed-cavity escape) and `isBuiltBlockName` / `isProtectedClearBlock`.
2. **Client-Loaded-Chunk Macro Terrain Graph, Cavity Detection & Portal Memory (`observation/read/terrain_graph.ts`, `observation/read/self.ts`, `observation/record/world_record.ts`, `observation/ingest/packets.ts`)**:
   - Compute 5ms 2.5D coarse A* routes across all loaded client chunks (`planMacroTerrainRoute`), classifying `walk`, `climb`, `boat`, and `swim` legs and replacing the legacy single-chunk `computeChunkSafeTravelRelay`.
   - Detect topologically sealed pockets (`detectSealedCavity`) via bounded 3D flood-fill with lava/water/gravel lookahead and zero heuristic "is this a house" classifiers.
   - Scan active portals and unlit obsidian frames (`findNearbyPortals`), surface rich self mobility state (`readSelfMobilityState`), and preserve paired Overworld↔Nether `PortalLinkRecord` entries across cross-dimension `respawn`.
3. **Native Java 1.21.4 Vehicle, Mount, Ballistic Pearl, Elytra & Portal Skills (`action/skills/vehicles.ts`, `action/skills/flight.ts`)**:
   - Fix three verified Mineflayer 4.39.0 Java 1.21.4 protocol bugs: emit `player_input { shift: true }` on dismount (never broken `jump: true`), drive boats/mounts at 20Hz with client-authoritative `vehicle_move` (Notchian yaw degrees) + `steer_boat` / `entity_action` horse jumps (`5`/`6`), and initiate Elytra glide with `entity_action { actionId: 8 }` (`start_fall_flying`, never `start_elytra_flying` which serializes as `0x00`).
   - Implement ballistic Ender Pearl teleportation, safe auto-Elytra travel (auto-equipping Elytra, checking durability >= 21 and safe fireworks, pulling up over terrain, flaring to land, and restoring the saved chestplate), and portal ignition + dimension-crossing verification.
4. **Zero-Heuristic 4-Layer Entrapment Escape & Unified Single-Track `travelToTarget` (`action/skills/{navigation,traversal,locomotion,interaction,survival}.ts`, `action/space.ts`)**:
   - **L1 Routine Travel**: `canDig = false` everywhere; macro A* + doors/ladders/vines/scaffolding/wooden trapdoors/bubble-columns/1×1 sprint-swim + `safeDescend` + self-cleaning temporary pillar/bridge placement obeying 4 physical invariants (no digging, no blocking doors/containers/furnaces/beds/farmland, no blueprint cells, no `protectedCells`) + Decision 2A Auto-Boat (`>= 20–24m` water span, shore dismount & reclaim) and Auto-Elytra (`>= 60m` outdoor travel).
   - **L2 Suffocation/Entanglement Self-Rescue**: immediately clear 1–2 obstructing soft natural blocks (`gravel`, `sand`, `red_sand`, `powder_snow`, `cobweb`, `*_leaves`, `snow`) inside own hitbox.
   - **L3 Topological Zero-Exit Sealed-Cavity Escape**: when `detectSealedCavity` proves 0 non-destructive exits, auto-dig a safe 1×2 staircase (`digStaircaseEscape`) ONLY through raw natural terrain (`isRawNaturalTerrainBlock`) with lava/water/falling-block lookahead; strictly refuse and escalate to Brain S2 if enclosed by structural blocks (planks, bricks, iron doors, etc.).
   - **L4 Explicit Excavation**: only when explicitly authorized (`allow_dig: true`).
5. **Agent-Native Surface (`interface/handshake.ts`, `interface/project.ts`, `policy/brain/tools.ts`, `projection/{cerebellum_menu,perception_frame,brain_view}.ts`, `bodies/minecraft/SKILL.md`)**:
   - Expose `mount`, `dismount(reclaim_boat?)`, `pearl`, `glide`, and `portal` on `act` / `set_directive.allowed` and urgent `escape_entrapment` / mounted `drive` / `dismount:reclaim` / `portal` Cerebellum options.

## Plan

Build static Java 1.21.4 mobility physics and firework component decoding in `knowledge/` and `observation/decode/`, implement loaded-chunk macro routing, cavity detection, and cross-dimension portal pairing in `observation/`, implement native 1.21.4 vehicle/flight/portal skills in `action/skills/{vehicles,flight}.ts`, unify all multi-mode travel and 4-layer entrapment escape in `action/skills/traversal.ts` while deleting legacy single-chunk relays and broken Mineflayer dismount/mount calls, wire the agent-native surface, and verify locally and on live Shanghai Paper 1.21.4 SMP across 6 complex scenarios.

## Verification

- `npx tsc --noEmit`, `npm test` (`bodies/minecraft` including `mobility_physics.test.ts`, `terrain_vehicles_recovery.test.ts`, `minecraft.test.ts`, `architecture.test.ts`), `npm run check`, `npm run build`
- `sdks/typescript` `npm test`, `node protocol/validate-catalog.mjs`, `node scripts/run-gates.mjs`
- Complex 6-scenario live acceptance QA on Shanghai Paper 1.21.4 SMP (obstacle course with trapdoor shaft/bridge/cliff/L2 cobweb+gravel, L3 sealed cave with side lava vs structural oak-plank/iron-door room, >120m multi-biome + auto-boat crossing & reclaim, horse jump obstacle + minecart rail, ballistic Ender Pearl + auto-Elytra with explosive firework rejection & chestplate restore, and Nether portal ignition + round-trip `8:1` pairing + Nether lava crossing).

## Evidence

- Static 1.21.4 mobility physics, ballistics, firework & natural-terrain disjointness suite: [mobility_physics.test.ts](../../bodies/minecraft/tests/mobility_physics.test.ts)
- Macro A* routing, L2/L3 cavity escape, native 1.21.4 vehicle/flight protocol & portal pairing suite: [terrain_vehicles_recovery.test.ts](../../bodies/minecraft/tests/terrain_vehicles_recovery.test.ts)
- POMDP boundary gate: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- Decision rationale: [ADR 0016](../decisions/0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)
