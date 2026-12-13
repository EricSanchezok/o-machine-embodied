# Protocol & Package Compatibility Matrix

This file tracks wire compatibility between `o-machine`'s `om-ext-embodied` extension and the SDKs, Bodies, and Cerebellums maintained in `o-machine-embodied`.

| Component | Version / Tag | Wire Protocol | Binary Media | Max Media Frame | Cerebellum Protocols Supported |
| --- | --- | --- | --- | --- | --- |
| `o-machine` (`om-ext-embodied`) | Coordinated control revision update (`embodied@1.0`) | `om-body/0-beta` | `OMBF v1` | `16 MiB` | `openrouter_decisions`, `typesafe_systemone`, `gemini_decisions`, `open_ai_decisions`, `decision_evaluate`, `open_ai_chat`, `action_chunk`, `http_custom` |
| `sdks/python` (`om-body-sdk`) | `0.1.0` | `om-body/0-beta` | `OMBF v1` | `16 MiB` | `action_chunk` FastAPI shell (`[cerebellum]`) |
| `sdks/typescript` (`@omachine/body-sdk`) | `0.1.0` | `om-body/0-beta` | `OMBF v1` | `16 MiB` | Body client SDK (`ReverseWsClient`, `StdioTransport`) |
| `bodies/libero-kitchen` | `0.1.0` | `om-body/0-beta` | `OMBF v1` | `16 MiB` | Pairs with `action_chunk` (e.g., `cerebellums/smolvla`) |
| `bodies/minecraft` (`@omachine/body-minecraft`) | `0.1.0` | `om-body/0-beta` | `OMBF v1` | `16 MiB` | Pairs with any parallel decision protocol (`openrouter_decisions`, `typesafe_systemone`, `gemini_decisions`, `open_ai_decisions`, `decision_evaluate`) or `open_ai_chat` |

## Versioning Guarantees

- **`om-body/0-beta`**: Additive optional JSON fields are backwards-compatible; breaking envelope or OMBF header changes increment the protocol version string (for example `om-body/1`).
- **Golden vectors**: Every SDK (Python, TypeScript, and future C#/Java/Rust SDKs) MUST pass byte-level tests against [vectors/ombf_sample.json](vectors/ombf_sample.json), [vectors/handshake_sample.json](vectors/handshake_sample.json), and [vectors/perception_sample.json](vectors/perception_sample.json).

Body skills may declare `requires`. Each entry names a versioned interface and a nonempty list of operations (no duplicate interfaces or operations). The actor must be able to call all operations in each entry on a single compatible group. The host resolves declared `tool_blob_inputs` into out-of-band `body.invoke_tool.blobs` attachments (`<= 8 MiB` each, `<= 16 MiB` aggregate per call) without mutating `args`. Discrete projection `topics` carry structured `BodyProjectionTopic` entries (`{ summary, urgency, halt_cerebellum }`).
