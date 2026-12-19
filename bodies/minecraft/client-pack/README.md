# O-Machine Companion SMP — Official Fabric 1.21.4 Client Pack

The companion Minecraft Java **1.21.4 (Fabric 0.20.1)** client modpack built to pair 1:1 with the public [`ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4`](../docker/companion-smp/README.md) server image and [`@omachine/body-minecraft`](../README.md).

- **Zero binary blobs in Git**: All 81 Modrinth mods, shaders, and resource packs are pinned by SHA-1 / SHA-512 in [`client.manifest.json`](client.manifest.json); our MIT-licensed push-to-talk mod [`mc-voice-input`](https://github.com/EricSanchezok/mc-voice-input) is fetched by SHA-256 during release builds, and both our MIT desktop updater (`om-client-updater.jar`) and first-party in-game Fabric mod (`om-pack-updater`) are compiled from [`plugins/client-updater`](../../../plugins/client-updater) and [`plugins/fabric-pack-updater`](../../../plugins/fabric-pack-updater).
- **Dynamic Daily BGM (`Reactive Music 1.0.3+1.21.4`)**: Replaces repetitive biome-locked vanilla loops and 15-minute silent gaps with 61 curated dynamic fantasy, celtic, home, rain, cave, sunrise/sunset, and boss tracks (`Adventure Redefined`), pre-tuned to comfortable 12.5 s transitions and Master Volume protection (`hasForcedInitialVolume: true`) so Emily's 3D voice stays clear. Adjust volume anytime via *Options -> Music & Sounds -> Music*, or switch community songpacks via *Mods -> Reactive Music*.
- **In-Game One-Click Auto-Updates & Multi-Chunk Turbo Downloader (`om-pack-updater` + `O-Machine Companion Updater`)**: Whenever a newer pack ships, the zero-mixin, zero-keybind `om-pack-updater` mod shows a sleek dark-obsidian update modal on the Minecraft Title Screen (or via `/omupdate`). Clicking **Quit & Auto-Update / 退出并自动更新** verifies/refreshes `om-client-updater.jar`, gracefully exits Minecraft, waits for file locks via `--wait-pid`, and automatically reconciles **any** historical version (`v2.0`–`v2.6+`) straight to latest using **4–6 parallel HTTP/1.1 Range streams** (with `.part.chunks` crash resume), automatic `GitHub Raw → gh-proxy → jsDelivr` failover, optional zero-trust domestic OSS/COS/R2 acceleration, SHA-512 verification, automatic obsolete-mod cleanup, and a hardcoded user-data shield (`options.txt` settings, `servers.dat`, Xaero maps, Distant Horizons cache, Voice API key, and personal mods are never overwritten).
- **Zero red keybind conflicts**: Every keybinding across Vanilla 1.21.4 and all 69 mods (including `OpenBoatUtils` for non-ice F1/ramp physics) is audited at bytecode level and enforced automatically in CI.
- **Racing, 3D vehicles & culinary packs ready**: `MTVehicles_Pack_v0.2.3_1.21.4.zip` (open-world 3D cars/bikes/helicopters via `/mtv menu`) and `joshs-more-foods_5.3.4_resource_pack.zip` (70+ pixel dishes, 13 teas, and 52-page illustrated `Cookbook` textures with zero vanilla overrides) are enabled by default; `TheFormula_v1.8.0.zip` is pre-installed in `resourcepacks/` (toggle ON under *Options -> Resource Packs* anytime for 3D F1 cars via bundled `EMF + ETF`).
- **Zero update-nag popups**: Auto-updaters and update notifications are pre-disabled for Distant Horizons, Iris, Xaero's Minimap/World Map, and Mod Menu.
- **Out-of-the-box AI voice harmony**: Simple Voice Chat skips its first-run wizard, hides the `🔌` disconnected plug icon next to AI companions' nameplates, sets `omachine_ai` and `cdisc` volumes to `100%`, and starts muted on join so holding `V` (`mc-voice-input`) speaks cleanly to Emily without leaking mic audio.
- **Locale & hardware friendly**: Follows your OS/launcher language automatically (no hardcoded locale) and starts Distant Horizons at a balanced `128`-chunk `MEDIUM` preset (press `K` anytime to toggle shaders off on integrated GPUs, or raise DH to `256` / `HIGH` on desktop GPUs).

---

## Quick Start (1-Click Import or 1-Click Cross-Version Upgrade)

### Upgrading an Existing Instance (In-Game One-Click on `v2.7.0+`, or Desktop Updater for `v2.0`–`v2.6`)
- **On `v2.7.0+` (In-Game One-Click)**: Open Minecraft → click **Quit & Auto-Update / 退出并自动更新** on the Title Screen modal (or run `/omupdate` in-game). Minecraft automatically closes, hands off to `om-client-updater.jar` (`--wait-pid --auto-update`), finishes multi-chunk SHA-512 verified updates hands-free, and offers one-click launcher relaunch!
- **Upgrading from `v2.0`–`v2.6`**: Close Minecraft, run **`Update-Companion-SMP.bat`** (Windows) or **`Update-Companion-SMP.command`** (macOS) inside your instance folder (or download `OMachine-Companion-SMP-Updater.zip` from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases)), and click **Update Now / 立即一键更新**. *(Upgrading `v2.6.0 → v2.7.0` skips the already-downloaded 281 MB Reactive Music JAR and only fetches ~30 KB!)*

