# Show the cost of closing to strike without choosing the tactic

## Status

Accepted
Class: architecture

## Context and Problem Statement

A companion can be in an open firing line while a melee target sits just outside reach. A distance to the hitbox alone hides the difference between a short supported step, a player blocking the swing and a detour. A useful evasive step can increase that distance and still leave the companion exposed.

## Decision Drivers

Keep the same permissions and attack verb, leave risk to the local policy, give the Brain the same evidence and bound work per observation.

## Considered Options

- Always engage a nearby attacker, or suppress self movement when a companion is exposed.
- Simulate a pursuit and an evasion for every opponent before offering actions.
- Check one adjacent position against current geometry and describe the consequences of each option.

## Decision Outcome

Choose the bounded check. For a grounded approach, examine the adjacent cell in the direction of the target. Share short step clearance with shield alignment and use the actual strike ray, including bystanders. Keep the lower bound even if the check fails. Only execution chooses the next stride, tracks moving players and revalidates the target before contact. Identify the exposed player on each projectile forecast. A direct shot across another player alone cannot bypass self movement pacing.

## Pros and Cons of the Options

A forced response would override a decision to withdraw. Full simulation costs more with each nearby threat and can become stale within a tick. A single test is cheap and can give positive evidence. It misses approaches off the tested line or on another level. The existing pursuit remains available when a step is unknown. No preview certifies damage, interception or safety.

## Links

- [Exposure and evidence](../specs/0021-minecraft-combat-evidence.md)
- [Attack authority](0047-minecraft-nonviolent-escort.md)
- [Contact tests](../../bodies/minecraft/tests/combat_opening.test.ts)
