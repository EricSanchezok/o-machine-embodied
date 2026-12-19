# Observe the horizon through the player's negotiated connection

## Status

Accepted
Class: architecture

## Context and Problem Statement

The physical world model covers the chunks delivered to the player. Some servers independently expose a coarser terrain surface for distant scenery. An agent looking for a skyline needs that context without gaining a second position in the world or mistaking distant shapes for reachable blocks.

## Decision Drivers

Keep one authenticated viewpoint, preserve local depth and bound the costs of standing still, moving and changing worlds. Keep the host, physical actions and unsupported servers independent of distant rendering.

## Considered Options

1. Increase the full chunk radius.
2. Run an extra client or read privileged map data.
3. Negotiate the existing player's terrain channel and render a private surface cache.

## Decision Outcome

Choose option 3. The Minecraft Body recognizes DHSupport v15 and limits requests by the negotiated radius, rates and current heading. A worker reduces validated sections to height and approximate color. Local columns take precedence in the camera's depth buffer. Distant data never enters pathfinding, collision checks or action evidence. A view can arrive before terrain does. The agent chooses when to look again.

Use a separate canvas for inspecting skin and equipment. It shares the existing validated texture cache without moving the camera. Equipment graphics are schematic. Ordinary item movement stays in the inventory adapter.

## Pros and Cons of the Options

- A larger chunk radius preserves detail but increases simulation and network load and depends on server policy.
- An additional client can reproduce a specific mod stack, at the cost of an independent identity, visibility boundary and process.
- Negotiated surfaces work alongside existing local geometry and permit bounded reuse. A first look can be incomplete. Top surfaces lose caves, overhangs, small objects and exact resource colors. Timestamps, server updates and cache scope bound reuse. A changed or unsupported format falls back to local vision.

## Links

- [Approved horizon and appearance contract](../specs/0017-minecraft-horizon-and-appearance.md)
- [Visual attention and private images](0039-minecraft-visual-attention.md)
- [DHSupport 0.14.0 protocol reference](https://gitlab.com/distant-horizons-team/distant-horizons-server-plugin/-/tree/0004539b41b2608cc8185e3063fef3ea71415c9c/src/main/java/no/jckf/dhsupport/core) informs the independently implemented message layout, section packing, XZ flush behavior and timestamp comparison.
- [XZ decoder](https://github.com/httptoolkit/xz-decompress) runs in the worker. The package lock pins the implementation.
