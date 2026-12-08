# Dual-Brain Coordination Patterns

> Document type: **Reference** — architectural patterns for dividing work across O-Machine's System-2 Brain, System-1 Cerebellum, and System-0 Body across physical robots, 3D simulators, and game worlds.

## The three-tier control hierarchy

O-Machine's embodied runtime separates cognition, reactive visuomotor control, and physical actuation into three decoupled tiers:

| Tier | Component | Cadence | Primary Responsibility |
| --- | --- | --- | --- |
| **System 2 (Brain)** | O-Machine Specialist Bot LLM (`oms`) | 0.1–1 Hz (event-driven) | Understands user intent, plans multi-step subgoals, inspects visual frames, calls coarse environment tools, updates the active directive, and handles recovery or escalation. |
| **System 1 (Cerebellum)** | Remote HTTP policy (`cerebellums/*` or multimodal LLM) | 2–20 Hz (continuous ticks) | Translates the current Brain directive + live sensor frames + proprioception into atomic actions or multi-step `ActionChunk` trajectories. |
| **System 0 (Body)** | External Body Adapter (`bodies/*`) | 20–200 Hz (local loop) | Steps physics or hardware actuators, streams `OMBF` camera frames, enforces safety limits and stale-command watchdogs, and raises `body.event` alerts. |

## Pattern 1: Vision-Language-Action (VLA) `action_chunk` manipulation

Best suited for continuous robotic arms, mobile manipulators, and 3D physics benchmarks such as [bodies/libero-kitchen/](../bodies/libero-kitchen/README.md) paired with [cerebellums/smolvla/](../cerebellums/smolvla/README.md):

1. The Brain inspects the scene (`observe(include_media=true)`) and chooses the next atomic manipulation subgoal.
2. The Brain issues `set_directive(intent="pick up the black bowl ... and place it on the plate")`, advancing `directive_revision`.
3. `oms-ext-embodied` ticks the `ActionChunk` Cerebellum continuously, attaching the latest binary `OMBF` camera frames (`agentview`, `eye_in_hand`) and proprioception tensor (`observation.state`).
4. The Body interpolates and executes each 7-DoF step locally in MuJoCo while discarding stale chunks whenever `directive_revision` changes.
5. As soon as the Body detects `subtask_succeeded` (or a safety/stall alert), it pushes a high-urgency `body.event` alert that wakes the Brain immediately to verify visually and transition to the next subgoal.

## Pattern 2: OpenAI-compatible VLM Cerebellum for discrete/game worlds

Best suited for sandbox games (Minecraft, Terraria, Factorio), web arenas, or mobile rovers where actions are discrete semantic primitives (`move_to`, `mine_block`, `craft`, `interact`) rather than continuous joint deltas:

1. Register a fast multimodal model (`--protocol openai-compatible`) as the Cerebellum.
2. Declare a compact, strict JSON `action_schema` in `body.handshake` covering atomic navigation/interaction verbs.
3. Reserve System-2 Brain turns for long-horizon quest planning, inventory synthesis, multi-agent coordination, and error recovery, while letting the Cerebellum close short perception-action loops without inflating the Brain's conversation history.

## Pattern 3: Direct Brain-to-Body (no Cerebellum)

Best suited for slow, purely turn-based, or coarse-API environments where every decision warrants full System-2 reasoning:

- Register the Body without `--cerebellum` (or attach without calling `set_directive`).
- The Brain operates solely via `observe(...)` and the Body's domain `tools` (`body.tool_call`), retaining full auditability, `SKILL.md` guidance, and operator `stop` controls.

## Safety and ownership invariants

- **Never put safety stops in System 2 alone**: Every Body Adapter must implement an independent System-0 watchdog (`world.py`) that stops actuators if `oms-ext-embodied` disconnects or stops sending valid chunks.
- **Directive revision fencing**: Both `ActionChunk` policies and Body Adapters check `directive_revision` so in-flight motor chunks from an older directive never execute after `stop` or a new `set_directive`.
- **Event-driven Brain wakeups**: Do not poll `observe()` in a tight loop from the Brain; rely on Body `body.event` alerts (`subtask_succeeded`, `episode_timeout`, `safety_stop`) to wake System 2 only at meaningful state transitions.
