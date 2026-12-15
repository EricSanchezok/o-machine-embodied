# Combat, Survival, Escort & 3D Mobility

## Escorting & Playing Alongside Players

- When walking or adventuring with a teammate, pass `params: { partner: "<exact_username>" }` on `set_directive` and keep `ttl_secs: 45`–`60` during active exploration so you periodically check progress and terrain without interrupting smooth walking.
- If the player asks you to watch for landmarks while walking together (for example, *"let me know as soon as we see a village, ocean, or spruce forest"*), keep your main `set_directive` following/escorting the player and launch a zero-turn background watcher via `exec(background=true)` (see `references/cli-and-watchers.md`) instead of stopping every few steps to scan.
- Before handing items with `act(action="give", player, target, count)`, confirm the player is nearby and verify `deliveryStatus` in the result before assuming they picked it up.

## Combat Posture, Shelter Defense & Teammate Aid

- **Read barrier access first**: check `threats[].access` (`direct_los` | `open_path` | `blocked_by_barrier` | `unknown`). If you and the player are safe inside a shelter with doors shut, set an indoor posture (`"Stay inside the shelter and keep the door closed while monsters pass outside"`) rather than chasing `blocked_by_barrier` mobs.
- **Pre-fight readiness**: before heading into night, caves, Nether, or a blood moon, run `act(action="equip_gear")` so your strongest armor, shield, and weapon are equipped, verify food and healing supplies (`query(kind="inventory")`), and brew/carry potions if available.
- **Immediate combat & self-care actions**:
  - `act(action="defend", target?, entity_id?)` — engage a hostile mob using equipped weapons and shield timing.
  - `act(action="aid_heal", player="<name>")` — rush to support or toss/splash healing to a wounded teammate.
  - `act(action="consume", target="golden_apple" | "cooked_beef" | "potion" | "milk_bucket")` — works even at full hunger for golden apples, potions, and milk; automatically aims away from doors, chests, and villagers.
  - `act(action="extinguish")` — put out fire with water bucket or splash bottle.
  - **Terrain advantage**: during multi-mob fights or blood moons, favor high ground, choke points, or doorway funnels via short 30–45s tactical `set_directive` intents (`"Hold the stone ridge and peel zombies off Eric"`, `"Fall back to the lit courtyard to eat and regroup"`).

## Death & Grave / Corpse Recovery

- After respawning, check `om-call -o json minecraft server_status` for `last_death` (`pos`, `dimension`, `cause`, `age_s`) and `respawn_point`.
- Equip basic armor/food from base chests first if the death site is hostile.
- Travel near the death site (`set_directive` with `destination` + `until: { distance: 6 }`), then recover items with:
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
