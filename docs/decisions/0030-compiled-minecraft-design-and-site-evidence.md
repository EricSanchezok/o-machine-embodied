# 0030. Use one resolved Minecraft plan for design, construction and inspection

## Status

Accepted
Class: architecture

## Context and Problem Statement

A compact recipe can describe thousands of blocks through shapes, repetition, mirroring, layers and overrides. Terrain can affect its footprint. A preview sample cannot tell a script what the builder will place. A completion record cannot tell a companion what changed since handover.

## Decision Drivers

Keep a single spatial definition across the action layer and scripting tools. Make partial observations visible. Minimise large model inputs and enable ordinary players to make independent creative and travel decisions.

## Considered Options

1. Maintain a second compiler in Python.
2. Page through current discrepancies to reconstruct the design.
3. Attach the complete result of the existing compiler and use independent live evidence.

## Decision Outcome

Use option 3. The design tool owns recipe interpretation and produces a versioned plan with explicit empty cells, relative coordinates, state, collision geometry, signs and order. The review receipt binds that plan to the observed site. Workspace scripts can read the file and compare new measurements with the original brief. Archival and site checks have distinct evidence. Keep missing observations distinct from both empty space and physical barriers.

## Pros and Cons of the Options

- A Python compiler would support wholly offline expansion at the cost of duplicate orientation, precedence, placement and terrain semantics.
- Paging would reuse existing responses but omit already correct cells and mix observations from different times.
- A compiled attachment keeps model context small and requires a connected preview for adaptive foundations. The caller must retain the survey and recheck after changes. Collision estimates still require practical route and fixture trials.

## Links

- [Architectural compiler and previews](0014-minecraft-architectural-compiler-preview-and-scaffolding.md)
- [Barrier access and decision ownership](0028-dual-brain-stage-cadence-barrier-accessibility-and-unbiased-s1-menus.md)
- [Design and verification contract](../specs/0014-minecraft-design-and-field-verification.md)
