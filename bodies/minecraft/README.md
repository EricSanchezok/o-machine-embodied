# `bodies/minecraft` (`@omachine/body-minecraft`)

Visually grounded, orthogonal three-layer multiplayer Minecraft Java Edition companion Body Adapter for O-Machine (`om-body/0-alpha`), built on `@omachine/body-sdk` and Mineflayer.

## Architecture (Orthogonal 3-Layer Split)

- **System-2 Brain (Multimodal LLM) — 8 Clean Orthogonal Tools + On-Demand Multi-Angle Vision**:
  - `join_server` / `leave_server` / `server_status` (Offline LAN, AuthMe silent `/register`+`/login`, `0600` saved profiles, Microsoft Device Code Flow, full Brigadier `declare_commands` discovery, live `online_players`, and live HUD snapshot)
  - `chat` (natural in-game conversation + `'/'`-prefixed server command execution with captured `server_response`)
  - **`query`** *(read-only lossless discovery)*: unbounded search across all 803+ vanilla + live server/datapack/mod recipes (`recipes`), exact nearby block coordinates & door/crop states (`blocks`), entities & plugin text displays/holograms (`entities`), containers (`containers`), full inventory with 1.21.4 item components (`inventory`: custom names, lore, enchantments, potions, durability), live HUD (`hud`: action bar, boss bars, scoreboard), active plugin/server GUI window slots (`window`), and permitted server commands (`commands`).
  - **`act`** *(precision short atomic execution, zero whitelists)*: exact-parameter `interact` (doors with `open`/`closed`/`toggle`, beds, chests, switches, vehicles, NPCs, animals), `dismount`, `mine`, `place` (exact coordinates or nearby flat ground), `craft`, `smelt`, `chest` (`inspect`/`store`/`take`), `give`, `drop`, `equip`, `use`, `move_to`, and `window` (`inspect`/`click`/`close`). Safely coordinated with System-1 Jev via a brief execution lock while preserving immediate System-0 safety preemption, and backed by Paper 1.21.4 `bot._syncWindow` inventory sync.
  - `pin_waypoint` & `design_blueprint` (instant spatial landmarks & multi-block blueprints)
  - **Built-in Multi-Angle Vision** (`observe(include_media=true, stream_ids=[...])` with background pre-warm & bounded capture budget): `pov_first_person`, `pov_overview`, and `pov_surround` (360° 2×2 labeled mosaic).
- **System-1 Cerebellum (TypeSafe `Jev`, up to 5 Hz Event-Driven) — Crisp Dynamic Orthogonal Options (≤ 40)**:
  - Dynamically refreshed from `minecraft-data` and live surroundings (zero hardcoded item/block/mob/recipe whitelists): `follow:<player>`, `look_with:<player>`, `protect:<player>`, `attack:<mob>`, `flee_danger`, `eat:<food>`, `equip_best_gear`, `gather_drops`, `dismount`, unified `interact:<target>`, unified `place:<item>`, dynamic `mine:<block>`, `farm_crops`, `dig_to_stone`, `hunt:<animal>`, `craft:<item>`, `smelt:<input>`, `give:<player>:<item>`, `store:<item>`, `take:<item>`, `build_next:<name>`, `travel_to:<landmark>`, `explore:<dir>`, `hold_position`.
  - Non-destructive `DoorAwareMovements` (`canDig = false` globally during navigation) fixes upstream `mineflayer-pathfinder` wooden-door bugs so open and hand-openable doors work cleanly without fragile anti-grief blocklists.
- **System-0 Local Spinal Reflexes (4 Hz / 250 ms) — Strictly Life-Saving & Equipment Muscle Memory**:
  - Instant local escape from lava/fire, true drowning rescue, point-blank creeper (`< 5.5 m`) and vulnerable melee (`< 3.5 m`) evasion, and auto-equipping strictly superior picked-up armor/shields. Never opens closed doors autonomously.

### Source Module Layers (Strict Unidirectional L0 → L4)

All source files under `bodies/minecraft/src/` follow a 5-layer unidirectional DAG mechanically enforced by `tests/architecture.test.ts` (zero upward imports, zero circular dependencies):

- **L0 `src/protocol/`** — Wire text/NBT decoding (`text.ts`), Brigadier command discovery & system-message classification (`commands.ts`), Paper 1.21.4 inventory resync (`inventory_sync.ts`), AuthMe/profile/secret redaction (`auth.ts`).
- **L1 `src/perception/`** — Dynamic zero-whitelist game catalog & recipes (`catalog.ts`), spatial/container memory (`memory.ts`), single-source live world sensors shared by System-1 and System-2 (`sensors.ts`), and pure read-only world snapshot assembly (`snapshot.ts`).
- **L2 `src/motor/`** — Door-aware navigation & relays (`navigation.ts`), terrain/block placement & mining (`blocks.ts`), crafting/smelting/containers/gear/GUI (`items.ts`), unified entity & block interaction (`interaction.ts`), combat & threat retreat (`combat.ts`), blueprints (`blueprint.ts`), and atomic action router (`actions.ts`).
- **L3 `src/control/`** — System-0 spinal reflexes (`reflex.ts`), System-1 dynamic ≤40 option projector (`options.ts`), System-1 scheduler & Brain/Cerebellum lock (`tactics.ts`), System-2 read-only `query` (`query.ts`), and System-2 8-tool dispatcher (`tools.ts`).
- **L4 `src/runtime/`** — Chat & system-notice bridge (`chat_bridge.ts`), `om-body/0-alpha` handshake (`handshake.ts`), Three.js 3D viewer (`viewer.ts`), headless Chrome multi-angle vision (`vision.ts`), and top-level `MinecraftBodyAdapter` shell (`adapter.ts`).
- **Root `src/{index,main}.ts`** — Public barrel and `om-body-minecraft` CLI entrypoint (`dist/main.js`).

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

# 3. Build once locally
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

Use `reverse-ws` when running `@omachine/body-minecraft` on a different machine from your `oms` server:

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
