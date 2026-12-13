# Dual-Brain Coordination Patterns

> Document type: **Reference** — architectural patterns for dividing work across O-Machine's System-2 Brain, System-1 Cerebellum, and System-0 Body across physical robots, 3D simulators, and game worlds.

## The three-tier control hierarchy

O-Machine's embodied runtime separates cognition, reactive visuomotor/tactical control, and physical actuation into three decoupled tiers:

| Tier | Component | Cadence | Primary Responsibility |
| --- | --- | --- | --- |
| **System 2 (Brain)** | O-Machine Specialist Bot LLM (`oms`) | 0.1–1 Hz (event-driven) | Understands user intent, plans multi-step subgoals, inspects visual frames, calls coarse environment tools (`body.invoke_tool`), updates the active directive, and handles recovery or escalation. |
| **System 1 (Cerebellum)** | Remote HTTP policy (`openrouter_decisions`, `typesafe_systemone`, `gemini_decisions`, `open_ai_decisions`, `decision_evaluate`, `open_ai_chat`, or `action_chunk`) | 1–20 Hz (continuous ticks) | Translates the current Brain directive + live sensor frames + state into discrete tactical choices or multi-step `ActionChunk` trajectories. |
| **System 0 (Body)** | External Body Adapter (`bodies/*`) | 20–200 Hz (local loop) | Steps physics, pathfinding, or hardware actuators, streams `OMBF` camera frames, enforces safety limits and stale-command watchdogs, and raises `body.event` alerts. |

## Pattern 1: Vision-Language-Action (VLA) `action_chunk` manipulation

Best suited for continuous robotic arms, mobile manipulators, and 3D physics benchmarks such as [bodies/libero-kitchen/](../bodies/libero-kitchen/README.md) paired with [cerebellums/smolvla/](../cerebellums/smolvla/README.md):

1. The Brain inspects the scene (`observe(include_media=true)`) and chooses the next atomic manipulation subgoal.
2. The Brain issues `set_directive(intent="pick up the black bowl ... and place it on the plate")`, advancing `directive_revision`.
3. `oms-ext-embodied` ticks the `ActionChunk` Cerebellum continuously, attaching the latest binary `OMBF` camera frames (`agentview`, `eye_in_hand`) and proprioception tensor (`observation.state`).
4. The Body interpolates and executes each 7-DoF step locally in MuJoCo while discarding stale chunks whenever `directive_revision` changes.
5. As soon as the Body detects `subtask_succeeded` (or a safety/stall alert), it pushes a high-urgency `body.event` alert that wakes the Brain immediately to verify visually and transition to the next subgoal.

## Pattern 2: Parallel Discrete Decision (`openrouter_decisions` / `typesafe_systemone` / `gemini_decisions` / `open_ai_decisions` / `decision_evaluate`) for real-time games

Best suited for sandbox and action games (Minecraft, Terraria, Factorio, mobile rovers) where System 0 exposes rich local skills (`pathfinder`, `collectblock`, `pvp`) as physically valid `options[]` each tick:

1. Register any supported parallel decision endpoint (inspect built-in defaults via `om embodied cerebellum catalog`, or browse live OpenRouter decision models via `om embodied cerebellum models`):
   ```sh
   # OpenRouter multi-model Decisions gateway (48+ models, default endpoint built-in)
   om embodied cerebellum add openrouter_d13 \
     --protocol openrouter-decisions \
     --model liquid/d1.3-ultra \
     --api-key-env OPENROUTER_API_KEY \
     --vision \
     --timeout-ms 5000

   # Or TypeSafe AI SystemOne direct (endpoint & jev-latest model default automatically)
   om embodied cerebellum add typesafe_jev \
     --protocol typesafe-systemone \
     --api-key-env TYPESAFE_API_KEY \
     --timeout-ms 5000
   ```
2. A discrete Body can declare `default_activity` and receive the active agreement in `body.projection_context`. Echo its revision with frame-specific questions and evidence for consulting the specialist.
3. Bind each choice to an operation in the original observation. The Minecraft Body supplies gait, gaze and companion spacing where applicable. Jev answers these questions alongside action selection and the decision to consult. Large menus can use parallel questions by action family.
4. Keep System-2 `domain_tools` (`body.invoke_tool`) lean and non-blocking for lifecycle, social dialogue, or generative specs (`join_server`, `chat`, `pin_waypoint`, `design_blueprint`), letting pure natural-language `set_directive` drive System-1 continuously so threats can always preempt in-progress travel, mining, or building.
5. **Structured S1 + On-Demand Multi-Angle Visual S2**: Unlike physical robots where S1 VLA policies consume continuous RGB frames, protocol-rich games give S1 exact 3D structured ground truth at ~400 ms while reserving visual frames for System-2 on demand via `observe(include_media=true, stream_ids=["pov_first_person" | "pov_overview" | "pov_surround"])` (aesthetic judgment, shared scenery, architectural critique, and stuck diagnosis — zero per-turn image bloat).

## Pattern 3: Fast OpenAI-compatible structured JSON (`open_ai_chat`)

When an environment needs free-form JSON `params` alongside discrete choices (`structured_command`), or when operating in regions/deployments without a parallel decision endpoint:

1. Register a fast OpenAI-compatible chat endpoint (`--protocol openai-chat`, e.g., DeepSeek, Groq, Cerebras, vLLM, or Gemini Flash-Lite) with `--reasoning-effort off`.
2. Declare `supported_action_modes: ["structured_command", "discrete_choice"]` in `body.handshake`.
3. `OpenAiChatDriver` returns validated `{ selected_option_id, axis_choices, params, confidence, escalation }` JSON objects per tick.

## Pattern 4: Direct Brain-to-Body (no Cerebellum)

Best suited for slow, purely turn-based, or coarse-API environments where every decision warrants full System-2 reasoning:

- Register the Body with `--brain-only` (or bind `--cerebellum none`).
- The Brain operates solely via `observe(...)` and the Body's `domain_tools` (`body.invoke_tool`), retaining full auditability, `SKILL.md` guidance, and operator `stop` controls.

## Safety and ownership invariants

- **Never put safety stops in System 2 alone**: Every Body Adapter must implement an independent System-0 watchdog that stops actuators/pathfinding if `oms-ext-embodied` disconnects or stops sending valid commands.
- **Directive revision fencing**: Both Cerebellum policies and Body Adapters check `directive_revision` so in-flight commands from an older directive never execute after `stop` or a new `set_directive`.
- **Event-driven Brain wakeups**: Do not poll `observe()` in a tight loop from the Brain; rely on Body `body.event` alerts (`subtask_succeeded`, `low_health_danger`, `stuck`, `safety_stop`) and Cerebellum escalations to wake System 2 only at meaningful state transitions.
