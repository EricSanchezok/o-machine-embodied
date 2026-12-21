# Combat, Survival, Escort & 3D Mobility

## Escorting & Playing Alongside Players

- Set `activity: "follow"` with the exact `partner` to accompany a player, or `activity: "guard"` with a partner to help from a post and return. For a peaceful escort, set `allow_attacks: false`. Leave `allowed` out to keep protective options open. Distinguish recent injury, possible exposure and a confirmed source. Check whether both of you can reach cover or regroup.
- If the player asks you to watch for landmarks while walking together (for example, *"let me know as soon as we see a village, ocean, or spruce forest"*), keep your main `set_directive` following/escorting the player and launch a zero-turn background watcher via `exec(background=true)` (see `references/cli-and-watchers.md`) instead of stopping every few steps to scan.
- For `give`, stand together on clear, firm ground. Use `slot` to distinguish different stacks of the same item. `delivery_status=confirmed_received` confirms pickup by the intended player. `returned` counts items you picked back up. `collected_by_others` counts pickups outside the handoff. Check an unconfirmed handoff with the recipient before sending more. Receiving food does not prove healing.

## Combat Posture, Shelter Defense & Teammate Aid

- **Read barrier access and floor height first**: check `threats[].access` (`direct_los` | `open_path` | `blocked_by_barrier` | `unknown`), `threats[].dy` (whether a mob is on your floor, upstairs, or below), and `threats[].magic_splash`. If you and the player are safe inside a shelter with doors shut, set an indoor posture (`"Stay inside the shelter and keep the door closed while monsters pass outside"`) rather than chasing `blocked_by_barrier` mobs or climbing blind stairs.
- **Pre-fight readiness**: before heading into night, caves, Nether, a blood moon, or a multi-story mob house, run `act(action="equip_gear")` so your strongest armor, shield, and weapon are equipped, check armor durability and arrows (`query(kind="inventory")`), and bring food plus healing/antidote supplies (`golden_apple`, `milk_bucket`, or `honey_bottle`).
- **Combat choices** are available through `act` and can be limited with `set_directive` `params.allowed`.
  - `act(action="shoot", target?, entity_id?)` — pure ranged bow/crossbow shot with lateral movement while drawing and at most a short same-floor peek; **never** switches to melee or chases targets into rooms or upstairs.
  - `act(action="melee", target?, entity_id?, held_item?)` closes on the selected target and strikes when clear. Compare `threats[].melee.opening` with weapon readiness. Default melee uses a weapon or an unarmed strike. Naming `melee_tool.name` in `held_item` gives slower, stronger hits than unarmed and uses tool durability. The selected hand stays with that target for one burst. You can change tactics or targets at any time. After `recent_melee_interruption`, check `query(kind="inventory")` for the current hand and remaining and maximum durability. The interruption identifies the earlier opponent and time. The reason for a missing item may be unknown. A player may be in the way. The minimum approach is a straight-line estimate. Check the terrain and watch for pursuit pulling you away from your companion.
  - `act(action="shield", player, entity_id)` can take a short step between a player and a visible shooter and face the shooter with your offhand shield raised. Use the shooter's ID. You risk a hit. Check `aligned`, `shield_blocked` and `partner_damage_observed` separately. A block alone cannot establish who was targeted or how safe the player is.
  - `act(action="reposition", player?)` seeks a short move to improve footing or exposure. Naming a player keeps the choice of landing near them. A moving player can still get away.
  - `act(action="retreat")` can leave a companion exposed. Check if the threat can still follow.
- **Magic & witch physics**: witch splash potions pass straight through shields and bypass most unenchanted armor. Counter witches with ranged `shoot` from outside throw range, lateral `reposition` / `retreat` instead of holding shield, and `act(action="consume", target="milk_bucket" | "honey_bottle")` to clear poison.
- **Immediate rescue & self-care actions**:
  - `act(action="aid_heal", player="<name>")` may walk to the recipient. Specify a food or beneficial splash with `target` and optionally `slot` to limit what you spend. Autonomous aid offers a toss and a splash separately when feasible from here. A toss needs open ground and pickup. A splash needs a clear area away from hostiles. Check for actual recovery after either one.
  - `act(action="consume", target="golden_apple" | "cooked_beef" | "potion" | "milk_bucket" | "honey_bottle")` — occupies your hand in place. Choose cover or keep protecting a companion before committing. Optional `mode="evade"` allows one local step while using the item. It gives no guarantee of cover. For drinks, check contents in inventory and select the exact slot. Golden apples, potions, milk and honey work even at full hunger.
  - `act(action="extinguish")` — put out fire with water bucket or splash bottle.
