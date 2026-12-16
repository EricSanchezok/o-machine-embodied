# 0035: Single-Track Public Companion SMP Release & Zero-Conflict Client Pack

## Status

Accepted
Class: architecture

## Context and Problem Statement

`o-machine-embodied` ships a curated Paper 1.21.4 Companion SMP deployment kit (`bodies/minecraft/docker/companion-smp/`) and three first-party Paper plugins (`om-thought-bubble`, `om-chat-style`, `om-voice-bridge`) used for research demonstrations, videos, and long-term co-op play with `@omachine/body-minecraft`. Previously:

1. External users had to clone the repository, run a multi-minute local Docker build (`./scripts/mc.sh build`), and manually invoke `./scripts/mc.sh init` after first boot.
2. The paired Fabric 1.21.4 client pack (`.mrpack`) lived outside version control on external cloud storage, embedded personal locale/GPU settings (`lang:zh_cn`, RTX 4090 `256`-chunk LODs), and suffered from 8 real default keybinding collisions across 68 client mods (`V` between `mc-voice-input` and `Simple Voice Chat`, triple `F6` collision across `FirstPerson`/`Zoomify`/`Physics Mod`, `M` between `Xaero's World Map` and `Simple Voice Chat` mute, `B` between `Xaero's Minimap` and `Emotecraft`, `G` between `Simple Voice Chat` groups and `Emotecraft`, `F7` with `Physics Mod`, `RSHIFT` between `IMBlocker` and `Xaero`, and accidental `N` disabling voice audio).
3. Live private deployments had to choose between pre-baked offline images and manual JAR copying, risking drift from the public deployment path.

How should we publish and evolve both the Companion SMP server and client pack so that external users, paper reviewers, and live private servers all share **one single-track deployment path** with zero license risk, zero keybind conflicts, and fast incremental upgrades?

## Decision Drivers

- **Reproducibility for paper & demo showcases**: Anyone watching a demo video must be able to run the exact same server + client in minutes with zero source compilation.
- **License & redistribution hygiene**: Public container registries and Git repositories must not redistribute third-party Paper/Modrinth JARs or binary mod archives.
- **Single-track evolution (zero dual-track flags)**: Public users and personal production servers must pull the exact same image, differing only in private `.env` and persistent `/data` volumes (including preserving unmanaged server-local plugins and host backups).
- **Fast incremental upgrades on restricted networks**: Updating first-party `om-*` plugins or configs must take seconds without re-downloading unchanged third-party addons.
- **Zero-conflict out-of-the-box client ergonomics**: Voice input (`V`), 3D spatial voice (`F7`), emotes (`G`), shaders (`O`/`K`), and maps (`M`/`B`) must never collide or trigger intrusive update/onboarding popups.

## Considered Options

1. **Single-track public GHCR light image + SHA-512 first-boot cache + zero-touch auto-tuning + GitHub Releases declarative `.mrpack` (chosen)**.
2. **Pre-baked public fat Docker image containing Paper and all 56 third-party JARs/ZIPs** plus external Google Drive client distribution.
3. **Dual-track build switch (`BAKE_ADDONS=true|false`)** publishing a light image publicly while keeping a separate offline baked build path for personal servers.

## Decision Outcome

Chosen option: **Option 1 — Single-track public GHCR light image + SHA-512 first-boot cache + zero-touch auto-tuning + GitHub Releases declarative `.mrpack`**.

- **Server image (`ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4`)**: Multi-arch (`linux/amd64`, `linux/arm64`) image built by `.github/workflows/release-companion-smp.yml` containing only our 3 compiled first-party plugins (`om-thought-bubble`, `om-chat-style`, `om-voice-bridge`), `addons.manifest.json`, `fetch-addons.py`, `apply-configs.py`, and `omachine-entrypoint.sh`. On first boot, the entrypoint hydrates and SHA-512-verifies Paper + 56 addons into `/data/.omachine-cache` (excluded from backups; `<0.2 s` cache hit on subsequent boots and optional `OMACHINE_MODRINTH_CDN` mirror support while preserving strict SHA-512 verification), syncs managed files without touching unmanaged custom plugins, and auto-applies conflict-free configs, update-check suppression, survival gamerules, and LuckPerms defaults once per digest.
- **Client pack (`bodies/minecraft/client-pack/`)**: Declarative `client.manifest.json` (76 Modrinth SHA-1/SHA-512 entries + MIT-licensed `mc-voice-input` fetched by SHA-256 at build time into `overrides/mods/`), locale-neutral & hardware-balanced `overrides/` (zero `lang:` lock, `DistantHorizons` 128-chunk `MEDIUM`, update checkers disabled, Simple Voice Chat onboarding skipped + `show_nametag_icons=false` + `mute_on_join=true` + 100% `omachine_ai`/`cdisc` category volumes), and `scripts/build-pack.py` published to GitHub Releases on `smp-v*` tags (with automatic thin diff upgrade patch `.zip` generation).
- **CI parity & keybind gate**: `bodies/minecraft/docker/companion-smp/scripts/verify-companion-smp.py` runs in `.github/workflows/ci.yml` on every push/PR to enforce manifest hash integrity, server↔client protocol parity (`minecraft 1.21.4`, `Distant Horizons v15`, `Simple Voice Chat 2.6`, `Emotecraft 2.5`), bytecode-verified zero keybind collisions across Vanilla + all 68 mods, update-checker suppression, and zero secret/IP/binary leakage.

## Pros and Cons of the Options

### Option 1: Single-track light GHCR image + SHA-512 cache + GitHub Releases `.mrpack`

- Good, because public distribution is 100% license-clean (zero third-party JARs in Git or GHCR) and multi-arch images stay small and fast to pull.
- Good, because first-boot auto-tuning eliminates manual `./scripts/mc.sh init` while `.omachine-cache` makes steady-state restarts and first-party plugin upgrades zero-download (`~35 s` total).
- Good, because server, client, and Emily skills evolve atomically from one repository with automated CI parity and keybind collision checks.
- Bad, because a brand-new install on a network that throttles `cdn.modrinth.com` requires setting `OMACHINE_MODRINTH_CDN` or `HTTPS_PROXY` (or pre-seeding `/data/.omachine-cache`) on first boot.

### Option 2: Pre-baked public fat Docker image + external Google Drive `.mrpack`

- Good, because first boot requires zero Modrinth network access.
- Bad, because redistributing Paper and 56 third-party plugins (including GPL and All-Rights-Reserved works) in a public container registry creates licensing exposure and bloated multi-hundred-MB image layers.
- Bad, because external Drive links cannot be gated in CI, drift from server manifests, and break paper reproducibility.

### Option 3: Dual-track `BAKE_ADDONS=true|false` build switch

- Good, because private builds could embed third-party JARs offline.
- Bad, because maintaining two build/boot topologies violates our single-track evolution rule and lets personal deployments diverge from what public users actually run.

## Links

- Companion SMP Server Stack: [bodies/minecraft/docker/companion-smp/README.md](../../bodies/minecraft/docker/companion-smp/README.md)
- Companion SMP Client Pack: [bodies/minecraft/client-pack/README.md](../../bodies/minecraft/client-pack/README.md)
- First-Party Overhead Thought Bubble ADR: [0031](0031-minecraft-overhead-thought-bubble-and-ambient-status.md)
- First-Party MIT Push-to-Talk Mod: [EricSanchezok/mc-voice-input](https://github.com/EricSanchezok/mc-voice-input)
