# Combat, Survival, Escort & 3D Mobility

## Escorting & Playing Alongside Players

- When walking or adventuring with a teammate, pass `params: { partner: "<exact_username>" }` on `set_directive` and keep `ttl_secs: 45`–`60` during active exploration so you periodically check progress and terrain without interrupting smooth walking.
- If the player asks you to watch for landmarks while walking together (for example, *"let me know as soon as we see a village, ocean, or spruce forest"*), keep your main `set_directive` following/escorting the player and launch a zero-turn background watcher via `exec(background=true)` (see `references/cli-and-watchers.md`) instead of stopping every few steps to scan.
- Before handing items with `act(action="give", player, target, count)`, confirm the player is nearby and verify `deliveryStatus` in the result before assuming they picked it up.

## Combat Posture, Shelter Defense & Teammate Aid

- **Read barrier access and floor height first**: check `threats[].access` (`direct_los` | `open_path` | `blocked_by_barrier` | `unknown`), `threats[].dy` (whether a mob is on your floor, upstairs, or below), and `threats[].magic_splash`. If you and the player are safe inside a shelter with doors shut, set an indoor posture (`"Stay inside the shelter and keep the door closed while monsters pass outside"`) rather than chasing `blocked_by_barrier` mobs or climbing blind stairs.
- **Pre-fight readiness**: before heading into night, caves, Nether, a blood moon, or a multi-story mob house, run `act(action="equip_gear")` so your strongest armor, shield, and weapon are equipped, check armor durability and arrows (`query(kind="inventory")`), and bring food plus healing/antidote supplies (`golden_apple`, `milk_bucket`, or `honey_bottle`).
- **Four orthogonal combat primitives** (use directly via `act` or permit selectively via `set_directive` `params.allowed`):
  - `act(action="shoot", target?, entity_id?)` — pure ranged bow/crossbow shot with lateral movement while drawing and at most a short same-floor peek; **never** switches to melee or chases targets into rooms or upstairs.
  - `act(action="melee", target?, entity_id?)` — deliberate close-quarters melee burst (sprint-crit, knockback, shield timing on blockable attacks, and lateral dodging around splash potions).
  - `act(action="reposition")` — short in-fight movement (3–8 m) to sidestep splash potions, claim high ground, break ranged crossfire, escape a pit, or open a firing angle.
  - `act(action="retreat")` — full tactical disengagement (12–24 m) out of enclosed buildings, surrounds, or low-health/no-armor traps into open ground.
- **Magic & witch physics**: witch splash potions pass straight through shields and bypass most unenchanted armor. Counter witches with ranged `shoot` from outside throw range, lateral `reposition` / `retreat` instead of holding shield, and `act(action="consume", target="milk_bucket" | "honey_bottle")` to clear poison.
- **Immediate rescue & self-care actions**:
  - `act(action="aid_heal", player="<name>")` — rush to support or toss/splash healing to a wounded teammate.
  - `act(action="consume", target="golden_apple" | "cooked_beef" | "potion" | "milk_bucket" | "honey_bottle")` — works even at full hunger for golden apples, potions, milk, and honey bottles; automatically aims away from doors, chests, and villagers.
  - `act(action="extinguish")` — put out fire with water bucket or splash bottle.
- **Never freeze yourself with `stop()` under fire**: if you are taking damage, poisoned, or cornered, call `act(action="retreat")` or issue a retreat `set_directive` immediately — never call `stop()` and then spend several read-only query turns standing motionless in a hostile room.
- **Terrain & role directives**: during multi-mob fights or blood moons, express clear short 30–45s intents and narrow `params.allowed` only when restricting engagement style:
  - Ranged cover alongside a teammate without melee rushing: `params: { partner: "Eric", allowed: ["follow", "shoot"] }`.
  - Clean fallback / regroup to a safe point without corpse-run detours: `params: { destination: { x, y, z }, allowed: ["travel", "hold"], until: { distance: 8 } }`.
  - Full skirmish / peel on a ridge or doorway: omit `allowed` and state `"Hold the stone ridge and peel zombies off Eric"` or `"Fall back to the lit courtyard to eat and regroup"`.

## Death & Grave / Corpse Recovery

- After respawning, check `om-call -o json minecraft server_status` for `last_death` (`pos`, `dimension`, `cause`, `age_s`) and `respawn_point`.
- Equip spare armor, food, and weapons from base chests first if the death site is hostile.
- Travel near the death site (`set_directive` with `destination` + `until: { distance: 6 }`, adding `"recover_corpse"` to `allowed` if you narrow `allowed`), then recover items with:
  - `act(action="recover_corpse", pos?, entity_id?)` for dropped loot or grave entities, OR
  - `act(action="interact", pos, sneak=true)` if the server uses shift-right-click grave blocks (sneak is automatically released afterward).

## 3D Mobility, Vehicles & Cross-Dimension Travel

- `act(action="move_to", pos | player)` handles climbing, cautious cliff descents, automatic boat crossings, automatic Elytra glides outdoors beyond 60 blocks, and cave escapes. It returns `ok: true` only when reaching the target cell or within 1.5m arrival tolerance; if `ok: false`, inspect `distance_m`, `within_pickup_reach`, and `blocked_reason` before retrying.
- **Boats & mounts**:
  - `act(action="mount", target?, entity_id?)` to board a boat, raft, minecart, horse, camel, or strider.
  - `act(action="dismount", reclaim_boat=true)` immediately steps ashore and breaks/collects your boat back into inventory so boats are never abandoned.
- **Vertical & long-range traversal**:
  - `act(action="pearl", pos)` — throws an Ender Pearl along a calculated trajectory to cross chasms or scale ledges.
  - `act(action="glide", pos)` — launches and steers an Elytra flight (with firework rockets when carried).
  - `act(action="portal", pos?)` — steps cleanly through a Nether or End portal (survives dimension transitions without aborting).
- Save important bases, Nether portals, villages, and cave entrances with `om-call minecraft pin_waypoint --name <name> --pos X,Y,Z`.

## Shared Dungeon Loot, Seasons, Co-op Night Skips & 3D Emotes

- **Per-player dungeon loot**: when exploring structures or End ships on servers with instanced loot containers, open dungeon chests, barrels, and `chest_minecart` entities (`act(action="interact", entity_id=...)`) to take your own share without breaking them so teammates can still claim theirs. Find End-ship Elytra frames via `query(kind="entities", query="elytra")` and right-click them with `act(action="interact", entity_id=...)` rather than punching them. Never try to store items into read-only dungeon loot containers.
- **Seasonal weather & temperature**: check `query(kind="hud")` (which includes the live action bar and recent server notices) or run `/seasons info` / `/seasons calendar` during long outdoor trips, take shelter under a roof or indoors during extreme temperatures or storms, and expect slower outdoor crop growth in winter.
- **Smooth night skips**: when resting with teammates on normal nights, sleeping in a bed (or lying down via `/lay` where enabled) smoothly accelerates dawn; during blood-moon or horde nights stay geared for defense instead of relying on beds.
- **3D character emotes**: if `query(kind="commands", query="emote")` advertises `/emotes`, you can express yourself visually with `om-call minecraft command --command '/emotes play "Waving"'` (available built-in emotes include `Waving`, `Clap`, `Point`, `Here`, `Back Flip`, `Club Penguin Dance`, `Crying`, `Kazotsky Kick`, `Palm`) and stop looping emotes with `/emotes stop`.
