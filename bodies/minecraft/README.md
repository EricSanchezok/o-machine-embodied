# `bodies/minecraft` (`@omachine/body-minecraft`)

Visually grounded, orthogonal three-layer multiplayer Minecraft Java Edition companion Body Adapter for O-Machine (`om-body/0-beta`), built on `@omachine/body-sdk` and Mineflayer.

## Architecture (Orthogonal 3-Layer Split)

- **System-2 Brain (Multimodal LLM) — Domain Tools + On-Demand Multi-Angle Vision**:
  - `join_server` / `leave_server` / `server_status` (Offline LAN, AuthMe silent `/register`+`/login`, `0600` saved profiles, Microsoft Device Code Flow, full Brigadier `declare_commands` discovery, live `online_players`, and live HUD snapshot)
  - `chat` sends in-game conversation. Use `command` separately for server commands.
  - **`query`** reads `self`, `world`, `terrain`, `players`, `entities`, `blocks`, `containers`, `inventory`, `window`, `hud`, `commands`, `recipes`, `server` and `changes`. A closed container retains its last inspection until replacement, unload or world reset. Commands describe the last tree announced to this character. Neither `query` nor `server_status` requests a refresh.
  - **`act`** *(precision short atomic execution, zero whitelists)*: exact-parameter `interact` (doors with `open`/`closed`/`toggle`, beds, chests, switches, vehicles, NPCs, animals), `dismount`, `mine` (harvest or explicitly clear an exact cell), `place` (one exact site or a clear nearby site), `craft`, `smelt`, `chest` (`inspect`/`store`/`take`), `give`, `drop`, `equip`, `use`, `move_to`, and `window` (`inspect`/`click`/`right_click`/`quick_move`/`close`). Safely coordinated with System-1 Jev via a brief execution lock while preserving immediate System-0 safety preemption, and backed by an explicit inventory refresh that waits for a full player window update.
  - `pin_waypoint`, `design_blueprint` and `inspect_blueprint` support landmarks, editable geometry and paged comparisons. See the [design decision](../../docs/decisions/0010-minecraft-designs.md).
  - **Built-in Multi-Angle Vision** (`observe(include_media=true, stream_ids=[...])` with background pre-warm & bounded capture budget): `pov_first_person`, `pov_overview`, and `pov_surround` (360° 2×2 labeled mosaic).
- **System 1** receives the current agreement before constructing a menu. Connected worlds refresh about twice per second. A relevant event can trigger an earlier update within the negotiated rate. A leased, unlocked avatar may explore or rest between assignments even with nobody online. A stop, a human takeover or loss of the lease suspends this activity.
  - The decision includes one concrete action and independent choices for gait, gaze and spacing when applicable. Following updates these choices without restarting the route. Precise interactions own the view and hands. Walking alone never opens a door. Attention includes the selected view, measured time facing roughly the same direction (within 15 degrees of starting yaw and pitch) and movement direction. Turns ease toward the chosen view. Swimming checks support before moving out of the water below an overhang.
  - Objects have separate entries by position or entity identity. Each answer uses the menu from its source observation. Replacement, a changed assignment, intervening player chat or expired evidence invalidates an old answer. Inspection remains available during movement. A new failure or uncertain submission can prompt a check for five seconds outside quiet time. A submission still in progress is excluded. Unresolved effects stay visible and block repeats after that window closes.
  - An explicit `until` pauses ordinary operations when the current inventory, destination distance and assigned design meet all requested conditions. An observation alone does not establish who caused the change. Local protection remains available.
  - Transfer quantities are exact. Check both inventories before repeating an unconfirmed transfer. A toss does not establish who received it. Blueprint progress counts observed team matches and records unknown or conflicting cells separately.
  - See [the decision](../../docs/decisions/0009-minecraft-instance-choices.md) and [the operating guide](SKILL.md) for the assignment fields.
- **System-0 breathing reflex** checks self air updates, movement and nearby blocks, with a 250 ms timer. A single upward input requires two fresh, falling samples, a latest reading at or below 14 air ticks and a clear exit within one metre. Existing upward progress, missing evidence and a control hold inhibit the reflex. Surfacing releases the input. A later air increase confirms recovery. A blocked exit, stale data, 500 ms without progress or a 1.5 s deadline also ends the attempt.
- Picking up items, standing near a door and being near a threat leave control with the current task. Choose `escape_lava` to swim to an adjacent dry ledge or select equipment directly. A frame's `last_interruption` identifies interrupted work with unconfirmed effects. Check the world before repeating it.

