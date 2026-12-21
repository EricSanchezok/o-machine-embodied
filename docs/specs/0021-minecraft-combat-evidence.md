# Minecraft exposure and combat evidence

Artifact-Version: 1
Status: Implemented

## Intent

Let the local policy judge an open line to a companion independently of its own cover. Help the Brain relate a slower inventory check to intervening physical events. Keep current action authority separate from retrospective evidence.

## Contract

- Report accessible players and the subset exposed to an unobstructed ranged line from the source. Geometry is evidence of possible harm. It does not identify a victim or attacker, establish that a shot was fired, or expand the body's authority. Distinguish the cost of waiting, approaching, and protecting the named player. A credible immediate threat can make an already permitted response urgent before damage. Preserve other options, non-interruptible work, explicit limits and neutral entities.
- Resolve a direct named attack once when the request arrives. Bind an explicit entity ID before queuing and recheck the same instance through physical waits. Raycast and ordinary entity clicks share the final check. A late report may include unambiguous history for an absent ID but cannot retarget it. A cancelled click cannot release inputs belonging to the next action.
- Use a single bounded history of damage attributed to this avatar. Keep the short exchange for movement and contact decisions. Provide recent review counts per target instance over the last thirty seconds, bounded by the latest 128 damage events and twelve target instances. Label that scope. Distinguish direct and indirect damage, an observed hand interruption, and an observed death. A new opponent with the same name or ID cannot inherit evidence. Do not infer a kill from damage or attribute an inventory change to another player.
- Retain the time and instance of a melee hand interruption. Make it possible to tell which observations need refreshing. Give remaining and maximum durability for known damageable items, including effective component overrides. Keep rounded percentages for compatibility. A positive remainder must not read as zero percent and a worn item must not read as intact.
- Keep existing tool names, action schemas and old fields. Stop, world changes and respawn retain the [activity contract](0019-minecraft-shared-activity-and-evidence.md). A request to [resume a directive](0020-body-directive-resumption.md) cannot authorize a new action or take control from another writer.

- Let the Brain review damage taken after regeneration and the time of the latest confirmed shield contact. Report scope and timestamps. Do not infer an attacker, a saved companion, a damage amount or the number of blocks from shield signals. Keep short tactical evidence independent of the review window.
- A short protective hold that reached its line can end without a shot. Keep the alignment and the missing confirmation visible without reporting a stall. Failed access and repeated ineffective movement must still be detectable.
- While injured, show the minimum food for ordinary regeneration, how much is missing and whether the food and saturation requirements for rapid recovery are met. Keep this evidence after danger clears and separate from status effects. Unknown food or saturation cannot certify that the corresponding requirement is met. No food value proves that the server healed the avatar. Replace the internal tactical inference of active regeneration with these facts. Eating remains a decision.
- Separate approach from an immediate autonomous handoff. Show whether food has a reachable landing or the recipient has an isolated splash area. Recheck the original recipient, usable supply and delivery geometry before spending it. An explicit request can include an approach. Optional item and carried slot constraints on aid bind the offered supply. An unsubmitted, newly invalid choice can yield without spending supplies.
- Show competing threats to a partner in terms of exposure, observed hits, imminent contact and available ways to intervene. Distinguish movement of the avatar from protection of the partner. Leave the tradeoff to the decision maker.
- Show an immediate strike, a measured clear angle one supported step away and an unverified approach separately. Keep the optimistic lower bound on the approach distance. A missing step says nothing about other routes. The same melee action includes closing and checking contact again before a swing.
- Account for the area of a sword sweep as well as the line of the primary strike. With a nearby player, keep a directed sprint strike where it can be used safely. Withhold an unsafe swing, including from a stationary left click. A player appearing during aim still counts. Show when a directed sprint is needed or unavailable. Omit unsafe swords and offer a usable reserve by its explicit name, preserving the separate cost of using a tool. Leave enough room for the companion before reducing extra knockback against a retreating opponent.
- A visible bow draw can expose an estimated release time. During an already chosen melee action allow enough server ticks for the avatar's own shield to become effective and cover the short flight. A crossbow charge alone does not predict a release. Unknown weapons, cancelled draws, occlusion, a frozen clock and a lost target cannot start repeated holds. Preserve immediate reactions to actual projectiles and evidence of actual shield contact.
- Identify whose path a projectile may cross and give its expected time. A direct projectile crossing only someone else leaves the usual pacing on self movement. Keep urgent evasion available for threats to the avatar and possible area effects. Neither a change of position nor an attack guarantees protection.

