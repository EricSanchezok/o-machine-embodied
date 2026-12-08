# External Body Adapters (`bodies/`)

Each directory under `bodies/` is a self-contained external **O-Machine Body Adapter** speaking [`om-body/0-alpha`](../protocol/om-body-0-alpha.md) with its own independent package manifest (`pyproject.toml` / `package.json`).

## Available Bodies

| Directory | Domain | Action Mode | Transport | Notes |
| --- | --- | --- | --- | --- |
| [`template-python/`](template-python/) | Starter template | `discrete_choice` | `reverse-ws` / `stdio` | Zero-sim blank 5-file skeleton — copy this to build a new Body |
| [`libero-kitchen/`](libero-kitchen/) | 3D Household Kitchen / Study Robot (`MuJoCo` + `LIBERO`) | `action_chunk` (7-DoF) | `reverse-ws` / `stdio` | Flagship dual-camera `OMBF` + HUD MP4 video recorder |

## Canonical 5-File Python Body Skeleton

Every Python Body follows the exact same layout so contributors can switch between game, simulator, and hardware adapters effortlessly:

- `SKILL.md` — Operational handbook synced automatically to O-Machine (`UpcallKind::Skill`).
- `src/<pkg>/main.py` — Unified CLI entrypoint (`--transport reverse-ws|stdio`, `--ws-url`, `--token-env`).
- `src/<pkg>/adapter.py` — `BodyAdapter` subclass translating `om-body/0-alpha` envelopes + `build_handshake()` (checked by `om-body-check`).
- `src/<pkg>/world.py` — System-0 local physics/game/hardware loop and safety watchdog.
- `src/<pkg>/tools.py` — Low-frequency System-2 domain tools (`params_schema` MUST declare `"additionalProperties": false`).
