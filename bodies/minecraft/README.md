# `bodies/minecraft` (`@omachine/body-minecraft`)

Flagship Minecraft Java Edition survival Body Adapter for O-Machine (`om-body/0-alpha`), built on `@omachine/body-sdk` and Mineflayer.

## Features

- **Lobby -> Server Dynamic Connection (`join_server` / `leave_server`)**: Starts cleanly in Lobby state (`connected: false`, `options: []`) so O-Machine skips Cerebellum ticks until the Brain calls `join_server`.
- **4 Authentication Flows with Strict Secret Redaction**:
  1. Offline / LAN worlds (`auth: "offline"`)
  2. Private cloud/LAN servers with **AuthMeReloaded** (`server_password` executes silent `/register` & `/login`, scrubbed from all logs, telemetry, chat, and tool results)
  3. Saved local `0600` server profiles (`~/.omachine-minecraft/profiles.json`)
  4. Official **Microsoft Account Device Code Flow** (`auth: "microsoft"`, `onMsaCode` relays the one-time code to Foreground)
- **Dual-Brain Control (Brain LLM + TypeSafe `Jev` System-1)**:
  - **System 1 (`discrete_choice`)**: Real-time tactical actions (`chop_nearest_tree`, `mine_nearest_stone`, `gather_drops`, `eat_food`, `flee_danger`, `engage_hostile`, `retreat_to_shelter`, `explore_nearby`, `hold_position`) + `combat_stance` & `movement_pace` axes.
  - **System 2 (`domain_tools`)**: 12 strict `"additionalProperties": false` tools (`join_server`, `leave_server`, `server_status`, `inspect_surroundings`, `chat`, `goto`, `collect_resource`, `craft_item`, `smelt_item`, `equip_item`, `manage_chest`, `build_structure` including 5×5×4 enclosed survival `starter_house`).
- **Live 3D WebGL Viewer (`--viewer-port`)**: Optional `prismarine-viewer` third-person/first-person 3D viewer for watching or recording gameplay without installing the Minecraft desktop client.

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
om embodied cerebellum test typesafe_jev

# 3. Register and connect the Minecraft Body
om embodied body add minecraft --cerebellum typesafe_jev --max-rate-hz 2
export OM_BODY_TOKEN="$(om embodied body token-create minecraft --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.bearer_token)')"

cd bodies/minecraft && npm install && npm run build
node dist/main.js \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id minecraft \
  --token-env OM_BODY_TOKEN \
  --viewer-port 3007

# 4. Command via O-Machine Foreground
om ask "Join the Minecraft server at 127.0.0.1:25565 as OMachineBot with password <pwd>, chop wood, craft wooden and stone tools, mine cobblestone, and build a starter house before nightfall."
```

## Verify Offline

```sh
cd bodies/minecraft
npm run typecheck
npm test
npm run check
npm run build
```
