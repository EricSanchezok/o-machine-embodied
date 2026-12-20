# Separate an immediate handoff from moving toward a companion

## Status

Accepted
Class: architecture

## Context and Problem Statement

An injured player may already be moving away from a shot. A policy selected aid from outside throwing distance. The skill committed to the old position and only checked whether a throw could land after walking there. A different supply could also replace the one available at decision time. A failed pursuit prevented another defensive choice.

## Decision Drivers

Keep movement interruptible. Make resource use and recipients explicit. Preserve direct requests and their pickup evidence. Avoid teaching the controller a script for particular enemies or rooms.

## Considered Options

- Pursue the recipient inside every assistance skill.
- Enable assistance at a single short distance for all items.
- Offer movement separately and bind each immediate handoff to its own feasible supply.

## Decision Outcome

Choose the separate options. A direct request can include an approach. The local policy can approach, toss an available serving, or use a verified beneficial splash. Each local option identifies a supply and the injured companion. Recheck the item, recipient, need and geometry before submission. Preserve the injury opportunity if nothing was submitted. Use the existing gift receipt for food and retain uncertainty about the effect of a thrown potion.

## Pros and Cons of the Options

Pursuit can close a gap but spends time on an unselected route. A common radius ignores barriers, safe landing surfaces and nearby enemies. Distinct options can disappear during a decision, and a partner may move during flight. Their cost and uncertainty remain visible. A failed precondition is cheap to reconsider.

## Links

- [Combat evidence](../specs/0021-minecraft-combat-evidence.md)
- [Nonviolent escort](0047-minecraft-nonviolent-escort.md)
- [Handoff and supply checks](../../bodies/minecraft/tests/companion_aid.test.ts)
