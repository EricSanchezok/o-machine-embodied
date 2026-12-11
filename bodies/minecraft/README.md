# `bodies/minecraft` (`@omachine/body-minecraft`)

Visually grounded, Jev-native multiplayer Minecraft Java Edition companion Body Adapter for O-Machine (`om-body/0-alpha`), built on `@omachine/body-sdk` and Mineflayer.

## Architecture (Clean 3-Layer Split)

- **System-2 Brain (Multimodal Frontier LLM) — 6 Instant Non-Blocking Tools + On-Demand Multi-Angle Vision**:
  - `join_server` / `leave_server` / `server_status` (Offline LAN, AuthMe silent `/register`+`/login`, `0600` saved profiles, Microsoft Device Code Flow, protocol-native `declare_commands` discovery of permitted `available_commands`, and live `online_players` roster)
  - `chat` (natural in-game conversation, shared scenery appreciation, architectural critique, proactive warnings, plus `'/'`-prefixed server command execution with captured `server_response`)
  - `pin_waypoint` (instant named coordinate pin for spoken remote locations)
  - `design_blueprint` (instant preset or custom voxel blueprint registration on clear open ground, with cozy interior torch finishing)
  - **Built-in Zero-Idle-CPU Vision** (`observe(include_media=true, stream_ids=[...])`, zero new tools):
    - `pov_first_person` *(default when `stream_ids` omitted)*: true avatar eye-level first-person POV with live Minecraft dawn/day/sunset/night/storm sky atmosphere.
    - `pov_overview`: elevated diagonal third-person drone view (auto-shortened indoors, rendering the companion's own avatar).
    - `pov_surround`: single-image **360° 2×2 labeled mosaic (`FRONT` / `RIGHT` / `BACK` / `LEFT`)** captured via instant virtual camera angles without moving the in-game body.
  - All physical gameplay is steered by **pure natural-language `set_directive(intent)`**.
- **System-1 Cerebellum (TypeSafe `Jev`, up to 5 Hz Event-Driven) — Dynamic Legal Option Space**:
  - Rich semantic perception: vitals/gear/bow/light/biome/scenery/time, live `players[]` with `looking_at` gaze + `is_sneaking` + `under_attack_by`, `threats[]`, `drops[]`, `nearby_structures`, `mature_crops_nearby`, 8-compass `headings`, live `craftable_now`/`smeltable_now`, `active_blueprint`, `landmarks`, chest ledger, and `recent_outcomes`.
  - Per-tick legal options: `follow:<player>`, `look_with:<player>`, `protect:<player>`, `give:<player>:<item>`, `farm_crops` (harvest + replant), `place_station:<bed|furnace|crafting_table|chest>`, `fetch_from_chest:<item>`, `store_surplus_chest`, `travel_to:<landmark>` (chunk-safe long-range relays), `attack:<mob>` (ranged bow or sword+shield), `flee_danger`, `eat:<food>`, `sleep:bed`, `set_spawn:bed`, `place_torch`, `equip_best_gear`, `gather_drops`, `mine:<block>`, `dig_to_stone` (lava/gravel-safe stepped shaft), `hunt:<animal>`, `craft:<item>`, `smelt:<input>`, `build_next:<blueprint>`, `explore:<dir>`, `hold_position`.
- **System-0 Local Spinal Reflexes (4 Hz / 250 ms) + Bidirectional Chat & Server Feedback Bridge**:
  - Instant local escape from lava, drowning, point-blank creepers (`< 5.5 m`), point-blank melee hostiles when unarmed/low-HP (`< 3.5 m`), pit/hole self-unstuck recovery, and auto-equipping superior picked-up armor/shields.
  - Incoming player chat/whispers coalesce over `1.2 s` and wake the Brain with a compact live world snapshot (`halt_cerebellum: false`); server system notices (auth blocks, action requests, respawn confirmation) and unexpected disconnects/kicks surface cleanly without self-echo loops.

## Quick Start (Managed `stdio` — Recommended, Just Like MCP)

Because `@omachine/body-minecraft` is a pure network client, `oms-ext-embodied` can launch and supervise it automatically over `stdio` — **no separate terminal process and no Bearer token needed**:

> Need a full-featured, cloud-agnostic personal survival server (pre-baked thin Docker image with 46 pinned Paper 1.21.4 datapacks & plugins, automated RCON hot backups, and one-command ops)? See [`docker/companion-smp/README.md`](docker/companion-smp/README.md).

```sh
# 1. (Optional) Start local PaperMC 1.21.4 + AuthMeReloaded survival server
docker compose -f bodies/minecraft/docker/docker-compose.yml up -d

# 2. Register TypeSafe AI SystemOne (`jev-latest`) as System-1 Cerebellum
export TYPESAFE_API_KEY="<your-typesafe-api-key>"
om embodied cerebellum add typesafe_jev \
  --protocol djev-evaluate \
  --url https://api.typesafe.ai/v1/systemone \
  --model jev-latest \
  --api-key-env TYPESAFE_API_KEY \
  --timeout-ms 5000 \
  --default-for-mode discrete-choice
om embodied cerebellum test typesafe_jev

# 3. Build once locally (or use `npx -y @omachine/body-minecraft` once published to npm)
cd bodies/minecraft && npm install && npm run build

# 4. Register as an auto-managed `stdio` Body (`--command` infers `--transport stdio`)
om embodied body add minecraft \
  --name "Minecraft Companion" \
  --cerebellum typesafe_jev \
  --max-rate-hz 5 \
  --command node -- "$(pwd)/dist/main.js" --transport stdio --body-id minecraft --viewer-port 3007 --camera first_person
```

Verify online with `om embodied body list` (`Online: ✓ online`, `Tool Group: ext_embodied_b_minecraft`), then chat naturally via `om ask` to join any Minecraft server.

### Remote / Cloud-to-Edge Mode (`reverse-ws`)

Use `reverse-ws` only when running `@omachine/body-minecraft` on a **different machine** from your cloud `oms` server (for example, to host the local 3D WebGL viewer on your laptop while `oms` runs in the cloud):

```sh
om embodied body add minecraft --cerebellum typesafe_jev --max-rate-hz 5
export OM_BODY_TOKEN="$(om embodied body token-create minecraft --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.bearer_token)')"

cd bodies/minecraft && npm install && npm run build
node dist/main.js \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id minecraft \
  --token-env OM_BODY_TOKEN \
  --viewer-port 3007 \
  --camera first_person
```

Live browser camera URLs while connected:
- First-person POV: `http://127.0.0.1:3007/?camera=first_person`
- Cinema follow cam: `http://127.0.0.1:3007/?camera=third_person`
- 60 FPS aerial orbit: `http://127.0.0.1:3007/?camera=orbit_overview`
- Elevated overview: `http://127.0.0.1:3007/?camera=overview`

Pass `--no-vision` on minimal headless hosts without Chrome/Chromium, or `--chrome-bin /path/to/chrome` (`OMACHINE_MC_CHROME_BIN`) to specify a browser binary.

## Verify Offline

```sh
cd bodies/minecraft
npm run typecheck
npm test
npm run check
npm run build
```
