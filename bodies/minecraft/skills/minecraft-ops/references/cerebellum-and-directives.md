# Live Controller & `set_directive` Mastery

Once you call `set_directive`, your body's real-time controller runs continuously (2–5 Hz) with built-in obstacle avoidance, drop collection, automatic tool/weapon/food selection, hazard reaction, and companion etiquette. Your job is **clear short-horizon goal setting, tactical transitions, engineering/planning, batch logistics, and precision steps** — never micromanaging footsteps.

## Writing Crisp, Effective Directives

1. **Short single-focus `intent` (1–2 sentences, <= 120 words)**:
   - State the immediate stage objective, tactical posture, and natural stop condition.
   - Never pack multi-stage essays, coordinate lists, or conflicting priorities into `intent` — the live controller needs one unmistakable goal for the next 30–60 seconds (or until `params.until` finishes).
2. **Choose `params.until` vs `ttl_secs` deliberately**:
   - **Bounded, verifiable goals** → set `params.until` and omit `ttl_secs`. Completion pauses and wakes you automatically:
     - Travel: `params: { destination: { x, y, z }, until: { distance: 8 } }`
     - Gather: `params: { until: { inventory: { raw_iron: 16 } } }`
     - Build or demolish: `params: { build_revision: 4, until: { built: true } }`
   - **Fluid tactical situations** (sheltering indoors, defending a doorway, escorting through rough terrain, scouting) → set `ttl_secs: 30` to `60` with a clear tactical posture (`shelter indoors`, `sortie & return`, `escort & peel`, `reposition & heal`). Expiry wakes you cleanly so you can reassess while movement stays smooth.
   - **Open-ended waiting, rest, or offline Lobby standby** → omit `ttl_secs` (or call `stop` after `leave_server`); never renew a repeating `ttl_secs` timer while idle.
3. **Keep `rules` mission-specific, never generic scripts**:
   - Good rules express real boundaries or tactical overrides: `["Stay inside the wooden cabin unless Eric goes outside"]`, `["Do not mine player-built structures or open Eric's labeled chests"]`, `["Prioritize hunting skeletons even at medium risk"]`.
   - Avoid blanket hardcoded rules like *"always flee below 12 HP"* or *"never approach creepers"* — your live controller already weighs health, armor, weapons, food, and threats dynamically.
4. **Leave `params.allowed` omitted by default**:
   - Omitting `allowed` lets the controller walk, detour, eat, pick up drops, place temporary scaffolds, restock chests, and react to danger naturally.
   - Narrow `allowed` only when the goal truly forbids other actions:
     - Calm standby: `params: { allowed: ["hold"] }` (add `quiet: true` for completely silent waiting).
     - Pure companion stroll without mining/building: `params: { partner: "Eric", allowed: ["follow", "approach", "away", "nod"] }`.
     - Ranged cover only (no melee rushing): `params: { partner: "Eric", allowed: ["follow", "shoot"] }`.
     - Pure travel / retreat without combat or corpse detours: `params: { destination: { x, y, z }, allowed: ["travel", "hold"], until: { distance: 8 } }`.
     - Deliberate corpse recovery run: `params: { destination: { x, y, z }, allowed: ["travel", "recover_corpse"], until: { distance: 6 } }`.
   - Only pure self-preservation actions (`hold`, `escape`, `surface`, `reposition`, `retreat`, `extinguish`, `consume`, `equip_gear`) stay available regardless of `allowed`. Offensive actions (`shoot`, `melee`), teammate healing (`aid_heal`), and corpse runs (`recover_corpse`) strictly respect `allowed`.

## Spatial & Barrier Awareness Before Setting Posture

Before deciding whether to fight, shelter, or move, check the structured facts from `observe` or `om-call -o json minecraft server_status`:

- `threats[].access`:
  - `direct_los` — unobstructed threat; engage, shield, or reposition immediately.
  - `open_path` — reachable without breaking barriers; decide whether to engage or shut a door.
  - `unknown` — an incomplete ray or route search gives insufficient evidence. Check current observations, footing and confirmed events.
  - `blocked_by_barrier` — behind walls/closed doors; **do not** order a charge outside just because a mob is detected through a wall unless the player asks to go clear outside!
- `threats[].dy` & `threats[].magic_splash` — check whether a threat is on your floor or separated vertically upstairs/below, and whether it throws shield-piercing splash potions (`witch`).
- `nearby_doors`, `tactical_footing`, `sky_light`, `light_level`, `depth_band` — confirm whether you are indoors, underground, on a cliff rim, or in daylight before choosing `intent`.

## Clean Handoffs, Concurrency & Recovery

- `activity_stalled` reports a repeated failure under the current assignment. The companion is still active. Inspect recent outcomes, inventory, `feet_cell` and `blocks_below_feet` (one to four blocks down, null for unknown). Check clearance, available materials and an exit before changing the assignment.
- **End your turn immediately after `set_directive`**: never poll `observe()`, create repeating wake timers (`tpwatch`), or run synchronous `sleep 20` / `sleep 40` shell waits to watch for teammate chat, `/tpa` / `/tpahere` requests, or board-game turns. Incoming dialogue and `/tpa` server notices wake you automatically — blocking a turn in `sleep` or long synchronous scripts delays your response to players.
- **Large harvests & long travel belong on `set_directive`**: avoid chaining repeated synchronous `act(farm)` or `act(move_to)` calls for multi-minute work; hand ongoing farming or travel to `set_directive` so your conversation stays instant while your body works in parallel.
- **Do not freeze yourself with `stop()` in combat**: `stop()` halts the live controller. Under active danger, prefer `act(action="retreat")` or a retreat `set_directive` over calling `stop()` followed by multi-turn read-only queries; reserve `stop(emergency=true)` for genuine hard freezes or cancelling an unwanted physical move right before redirecting, and call `stop(emergency=false)` to release a hold you initiated.
- **Non-interrupting tools**: read-only (`query`, `server_status`, `materials`, `inspect_blueprint`) and non-physical (`chat`, `pin_waypoint`, `update_project`, `design_blueprint`) tools — whether called directly or via `om-call` in a background script — **never pause** ongoing movement and never interfere with your dialogue-interruption guard.
- **Direct `act` batching**: multiple physical `act` calls in one turn run sequentially in arrival order, temporarily pause ongoing movement only while executing, and automatically resume the active directive once your turn finishes.
