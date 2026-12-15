# 0031. Overhead 3D Thought Bubbles and Ambient Status Capsules for Minecraft Companions

## Status

Accepted
Class: architecture

## Context and Problem Statement

During System-2 turns that combine extended reasoning, terrain surveys, and workspace engineering scripts, a Minecraft companion appears completely silent for 5–40 seconds until the final chat message arrives. Global HUD channels (`ActionBar`, `BossBar`, and public chat) break down immediately once multiple bots inhabit the same world because they contend for a single global slot or spam conversation history. Meanwhile, vanilla `/summon` + `/tp` loops require OP permissions and pollute operator logs.

## Decision Drivers

- **Entity-bound multi-bot scalability**: Every bot must own its own spatially localized status indicator with zero global HUD contention or chat pollution.
- **Zero OP and zero external server lock-in**: Bots stay normal survival players; connecting `@omachine/body-minecraft` to any vanilla or third-party server without the companion plugin must degrade silently with zero errors.
- **Domain boundary cleanliness**: Visual styling, MiniMessage gradients, GPU interpolation, and entity cleanup belong in the Minecraft server view layer rather than scattered across `bodies/minecraft` skills or `o-machine` core.
- **Unobstructed first-person vision**: A bot's own overhead display must never obstruct its `pov_first_person` headless Chromium camera.

## Considered Options

1. **ActionBar or chat progress narration** — broadcast status lines to players' action bar or public/whisper chat.
2. **Third-party chat-bubble plugins (`ChatBubbleHead` / `FlectonePulse`)** — hook `AsyncChatEvent` or use heavy chat-overhaul suites.
3. **One-way `body.activity` sideband + cohesive `interface/thought_bubble.ts` + zero-dependency Paper 1.21.4 `om-thought-bubble` plugin** — auto-detected via `declare_commands`, translating brain phases into lively non-debug Chinese copy and calm single-line Cerebellum ambient pills, rendered server-side via native `TextDisplay` GPU interpolation with owner self-hiding and bundled into the `companion-smp` thin image.

## Decision Outcome

Use **Option 3**:

- Extend `om-body/0-beta` and both TypeScript/Python SDKs with optional fire-and-forget `body.activity` handling (`onActivity`).
- Centralize all Minecraft phrasing, `Brain > Cerebellum Ambient > Hidden` priority, throttling, keepalive, post-chat clear, and `declare_commands` auto-detection inside `bodies/minecraft/src/interface/thought_bubble.ts` (never leaking raw reasoning text, tool prefixes, JSON, or credentials).
- Ship a zero-dependency ~18 KB Paper 1.21.4 plugin (`plugins/paper-thought-bubble/`) providing strictly silent `/om-bubble set|clear|toggle`, 24-bit RGB MiniMessage stage cards, comic thought-dot tails in Brain mode, sleek single-line ambient pills in Cerebellum mode, 60/120 FPS client-side pop-in/morph/fade-out interpolation, sneak-aware height, full emissive brightness, `owner.hideEntity` POV protection, per-viewer `/om-bubble toggle`, and deterministic cleanup on quit/death/world-change/TTL.
- Bake `om-thought-bubble.jar` into `bodies/minecraft/docker/companion-smp/Dockerfile` (and mount into `bodies/minecraft/docker/docker-compose.yml`) so one-click companion servers enable overhead bubbles automatically.

## Pros and Cons of the Options

- **Option 1 (ActionBar / Chat)**: Works without a plugin only for chat, but explodes under multi-bot concurrency, pollutes chat history, and risks self-triggering dialogue ingest loops.
- **Option 2 (Third-party chat-bubble plugins)**: Built primarily to mirror public chat messages (stacking bubbles or silencing regular chat) or bundle heavy chat-suite rewrites that conflict with existing survival servers.
- **Option 3 (Sideband + `thought_bubble.ts` + `om-thought-bubble` plugin)**: Keeps multi-bot visibility clean, stylish, non-OP, and completely isolated across layers, with automatic silent no-op fallback on servers without the plugin. The small trade-off is maintaining a ~380-line zero-dependency Paper plugin alongside `bodies/minecraft`.

## Links

- Protocol specification: [om-body-0-beta.md](../../protocol/om-body-0-beta.md)
- Companion SMP server stack: [companion-smp/Dockerfile](../../bodies/minecraft/docker/companion-smp/Dockerfile)
- Architecture map: [docs/architecture.md](../architecture.md)
