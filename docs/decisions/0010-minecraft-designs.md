# Separate design revisions from permission to work

## Status
Accepted
Class: architecture

## Context and Problem Statement
Named structures and a truncated cell list cannot express the player's site or distinguish untouched areas from intended excavation. A teammate can change the same site.

## Decision Drivers
Honor authored geometry, support large projects and stop work when observations change. Keep creative choices with the brain and short physical decisions local.

## Considered Options
1. Add more named structures.
2. Run arbitrary builders in the Body.
3. Compile bounded declarative shapes and cells, then offer operations against an agreed revision.

## Decision Outcome
Choose option 3. A design fixes its origin, material and state expectations. Assigning a revision enables local choices. A run consists of adjacent independently permitted cells selected together. Revalidate the next operation and stop on conflict. Attachment generation and web research remain optional skills that require the corresponding mounted operations.

## Pros and Cons of the Options
1. Quick starts couple the product to selected tasks.
2. Executable designs permit flexible algorithms but bypass action ownership.
3. Bounded data preserves independent verification. Reaching inaccessible cells still needs planning and temporary access.

## Links
- [Minecraft projects](../specs/0005-minecraft-projects.md)
