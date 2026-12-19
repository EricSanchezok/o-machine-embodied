# O-Machine Companion SMP — One-Click Paper 1.21.4 Server & Public Client Pack

A **100% single-track, cloud-agnostic, zero-build** deployment stack for running a visually rich, long-term **Minecraft Java Edition 1.21.4** personal survival server tailored for co-op play with [`@omachine/body-minecraft`](../../README.md) — paired with an official zero-conflict Fabric 1.21.4 client pack in [`../../client-pack/`](../../client-pack/README.md).

- **True one-click public image**: Pull `ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4` (`linux/amd64` & `linux/arm64`) — pre-compiles O-Machine's 6 zero-dependency first-party plugins (`om-thought-bubble`, `om-chat-style`, `om-voice-bridge`, `om-gourmet-journal`, `om-race-defaults`, `om-watch`), caches and SHA-512-verifies Paper 1.21.4 + 24 datapacks + 42 Paper plugins into `/data/.omachine-cache` on first boot (subsequent restarts hit cache in `<0.2 s` with zero network I/O), and auto-applies conflict-free configs, update-check suppression, survival gamerules, and non-OP LuckPerms defaults automatically.
- **Java + Official Mobile Bedrock Cross-Play (iOS / iPadOS / Android)**: PC Vanilla 1.21.4 clients can join immediately (or import the matching `OMachine-Companion-SMP-1.21.4-vX.Y.Z.mrpack` from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases) for Distant Horizons LODs, shaders, Sound Physics cave reverb, Simple Voice Chat 3D audio, `mc-voice-input` (`V` push-to-talk), Emotecraft 3D emotes (`G`), `OpenBoatUtils` + 3D F1/MTVehicles packs, and `Josh's More Foods` pixel kitchen textures with **zero keybind conflicts**), while official mobile Bedrock Edition clients connect natively via **Geyser + Floodgate + ViaVersion** on `19132/UDP`.
- **66 curated, conflict-free addons pinned by SHA-256 / SHA-512** in [`addons.manifest.json`](addons.manifest.json) plus 6 first-party O-Machine plugins:
  - **World & Dimensions (9 Datapacks)**: `Terralith` + `Terratonic` + `Geophilic` + `Terraphilic` · `Incendium` + `Amplified Nether` · `Nullscape` + `Stellarity Lite` + `zz_stellarity-x-nullscape`.
  - **Structures, Taverns & Dungeons (8 Datapacks)**: `Dungeons and Taverns`, `Structory`, `Structory: Towers`, `Trek`, `Tidal Towns`, `Hopo Better Mineshaft`, `Hopo Better Underwater Ruins`, `Hopo Better Ruined Portals`.
  - **Visuals, Voice, Cross-Play & Social Atmosphere (2 Datapacks + 16 Plugins)**: `Spawn Animations`, `Gardener's Dream` · `Geyser-Spigot` + `Floodgate` + `ViaVersion` (iOS/iPadOS/Android Bedrock cross-play on `19132/UDP`), `Distant Horizons Support 0.14.0` (Protocol v15), `BlueMap`, `SkinsRestorer`, `GSit`, `Emotecraft 2.5.8`, `Simple Voice Chat 2.6.25` + `CDisc Music 2.2.7` + `om-voice-bridge`, `RealisticSeasons 1.1.0`, `MineChess 2.14.1`, `ArmorStandEditor-Reborn`, `ImageFrame`, `om-thought-bubble`, `om-chat-style`, `om-watch` (safe survival `/watch <player>` 1st-person eye-lock + Shift anti-xray 12m 3rd-person orbit + crash-safe origin restore + `/watch allow` privacy toggle).
  - **Culinary, Tavern & Gourmet Journal (2 Datapacks + 4 Plugins)**: `Josh's More Foods 5.3.4` (70+ pixel dishes, 13 herbal teas, cooking station, 52-page illustrated `Cookbook` via `Bread + Book & Quill` + `Nutrition Book`), `Silly Eatables 2.0.0` (16 novelty/prank edibles in the vanilla crafting book: Cotton Candy, Explosive Treat, Sugar-Coated Bedrock, Sugar Glass, etc.) · `BreweryX 3.7.1` (+ 24 curated practical, Chinese/world & party drinks merged idempotently), `EmakiCooking 2.0.0` (+ `EmakiCoreLib 3.2.0`, 14 physical chopping-board/wok/grinder/steamer recipes), `om-gourmet-journal` (`/food` unified guidebook, native Paper 1.21.4 `/brewbook` / `/brecipes` & `/kitchenbook` GUIs + craftable `Book + Paper` physical brewing book + plain-text recipe lookup + cross-addon unique dish tasting milestones granting `+1 ❤` per 10 unique foods, capped at `+5 ❤`), `EvenMoreFish`.
  - **Racing & Vehicles (4 Plugins)**: `TimingSystem 3.6` + `WorldEdit 7.3.19` (F1 time trials, multiplayer races, DRS, push-to-pass, ghosting, pit stops, and `OpenBoatUtils` non-ice road/ramp/boost physics; `WorldEdit` strictly OP-only), `HikariVehicle 1.1.2` (cross-platform Java + mobile Bedrock off-rail minecart karts with zero resource packs), `MTVehicles 2.5.8` (open-world 3D sports cars, F1, motorcycles, jeeps & helicopters with passenger seats; zero explosions/TNT/auto-update).
  - **Combat, RPG, Cozy Life & Infrastructure (3 Datapacks + 22 Plugins)**: `True Ending`, `Horde Nights (Blood Moon)`, `BACAP (900+ Advancements)` · `LevelledMobs`, `AuraSkills`, `ExcellentEnchants`, `Lootin Remastered 14.0.2`, `Click Villagers`, `CarryOnPaper 1.0.2` (animals-only), `Sleeper 1.10.8`, `StackMob 5.10.4` (pure server-side farm livestock stacking for crowded `CHICKEN`/`SHEEP`/`COW`/`PIG` pens only, `threshold=8`, `max-size=24`, native 1.21.4 `TextDisplay`, zero client patches), `AuthMeReloaded`, `Chunky`, `CoreProtect`, `AxGraves`, `EssentialsX`, `EssentialsXProtect`, `VeinMiner`, `TimberReplant`, `TeaWaystones`, `LuckPerms`, `NightCore`, `PacketEvents`.
