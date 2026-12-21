# Coordinate contact and shield timing within one attack

## Status

Accepted
Class: architecture

## Context and Problem Statement

A chosen melee burst can cover both a visible bow draw and the arrow's flight. Stopping on every swing gives a shooter time to retreat. Starting a shield on the arrow packet can leave too few server ticks to block. Ordinary sword strikes also have a wider damage area than the primary ray.

## Decision Drivers

Keep one owner for movement, aim and item use. Let the local policy decide when to engage or leave. Preserve direct evidence of contact and protect bystanders even as they move during a swing.

## Considered Options

- Interrupt pursuit whenever a shooter is using an item.
- Wait for a projectile, then react or ask the policy to change actions.
- Within the selected burst, derive a bounded shield interval from the observed weapon, server tick rate, distance and latency. Recheck contact geometry before any strike.

## Decision Outcome

Use the bounded interval. A bow draw supplies a release estimate. A loaded crossbow can fire at a later time, so its charge supplies no such estimate. Let an existing hold cover the short flight and yield immediately to cancellation or changed evidence. Keep independent observation of incoming projectiles. Only the current owner can release the input.

A sword can sweep past a clear aim ray. Check players around the target after aiming. Allow a directed sprint strike only when movement and posture permit it, otherwise withhold a risky swing. Extra knockback can make space for a companion. Away from others ordinary hits can keep a retreating shooter within reach. Keep the same target selection and attack authority throughout.

## Pros and Cons of the Options

Holding on every charge consumes movement and attack time. Waiting for impact evidence alone misses close shots. The bounded interval depends on a clock and weapon estimate that can be wrong. A changing latency, a modded bow or a second attacker can still defeat a shield. Server contact and actual injuries remain separate observations.

## Links

- [Combat evidence](../specs/0021-minecraft-combat-evidence.md)
- [Strike openings](0050-minecraft-strike-openings.md)
- [Shot timing](../../bodies/minecraft/tests/shield_timing.test.ts)
- [Contact safety](../../bodies/minecraft/tests/combat_contact.test.ts)
