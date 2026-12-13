# Remote Cerebellum HTTP Interface Reference (`v1`)

`oms-ext-embodied` never embeds local ML weights or GPU engines. All System-1 Cerebellums are invoked over HTTP(S) using eight first-class protocols:

| Driver | Wire `protocol` (CLI flag) | Primary Use Case | Default Endpoint & Auth |
| --- | --- | --- | --- |
| `DecisionDriver<OpenRouterDecisionsWire>` | `openrouter_decisions` (`--protocol openrouter-decisions`) | Multi-model parallel decision gateway (48+ models via `om embodied cerebellum models`) | `POST https://openrouter.ai/api/alpha/decisions` (`Authorization: Bearer`) |
| `DecisionDriver<TypeSafeSystemOneWire>` | `typesafe_systemone` (`--protocol typesafe-systemone`) | Direct TypeSafe AI `SystemOne` (`jev-latest`) | `POST https://api.typesafe.ai/v1/systemone` (`Authorization: Bearer`) |
| `DecisionDriver<GeminiDecisionsWire>` | `gemini_decisions` (`--protocol gemini-decisions`) | Direct Google Gemini Decisions (`gemini-decision-1`) | `POST https://generativelanguage.googleapis.com/v1beta/decisions` (`x-goog-api-key`) |
| `DecisionDriver<OpenAiDecisionsWire>` | `open_ai_decisions` (`--protocol openai-decisions`) | Direct OpenAI Decisions (`gpt-6-luna`) | `POST https://api.openai.com/v1/decisions` (`Authorization: Bearer`) |
| `DecisionDriver<DecisionEvaluateWire>` | `decision_evaluate` (`--protocol decision-evaluate`) | Self-hosted `DJev-serve` / `NanoJev` parallel evaluator | `POST <base>/api/evaluate` (optional `Authorization: Bearer`) |
| `OpenAiChatDriver` | `open_ai_chat` (`--protocol openai-chat`) | Fast OpenAI-compatible structured JSON LLMs (DeepSeek, Groq, Cerebras, vLLM, Gemini Flash-Lite) | `POST <base>/chat/completions` |
| `ActionChunkDriver` | `action_chunk` (`--protocol action-chunk`) | Continuous VLA policies (SmolVLA, π0.5, GR00T, GameDojo, NitroGen) | `POST /step`, `POST /reset`, `GET /health` |
| `HttpCustomDriver` | `http_custom` (`--protocol http-custom`) | Canonical `CerebellumStepRequest` / `CerebellumStepResponse` pass-through | `POST <endpoint>`, `POST <base>/reset`, `GET <base>/health` |

## 1. Parallel Decision Protocols (`DecisionDriver<W: DecisionWire>`)

All five parallel decision protocols share unified prompt framing, stable tag-family hierarchical grouping, exact chain-rule joint probability/entropy math, dynamic Body-declared `decision_axes[]`, and `escalation_codes[]` evaluation with zero hardcoded domain enums:

### 1a. `openrouter_decisions` (`POST https://openrouter.ai/api/alpha/decisions`)
- Auth: `Authorization: Bearer <OPENROUTER_API_KEY>`; `model` is required (browse live models via `om embodied cerebellum models`).
- Text-only requests pass `"state": "<prompt>"`; multimodal requests (`supports_vision = true` with frames) pass `"state": ["<prompt>", { "type": "image_url", "image_url": { "url": "data:<mime>;base64,..." } }]`.
- Questions map uses strict `{ "type": "choice", "instructions": "...", "criteria": { ... } }` (no redundant `options` key); responses return answers under `"choices"` (or `"answers"`). Top-level `extra` keys (e.g. `provider`) pass through while protecting `model`, `state`, `questions`, and `assets`.

### 1b. `typesafe_systemone` (`POST https://api.typesafe.ai/v1/systemone`)
- Auth: `Authorization: Bearer <TYPESAFE_API_KEY>`; default model: `jev-latest`.
- Request:
  ```json
  {
    "model": "jev-latest",
    "state": "Directive Intent: Gather 16 oak logs and build a starter shelter\n...\nValid Options:\n- chop_nearest_tree: Chop the nearest oak tree\n- flee_danger: Sprint away from nearby hostile mob\n",
    "questions": {
      "action": {
        "type": "choice",
        "instructions": "Select the single best valid option ID to execute next.",
        "criteria": {
          "chop_nearest_tree": "Chop the nearest oak tree",
          "flee_danger": "Sprint away from nearby hostile mob"
        }
      },
      "axis:combat_stance": {
        "type": "choice",
        "instructions": "Choose tactical combat stance.",
        "criteria": {
          "defensive": "Avoid unnecessary combat and prioritize survival",
          "aggressive": "Engage nearby threats immediately"
        }
      },
      "escalation": {
        "type": "choice",
        "instructions": "Decide whether to escalate to the Brain now, or choose 'none'.",
        "criteria": {
          "none": "Continue autonomous execution without waking Brain",
          "low_health_danger": "Escalate: low_health_danger"
        }
      }
    }
  }
  ```