- **Cloud-agnostic & privacy-safe**: Zero secrets, IPs, domains, or personal saves live in the image or repo. Your server's private identity lives exclusively in `.env` (gitignored) and `./data/`.

---

## Architecture: Single-Track Light Image + Persistent Cache & Volume

```text
Public GHCR Light Image (~230 MB, linux/amd64 + linux/arm64, zero third-party JAR redistribution)
  ├── 6 Pre-Built First-Party Plugins  (/opt/omachine-mc/first-party-plugins/om-*.jar)
  ├── Pinned SHA-256 / SHA-512 Manifest (/opt/omachine-mc/addons.manifest.json)
  ├── Curated Recipe Expansions        (/opt/omachine-mc/config/)
  ├── Cache Fetcher & Auto-Tuner       (/opt/omachine-mc/scripts/{fetch-addons,apply-configs}.py)
  └── omachine-entrypoint.sh           (SHA-512 cache -> managed sync -> auto-tune -> Paper start)

Host Persistent Volume (your private instance — survives every upgrade)
  ├── ./data/.omachine-cache/          (SHA-512 verified Paper + 66 addons; excluded from backups)
  ├── ./data/plugins/                  (managed plugins + any custom private plugins left untouched!)
  ├── ./data/world/                    (world saves, player data, ordered datapacks)
  └── ./backups/                       (rolling RCON-flushed .tar.gz archives via itzg/mc-backup)
```

---

## Quick Start (3 Steps — No Git Clone or Build Required!)

### 1. Download Compose & Configure `.env`

```sh
mkdir -p companion-smp && cd companion-smp
curl -fsSLO https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/docker/companion-smp/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/docker/companion-smp/env.example
cp env.example .env
# Edit .env: set MC_RCON_PASSWORD, MC_OPS, MC_WHITELIST, and MC_MEMORY (4G recommended)
```

### 2. Launch Server (Auto-Hydrates & Auto-Tunes)

```sh
docker compose up -d
docker compose logs -f minecraft
```

On first boot, the container automatically:
1. Downloads and cryptographically verifies Paper 1.21.4 + all 66 pinned Modrinth/GitHub addons into `./data/.omachine-cache/` (set `OMACHINE_MODRINTH_CDN` or `HTTPS_PROXY` in `.env` if hosting on a restricted network — SHA-512 verification is always enforced);
2. Syncs all 24 ordered datapacks before chunk `(0, 0)` generates and all 48 plugins (42 managed + 6 first-party) into `./data/plugins/`;
3. Applies conflict-free plugin configs (`CarryOnPaper` animals-only, `StackMob` livestock-only farm stacking + Paper/Spigot entity & hopper optimization, `/co` pinned to `CoreProtect`, `/t` pinned to `EssentialsX` `/msg`, gentle `RealisticSeasons`, `CDisc` wired to `Simple Voice Chat 48m`, `Simple Voice Chat` 72m smooth attenuation, safe `MTVehicles` / `HikariVehicle` / `WorldEdit` limits, update checkers disabled across all plugins), survival gamerules, and non-OP LuckPerms defaults, then restarts cleanly once.

### 3. Upgrade Anytime (One Command)

```sh
docker compose pull && docker compose up -d
```

