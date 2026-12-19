# Minecraft visual observation and attention

Artifact-Version: 1
Status: Approved

The owner designated this contract Approved on 2026-12-19.

## Intent

Let the companion inspect, compare and act on what its avatar can see, independent of map, player, task, renderer release and language. Keep perception passive. Keep the physical controller responsive when cameras or inference are slow. Preserve the existing host and wire format.

## Contract

- Negotiate a compatible visual representation by registry, block name and properties. Distinguish faithful, approximate, missing, loading, stale and unavailable evidence. Keep camera provenance and expose limitations, including unrendered details. Test the actual media path with a vision model separately from image production.
- Default to the avatar’s eye. Support a quick view, a normal view, higher detail, region focus, comparison and real changes of gaze. Relate a pixel to visible geometry using the matching pose and camera projection. Ground actions again in the current world. Never turn or move as a side effect of reading. Keep auxiliary spectator views distinct and under operator control.
- Offer bounded objective cues about change, shared attention, obstruction and possible viewpoints. Leave interest, inspection depth, interpretation, physical movement, memory selection and disclosure to the agent. Avoid scripted task or scene policies. Preserve S0 preemption and independently evaluate optional S1 visual input.
- Scope short history to the binding, connection and world. Let agents deliberately retain and recall selected visual experiences with explicit provenance, scope, bounds and deletion. Keep credentials, private messages and unrelated body data out of captures. Keep viewing private through existing authenticated channels.
- Reuse Body tools and image attachments. Keep older inputs working. Do not require changes to O-Machine core, game clients or server software.

## Plan

Fix renderer compatibility and readiness, add bounded evidence and visible targets, connect attention to existing control and observation, support deliberate memory and operator viewing, then perform blind end-to-end evaluation.

## Verification

Exercise registry and geometry variants, cold and warm captures, missing media, direction, occlusion, world changes, cancellation, retention, model input and blind visual discrimination with answers sealed before messaging. Compare S1 behavior with and without frames without changing the live default.

## Evidence

- [Registry and palette translation](../../bodies/minecraft/tests/visual_registry.test.ts) and [worker geometry](../../bodies/minecraft/tests/viewer_worker.test.ts).
- [Crops, rays, shared attention, interruption, comparison and memory](../../bodies/minecraft/tests/visual_attention.test.ts).
- [Chromium output and optional S1 publication](../../bodies/minecraft/tests/vision_browser.test.ts).
- [Deployment and blind checks](../../bodies/minecraft/README.md#checking-visual-delivery) remain separate from offline conformance.
