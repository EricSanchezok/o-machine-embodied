# `@omachine/body-sdk` (`sdks/typescript`)

Zero-heavy-dependency TypeScript / Node.js SDK implementing O-Machine's [`om-body/0-alpha`](../../protocol/om-body-0-alpha.md) Body Protocol symmetrically with [`sdks/python`](../python/README.md) (`om-body-sdk`).

## Dependencies

Runtime dependencies are strictly limited to:
- `ws` — Reverse-WS client transport (Text JSON + zero-Base64 Binary `OMBF` v1 frames)
- `zod` — Strict runtime schema validation matching `protocol/schemas/*.json`

Zero ML, simulator, or game packages are imported by this SDK.

## Modules

- `src/contract.ts` — Zod schemas, TypeScript types, wire envelope builders, and `validateHandshake()` conformance rules matching `o-machine/extensions/embodied/src/contract/mod.rs`.
- `src/ombf.ts` — Binary `OMBF` v1 encoder/decoder (`Buffer` / `Uint8Array`), verified byte-for-byte against [`protocol/vectors/ombf_sample.json`](../../protocol/vectors/ombf_sample.json).
- `src/adapter.ts` — `BodyAdapter` base class, `BodySessionHandle`, `BinaryMediaAttachment`, `ToolCancelToken`, and token helpers.
- `src/transport.ts` — `ReverseWsClient` (with Bearer auth, exponential reconnect, heartbeat pong, staleness dropping, cooperative `body.tool_cancel` via `AbortController`, and binary `OMBF` transmission) and `StdioTransport` (NDJSON with inline base64 media fallback).
- `src/check.ts` — CLI conformance checker (`om-body-check <module-path>`).

## Quick Verification

```sh
cd sdks/typescript
npm install
npm run typecheck
npm test
npm run build
```
