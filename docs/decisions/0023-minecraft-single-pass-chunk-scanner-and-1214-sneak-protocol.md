# 0023 — Single-Pass Zero-Allocation Chunk Scanner, Region-Scoped Cache & Java 1.21.4 Sneak Protocol Closure

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live production telemetry on the Shanghai Paper 1.21.4 SMP server surfaced two severe gameplay defects in `@omachine/body-minecraft`:

1. **1-block pulse-wave locomotion (~1.93 m/s vs vanilla 4.32 m/s) caused by ~400 ms main-thread freezes**:
   - `scanNeighborhoodCached` keyed its cache on exact 1-block integer coordinates (`feet.x, feet.y, feet.z`, 1 s TTL), and `ObservationStore.record` unconditionally cleared `neighborhoodCache = null` on any `block_update`, `multi_block_change`, `map_chunk`, or `unload_chunk` anywhere in render distance.
   - Every 1-block step triggered 8 sequential `bot.findBlocks()` calls in `sensors.ts` plus 2 completely uncached `findNearbyPortals()` scans in `snapshot.ts`. Mineflayer's `findBlocks` allocates a `Block` + `Vec3` per scanned cell and runs linear `Array.indexOf()` over up to ~650 block IDs, freezing the single Node.js thread for `374–793 ms` (pinning CPU at `45%–104%`). During each freeze, `doPhysics()` could not tick (`0 m/s`); upon unblocking, `PHYSICS_CATCHUP_TICKS = 4` emitted 4 ticks (~1 block) in a single burst, immediately crossing the next integer cell boundary and re-triggering the freeze.
   - Additionally, `locomotion.ts` used a `55 ms` synchronous A* replan budget (>1 physics tick) and `AttentionController` pinned head yaw onto `gaze: "at_Eric"` around sharp `>60°` corners, tripping `locomotion.ts`'s `|relative| >= 1.45` stop guard.

2. **Permanent crouch lock (`pose: 5`, `shared_flags: 2`, `height: 1.5`) on Paper 1.21.4**:
   - In Minecraft `1.8–1.21.5`, `minecraft-data` marks `sneakUsesEntityAction = true` (server toggles `isShiftKeyDown` from `entity_action` `actionId 0/1`, switching to `player_input.shift` only in `1.21.6+`). Upstream Mineflayer 4.39 (`physics.js:263`) erroneously branches on `newPlayerInputPacket` (`1.21.3+`), so `bot.setControlState("sneak", false)` never transmits `entity_action(1)` on `1.21.4`.
   - When `recover_corpse` sent `use_entity { sneaking: true }`, Paper 1.21.4 latched `isShiftKeyDown = true` (`pose: 5, shared_flags: 2`). Subsequent `setControlState("sneak", false)` and `clearControlStates()` never cleared it, and `perception_frame.ts` omitted server-authoritative `posture` so System-1 could not observe the mismatch.

## Decision Drivers

- Keep the Node.js event loop completely below the 50 ms Minecraft physics tick ceiling (`< 5–10 ms` per scan) without reducing the 24-block perception radius or dropping any of the 10 scanned categories.
- Preserve single-process simplicity and zero data-copy overhead (no worker-thread chunk serialization/locking complexity).
- Keep all POMDP boundaries, acyclic imports, zero `.__*` monkey-patches, and the 960-line module ceiling intact (`architecture.test.ts`).
- Fix Java 1.21.4 sneak packet synchronization once at the connection/shared boundary rather than sprinkling per-skill raw packet workarounds.
- Keep model-facing posture vocabulary clean and free of raw numeric protocol IDs (`agent-native-surface`).

## Considered Options

1. **Single-pass zero-allocation `prismarine-chunk` section/palette bitmask scanner + region-scoped 3 m hysteresis cache + unified 1.21.4 sneak protocol wrapper** (Chosen).
2. **Offload `bot.findBlocks()` to a Node.js `worker_threads` pool**.
3. **Shrink scan radius (e.g., 24 m → 8 m) and drop categories to reduce `findBlocks` cost**.

## Decision Outcome

Chosen option: **Option 1** — Single-pass zero-allocation chunk scanner (`observation/read/chunk_scanner.ts`), region-scoped spatial hysteresis cache (`sensors.ts`, `store.ts`, `packets.ts`, `packet_world.ts`), `20 ms` A* budget + corner-turn explicit-gaze yield (`locomotion.ts`, `attention.ts`), and unified Java 1.21.4 sneak protocol compatibility + server posture visibility (`shared/mineflayer_ext.ts`, `connection/session.ts`, `observation/ingest/packet_combat.ts`, `projection/{perception_frame,brain_view}.ts`).

### Consequences

- A full 24 m 10-category scan (including active portals and unlit obsidian frames) executes in **~1 ms** locally (`83.7×` faster than 10 sequential `bot.findBlocks()` calls) and **~4–5 ms** on cloud vCPU, with `85%+` cache hit rate (`< 0.5 ms`) via 3.0 m spatial hysteresis and `<= 26 m` local dirty invalidation.
- Cache hits still refresh live `distance_m`, prune freshly mined/changed blocks, and check immediate `<= 3 m` lava on every frame so safety and targeting stay exact.
- Every sneak transition on `1.21.3–1.21.5` automatically transmits both `player_input` and `entity_action(0/1)`; `recover_corpse` and `dismountVehicle` share `forceReleaseSneak`; and self `entity_metadata` automatically heals any server `shared_flags & 0x02` desync without fighting physical 1.5-block ceiling crawls (`pose === 5` without `0x02`).
- Both System-1 (`state.self.posture`) and System-2 (`state.posture`) observe semantic server-authoritative posture (`"standing" | "crouching" | "swimming" | "sleeping" | "gliding" | "spin_attack"`).

## Pros and Cons of the Options

### Option 1: Single-pass zero-allocation chunk scanner + region cache + unified 1.21.4 sneak compat

- Good, because `83.7×` algorithmic speedup eliminates main-thread physics starvation with zero capability or range reduction.
- Good, because single-threaded execution avoids chunk serialization, IPC copying, and torn world state.
- Good, because all 1.21.4 sneak callers (`locomotion`, `blocks`, `social`, `husbandry`, `survival`, `vehicles`) are fixed from one single source of truth.
- Neutral, because lightweight unit-test mock bots lacking `prismarine-chunk` columns retain a compact `bot.findBlocks` fallback path.

### Option 2: Worker-thread block scanner

- Good, because heavy scans run off the main thread.
- Bad, because serializing or syncing multi-megabyte `prismarine-chunk` updates across threads every tick adds complexity, GC pressure, and stale-world race conditions when an algorithmic fix already runs in `< 5 ms`.

### Option 3: Shrink perception radius or drop categories

- Good, because minimal code change.
- Bad, because directly degrades agent awareness of trees, ores, portals, structures, and interactables.

## Links

- [ADR 0020](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- [ADR 0022](0022-minecraft-semantic-interruption-compass-bearing-and-action-hardening.md)
- `bodies/minecraft/src/observation/read/chunk_scanner.ts`
- `bodies/minecraft/src/shared/mineflayer_ext.ts`
