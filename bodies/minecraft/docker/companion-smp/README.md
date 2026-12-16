# O-Machine Companion SMP — Cloud-Agnostic Paper 1.21.4 Deployment Kit

A **100% vendor-neutral, pre-baked thin-image** deployment stack for running a visually rich, long-term **Minecraft Java Edition 1.21.4** personal survival server tailored for co-op play with [`@omachine/body-minecraft`](../../README.md).

- **Zero client mods & zero forced resource packs**: Players join with a standard vanilla 1.21.4 client (optional client-side shaders, minimaps, Simple Voice Chat, Emotecraft, and Distant Horizons LOD mod work seamlessly).
- **59 curated, conflict-free addons pinned by SHA-256 / SHA-512** in [`addons.manifest.json`](addons.manifest.json) plus 3 zero-dependency first-party O-Machine plugins (`om-thought-bubble`, `om-chat-style`, `om-voice-bridge`) — live-verified zero-error on Paper 1.21.4:
  - **World & Dimensions (9 Datapacks)**: `Terralith` + `Terratonic` (replaces standalone Tectonic) + `Geophilic` + `Terraphilic` (compat bridge) · `Incendium` + `Amplified Nether` · `Nullscape` + `Stellarity Lite` + `zz_stellarity-x-nullscape`.
  - **Structures, Taverns & Dungeons (8 Datapacks)**: `Dungeons and Taverns`, `Structory`, `Structory: Towers`, `Trek`, `Tidal Towns`, `Hopo Better Mineshaft`, `Hopo Better Underwater Ruins`, `Hopo Better Ruined Portals`.
  - **Server-Side Visuals, Voice & Social Atmosphere (2 Datapacks + 12 Plugins)**: `Spawn Animations`, `Gardener's Dream` · `Distant Horizons Support` (server-side LOD streaming for optional DH clients; `0.14.0` uses protocol v15 — pair with client `Distant Horizons 3.2.0-b-1.21.4`), `BlueMap` (live 3D web map), `SkinsRestorer`, `GSit`, `Emotecraft` (3D character emote sync), `Simple Voice Chat` + `CDisc Music` (3D spatial custom music discs) + `om-voice-bridge` (3D AI TTS), `RealisticSeasons` (four seasons, weather & gentle temperature), `MineChess` (in-world 3D chess), `ArmorStandEditor-Reborn`, `ImageFrame`, `om-thought-bubble`, `om-chat-style`.
  - **Combat, RPG, Cozy Life & Infrastructure (3 Datapacks + 25 Plugins)**: `True Ending`, `Horde Nights (Blood Moon)`, `BACAP (900+ Advancements)` · `LevelledMobs`, `AuraSkills`, `ExcellentEnchants`, `Lootin Remastered` (per-player dungeon chests & End-ship Elytra), `BreweryX`, `EmakiCooking` (+ `EmakiCoreLib`: chopping board, wok, grinder & steamer stations), `EvenMoreFish`, `Click Villagers`, `CarryOnPaper` (animals-only pickup, zero conflict with ClickVillagers/graves), `Sleeper` (smooth night-skip animation + GSit/AFK aware), `AuthMeReloaded`, `Chunky`, `CoreProtect`, `AxGraves`, `EssentialsX`, `EssentialsXProtect`, `VeinMiner`, `TimberReplant`, `TeaWaystones`, `LuckPerms`, `NightCore`, `PacketEvents`.
