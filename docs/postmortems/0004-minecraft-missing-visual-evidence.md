# Missing visual evidence after a Minecraft protocol upgrade

Artifact-Version: 1

## Executive summary

The avatar still played and returned spatial observations while a requested eye picture failed to arrive. A configured camera and a live connection gave an incomplete picture of system health.

## Summary

Requesting the first-person stream on a newer protocol exhausted the capture deadline. The browser could not load the corresponding viewer resources. Repeatedly discarding a cold browser on deadline made recovery more expensive.

## Timeline

1. A live read requested media twice and returned no JPEG.
2. A local reproduction exposed the viewer's unsupported version alert. The server registry used 26.1 while the viewer shipped assets through 1.21.4.
3. With registry translation in place, a real browser test below zero also exposed absolute-height face culling. A successful staircase mesh alone had missed this failure.
4. After the first deployment with working materials, the headless renderer kept animating the same scene between captures. The Body used over three CPU cores on a four-core host while no one was requesting images.

## Root cause

A protocol version had been treated as an asset key and block IDs as portable. The viewer also assumed a fixed world floor and height. The earlier checks confirmed that a socket existed without requiring that the requested pose and terrain had been drawn. Stopping the camera's telemetry timer still left the viewer's independent WebGL animation loop running.

## Guardrails

[Registry tests](../../bodies/minecraft/tests/visual_registry.test.ts) check identity, properties and missing assets. [Worker tests](../../bodies/minecraft/tests/viewer_worker.test.ts) exercise solid and partial blocks across world heights. The [browser test](../../bodies/minecraft/tests/vision_browser.test.ts) decodes real frames and checks image direction, crop and controller delivery. It observes the actual scene's frame count between requests and verifies that the next draw resumes. See the [operator checks](../../bodies/minecraft/README.md#checking-visual-delivery) for the separate model and live checks.
