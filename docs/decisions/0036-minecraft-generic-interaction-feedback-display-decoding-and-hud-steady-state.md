# 0036 — Generic Minecraft Interaction Primitives, Server Feedback Capture, Entity Display Decoding & HUD Steady-State Isolation

## Status

Accepted
Class: architecture

## Context and Problem Statement

Auditing `@omachine/body-minecraft` against real Paper 1.21.4 multiplayer servers running dynamic HUD, physical workstation, entity-carrying, instanced-loot, custom-disc, emote, and board-game plugins surfaced six domain-general protocol and POMDP defects:

1. **Volatile ActionBar HUD busting System-1 steady-state**: `perception_frame.ts` appended `hud.action_bar` into 2 Hz `summary_text` and `state.hud`. Periodic ActionBar plugins (seasonal temperatures, RPG mana/HP bars) mutated the substantive perception fingerprint every 1–3 seconds, breaking Cerebellum steady-state continuation.
2. **Dropped server feedback**: `observation/ingest/chat.ts` silently discarded `generic_system` server messages outside slash-command capture, leaving `act(interact|use|chest|window)` blind to workstation progress, cooldowns, fuel/water readings, and loot-container refusals, while `command` had a fixed 650 ms reply window too short for async commands.
3. **`interact` hijacks & dual-packet entity sneak**: `interaction.ts` routed `barrel` unconditionally to vanilla container inspect (blocking sneak/held-item station interactions), routed rideable animals unconditionally to `mountVehicle` even when `sneak=true`, treated `chest_minecart` / utility minecarts as rideable vehicles, and sent both `mouse=2` and `mouse=0` back-to-back on sneak entity interaction (double-firing Bukkit entity interact events).
4. **Unsafe hand clearing & duplicate-ID item ambiguity**: `equipSpecificItem` had no way to empty main hand or off-hand (and Mineflayer's `bot.unequip("hand")` drops the held item on the ground when inventory is full), and `equip`/`interact`/`use` matched items only by base Minecraft ID (`item.name`), making duplicate-ID custom discs or carrier items ambiguous.
5. **No remote raycast click & missing entity display decoding**: `interact` always walked within 4.5 m (blocking distant aim-and-click interactions), and `observation/read/entities.ts` did not decode Java 1.21.4 `item_frame` / `glow_item_frame` (`item`, metadata 8) or `item_display` (`item_stack`, metadata 23) while `warehouse.ts` carried a partial private duplicate.
6. **Zero server-side Emotecraft assets & MineChess bubble blocking**: The Companion SMP light image shipped `emotecraft.jar` without extracting any server-side emote JSON files into `/data/emotes/`, and `MineChess/config.yml`'s default `commands_whitelist` blocked `/om-bubble`.

## Decision Drivers

- Keep `@omachine/body-minecraft` 100% domain-general with zero plugin-specific verbs, hacks, or hardcoded command assumptions.
- Preserve zero-kernel-change compatibility with `o-machine` steady-state continuation.
- Never silently drop carried items when clearing hands on a full inventory.
- Maintain strict ADR 0035 public-release compliance (zero redistributed third-party binaries or emote files committed to Git).
- Eliminate duplicated decoders and buggy legacy branches along a single clean track.

## Considered Options

1. **Add plugin-specific tools and server workarounds** (e.g., `act(action="cook")`, `act(action="carry_mob")`, `act(action="emote")`, and Rust-side `action_bar` allowlists in `o-machine`).
2. **Fix the underlying generic Minecraft protocol & POMDP primitives in `@omachine/body-minecraft` + manifest-pinned Companion SMP hydration** (chosen).

## Decision Outcome

Chosen option: **Option 2 — Generic Minecraft protocol & POMDP fixes + manifest-pinned Companion SMP hydration**:

- **HUD Steady-State Isolation & Feedback Loop**:
  - Removed volatile `action_bar` from 2 Hz `perception_frame.ts` (`summary_text` and `state.hud` retain only steady `boss_bars` and `scoreboard`), while preserving full `hud` (`action_bar`, `boss_bars`, `scoreboard`) and bounded `recent_system_messages` on Brain `observe` (`brain_view.ts`), `query(kind="hud")`, and per-action receipts (`collectRecentServerFeedback` in `observation/read/scans.ts`).
  - Added bounded `ObservationStore.recentSystemMessages` (24 entries, 1.5 s adjacent dedup) populated by `observation/ingest/chat.ts` for all non-auth system messages without polluting `eventLog` or waking System-1.
  - Added optional `wait_ms` (`150..5000`, default `650`) to the `command` tool.
- **Generic Interaction, Safe Empty Hands & Raycast Click**:
  - Excluded non-rideable utility/container minecarts (`chest_minecart`, `hopper_minecart`, etc.) from `isVehicleOrMount` (`knowledge/entities.ts`) and `isMinecartEntityName` (`knowledge/mobility.ts`).
  - Guarded container, door, and mount shortcuts in `interaction.ts` behind `!sneak && !item && slot === undefined`, replaced dual-packet sneak entity interaction with exact single-packet dispatch (`mouse: 2` for `armor_stand`/`interaction`, `mouse: 0` for all other entities), and added generic stationary `mode="raycast_right" | "raycast_left"`.
  - Added atomic, zero-toss `emptyHandsSafe("hand" | "off-hand" | "both")` and unified `resolveCarriedItem` (exact integer slot `9..45`, base `item.name`, or `custom_name`) in `inventory_ops.ts`, wired through `equip`, `interact`, and `use`.
- **Single-Source Entity Display Decoding & Read-Only Loot Hygiene**:
  - Added `decodeEntityDisplayedItem` in `observation/decode/entities.ts` covering `item_frame`, `glow_item_frame`, and `item_display`, deleted the private duplicate in `warehouse.ts`, and surfaced `displayed_item` in `query(kind="entities")`.
  - Detected styled default loot titles and server read-only loot refusals in `containers.ts` so per-player instanced loot containers never pollute shared `WorldRecord` storage caches and return actionable errors on deposit attempts.
- **Companion SMP Emotecraft & MineChess Parity**:
  - Added `server_assets` in `addons.manifest.json` pinning Modrinth `emotecraft-fabric-for-MC1.21.4-2.5.8.jar` (SHA-512 verified against `client.manifest.json` in `verify-companion-smp.py`), extracted to `/data/emotes/` by `fetch-addons.py` and synced via `omachine-entrypoint.sh`.
  - Auto-upgraded `social.ts` `friendlyWave` to `/emotes play "Waving"` when Brigadier advertises `emotes`, with silent fallback to vanilla `swingArm`.
  - Added idempotent `_patch_minechess` (`/om-bubble`, `/msg` in `commands_whitelist`) and `_patch_emotecraft` (`debug: false`) to `apply-configs.py`.
  - Granted `carryon.carry.blocks` alongside `blocks.allow-all: false` + `blocks.whitelist: []` in Companion SMP defaults because CarryOnPaper checks `carryon.carry.blocks` before `canCarryBlock()` and otherwise cancels every empty-hand sneak-right-click on every block (blocking EmakiCooking stations).

## Pros and Cons of the Options

### Option 1: Plugin-specific tools and kernel exceptions
- Good: Obvious one-to-one mapping for today's specific plugins.
- Bad: Violates Agent-Native Law #2 (dead tools on vanilla servers), bloats `ATOMIC_ACTION_SPEC`, couples `o-machine` kernel steady-state logic to Minecraft HUD keys, and breaks whenever a server swaps plugins.

### Option 2: Generic Minecraft primitives + manifest-pinned Companion SMP hydration
- Good: Works identically on vanilla and arbitrary plugin servers; zero dead verbs; zero `o-machine` kernel changes; fixes multiple plugins per primitive; keeps Git 100% free of third-party assets.
- Bad: Brain relies on concise skill references and `query(kind="commands")` to discover server-specific slash commands such as `/emotes` or `/cdisc`.

## Links

- [ADR 0031 — Overhead 3D Thought Bubbles and Ambient Status Capsules](0031-minecraft-overhead-thought-bubble-and-ambient-status.md)
- [ADR 0033 — System-1 Door Navigation, Farmland 0.9375 Physics, 3D Indoor Routing, and Cerebellum Menu Denoising](0033-minecraft-s1-door-navigation-farmland-physics-and-menu-denoising.md)
- [ADR 0034 — General Multi-Crop Farming Physics, Zero-Cursor Drops, and Objective Container & Spatial Sign Perception](0034-general-farming-zero-cursor-drops-and-objective-containers.md)
- [ADR 0035 — Single-Track Public Companion SMP Release & Zero-Conflict Client Pack](0035-single-track-public-companion-smp-release-and-client-pack.md)
