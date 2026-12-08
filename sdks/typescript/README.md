# `sdks/typescript` (Planned Symmetric SDK)

This directory mirrors `sdks/python` (`om-body-sdk`) for future browser (`Three.js` / `MuJoCo WASM`) and Node.js (`Mineflayer` / web bridges) Body Adapters implementing [`protocol/om-body-0-alpha.md`](../../protocol/om-body-0-alpha.md).

Planned layout mirroring `sdks/python/src/om_body_sdk/`:
- `src/contract.ts` — TypeScript types & Zod schemas matching `protocol/schemas/`.
- `src/ombf.ts` — `Uint8Array` `OMBF` v1 encoder/decoder verified against `protocol/vectors/ombf_sample.json`.
- `src/bodyRuntime.ts` — `ReverseWsClient` & `StdioRunner`.