### Reading a world

Each result carries the connection, world instance, observation revision and read time. The sequence on a perception frame counts frames separately. Keep a revision from a current read for `changes`. An explicit gap calls for a new read. History covers at most 60 seconds and 32 MiB of encoded changes. An event marked `requires_detail` identifies data to inspect again, such as updated terrain. There is no archive of every previous chunk.

| Question | Example query |
| --- | --- |
| What changed after the last read? | `{"kind":"changes","since_revision":100}` |
| What is at this coordinate? | `{"kind":"blocks","shape":"point","center":[-1,65,4]}` |
| What is on this floor? | `{"kind":"world","shape":"slice","center":[8,64,8],"radius":10}` |
| Which chests were seen in this volume? | `{"kind":"containers","shape":"box","center":[0,60,0],"end":[16,80,16],"query":"chest"}` |
| What syntax did the server advertise? | `{"kind":"commands","query":"market","detail":true}` |
| Which recipes yield this result? | `{"kind":"recipes","query":"stick","detail":true}` |

- Coordinates use X, Y, Z. Boxes include their lower corner and exclude their upper corner. The default sphere has radius 16. Point and object reads include sight geometry. The 90° square view, collision line to a target, and rendered pixels answer different questions.
- `coverage` distinguishes unknown cells, work limits and empty results. Exact counts apply before pagination. For partial coverage the count is a lower bound. Use a smaller area or move the center to read another section. A ref identifies one instance and expires with it.
- Continue with the same `kind` and `cursor` set to the previous `next_cursor`. A page contains up to 150 rows and at most 7 KiB of JSON. A large overview uses named fields. For a split value, concatenate `fragment` in part order through `final` and decode the complete JSON value. Each cursor is single-use and expires on a world change, cache eviction or 60 seconds of inactivity.
- Player profiles, listed players and tracked positions have separate counts. A server may not advertise every player, command or plugin. An unknown plugin channel records its name, size and reason. Private payloads and credentials are excluded. A resource pack acknowledgment alone leaves the actual application state unknown.

See the [acceptance contract](../../docs/specs/0002-minecraft-observation.md) and the [protocol inventory](tests/protocol_coverage.test.ts).

## Source Module Layout (Strict POMDP Boundaries)

All source files under `bodies/minecraft/src/` follow POMDP dataflow boundaries (`Minecraft -> Mineflayer -> observation -> projection -> policy -> arbiter -> action/skills -> Mineflayer`), mechanically enforced by `tests/architecture.test.ts` (strict directory whitelist, unidirectional dependency matrix, intra-module isolation, zero circular dependencies):

- **`src/shared/`** — Cross-cutting stateless helpers: secret redaction (`redaction.ts`) and abortable/sleep timers (`timing.ts`).
- **`src/knowledge/`** — Static `minecraft-data` knowledge with zero live-world state: versioned registry (`registry.ts`), entity/block/item classifiers (`entities.ts`, `blocks.ts`, `items.ts`), and merged vanilla + server recipe search (`recipes.ts`).
- **`src/connection/`** — Mineflayer connection lifecycle: `0600` local profiles (`profiles.ts`), silent AuthMe handshake (`authme.ts`), and bot session creation/spawn/disconnect handling (`session.ts`).
- **`src/observation/`** — Strictly scoped to observing the Minecraft world and exposing factual read interfaces:
  - `decode/` decodes text, items, entity labels, command syntax, biome palettes and recipes. `evidence.ts` filters private fields before recording packet data.
  - `record/` holds inspected locations, server recipes, item slots, connection and world identities, the cue log and a separate change history bounded by 60 seconds and 32 MiB of encoded changes.
  - `ingest/` listens to protocol data and Mineflayer events, including existing completion requests and replies. It does not send requests. Active refresh belongs to [action/inventory_resync.ts](src/action/inventory_resync.ts).
  - `read/` assembles factual snapshots and validates all queries against [their shared input definition](src/observation/read/query_params.ts). Spatial, history and page reads have regression tests in [spatial.test.ts](tests/spatial.test.ts), [observation.test.ts](tests/observation.test.ts) and [pages.test.ts](tests/pages.test.ts).
  - `view/` provides horizontal block slices, the optional 3D viewer and multi-angle vision capture.
