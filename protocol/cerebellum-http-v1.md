# Remote Cerebellum HTTP Interface Reference (`v1`)

`oms-ext-embodied` never embeds local ML weights or GPU engines. All System-1 Cerebellums are invoked over HTTP(S) using one of four drivers:

| Driver | Wire `protocol` (CLI flag) | Primary Use Case | Endpoints |
| --- | --- | --- | --- |
| `DjevDriver` | `djev_evaluate` (`--protocol djev-evaluate`) | Single-forward parallel choice evaluation (TypeSafe AI `Jev`, OpenRouter Decisions, self-hosted `DJev-serve`/`NanoJev`) | `POST /v1/systemone`, `POST /api/alpha/decisions`, or `POST /api/evaluate` |
| `OpenAiChatDriver` | `open_ai_chat` (`--protocol openai-chat`) | Fast OpenAI-compatible structured JSON LLMs (DeepSeek, Groq, Cerebras, vLLM, Gemini Flash-Lite) | `POST /chat/completions` |
| `ActionChunkDriver` | `action_chunk` (`--protocol action-chunk`) | Continuous VLA policies (SmolVLA, π0.5, GR00T, GameDojo, NitroGen) | `POST /step`, `POST /reset`, `GET /health` |
| `CustomHttpDriver` | `http_custom` (`--protocol http-custom`) | Canonical `CerebellumStepRequest` / `CerebellumStepResponse` pass-through | `POST <endpoint>`, `POST <base>/reset`, `GET <base>/health` |

## 1. `djev_evaluate` Contract (Discrete Choice)

`DjevDriver` dynamically converts the Body's `options[]`, `decision_axes[]`, and `escalation_codes[]` into parallel single-forward choice questions with zero hardcoded domain enums. It automatically detects three wire dialects from the endpoint URL (or explicit `extra.dialect`):

### Dialect A: Official TypeSafe AI SystemOne (`POST https://api.typesafe.ai/v1/systemone`)
- Auth: `Authorization: Bearer <TYPESAFE_API_KEY>`
- Default model: `jev-latest` (e.g., resolved server-side to `jev-1.14.0`).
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
- Response:
  ```json
  {
    "model": "jev-1.14.0",
    "answers": {
      "action": {
        "type": "choice",
        "choice": "chop_nearest_tree",
        "confidence": 0.99,
        "probabilities": { "chop_nearest_tree": 0.99, "flee_danger": 0.01 }
      },
      "axis:combat_stance": { "type": "choice", "choice": "defensive", "confidence": 0.94 },
      "escalation": { "type": "choice", "choice": "none", "confidence": 0.99 }
    }
  }
  ```
- Optional vision images (when `supports_vision = true`): sent as data-URI array in `"images"` with HTTP header `TypeSafe-Danger-Zone-Images: true`.

### Dialect B: OpenRouter Decisions (`POST https://openrouter.ai/api/alpha/decisions`)
- Default model: `~typesafe/jev-latest`.
- Request mirrors TypeSafe SystemOne with `options` + `criteria` per question; responses may return answers under `"choices"` or `"answers"`.

### Dialect C: Self-Hosted `DJev-serve` / `NanoJev` (`POST /api/evaluate`)
- Request splits `"prefix"` (stable across constant `directive_revision` for KV-prefix caching) and `"suffix"` (atomic perception) with `"questions"` as an array of `{ name, type, instructions, choices }`.
- Response returns `{ "answers": { ... } }` (or `"results"`).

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
