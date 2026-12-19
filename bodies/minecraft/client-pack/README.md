# O-Machine Companion SMP — Official Fabric 1.21.4 Client Pack

The companion Minecraft Java **1.21.4 (Fabric 0.20.1)** client modpack built to pair 1:1 with the public [`ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4`](../docker/companion-smp/README.md) server image and [`@omachine/body-minecraft`](../README.md).

- **Zero binary blobs in Git**: All 82 Modrinth mods, shaders, and resource packs are pinned by SHA-1 / SHA-512 in [`client.manifest.json`](client.manifest.json); our MIT-licensed push-to-talk mod [`mc-voice-input`](https://github.com/EricSanchezok/mc-voice-input) is fetched by SHA-256 during release builds, and our MIT desktop updater (`om-client-updater.jar`) is compiled from [`plugins/client-updater`](../../../plugins/client-updater).
- **Dynamic Daily BGM (`Reactive Music 1.0.3+1.21.4`)**: Replaces repetitive biome-locked vanilla loops and 15-minute silent gaps with 61 curated dynamic fantasy, celtic, home, rain, cave, sunrise/sunset, and boss tracks (`Adventure Redefined`), pre-tuned to comfortable 12.5 s transitions and Master Volume protection (`hasForcedInitialVolume: true`) so Emily's 3D voice stays clear. Adjust volume anytime via *Options -> Music & Sounds -> Music*, or switch community songpacks via *Mods -> Reactive Music*.
- **One-Click Cross-Version Updates (`O-Machine Companion Updater` + `Modpack Update Checker`)**: In-game Title Screen notifications alert you with styled Lavender Markdown release notes when a newer pack drops; closing Minecraft and double-clicking `Update-Companion-SMP.bat` (Windows) or `Update-Companion-SMP.command` (macOS) upgrades **any** historical version (`v2.0`–`v2.5+`) straight to latest with 4-thread Range-resumable downloads, SHA-512 verification, automatic duplicate-mod cleanup, GitHub mirror switching, and a hardcoded user-data shield (`options.txt` settings, `servers.dat`, Xaero maps, Distant Horizons cache, Voice API key, and personal mods are never overwritten).
- **Zero red keybind conflicts**: Every keybinding across Vanilla 1.21.4 and all 69 mods (including `OpenBoatUtils` for non-ice F1/ramp physics) is audited at bytecode level and enforced automatically in CI.
- **Racing, 3D vehicles & culinary packs ready**: `MTVehicles_Pack_v0.2.3_1.21.4.zip` (open-world 3D cars/bikes/helicopters via `/mtv menu`) and `joshs-more-foods_5.3.4_resource_pack.zip` (70+ pixel dishes, 13 teas, and 52-page illustrated `Cookbook` textures with zero vanilla overrides) are enabled by default; `TheFormula_v1.8.0.zip` is pre-installed in `resourcepacks/` (toggle ON under *Options -> Resource Packs* anytime for 3D F1 cars via bundled `EMF + ETF`).
- **Zero update-nag popups**: Auto-updaters and update notifications are pre-disabled for Distant Horizons, Iris, Xaero's Minimap/World Map, and Mod Menu.
- **Out-of-the-box AI voice harmony**: Simple Voice Chat skips its first-run wizard, hides the `🔌` disconnected plug icon next to AI companions' nameplates, sets `omachine_ai` and `cdisc` volumes to `100%`, and starts muted on join so holding `V` (`mc-voice-input`) speaks cleanly to Emily without leaking mic audio.
- **Locale & hardware friendly**: Follows your OS/launcher language automatically (no hardcoded locale) and starts Distant Horizons at a balanced `128`-chunk `MEDIUM` preset (press `K` anytime to toggle shaders off on integrated GPUs, or raise DH to `256` / `HIGH` on desktop GPUs).

---

## Quick Start (1-Click Import or 1-Click Cross-Version Upgrade)

### Upgrading an Existing Instance (from ANY Older Version `v2.0`–`v2.5+`)
1. Close Minecraft if it is currently running.
2. If you already have `v2.6.0+`, simply double-click **`Update-Companion-SMP.bat`** (Windows) or **`Update-Companion-SMP.command`** (macOS) inside your instance folder.
   *(Upgrading from `v2.0`–`v2.5`? Download the tiny ~70 KB `OMachine-Companion-SMP-Updater.zip` from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases), extract it anywhere, and double-click `Update-Companion-SMP` — it automatically finds your Prism / Modrinth App / HMCL / PCL2 instance!)*
3. Click **Update Now / 立即一键更新** (optional **Mirror / 网络源** toggle in the top-right for mainland China GitHub acceleration). All personal settings, maps, DH cache, Voice API key, and custom mods are preserved automatically.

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

## Building Locally (Developers)

```sh
python3 bodies/minecraft/docker/companion-smp/scripts/verify-companion-smp.py
python3 bodies/minecraft/client-pack/scripts/build-pack.py --output ./dist-client-pack
```