- Use the recorded source and time for each personal damage event within the same bounded review. Preserve unknown sources. Show the largest recently sampled separation for the tracked companion and when it was seen. A missing, replaced or untracked companion cannot inherit a distance history. A pause in a continuing walk is a notification. It cannot describe the next leg as stationary. Keep observing through actions and reflexes while both participants remain visible. A busy interval cannot count towards a shared stop. For a completed stretch of joint observation, report the lowest sampled personal health and summarize retained contacts during that stretch once. Count distinct target instances and separate subsequent observed deaths from credited kills. This summary reuses the bounded records and cannot extend tactical freshness or add a wakeup. Compare pursuit with the positions and exposure of both players. When equipped and ready, report the measured step to a reachable shield line, including current alignment. No geometry is proof of contact or authority to act. Evidence about earlier events confers no new authority.

- A settled change of position and protection are separate observations. Pace repeated steps against the same exposure even when movement left an open line. Keep urgent evasion available and release the pacing on new danger, injury, or a change of assignment. Use the same attributed injury evidence for cover and offensive choices, including when attacks are prohibited.

- Keep the latest twelve self-bound shield signals within the same review window. Preserve the time and kind of each signal as well as the latest timestamp. One collision can produce multiple signals. Never treat their count as a count of blocked attacks.
- When an action loses control, retain already observed physical progress from its own execution as partial evidence. Read the evidence before releasing its inputs. A changed owner cannot complete an old attempt. Never infer a hit from raising a shield, a swing or an earlier contact. A changed line before an autonomous step was submitted is a reason to look again. An actual failed approach remains a failure. Resource changes still require their own receipts.

- Keep danger alerts factual and non-halting. State what remains active between turns and where to inspect recent evidence. A live alert needs no mandatory follow-up query. Ordinary play must allow the Brain to return while the local controller proceeds. In a continuing escort the next observed joint pause can summarize the leg. No new wake loop is required.
- Treat a status effect as active while the server reports it. Preserve the reported ticks and the existing seconds at nominal tick rate. Label estimates separately. Estimate remaining ticks only for the same effect update and a usable server age in the same world. A renewal replaces the baseline. Unknown clocks, reversals, resets and an indefinite duration cannot fabricate an expiry. Raw detail and compact views must agree. Timing adds no authority or background timer.

## Plan

Use one measurement for each hostile and player pair. Derive the public exposure summary and the local options from that measurement. Keep repeated damage, target identity and equipment evidence in the existing combat record. Reuse the inventory decoder for durability.

## Verification

Rotate the protected pair relative to cover. Test clear sight, an accessible detour, an unknown or blocked ray, neutral entities, disabled assistance and no legal attack. Repeat the two delayed field poses under changed positions. Replay overlapping exchanges, more than twelve hits, disappearance, respawn, changed hands and a near-broken item. Interrupt a hold between ticks and replace the owner. Compare raw signals, actual damage and the interrupted receipt. Repeat after a quiet hold, before first submission, across body replacement and with competing damage. Check telemetry and combat decision cost with and without a crowd.

## Evidence

[Status effects](../../bodies/minecraft/tests/observation.test.ts) cover renewal, missing and reversed time, resets and removal. [Danger alerts](../../bodies/minecraft/tests/companion_safety.test.ts) distinguish ordinary shared travel from quiet work. See [ADR 0054](../decisions/0054-minecraft-effect-time.md).

[Shared pauses](../../bodies/minecraft/tests/follow_progress.test.ts) count distinct instances during one observed leg without extending immediate threat evidence.

[Recovery](../../bodies/minecraft/tests/food_recovery.test.ts) compares the raw, local and deliberate observations across a change of exposure and missing values.

[Shield timing](../../bodies/minecraft/tests/shield_timing.test.ts) covers measured draw windows, release, cancellation, changing sight and the server clock.

[Strike openings](../../bodies/minecraft/tests/combat_opening.test.ts) checks rotated approaches, missing support, bystanders, stale observations, shot recipients and competing defensive options.

[Immediate aid](../../bodies/minecraft/tests/companion_aid.test.ts) checks movement, isolated recipients, supply binding and reservations. [Defence](../../bodies/minecraft/tests/companion_defense.test.ts) checks multiple opposing lines, actual shield contact and concurrent injuries. Compare another contact's measured distance to the same partner and the avatar's strike opening after displacement. Equal, lost and unassigned contacts must not imply a nearer threat. See [ADR 0048](../decisions/0048-minecraft-immediate-assistance.md).

[Companion safety](../../bodies/minecraft/tests/companion_safety.test.ts) varies cover, authority and competing damage reports. [Queue](../../bodies/minecraft/tests/dialogue_guard.test.ts) and [contact](../../bodies/minecraft/tests/combat_contact.test.ts) tests use replacements before and during execution. [Item](../../bodies/minecraft/tests/minecraft.test.ts), [observation](../../bodies/minecraft/tests/observation.test.ts) and [physical combat](../../bodies/minecraft/tests/orthogonal_combat_primitives.test.ts) tests verify hand changes, durability and expiry. See [ADR 0045](../decisions/0045-minecraft-target-evidence.md) and the [incident record](../postmortems/0006-minecraft-activity-and-progress.md).