Unchanged addons hit `./data/.omachine-cache/` in `<0.2 s` (zero network download), custom server-local plugins in `./data/plugins/` are preserved untouched, and updated first-party plugins + any new delta addons sync automatically.

### Optional: Pre-Generate World Chunks & Distant Horizons LODs

```sh
docker exec omachine-mc-smp rcon-cli "chunky world world"
docker exec omachine-mc-smp rcon-cli "chunky center 0 0"
docker exec omachine-mc-smp rcon-cli "chunky radius 3000"
docker exec omachine-mc-smp rcon-cli "chunky start"
# Once Chunky finishes, pre-build Distant Horizons LODs (188 chunks ≈ 3000 blocks):
# docker exec omachine-mc-smp rcon-cli "dhs pregen start world 0 0 188"
```

---

## Companion Client Pack (`.mrpack`)

Download the matching `OMachine-Companion-SMP-1.21.4-vX.Y.Z.mrpack` from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases) and drag it into **Prism Launcher**, **Modrinth App**, **HMCL**, or **PCL2**. See [`../../client-pack/README.md`](../../client-pack/README.md) for the complete zero-conflict hotkey layout (`V` push-to-talk, `F8` voice input setup, `F7` 3D voice volumes, `G` 3D emotes, `O`/`K` shaders, `M`/`B` maps).

---

## Security & Operations Checklist

| Concern | Built-in Protection |
| --- | --- |
| **Offline-mode impersonation** | Whitelist (`MC_ENABLE_WHITELIST=TRUE`) or AuthMe private lockdown (`MC_AUTHME_PRIVATE=true`) + `AuthMeReloaded` passwords (`maxRegPerIp/maxLoginPerIp/maxJoinPerIp=20`, `bedrockAutoLogin=false`, Floodgate `enable-global-linking=false`). |
| **Mobile Bedrock cross-play** | Open `19132/UDP` (RakNet), `19132/TCP` (built-in NetherNet signaling), and `19133/UDP` (NetherNet WebRTC). Floodgate prefixes Bedrock players with `.` and replaces spaces with `_` (`Cool Gamer` -> `.Cool_Gamer`). On private AuthMe servers, register invited Bedrock players via `./scripts/mc.sh console "authme register .<Xbox_Name> <password>"`; iOS/iPadOS/Android players add `<server-ip>:19132` under **Servers → Add Server** and run `/login <password>`. |
| **RCON exposure** | `25575` is hard-bound to `127.0.0.1` in `docker-compose.yml`. |
| **BlueMap 3D map exposure** | `8100` defaults to `127.0.0.1`. Expose only via SSH tunnel (`ssh -L 8100:127.0.0.1:8100 user@host`), VPN, or an authenticated reverse proxy. |
| **AI companion permissions** | Keep `OMachineBot` out of `MC_OPS`; auto-tuning grants clean `LuckPerms` non-OP permissions while restricting `CarryOnPaper` to animals-only (`blocks.allow-all: false`, `blocks.whitelist: []`). |
| **Grief / Creeper accidents** | `EssentialsXProtect` prevents creeper/enderman/ghast/dragon terrain damage & fire spread; `CoreProtect` logs every block/chest change (`/co rollback t:10m r:25`). |
| **Automated hot backups** | `backups` sidecar flushes via RCON every `12h` and keeps 14 days / 20 archives in `./backups/` (excluding regenerable `.omachine-cache`, BlueMap web tiles, and DHS SQLite LODs). |

## Connecting `@omachine/body-minecraft`

1. Add your AI companion's username (e.g., `OMachineBot`) to `MC_WHITELIST` in `.env` (not `MC_OPS`).
2. When calling `join_server` (or saving `~/.omachine-minecraft/profiles.json` with `0600` permissions), provide `<server-ip>`, port `25565`, `auth: "offline"`, and its `server_password` — `@omachine/body-minecraft` handles AuthMe `/register` and `/login` silently with zero password leaks.
3. Optional flair: give your AI companion a custom skin via `/skin set <skin-name> OMachineBot`, and set `OM_VOICE_API_KEY` in `.env` + `/om-voice set OMachineBot Maia 1.15` for 3D spatial AI speech.

## Companion speech and culinary presentation

The speech bridge uses `audio.max_spoken_chars` as the maximum code points per synthesis request. Natural segments keep the same channel, recipient and stop signal. The speaker queue limits and expiry apply to whole waiting messages. A provider failure, explicit stop or lost listener can still interrupt speech.

The [bundled station recipes](config/emakicooking-expansion) give successful outputs a display name. The gourmet journal binds their optional model numbers to Emaki cooking items by material and title. The [tavern expansion](config/breweryx-expansion-recipes.yml) declares its own model numbers. The installer upgrades matching unmodified station recipes and supplies missing model numbers for matching tavern titles. Existing model settings take precedence. Test extensions with the [companion resource pack](../../client-pack/README.md#culinary-models).
