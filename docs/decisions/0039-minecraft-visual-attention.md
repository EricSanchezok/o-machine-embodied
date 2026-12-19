# 0039 — Let the agent choose when to inspect and remember a view

## Status

Accepted
Class: architecture

## Context and Problem Statement

An avatar can know the identities of nearby blocks without seeing their arrangement. A screenshot can show a door without identifying what the avatar can use. A fast safety loop cannot wait for a browser or model. The installed viewer and the server can also use different block registries.

## Decision Drivers

Preserve voluntary attention, privacy and preemption. Keep pose, time, uncertainty and the distinction between camera and collision observations available. Preserve the existing Body protocol.

## Considered Options

1. Provide only structured observations and generate descriptions from world state.
2. Forward an uninterrupted camera feed to each controller and retain every frame.
3. Expose calibrated on-demand images, bounded cues and deliberate retention inside the Minecraft Body.

## Decision Outcome

Choose option 3. Minecraft owns block translation, camera calibration, the avatar's pose and local lifetime of pictures. Existing media parts carry the pictures. A query projects rays through the delivered crop and relates them to current collision shapes. Physical actions still use normal arbitration and preflight. Human operators control whether to expose additional camera streams and whether to spend inference capacity on occasional S1 pictures.

The project can retain a selected picture by private reference. It cannot list images or turn image text into a task. Evidence returned to a conversation has the host's independent retention policy.

## Pros and Cons of the Options

- Structured observations are cheap and precise for interaction, but cannot answer arbitrary visual questions.
- Continuous frames enable temporal tasks at the cost of exposing and storing many irrelevant moments. Rendering lag also makes selection of the right frame difficult.
- On-demand pictures bound the cost and preserve choice. They can miss brief changes. Unknown assets, lighting and absent resource packs constrain visual fidelity, so callers receive coverage and can recheck physical facts.

## Links

- [Visual attention contract](../specs/0016-minecraft-visual-attention.md)
- [Renderer failure and regression guards](../postmortems/0004-minecraft-missing-visual-evidence.md)
