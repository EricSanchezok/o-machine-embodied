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

## Plan

Use one measurement for each hostile and player pair. Derive the public exposure summary and the local options from that measurement. Keep repeated damage, target identity and equipment evidence in the existing combat record. Reuse the inventory decoder for durability.

## Verification

Rotate the protected pair relative to cover. Test clear sight, an accessible detour, an unknown or blocked ray, neutral entities, disabled assistance and no legal attack. Repeat the two delayed field poses under changed positions. Replay overlapping exchanges, more than twelve hits, disappearance, respawn, changed hands and a near-broken item. Check telemetry and combat decision cost with and without a crowd.

## Evidence

[Companion safety](../../bodies/minecraft/tests/companion_safety.test.ts) varies cover, authority and competing damage reports. [Queue](../../bodies/minecraft/tests/dialogue_guard.test.ts) and [contact](../../bodies/minecraft/tests/combat_contact.test.ts) tests use replacements before and during execution. [Item](../../bodies/minecraft/tests/minecraft.test.ts), [observation](../../bodies/minecraft/tests/observation.test.ts) and [physical combat](../../bodies/minecraft/tests/orthogonal_combat_primitives.test.ts) tests verify hand changes, durability and expiry. See [ADR 0045](../decisions/0045-minecraft-target-evidence.md) and the [incident record](../postmortems/0006-minecraft-activity-and-progress.md).
