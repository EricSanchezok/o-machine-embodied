# Remote Cerebellum HTTP Interface Reference (`v1`)

`oms-ext-embodied` never embeds local ML weights or GPU engines. All System-1 Cerebellums are invoked over HTTP(S) using one of four drivers:

| Driver | `protocol` | Primary Use Case | Endpoints |
| --- | --- | --- | --- |
| `ActionChunkDriver` | `action_chunk` | Continuous VLA policies (SmolVLA, π0.5, GR00T, GameDojo, NitroGen) | `POST /step`, `POST /reset`, `GET /health` |
| `DjevDriver` | `djev_evaluate` | Single-forward parallel discrete option evaluators (NanoJev / DJev-serve) | `POST /api/evaluate`, `GET /health` |
| `OpenAiStructuredDriver` | `openai_structured` | Fast OpenAI-compatible JSON LLMs (DeepSeek, Groq, vLLM, Gemini Flash-Lite) | `POST /chat/completions` |
| `CustomHttpDriver` | `http_custom` | Canonical `CerebellumStepRequest` / `CerebellumStepResponse` pass-through | `POST <endpoint>`, `POST <base>/reset`, `GET <base>/health` |

## `action_chunk` Contract (`POST /step`)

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
