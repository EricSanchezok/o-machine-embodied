# `bodies/minecraft` (`@omachine/body-minecraft`)

Visually grounded, orthogonal three-layer multiplayer Minecraft Java Edition companion Body Adapter for O-Machine (`om-body/0-beta`), built on `@omachine/body-sdk` and Mineflayer.

## Architecture (Orthogonal 3-Layer Split)

- **System-2 Brain (Multimodal LLM) — Domain Tools + On-Demand Multi-Angle Vision**:
  - `join_server` / `leave_server` / `server_status` (Offline LAN, AuthMe silent `/register`+`/login`, `0600` saved profiles, Microsoft Device Code Flow, full Brigadier `declare_commands` discovery, live `online_players`, and live HUD snapshot)
  - `chat` sends in-game conversation. Use `command` separately for server commands.
  - **`query`** reads `self`, `world`, `terrain`, `players`, `entities`, `blocks`, `containers`, `inventory`, `window`, `hud`, `commands`, `recipes`, `server` and `changes`. A closed container retains its last inspection until replacement, unload or world reset. Commands describe the last tree announced to this character. Neither `query` nor `server_status` requests a refresh.
  - **`act`** *(precision short atomic execution, zero whitelists)*: exact-parameter `interact` (doors with `open`/`closed`/`toggle`, beds with Nether/End safety, chests, switches, vehicles, NPCs, animals), `dismount`, `mine` (harvest or explicitly clear an exact cell with dig-safety and timeout guards), `place` (one exact site or a clear nearby site), `craft` (2x2/3x3 with cursor/grid recovery & remainder handling), `smelt` (furnace/blast_furnace/smoker compatibility), `chest` (`inspect`/`store`/`take`), `give` (with `playerCollect` receipt confirmation), `drop`, `equip`, `use`, `move_to`, `window` (`inspect`/`click`/`right_click`/`quick_move`/`close`), `look`, and `defend`. Safely coordinated with System-1 Jev via a brief execution lock while preserving immediate System-0 safety preemption, using passive event-driven slot confirmation instead of synthetic drag packets.
  - `pin_waypoint`, `design_blueprint`, `materials`, and `inspect_blueprint` support landmarks, editable geometry, exact material expansion, and paged comparisons. See the [design decision](../../docs/decisions/0010-minecraft-designs.md).
  - [First-person vision](#checking-visual-delivery) supports deliberate inspection and comparison. Operators can enable additional camera angles.
- **System 1** receives the current agreement and a menu of feasible actions. Active work and new danger refresh up to the negotiated rate, capped at 5 Hz. An idle avatar normally refreshes at most twice per second. A stop, takeover or lost lease revokes control.
  - A decision combines a concrete action with gait, gaze and spacing where applicable. Changes to these axes can preserve the route. A precise interaction owns the view and hands. A moving companion can use fresh footsteps when a direct route fails. Every step still needs collision clearance and physical support.
  - Each choice refers to an observed instance. A change of world, target, agreement or authority invalidates earlier choices. A new relevant message can interrupt long synchronous work at a safe point. The agent can assess and aid a designated companion under `follow` or `guard`. An explicit restriction still applies to attacks and aid. Local emergency self-care stays available.
  - Give ongoing work to the local policy. A guard keeps one anchor during a rescue. Returning to the post after leaving its range produces one progress update. Quiet mode keeps it readable without an alert. A destination can be a waypoint in a longer task. Read `activity_progress` for the current phase, restrictions and verified effect. When both travellers stop together, follow stays active. Its progress notice summarizes observed separation, personal health and retained contacts for that leg. The longest sampled interval outside follow range includes movement by both travellers. If a companion walks away during a brief physical interruption, a [fresh observation](../../docs/specs/0020-body-directive-resumption.md) can return the decision to the local policy after the interaction settles. Recent hits and observed deaths appear separately from live threats in `query(kind="entities")`.
  - `recent_combat` groups the latest 128 damage events attributed to you within 30 seconds, reporting the 12 most recent target instances. `target_ref` links interruptions, damage and observed deaths. A named attack binds once before waiting for control. An absent target can only supply context. Compare `first_hit_at_ms` and `last_hit_at_ms` before comparing counts. The current exchange shows up to four events in each direction in the last five seconds. `exposed_players` includes short accessible approaches. `ranged_lines_to` identifies players in an open ranged line. A clear line alone cannot identify who was hit.
  - [Landing observations](src/observation/read/destination.ts) serve both [direct travel](src/action/skills/mobility/move_to.ts) and ongoing work. A proposed landing outside the tolerance does not count. A single trip completes on stable arrival without an intervening floor. An explicit `until` or `once` can make an assignment finite.
  - A transfer names its direction. A partial handoff advances only by the verified quantity. The same assignment cannot automatically retrieve an outgoing material to satisfy an old stock goal. A new explicit withdrawal or authorized construction restock remains possible.
  - See the [activity contract](../../docs/specs/0019-minecraft-shared-activity-and-evidence.md) and [operating guide](skills/minecraft-ops/SKILL.md) for the assignment fields.
- **System-0 breathing reflex** checks self air updates, movement and nearby blocks, with a 250 ms timer. A single upward input triggers on fresh (<= 1.5 s) falling air at or below 40 air ticks — or while actively drowning at `airTicks <= 0` — whenever an unobstructed water column leads to surface air within 8 blocks. Existing upward progress, solid ceilings/shoulders, missing evidence, and a control hold inhibit the reflex. Surfacing releases the input; a later air increase confirms recovery. A 500 ms stalled ascent enters a 1.5 s cooldown before retrying rather than permanently locking out.
- Picking up items, standing near a door and being near a threat leave control with the current task. Choose `escape_lava` (7-block BFS to dry land or extinguishing water) or select equipment directly. A frame's `last_interruption` identifies interrupted work with unconfirmed effects. Check the world before repeating it.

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

## Action evidence and protocol coverage

A tool response can include an `attempt_id` and `effect`. The [operator guide](skills/minecraft-ops/SKILL.md#checking-an-action) explains review and retry. The [effect contract](../../docs/specs/0015-minecraft-effects-and-capabilities.md) covers both controllers.

When the player sees a book, window, sign editor, title or action bar during a command or an action, `observed_changes` can include bounded `query` arguments for the latest observation of each kind. The references stay within the current connection, world and retained history. They show timing only. Read private contents separately and confirm the requested effect before continuing.

The travel choice, movement and completion check use the same resolved point and three-dimensional radius. A passing jump or a moving vehicle cannot finish a ground approach. A blocked route can report the first missed step. Holding outside a destination for 15 seconds can trigger a separate non-halting stall notice. The agent can read the last result even after the task ends.

The world project retains pending effects across assignments. After 15 seconds without confirmation an unresolved submission needs review. It still blocks a conflicting write. Verify the current state before marking an attempt reviewed. Only explicit grants permit delegated passage, excavation or mining supplies. The terrain record distinguishes an exact repair from a substitute or an unobserved change. An intervening player edit can invalidate ownership even if the material matches.

Inventory and window queries identify predicted slots until an update or close. A click alone cannot complete an inventory objective. Recovery uses the recorded deficit, matching drops and a unique marker associated with the owner at the death site. Explicit targets remain available. Attempts for the same death share a record across manual and delegated calls.

Crafting distinguishes cursor updates from result previews. An interrupted transfer reports the observed grid and cursor, checks recovered quantities and stops on unexplained differences. The agent can compare the current inventory with the last attempt even if the workbench has closed.

The adapter checks each manually emitted packet layout on first use against the [tested wire layouts](tests/wire_effects.test.ts). An available packet does not guarantee server permission or a particular plugin behavior. Integration coverage includes direct Paper 1.21.4 and a 26.1 client connection to Paper 1.21.4 through ViaVersion. Native 26.1 server behavior remains unverified.

When adding an action, cover the observable result and an unrelated update. Test one changed material, direction or event order. Route removal through the shared guard and exercise new manual packets through a real encoder and decoder with a subsequent heartbeat.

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
- **`src/action/`** — Execution arbiter & motor skills: single priority lock (`arbiter.ts`: System-0 > System-2 > System-1), unreachable-block TTL cache (`reachability.ts`), unified atomic action space (`space.ts`), and 12 modular skills under `skills/` (`navigation`, `blocks`, `crafting`, `furnace`, `containers`, `inventory_ops`, `interaction`, `combat`, `locomotion`, `social`, `building`, `chat`).
- **`src/policy/`** — Three mutually isolated decision layers: System-0 reflexes (`reflex/reflex.ts`), System-1 Cerebellum option executor, preflight & tabu history (`cerebellum/{executor,option_history,preflight}.ts`), and System-2 Brain 12-tool dispatcher (`brain/tools.ts`).
- **`src/interface/`** — `om-body/0-beta` adapter shell: pure handshake declaration (`handshake.ts`), world-scoped work record (`project.ts`), debounced `body.event` reporter (`reporting.ts`), overhead 3D thought-bubble & ambient capsule translator (`thought_bubble.ts`, auto-detecting `om-bubble` from `declare_commands`), and thin top-level assembly (`adapter.ts`).
- **Root `src/{index,main}.ts`** — Public barrel and `om-body-minecraft` CLI entrypoint (`dist/main.js`).

## Quick Start (Managed `stdio` — Recommended, Just Like MCP)

Because `@omachine/body-minecraft` is a pure network client, `oms-ext-embodied` can launch and supervise it automatically over `stdio` — **no separate terminal process and no Bearer token needed**:

> Need the full **one-click Companion SMP survival server & client showcase** (public GHCR image `ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4` with 59 pinned Paper 1.21.4 addons, 3 first-party O-Machine plugins, zero-touch auto-tuning, and matching zero-conflict Fabric `.mrpack` client pack on GitHub Releases)? See [`docker/companion-smp/README.md`](docker/companion-smp/README.md) and [`client-pack/README.md`](client-pack/README.md).

```sh
# 1. (Optional) Start local PaperMC 1.21.4 + AuthMeReloaded survival server
docker compose -f bodies/minecraft/docker/docker-compose.yml up -d

# 2. Register a parallel decision System-1 Cerebellum (e.g. TypeSafe SystemOne or OpenRouter Decisions)
export TYPESAFE_API_KEY="<your-typesafe-api-key>"
om embodied cerebellum add typesafe_jev \
  --protocol typesafe-systemone \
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
export OMACHINE_BODY_TOKEN="$(om embodied body token-create minecraft --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.bearer_token)')"

cd bodies/minecraft && npm install && npm run build
node dist/main.js \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id minecraft \
  --token-env OMACHINE_BODY_TOKEN \
  --viewer-port 3007 \
  --camera first_person
```

Live browser camera URLs while connected:
- First-person POV: `http://127.0.0.1:3007/?camera=first_person`
- Cinema follow cam: `http://127.0.0.1:3007/?camera=third_person`
- 60 FPS aerial orbit: `http://127.0.0.1:3007/?camera=orbit_overview`
- Elevated overview: `http://127.0.0.1:3007/?camera=overview`

Pass `--no-vision` on minimal headless hosts without Chrome/Chromium, or `--chrome-bin /path/to/chrome` (`OMACHINE_MC_CHROME_BIN`) to specify a browser binary.

## Checking visual delivery

Run `node scripts/watch-vision.mjs default minecraft` on an operator computer with an authenticated `om` CLI. Open the printed private loopback URL. A single shot or foreground polling invokes `om -m default embodied body sense minecraft --media --stream pov_first_person`. The viewer removes local downloads after each read. The host receives normal media blobs. Stop the command with Ctrl+C.

- The default stream is the avatar's eye. `--auxiliary-views` additionally advertises `pov_overview` and `pov_surround` to **all** authenticated stream consumers. These are external cameras. The protocol does not identify the human separately from the agent at the Body. Keep the flag off for an embodied-only session.
- [Using pictures](skills/minecraft-ops/SKILL.md#seeing-from-your-own-eyes) describes the agent's controls. The first-person query returns JPEG attachments and corresponding time, pose in radians, vertical field of view in degrees, crop and revision. Glance, normal and detail use 512×288, 960×540 and 1920×1080 before cropping. The operator stream does not evict the agent's six recent query pictures. The headless viewer renders on demand. A cold browser can take longer than a single request budget to load. Let it finish warming before retrying. For an absolute look, yaw starts at north and increases to the left. Positive pitch looks up. The result reports the observed change and final angles. Comparisons report the shortest relative heading in degrees (positive right), elevation (positive up), elapsed time and eye displacement.
- On a server offering [compatible horizon data](../../docs/decisions/0041-minecraft-horizon.md), the player's existing connection can supply distant scenery. The first picture may contain only nearby chunks. In later pictures, `pose.terrain.outer_section_blocks` is the distance to the farthest included section center. Hills, walls, missing data and coarse sampling limit what the eye can distinguish. A picture cannot guarantee visibility or contact at that distance.
- A connection can prime up to 16 terrain sections. Looking requests nearby sections and a cone ahead for up to 45 seconds, bounded by the server and local ceilings of 128 chunks, 4 outstanding requests and a 1 MiB/s response budget with short bursts. The worker keeps up to 3500 surfaces in memory. Up to 4096 reduced surfaces (about 20 MiB of payload) can persist per world under the private project directory. The server must revalidate a cached timestamp before use. With vision disabled or without a compatible offer, there are no terrain requests.
- `query(kind="vision", perspective="self")` shows the front and back of the current skin and a schematic of worn gear. Gray indicates missing texture data. The fixed portrait excludes the surroundings. To take off gear, use `act(action="equip", slot="head", target="empty")` or the appropriate worn slot. Keep one inventory slot free.
- Treat registry coverage as a summary of loaded chunks since connection. It cannot identify every visible approximation. New materials can be missing, banner patterns and resource packs are absent and maps depend on received patches. Collision geometry differs from transparency. A previous image cannot establish current reach.
- Retention is explicit. At most 24 selected images of up to 2 MiB each live in the local world project album under random private IDs. Session control changes, world switches and disconnects invalidate short-term references. Forgetting a picture affects only the Body copy. Protect project storage and treat IDs as private.
- `--s1-vision` allows one recent glance on a meaningful change at most once per six seconds under normal operation. Enable only with a negotiated first-person stream and a controller configured to consume vision. Danger and control transitions invalidate pending glances. The reflex path never awaits capture.

With Chromium and ffmpeg installed, run `OMACHINE_MINECRAFT_TEST_CHROME=1 npm test -- tests/vision_browser.test.ts`. Compare S1 publication time and image arrival separately. To check model delivery, seal randomized visual answers before sending unnamed test pictures. Ask for spatial relations and legible marks without scene hints or structured reads. Separately compare a live first-person query with the very JPEG returned to the agent. A passing screenshot test alone cannot verify inference.

## Verify Offline

```sh
cd bodies/minecraft
npm run typecheck
npm test
npm run check
npm run build
```

## Reviewed construction and independent inspection

Use the [architecture handbook](skills/minecraft-ops/references/building-and-architecture.md) for the survey, design and handover workflow. The [design contract](../../docs/specs/0014-minecraft-design-and-field-verification.md) links the evidence and movement checks.

- `design_blueprint(dry_run=true, export_compiled=true)` returns a short sample, a SHA-256 `plan_hash` of the compiled JSON bytes, a `review_hash` covering the observed work cells and a separate application/json attachment. On save, pass `expected_review_hash` from that preview. A stale review leaves the active revision untouched. The compiled file is evidence for inspection. Submit the original recipe to save. `site_radius` adds a local surface sample to the exterior preview.
- `inspect_blueprint` reports historical completion as `evidence=archive`. A live recheck of the last completed plan uses `recheck=true`. Exporting the compiled attachment requests a live check too. The comparison does not reactivate the project. `cleanupOnly` identifies temporary support removal, including backing in a planned opening.
- The material report separates the whole recipe (`total_needed`) from the measured remaining bill (`remaining_needed`). Unseen cells are excluded and counted in `unknown_cells`. Direct inventory and recorded containers within 64 blocks are allocated first. `ingredients_in_known_chests` reports potential withdrawals for recipes after allocating direct stock. `recipe_outputs` includes intermediates and depends on acquiring `raw_shortage`. Verify availability and ownership in the world.
- `query(kind=volume)` uses an exclusive end coordinate. Voxel index zero denotes missing observations. When states are enabled, `collision_rle` selects entries in `collision_palette` (null for unknown, empty list for no collision, otherwise local AABBs). Light values use block and sky nibbles with missing sky and block flags 0x100 and 0x200 respectively. A value of -1 means both channels are absent.
- Hostile access can be `unknown` when the route search or collision ray lacks evidence. A clear straight line and a directed walkable path are separate observations. A temporary path budget cannot establish that a wall exists.


The project key uses the login UUID so that player-list arrival cannot change which draft and temporary supports reopen. A new project replaces the active one. Keep the saved revision and the before survey until the site check is complete. [Door state and reconnection findings](../../docs/postmortems/0001-minecraft-field-completion.md) describe the regression coverage.

The 3D viewer serves a worker with the exact air names from block knowledge. The bundled upstream predicate also hides stairs. Review the [worker test](tests/viewer_worker.test.ts) before changing the pinned viewer version. Use measured block entities and actual container interactions for signs and storage that the browser renderer omits.
