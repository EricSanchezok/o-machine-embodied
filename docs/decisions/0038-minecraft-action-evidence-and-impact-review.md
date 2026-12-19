# 0038 — Share Minecraft action evidence and review physical consequences in context

## Status

Accepted
Class: architecture

## Context and Problem Statement

A Minecraft action may cross several boundaries. The client predicts a change, a server may correct it, and other actors may move the same items or alter nearby supports. Both the fast controller and the deliberative controller can request the same action. They need a shared account of what was sent, what changed and what remains uncertain.

## Decision Drivers

- Preserve ordinary autonomous survival actions and the existing world and connection boundaries.
- Prevent irreversible retries and make partial progress inspectable after interruption.
- Support protocol translation without assuming that a successful login verifies every outgoing packet.
- Keep task authority separate from physical knowledge.

## Considered Options

1. Give each controller its own retry rules and lists of locations and server versions to avoid.
2. Require deliberative approval for every world edit and permit only a single client version.
3. Verify each needed capability, derive effects in the Body and request a decision only for unresolved consequences.

## Decision Outcome

Choose option 3. The Minecraft Body owns encoding, interaction evidence and physical checks. The fast controller can select an alternative within the assignment. The deliberative controller can change the goal or review a specific observed impact within its authority. Existing protection, cancellation and reflex rules continue to apply.

[Spec 0015](../specs/0015-minecraft-effects-and-capabilities.md) defines the contract. Reuse the connection, arbiter, observation store and world project. Keep review references local to the current observed world and persist bounded, reviewable action outcomes. The protocol between the host and Body stays unchanged.

## Pros and Cons of the Options

- Option 1 is cheap for a single incident. Another material, packet shape or entry point quickly invalidates its assumptions.
- Option 2 simplifies containment. It delays low-risk actions and needlessly loses working capabilities during version transitions.
- Option 3 adds work on candidate routes and a review step when evidence is incomplete. A bounded search and a final check at the affected cell let common actions proceed without an extra model round trip. A missed observation can still require manual reconciliation.

## Links

- [Navigation and movement budget](0037-pure-3d-incremental-pathfinding-ground-snap-and-loop-guard.md)
- [Physical and transport regression evidence](../postmortems/0002-minecraft-effects-beyond-the-request.md)