- A named attack selects one nearby instance when requested. Pick `entity_id` to distinguish similar opponents. Reassess if the target is gone.
- Your cover can leave a companion exposed. Compare `ranged_lines_to` with `has_los` on the same threat. An open line means a shot is possible. When equipped and ready, your shield may cover a tracked partner. Check `shield_steps` for the distance to that line. Zero means you are aligned. Actual contact needs a separate observation. Look for observed damage before naming a victim or attacker.
- Check `recent_combat` in `query(kind="entities")` for hits across actions. Match `target_ref`, hit times and `count_scope`. The review covers up to 128 attributed hits across opponents in 30 seconds, showing the latest 12 opponents. The current exchange shows only four recent hits per direction. Overlapping reports can include the same hit. Direct and indirect damage, observed death and a confirmed kill need separate evidence.
- In `server_status` or a self or entities query, `recent_defense` retains up to 12 incoming damage events and 12 shield signals over 30 seconds. Check the times and known sources even after healing. One shield contact can send both status and sound. Use `shield_signals` to place contacts in time. Their number cannot establish how many attacks were blocked or who was saved. An interrupted action can report a partial observation. Check the shorter `recent_damage_taken` and `recent_damage_dealt` exchange for ongoing danger.
- Regrouping brings you closer to a player. Check whether a firing line is still open after moving. A swing, retreat or lost view alone leaves the outcome uncertain. Give aid only when the item and everyone in range are understood. One injury warrants at most one autonomous supply attempt.
- Compare your current distance to your companion with `recent_spacing` in the self, players or entities query. It shows the largest sampled gap in up to 30 seconds of recent tracking, with its time. A return to close range can hide an earlier separation. Consider where a pursuit would take you and who would still be exposed.
- Read `recent_player_damage` in `server_status` or the player or entity query to review observed injuries. Check player, source and time. Several hits can come from different attackers. The history can outlast the danger and does not reveal remaining health.
- Before offering more supplies, check `recent_handoffs` in perception or `query(kind="entities")` or `query(kind="players")`. Match the player, attempt and activity at submission. Check `server_status` for older or unresolved deliveries. Pickup confirms receipt. Healing needs separate evidence.
- Prefer an active defensive goal under pressure. Respect a player's stop immediately. See [directive examples](cerebellum-and-directives.md) for strict engagement limits.

## Death & Grave / Corpse Recovery

- After respawning, check `om-call -o json minecraft server_status` for `last_death` (`pos`, `dimension`, `cause`, `age_s`) and `respawn_point`.
- Equip spare armor, food, and weapons from base chests first if the death site is hostile.
- Recheck `mobility.landing`, current threats, support and the target after a respawn or teleport. A new position alone says little about safety. Travel to a safe approach, then verify the grave or drops in the current world before trying either recovery method.
  - Use `act(action="recover_corpse")` for your current missing gear. A position guides the approach. Verify an ambiguous marker before selecting its `entity_id`. Nearby storage and other players' graves stay untouched.
  - For a verified grave block use `act(action="interact", pos, sneak=true)`. Compare `missing_items` with your inventory after closing any window. Make space and check the remaining contents before reviewing a partial attempt.

## 3D Mobility, Vehicles & Cross-Dimension Travel

- Use `act(action="move_to", pos | player)` for short moves and `activity: "travel"` for a trip. Check the measured gap and blocked reason. When mounted, inspect `mobility.journey`. Boarding, passing a waypoint, stopping and dismounting are different events. If seat tracking breaks, check current transport and footing before choosing a new move.
- **Boats & mounts**:
  - `act(action="mount", target?, entity_id?)` to board a boat, raft, minecart, horse, camel, or strider.
  - `act(action="dismount")` leaves the seat. Only request `reclaim_boat=true` for your own boat when it is safe. Check the actual result and inventory.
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