- **Cloud-agnostic & privacy-safe**: No cloud provider SDKs, IPs, domains, or credentials exist anywhere in this directory. All secrets and player lists live exclusively in your local `.env` (gitignored).
- **Built-in RCON hot backups**: Ships with an [`itzg/mc-backup`](https://github.com/itzg/docker-mc-backup) sidecar that flushes saves safely via RCON and prunes old archives automatically.

---

## Architecture: Thin Image + External Persistent Volume

```text
Thin Image (stateless, rebuildable, pushable to any registry or exported as .tar.gz)
  ├── Paper 1.21.4 Build 232  (/opt/omachine-mc/server/)
  ├── 37 Pinned Paper Plugins (/opt/omachine-mc/plugins/ — 34 manifest + 3 first-party)
  ├── 22 Ordered Datapacks    (/opt/omachine-mc/datapacks/  10_* .. 83_*)
  └── omachine-entrypoint.sh  (syncs plugins & datapacks BEFORE chunk (0,0) generates)

Host Volume (persistent, backed up by `itzg/mc-backup`)
  ├── ./data/     (world saves, player data, plugin YAML configs)
  └── ./backups/  (rolling RCON-flushed .tar.gz archives, excluding BlueMap & DHS LOD caches)
```

Because datapacks are prefixed deterministically (`10_geophilic.zip` → `20_terralith.zip` → `30_terratonic.zip` → `40_terraphilic.zip`, and `52_nullscape.zip` → `53_stellarity-lite.zip` → `54_zz_stellarity-x-nullscape.zip`) and synced **before** Paper launches, fresh worlds generate cleanly from chunk `(0, 0)` with zero outbound downloads at runtime.

---

## Quick Start (Any Linux VPS / Cloud Host / Local Docker)

### 1. Configure Local `.env`

```sh
cd bodies/minecraft/docker/companion-smp
cp env.example .env
# Edit .env: set a strong MC_RCON_PASSWORD, MC_OPS, MC_WHITELIST, and MC_MEMORY
```

Recommended host specs:
- **Optimal**: 4 vCPU / 8 GiB RAM (`MC_MEMORY=4G` or `5G`) — smooth Chunky pre-gen + live BlueMap 3D rendering.
- **Budget**: 2 vCPU / 4 GiB RAM (`MC_MEMORY=2500M`, `MC_BLUEMAP_RENDER_THREADS=1`) — works well once Chunky pre-generation finishes.

### 2. Build the Thin Image (Two Deployment Workflows)

**Option A — Build directly on the target server (fast international network):**

```sh
./scripts/mc.sh build
./scripts/mc.sh up
```

**Option B — Build on a fast machine (e.g., Apple Silicon Mac) and transfer to a remote x86_64 VPS:**

```sh
# 1. Cross-build the self-contained linux/amd64 thin image locally
./scripts/mc.sh build --platform linux/amd64

# 2a. Push to any container registry (GHCR / Docker Hub / private ACR), OR
# 2b. Export as a single offline archive (~250 MB compressed):
./scripts/mc.sh export-image omachine-mc-companion-smp-1.21.4.tar.gz

# 3. Copy docker-compose.yml, scripts/, env.example (plus your .env) & archive to the server:
#    gunzip -c omachine-mc-companion-smp-1.21.4.tar.gz | docker load
#    ./scripts/mc.sh up
```

### 3. Run One-Time First-Boot Initialization & Chunk Pre-Generation

Once the server finishes its first startup (`./scripts/mc.sh logs` shows `Done (...)!`):

```sh
# Applies AuthMe multi-bot limits (maxRegPerIp/maxLoginPerIp/maxJoinPerIp=20, sessions=true,
# optional `--authme-private` admin-only registration lockdown), AxGraves despawn=-1,
# BlueMap accept-download=true, Chunky continue-on-restart, DHSupport low-CPU LOD config,
# EssentialsXProtect anti-grief (no creeper/enderman/ghast terrain damage or fire spread,
# villagers & piglins intact), LevelledMobs v4 rules, ExcellentEnchants dedup, Paper smoothness
# tuning, survival gamerules, non-OP LuckPerms permissions (`tpa`/`tpahere`/`msg`/`r`/`gsit`/
# `skins`/`graves`/`waystones`/`imageframe`), verifies `/datapack list`, and restarts cleanly once:
./scripts/mc.sh init
# Optional flags: `--waystones-only` (disable `/sethome`/`/home`), `--authme-private` (kick unregistered strangers)

# Pre-generate a 3,000-block radius (6000x6000) around spawn so exploration stays lag-free:
./scripts/mc.sh chunky 3000
./scripts/mc.sh chunky-status
# Optional: once Chunky finishes, pre-build Distant Horizons LODs (radius in chunks; 188 chunks ≈ 3000 blocks):
# ./scripts/mc.sh console "dhs pregen start world 0 0 188"
# ./scripts/mc.sh console "dhs pregen status world"
```

---

## Security & Operations Checklist

| Concern | Built-in Protection |
| --- | --- |
| **Offline-mode impersonation** | Whitelist (`MC_ENABLE_WHITELIST=TRUE`) or AuthMe private lockdown (`MC_AUTHME_PRIVATE=true` / `--authme-private`: disables self-registration & kicks unregistered logins immediately) + `AuthMeReloaded` passwords (`maxRegPerIp/maxLoginPerIp/maxJoinPerIp=20` for multi-bot hosts). |
| **RCON exposure** | `25575` is hard-bound to `127.0.0.1` in `docker-compose.yml`. Run admin commands over SSH via `./scripts/mc.sh console`. |
| **BlueMap 3D map exposure** | `8100` defaults to `127.0.0.1`. Expose only via SSH tunnel (`ssh -L 8100:127.0.0.1:8100 user@host`), VPN, or a password-protected reverse proxy (Caddy/Nginx). |
| **AI companion permissions** | Keep `OMachineBot` out of `MC_OPS`; `./scripts/mc.sh init` grants clean `LuckPerms` non-OP permissions (`gsit`, `tpa`/`tpahere`, `msg`/`r`, `skins`, `graves`, `waystones`, `imageframe`). |
| **Grief / Creeper accidents** | `CoreProtect` logs every block/chest change; roll back anytime with `/co rollback t:10m r:25`. |
| **Automated hot backups** | `backups` sidecar flushes via RCON every `12h` and keeps 14 days / 20 archives in `./backups/`. Run `./scripts/mc.sh backup` for an immediate snapshot. |

### Optional Off-Site Cloud Backup (S3 / OSS / R2 / B2 — Provider-Agnostic)

To mirror `./backups/` to any S3-compatible bucket (AWS S3, Aliyun OSS, Cloudflare R2, Backblaze B2), install [`rclone`](https://rclone.org/) on the host, configure a remote once (`rclone config`), and add a daily cron job:

```sh
0 4 * * * rclone sync /path/to/companion-smp/backups remote:your-mc-backups-bucket --transfers 2
```

---

## Connecting `@omachine/body-minecraft`

1. Add your AI companion's username (e.g., `OMachineBot`) to `MC_WHITELIST` in `.env` (not `MC_OPS`).
2. When calling `join_server` (or saving `~/.omachine-minecraft/profiles.json` with `0600` permissions), provide `<server-ip>`, port `25565`, `auth: "offline"`, and its `server_password` — `@omachine/body-minecraft` handles AuthMe `/register` and `/login` silently with zero password leaks.
3. Optional flair: give your AI companion a custom skin in-game via `/skin set <skin-name> OMachineBot`.