### Fresh Install (1-Click `.mrpack` Import)
1. Download the latest `OMachine-Companion-SMP-1.21.4-vX.Y.Z.mrpack` (~180 KB) from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases).
2. Import the `.mrpack` into your launcher:
   - **Prism Launcher**: *Add Instance -> Import -> Browse* -> select `.mrpack`.
   - **Modrinth App**: *Create new instance -> Import from file* -> select `.mrpack`.
   - **HMCL / PCL2**: *安装整合包 / 导入整合包* -> select `.mrpack` (allocate `6–8 GB` RAM, Java 21).
3. Launch Minecraft, add your Companion SMP server IP (`25565`), and join!
4. *(Optional voice input)* Press **`F8`** in-game to open **MC Voice Input**, paste an API key (`Qwen3-ASR`, `OpenAI`, `Groq`, `GLM-ASR`, or `SenseVoice`), and hold **`V`** to talk directly to your AI companion.

---

## Zero-Conflict Hotkey Cheat Sheet

| Key | Action | Mod |
| :--- | :--- | :--- |
| **`V`** *(hold)* | Push-to-talk voice directly into chat | `MC Voice Input` (exclusive!) |
| **`F8`** | Open Voice Input settings (paste API key / select ASR model) | `MC Voice Input` |
| **`F7`** | Open Simple Voice Chat menu & volume mixer (Emily / CDisc / players) | `Simple Voice Chat` |
| **`G`** | Open 3D Emote Wheel (10 built-in emotes, synced with server) | `Emotecraft` |
| **`O`** / **`K`** / **`R`** | Select shader pack / toggle shaders / reload shaders | `Iris Shaders` |
| **`C`** *(+ scroll)* | Smooth telescope zoom (auto-sharpens Distant Horizons LODs) | `Zoomify` |
| **`F6`** | Toggle First-Person body & legs | `First-Person Model` |
| **`F9`** | Open Physics Mod settings | `Physics Mod` |
| **`F10`** | Open Presence Footsteps audio settings | `Presence Footsteps` |
| **`M`** / **`]`** | Fullscreen World Map / World Map settings | `Xaero's World Map` |
| **`B`** / **`U`** / **`Z`** / **`Y`** | New waypoint / waypoint list / enlarge minimap / minimap settings | `Xaero's Minimap` |
| **`E`** | Inventory + right-side recipe lookup | `Roughly Enough Items (REI)` |
| **`F3`** | Clean colorized debug overlay | `BetterF3` |
| **`Numpad 0`–`5`** | Block/entity HUD config, toggle, fluid, recipes, uses | `Jade` |
| **`Right Shift`** / **`Home`** | IME unlock / in-game IME toggle | `IMBlocker` / `XPlusContingameIME` |

> **Why are `Simple Voice Chat`'s `M` / `G` / `N` / `H` keys unbound by default?**
> Binding them causes `M` to mute your mic when opening the World Map, `G` to collide with Emotecraft, and accidental `N` presses to silently disable 3D AI voice & music discs. Every voice control remains one click away inside **`F7`**.

---

## Optional Domestic Asset Mirror (Aliyun OSS / Tencent COS / Cloudflare R2)

The updater accelerates large assets (`>= 8 MB`) with 4–6 parallel HTTP/1.1 Range streams out of the box. For full domestic Gigabit speeds (20–80 MB/s in mainland China without proxy, no ICP filing required for direct binary object downloads):

1. Create a public-read pay-as-you-go bucket (e.g. Aliyun OSS Shanghai, ~¥0.25–0.50/GB outbound).
2. Populate repository secrets (`OMACHINE_ASSET_MIRROR_BASE_URL`, `OMACHINE_MIRROR_S3_ENDPOINT`, `OMACHINE_MIRROR_S3_REGION`, `OMACHINE_MIRROR_S3_BUCKET`, `OMACHINE_MIRROR_S3_ACCESS_KEY`, `OMACHINE_MIRROR_S3_SECRET_KEY`, optional `OMACHINE_MIRROR_S3_PREFIX=companion-smp`).
3. Release workflows (or manual [`scripts/sync-asset-mirror.py`](scripts/sync-asset-mirror.py)) mirror heavy files to `<base_url>/<algorithm>/<hash>` and embed `asset_mirrors[]` in `latest-index.json`. The updater still enforces Modrinth's official SHA-512 checksum and transparently falls back to `cdn.modrinth.com` on any error or mismatch.

---

## Building Locally (Developers)

```sh
python3 bodies/minecraft/docker/companion-smp/scripts/verify-companion-smp.py
python3 bodies/minecraft/client-pack/scripts/build-pack.py --output ./dist-client-pack
```

## Culinary models

The [tableware generator](scripts/tableware.py) builds `om-tableware.zip` for both the full pack and incremental upgrades. Enable it above the default resource pack for custom dishes and tinted drinks. Each configured number selects an original model. Unmatched numbers and ordinary stacks use the vanilla item model. Another pack overriding the same item definitions can take precedence. To add a design, bind the recipe result to an unused integer, add its shape and materials to the generator and rebuild the release index. Run the [pack verifier](../docker/companion-smp/scripts/verify-companion-smp.py) to check parity.