- **`src/projection/`** — Interprets one detached snapshot without consulting live Mineflayer objects. Includes gaze/salience/ranking heuristics (`salience.ts`), instance-based System-1 choices and attention targets (`cerebellum_menu.ts`), and `om-body/0-beta` frame assembly (`perception_frame.ts`).
- **`src/action/`** — Execution arbiter & motor skills: single priority lock (`arbiter.ts`: System-0 > System-2 > System-1), unreachable-block TTL cache (`reachability.ts`), unified atomic action space (`space.ts`), and 9 modular skills under `skills/` (`navigation`, `blocks`, `items`, `interaction`, `combat`, `locomotion`, `social`, `building`, `chat`).
- **`src/policy/`** — Three mutually isolated decision layers: System-0 reflexes (`reflex/reflex.ts`), System-1 Cerebellum option executor & tabu history (`cerebellum/{executor,option_history}.ts`), and System-2 Brain 8-tool dispatcher (`brain/tools.ts`).
- **`src/interface/`** — `om-body/0-beta` adapter shell: pure handshake declaration (`handshake.ts`), debounced `body.event` reporter (`reporting.ts`), and thin top-level assembly (`adapter.ts`).
- **Root `src/{index,main}.ts`** — Public barrel and `om-body-minecraft` CLI entrypoint (`dist/main.js`).

## Quick Start (Managed `stdio` — Recommended, Just Like MCP)

Because `@omachine/body-minecraft` is a pure network client, `oms-ext-embodied` can launch and supervise it automatically over `stdio` — **no separate terminal process and no Bearer token needed**:

> Need a full-featured, cloud-agnostic personal survival server (pre-baked thin Docker image with 46 pinned Paper 1.21.4 datapacks & plugins, automated RCON hot backups, and one-command ops)? See [`docker/companion-smp/README.md`](docker/companion-smp/README.md).

```sh
# 1. (Optional) Start local PaperMC 1.21.4 + AuthMeReloaded survival server
docker compose -f bodies/minecraft/docker/docker-compose.yml up -d

# 2. Register TypeSafe AI SystemOne (`jev-latest`) as System-1 Cerebellum
export TYPESAFE_API_KEY="<your-typesafe-api-key>"
om embodied cerebellum add typesafe_jev \
  --protocol djev-evaluate \
  --url https://api.typesafe.ai/v1/systemone \
  --model jev-latest \
  --api-key-env TYPESAFE_API_KEY \
  --timeout-ms 5000 \
  --default-for-mode discrete-choice
om embodied cerebellum test typesafe_jev

# 3. Build once locally
cd bodies/minecraft && npm install && npm run build

# 4. Register as an auto-managed `stdio` Body (`--command` infers `--transport stdio`)
om embodied body add minecraft \
  --name "Minecraft Companion" \
  --cerebellum typesafe_jev \
  --max-rate-hz 5 \
  --command node -- "$(pwd)/dist/main.js" --transport stdio --body-id minecraft --viewer-port 3007 --camera first_person
```

Verify online with `om embodied body list` (`Online: ✓ online`, `Tool Group: ext_embodied_b_minecraft`), then chat naturally via `om ask` to join any Minecraft server.

### Remote / Cloud-to-Edge Mode (`reverse-ws`)

Use `reverse-ws` when running `@omachine/body-minecraft` on a different machine from your `oms` server:

```sh
om embodied body add minecraft --cerebellum typesafe_jev --max-rate-hz 5
export OM_BODY_TOKEN="$(om embodied body token-create minecraft --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.bearer_token)')"

cd bodies/minecraft && npm install && npm run build
node dist/main.js \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id minecraft \
  --token-env OM_BODY_TOKEN \
  --viewer-port 3007 \
  --camera first_person
```

Live browser camera URLs while connected:
- First-person POV: `http://127.0.0.1:3007/?camera=first_person`
- Cinema follow cam: `http://127.0.0.1:3007/?camera=third_person`
- 60 FPS aerial orbit: `http://127.0.0.1:3007/?camera=orbit_overview`
- Elevated overview: `http://127.0.0.1:3007/?camera=overview`

Pass `--no-vision` on minimal headless hosts without Chrome/Chromium, or `--chrome-bin /path/to/chrome` (`OMACHINE_MC_CHROME_BIN`) to specify a browser binary.

## Verify Offline

```sh
cd bodies/minecraft
npm run typecheck
npm test
npm run check
npm run build
```