- Response returns `{ "model": "...", "answers": { ... } }`.
- Optional vision images (when `supports_vision = true`): sent as data-URI array in `"images"` with HTTP header `TypeSafe-Danger-Zone-Images: true`.

### 1c. `gemini_decisions` (`POST https://generativelanguage.googleapis.com/v1beta/decisions`)
- Auth: `x-goog-api-key: <GEMINI_API_KEY>` by default; default model: `gemini-decision-1`.
- Request sends `"input": [{ "type": "text", "text": "..." }, { "type": "image", "data": "<raw_b64>", "mime_type": "image/jpeg" }]` + `"questions"` map; decodes both wrapped `"answers"` and flat top-level answer objects alongside `usage.total_input_tokens`.

### 1d. `open_ai_decisions` (`POST https://api.openai.com/v1/decisions`)
- Auth: `Authorization: Bearer <OPENAI_API_KEY>`; default model: `gpt-6-luna`.
- Request sends `"input"` (plain string when text-only, or `[{ "role": "user", "content": [{ "type": "input_text", "text": "..." }, { "type": "input_image", "image_url": "data:..." }] }]` when frames are present) + array `"questions": [{ "type": "choice", "name": "...", "instructions": "...", "choices": [{ "value": "...", "description": "..." }] }]`; decodes array `"answers"` with array or map `"probabilities"`.

### 1e. `decision_evaluate` (`POST <base>/api/evaluate`)
- Self-hosted `DJev-serve` / `NanoJev` evaluator splitting `"prefix"` (stable across constant `directive_revision` for KV-prefix caching) and `"suffix"` (atomic perception) with array `"questions"` and `{ "answers": { ... } }` (or `"results"`).

## 2. `open_ai_chat` Contract (`POST /chat/completions`)

Invokes any OpenAI-compatible `/chat/completions` endpoint with `response_format: { "type": "json_object" }`, optional normalized `reasoning_effort`, and deep-merged `extra` parameters (protecting top-level `model`, `messages`, and `stream`). Expects compact JSON `{ selected_option_id, axis_choices, params, confidence, stop_probability, escalation }`.

## 3. `action_chunk` Contract (`POST /step`)

### Request Body
```json
{
  "request_id": "req_libero_kitchen_1",
  "session_id": "sess_libero_kitchen_1796746000000",
  "body_id": "libero_kitchen",
  "directive_revision": 2,
  "step_sequence": 1,
  "model": "HuggingFaceVLA/smolvla_libero",
  "directive": {
    "intent": "pick up the black bowl between the plate and the ramekin and place it on the plate",
    "rules": [],
    "params": {}
  },
  "perception": {
    "sequence": 12,
    "timestamp_ms": 1796746000120,
    "summary_text": "LIBERO kitchen task active",
    "state": {},
    "tensors": [
      { "name": "observation.state", "shape": [8], "values": [0.0, 0.0, 0.9, 0.0, 3.1, 0.0, 0.04, -0.04] }
    ],
    "frames": [
      { "stream_id": "agentview", "mime": "image/jpeg", "width": 256, "height": 256, "data_base64": "..." },
      { "stream_id": "eye_in_hand", "mime": "image/jpeg", "width": 256, "height": 256, "data_base64": "..." }
    ],
    "cues": []
  },
  "chunk_spec": {
    "action_space_id": "libero_7dof_ee",
    "dt_ms": 50,
    "horizon": 20,
    "rtc_frozen_prefix": []
  }
}
```

### Response Body
```json
{
  "chunk_id": "chk_1",
  "dt_ms": 50,
  "action_space_id": "libero_7dof_ee",
  "steps": [
    [0.01, -0.02, -0.03, 0.0, 0.0, 0.0, -1.0]
  ],
  "stop_probability": 0.02,
  "confidence": { "top1_probability": 0.95 },
  "escalation": { "code": null, "urgency": "normal", "halt_cerebellum": false }
}
```

### Stateful Reset (`POST /reset`)
Sent when the Brain switches directives, stops, or detaches:
```json
{ "session_id": "sess_libero_kitchen_1796746000000" }
```

### Health Probe (`GET /health`)
Returns HTTP `200 OK` with `{ "ok": true, "model": "...", "device": "mps" }`.
