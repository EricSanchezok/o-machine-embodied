# Live goals and handoffs

Use `set_directive` for work that needs continuous movement or attention. Give one current objective in `intent`, the relevant facts in `params` and the player's limits in `rules`. End the turn so the live controller can act. Change the directive when the goal changes. Conversation alone leaves the current goal in place.

## Choose the activity

- To travel once, use `{activity: "travel", destination: {x, y, z}}`. Add `until: {distance: 4}` for a wider arrival area. A bare `destination` reports arrival and remains a work site. A chunk boundary or the same horizontal position on a different floor may still leave a gap.
- To accompany someone, use `{activity: "follow", partner: "<exact username>"}`. A name alone identifies someone without assigning a protection role. To wait at a post, use `{activity: "guard"}`. Guard uses the first confirmed safe footing unless you give a `destination`. Optional `radius` describes the area around that post.
- When following or guarding with a named partner, weigh a threat to either of you without waiting for a request. Keep the exact `partner` when you switch to guard if you intend to continue covering them. A guard may leave to help and returns to the original post. Use `protection: "self"` for personal safety alone. Naming someone as a delivery recipient does not create a protective role.
- To help without attacking, add `allow_attacks: false`. This also blocks direct strikes, shots and lethal hunts for the duration of the agreement. The same limit applies after taking damage. Keep it on a replacement goal if the agreement continues.
- Leave `allowed` out for ordinary play. It restricts the actual choices. For example, `{activity: "follow", partner: "<name>", allowed: ["follow","shoot"]}` allows ranged cover and excludes melee. A strict `["follow"]` excludes attacks, shielding a companion and other aid. Immediate self-preservation remains possible.
- Add `ttl_secs` only when you want a time limit. Quiet waiting can use `quiet: true`. A stop revokes the goal and cancels any return. After release, issue the goal you want now.

## State the result

- Use `until: {inventory: {raw_iron: 16}}` for the amount you want to carry, or `build_revision: 4, until: {built: true}` for a saved design. Combined conditions all have to hold. `once` applies to one confirmed primary operation when no longer goal is specified.
- For a delivery to a chest, use `{activity: "travel", destination: <standing place>, transfer: "store", target: <container>, material: "oak_log", count: 16}`. The trip can continue into the transfer. `take` reverses the direction. Check `activity_progress.transfer` for the requested and verified amounts. A material name alone leaves the direction open.
- Decide separately what the route may cost. `temporary_passage: {materials: ["cobblestone"], max_placements: 2}` permits up to two supports for this task. The controller chooses a usable path and whether it needs them. Inspect `activity_progress.terrain` and `server_status.project.terrain`. Keep the returned `reference` with the same task to resume or deliberately increase its cumulative limit. A change of route or later cleanup does not replenish it. See [mining and logistics](mining-gathering-logistics.md) for access cuts and lighting.

## Read the result and hand control back

- Read `activity_progress` for the current phase, anchor, remaining authority and latest result. For a trip together with a known delivery, combine `follow` with the destination and transfer. Arrival can be one stage of a longer job. Even on an open-ended trip, an observed shared stop can surface while following stays active. Check for any promised work at the stop. `activity_stalled` gives a reason to reconsider the route, tools or permissions. Look at actual footing, exits, what is loaded and which attempts still need evidence.
- A direct physical action holds the body while it runs. Choose short steps. Inspect partial effects before continuing. A newer instruction, death, stop or world change can revoke the old goal. For immediate handoff, give the current goal explicitly.
- Read-only checks can run alongside movement. Use events for chat, arrivals, dangerous changes and turn-taking. Handle fresh dialogue before continuing and preserve its audience. Keep long analysis and engineering in the workspace.
