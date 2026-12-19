# Keep Minecraft workstation placement under agent control

## Status

Accepted
Class: feature

## Context and Problem Statement

An inventory goal can require a workstation. Carrying a block or being near a convenient cell gives no evidence that the player wants to change that site. A placement can persist across sessions and other players can use or modify it.

## Decision Drivers

Respect shared spaces, keep the consequences of each request visible, retain explicit placement and preserve local control over authorized construction and immediate protection.

## Considered Options

1. Automatically install the station and reclaim it after crafting.
2. Infer acceptable workshop locations from nearby blocks or remembered coordinates.
3. Let the agent choose whether to travel or authorize placement, keeping recipe execution independent.

## Decision Outcome

Choose option 3. The Body reports missing prerequisites. The Brain can issue a direct placement or delegate placement for a named material. The local policy selects a permitted cell within the supplied constraints. Blueprints continue to express construction intent. Opening a station uses a hand that cannot install a carried block, and explicit held-item interactions remain available.

## Pros and Cons of the Options

- Automatic reclamation saves a decision but needs reliable ownership and recovery after a cancellation. Removing a block can damage another player's later work.
- Inferring workshops can reduce travel but embeds social policy in the driver and fails in unfamiliar worlds.
- Separate placement takes an extra action in the field. It also lets the agent reuse a station, ask about a shared site, or choose a deliberate permanent installation.

## Links

- [Placement ownership](../specs/0018-minecraft-placement-ownership.md)
- [Action evidence and impact review](0038-minecraft-action-evidence-and-impact-review.md)
