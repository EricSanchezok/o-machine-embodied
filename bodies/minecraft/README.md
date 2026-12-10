# `bodies/minecraft` (`@omachine/body-minecraft`)

Jev-native multiplayer Minecraft Java Edition companion Body Adapter for O-Machine (`om-body/0-alpha`), built on `@omachine/body-sdk` and Mineflayer.

## Architecture (Clean 3-Layer Split)

- **System-2 Brain (DeepSeek / Frontier LLM) — 6 Instant Non-Blocking Tools**:
  - `join_server` / `leave_server` / `server_status` (Offline LAN, AuthMe silent `/register`+`/login`, `0600` saved profiles, Microsoft Device Code Flow)
  - `chat` (natural in-game conversation with players)
  - `pin_waypoint` (instant named coordinate pin for spoken remote locations)
  - `design_blueprint` (instant preset or custom voxel blueprint registration on clear open ground)
  - All physical gameplay is steered by **pure natural-language `set_directive(intent)`** — zero blocking world tools that pause the Cerebellum!
- **System-1 Cerebellum (TypeSafe `Jev`, up to 5 Hz Event-Driven) — Dynamic Legal Option Space**:
  - Rich 8-dimension semantic perception (vitals/gear/durability/light/biome/time, live `players[]` with `under_attack_by`, `threats[]`, `drops[]`, `nearby_structures`, 8-compass `headings`, live `craftable_now`/`smeltable_now`, `active_blueprint`, `landmarks`, `recent_outcomes`).
  - Per-tick curated legal options: `follow:<player>` (zero-stutter `GoalFollow`), `protect:<player>`, `give:<player>:<item>`, `travel_to:<landmark>`, `attack:<mob>`, `flee_danger`, `eat:<food>`, `sleep:bed`, `place_torch`, `equip_best_gear`, `gather_drops`, `mine:<block>`, `hunt:<animal>`, `craft:<item>`, `smelt:<input>`, `build_next:<blueprint>` (interruptible 4-block bursts), `store_surplus_chest`, `explore:<dir>`, `hold_position`.
- **System-0 Local Spinal Reflexes (4 Hz / 250 ms) + Bidirectional Chat Bridge**:
  - Instant local escape from lava, drowning, and point-blank creepers (`< 5.5 m`), plus auto-equipping superior armor/shields picked up from players.
  - Incoming player chat/whispers coalesce over `1.2 s` and wake the Brain via non-halting `player_request_*` alerts (`halt_cerebellum: false`) so Jev keeps moving and defending while the Brain replies.

## Quick Start with Docker PaperMC 1.21.4 + AuthMe

```sh
# 1. Start local PaperMC 1.21.4 + AuthMeReloaded survival server
docker compose -f bodies/minecraft/docker/docker-compose.yml up -d

# 2. Register TypeSafe AI SystemOne (`jev-latest`) as System-1 Cerebellum
export TYPESAFE_API_KEY="<your-typesafe-api-key>"
om embodied cerebellum add typesafe_jev \
  --protocol djev-evaluate \
  --url https://api.typesafe.ai/v1/systemone \
  --model jev-latest \
  --api-key-env TYPESAFE_API_KEY \
  --timeout-ms 5000

# 3. Register and connect the Minecraft Companion Body (up to 5 Hz event-driven)
om embodied body add minecraft --cerebellum typesafe_jev --max-rate-hz 5
export OM_BODY_TOKEN="$(om embodied body token-create minecraft --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.bearer_token)')"

cd bodies/minecraft && npm install && npm run build
node dist/main.js \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id minecraft \
  --token-env OM_BODY_TOKEN \
  --viewer-port 3007
```

## Verify Offline

```sh
cd bodies/minecraft
npm run typecheck
npm test
npm run check
npm run build
```
