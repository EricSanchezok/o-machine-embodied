/**
 * Layer 4 (`runtime/handshake.ts`) — Pure zero-side-effect `BodyHandshake` builder for
 * `@omachine/body-minecraft`.
 *
 * Exported standalone so `om-body-check --module ./src/runtime/handshake.ts` validates offline
 * with zero internal dependencies.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyHandshake, CapabilitySpec } from "@omachine/body-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadSkillContent(): string {
  const candidates = [
    path.resolve(__dirname, "../../SKILL.md"),
    path.resolve(__dirname, "../../../SKILL.md"),
    path.resolve(process.cwd(), "SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  return "# Minecraft Companion\nCall join_server, use query/act for exact discovery & precision steps, reply via chat(), and steer continuous real-time gameplay with set_directive.";
}

export function buildMinecraftDomainTools(): CapabilitySpec[] {
  return [
    {
      name: "join_server",
      description:
        "Connect the Minecraft avatar from Lobby to a Java Edition server (Offline LAN, AuthMe silent /register & /login, saved 0600 profiles, or Microsoft Device Code Flow). Mutating connection lifecycle call.",
      params_schema: {
        type: "object",
        properties: {
          host: { type: "string", minLength: 1, description: "Server hostname or IP address." },
          port: {
            type: "integer",
            minimum: 1,
            maximum: 65535,
            description: "Server port (default 25565).",
          },
          username: {
            type: "string",
            minLength: 1,
            description: "Bot username for offline/AuthMe servers.",
          },
          auth: {
            type: "string",
            enum: ["offline", "microsoft"],
            description: "Authentication mode (default offline).",
          },
          version: {
            type: "string",
            description: "Optional explicit Minecraft protocol version (e.g. '1.21.4').",
          },
          server_password: {
            type: "string",
            description:
              "Optional AuthMe password executed silently via /register or /login (strictly redacted from logs/telemetry).",
          },
          profile: {
            type: "string",
            minLength: 1,
            description: "Optional saved server profile name from local 0600 profiles file.",
          },
          save_profile: {
            type: "string",
            minLength: 1,
            description:
              "Optional profile name to persist these connection settings locally (0600).",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "leave_server",
      description: "Disconnect cleanly from the current Minecraft server and return to Lobby mode.",
      params_schema: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Optional disconnect reason." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "server_status",
      description:
        "Read-only compact snapshot of connection status, coordinates, vitals, inventory totals, online_players, permitted available_commands, confirmed respawn_point, known_containers, live HUD, vision_ready, active blueprint progress, landmarks, saved profiles, and last disconnect reason.",
      params_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "chat",
      description:
        "Send a chat message or execute a '/'-prefixed server command on the connected Minecraft server. Plain chat is instant and non-blocking; '/'-prefixed commands briefly capture and return immediate server output. Use query(kind='commands') or server_status() to check permitted commands first.",
      params_schema: {
        type: "object",
        required: ["message"],
        properties: {
          message: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Chat text to send, or a '/'-prefixed Minecraft server command.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "query",
      description:
        "Read-only lossless discovery channel into the live Minecraft world and full recipe/command catalog (zero whitelists). Use whenever you need to search any of Minecraft's 803+ vanilla or server-pushed recipes, find exact nearby block coordinates and states (doors open/closed, holes to repair, crops, ores), inspect nearby entities/labels/holograms, list containers, inspect full inventory with 1.21.4 custom names/lore/enchantments/durability, read live HUD (action_bar, boss_bars, scoreboard), inspect an open plugin/server GUI window, or search permitted server commands.",
      params_schema: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: {
            type: "string",
            enum: [
              "recipes",
              "blocks",
              "entities",
              "containers",
              "inventory",
              "commands",
              "hud",
              "window",
            ],
            description: "What world/catalog surface to inspect.",
          },
          query: {
            type: "string",
            description:
              "Optional case-insensitive substring filter (e.g. 'door', 'terracotta', 'tpa', 'iron').",
          },
          radius: {
            type: "integer",
            minimum: 1,
            maximum: 32,
            description: "Search radius in blocks for blocks/entities/containers (default 16, max 32).",
          },
          craftable_only: {
            type: "boolean",
            description:
              "For kind='recipes': return only recipes craftable right now with current inventory and nearby/carried crafting_table.",
          },
          interactable_only: {
            type: "boolean",
            description:
              "For kind='blocks': return only interactable blocks (doors, containers, beds, levers, buttons, stations, etc.).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description:
              "Maximum entries to return (default 40, max 150); response always includes total_matched and truncated.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "act",
      description:
        "Execute a single short, exact-parameter atomic physical action with zero whitelists (typically 0.3–10 s, cancellable, auto-syncs live inventory, and safely coordinated with System-1 Cerebellum without fighting; local life-saving reflexes still preempt immediately). Use for high-cardinality exact tasks where you know the exact item, count, recipe, container, coordinate, door state, or plugin GUI slot (e.g. giving exact items/counts, inspecting/storing/withdrawing chest items, crafting/smelting any recipe, placing exact blocks to repair structures, opening/closing a specific door, interacting with entities/blocks, clicking plugin GUI slots). Do NOT loop act() for continuous following, combat, long travel, or long gathering — delegate those to set_directive() so System-1 Jev runs continuously.",
      params_schema: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: [
              "interact",
              "dismount",
              "mine",
              "place",
              "craft",
              "smelt",
              "chest",
              "give",
              "drop",
              "equip",
              "use",
              "move_to",
              "window",
            ],
            description: "Atomic physical action to execute.",
          },
          target: {
            type: "string",
            description:
              "Exact block, entity, item, or recipe output name (e.g. 'acacia_door', 'chest', 'cobblestone', 'acacia_log', 'ladder', 'water_bucket').",
          },
          player: {
            type: "string",
            description: "Teammate username (for action='give' or action='move_to').",
          },
          pos: {
            type: "object",
            required: ["x", "y", "z"],
            description:
              "Optional exact block coordinate for place, mine, interact, chest, use, or move_to.",
            properties: {
              x: { type: "number", description: "World X coordinate." },
              y: { type: "number", description: "World Y coordinate." },
              z: { type: "number", description: "World Z coordinate." },
            },
            additionalProperties: false,
          },
          entity_id: {
            type: "integer",
            description:
              "Optional exact entity ID from query(kind='entities') for action='interact'.",
          },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 64,
            description:
              "Quantity or batch count (for give, drop, chest, craft, smelt, mine; default 1).",
          },
          mode: {
            type: "string",
            description:
              "Sub-mode: 'inspect'|'store'|'take' for chest; 'open'|'closed'|'toggle' for interact on doors/gates; 'inspect'|'click'|'close' for window.",
          },
          slot: {
            type: ["string", "integer"],
            description:
              "Equipment destination ('hand'|'off-hand'|'head'|'torso'|'legs'|'feet') for equip, or integer slot index for window click.",
          },
          fuel: {
            type: "string",
            description: "Optional explicit fuel item name for action='smelt'.",
          },
          replant: {
            type: "boolean",
            description: "For action='mine' on mature crops: automatically replant seeds (default true).",
          },
          item: {
            type: "string",
            description:
              "Optional item to hold in hand before action='interact' (e.g. 'wheat' to breed cows, 'bucket' to milk).",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "pin_waypoint",
      description:
        "Instantly save a named coordinate landmark so System-1 Jev can travel there continuously via travel_to:<name> while monitoring threats.",
      params_schema: {
        type: "object",
        required: ["name", "x", "z"],
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 48,
            description: "Short landmark name (e.g. 'base', 'cave_entrance', 'eric_home').",
          },
          x: { type: "number", description: "Target X coordinate." },
          y: { type: "number", description: "Optional target Y coordinate." },
          z: { type: "number", description: "Target Z coordinate." },
          note: {
            type: "string",
            maxLength: 120,
            description: "Optional short description of this landmark.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "design_blueprint",
      description:
        "Instantly register a multi-block building blueprint (preset or custom voxel blocks) on open ground so System-1 Jev constructs it incrementally via build_next:<name> without freezing combat/survival reflexes.",
      params_schema: {
        type: "object",
        required: ["kind"],
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 48,
            description: "Short blueprint name (defaults to kind).",
          },
          kind: {
            type: "string",
            enum: [
              "starter_house",
              "watchtower",
              "shelter_box",
              "bridge",
              "fence_enclosure",
              "crafting_station",
              "custom",
            ],
            description: "Architectural preset or 'custom' voxel design.",
          },
          material: {
            type: "string",
            minLength: 1,
            description: "Optional preferred building block (e.g. 'birch_planks', 'cobblestone').",
          },
          origin_x: {
            type: "integer",
            description: "Optional ground center X (auto-picks clear open ground if omitted).",
          },
          origin_y: { type: "integer", description: "Optional ground Y." },
          origin_z: { type: "integer", description: "Optional ground center Z." },
          length: {
            type: "integer",
            minimum: 3,
            maximum: 16,
            description: "Optional span length for 'bridge' preset.",
          },
          voxels: {
            type: "array",
            maxItems: 400,
            description: "Relative voxel list when kind='custom'.",
            items: {
              type: "object",
              required: ["dx", "dy", "dz"],
              properties: {
                dx: { type: "integer", description: "Relative X offset from origin." },
                dy: { type: "integer", description: "Relative Y offset from origin." },
                dz: { type: "integer", description: "Relative Z offset from origin." },
                block: {
                  type: "string",
                  minLength: 1,
                  description: "Optional explicit Minecraft block name.",
                },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
  ];
}

export function buildHandshake(bodyId = "minecraft"): BodyHandshake {
  return {
    protocol_version: "om-body/0-alpha",
    body_id: bodyId,
    display_name: "Minecraft Companion Avatar",
    kind_label: "game_avatar",
    description:
      "Orthogonal three-layer multiplayer Minecraft Java companion: strict life-saving System-0 reflexes, low-entropy dynamic System-1 Jev real-time tactics, lossless System-2 world/recipe discovery (query) and precision atomic execution (act), plugin/mod item & HUD awareness, door-aware non-destructive navigation, and built-in multi-angle vision.",
    supported_action_modes: ["discrete_choice"],
    media_streams: [
      {
        stream_id: "pov_first_person",
        media_kind: "image",
        mime: "image/jpeg",
        width: 960,
        height: 540,
        max_rate_hz: 2,
      },
      {
        stream_id: "pov_overview",
        media_kind: "image",
        mime: "image/jpeg",
        width: 960,
        height: 540,
        max_rate_hz: 2,
      },
      {
        stream_id: "pov_surround",
        media_kind: "image",
        mime: "image/jpeg",
        width: 960,
        height: 540,
        max_rate_hz: 1,
      },
    ],
    decision_axes: [
      {
        name: "combat_stance",
        instructions: "Choose how to handle nearby hostile mobs.",
        choices: {
          defensive: "Prioritize safety, evade creepers/skeletons, and shield/retreat when hurt",
          balanced: "Defend teammates and fight manageable hostiles; flee overwhelming danger",
          aggressive: "Actively engage nearby hostiles with best weapon and armor",
        },
      },
      {
        name: "movement_pace",
        instructions: "Choose movement speed and caution level.",
        choices: {
          cautious: "Avoid risky drops and move carefully around structures and cliffs",
          normal: "Standard survival pathfinding pace",
          urgent: "Sprint to keep up with teammates, escape danger, or rescue players",
        },
      },
      {
        name: "social_focus",
        instructions: "Balance staying close to human teammates vs executing independent tasks.",
        choices: {
          stay_close: "Prioritize following, protecting, and handing items to nearby teammates",
          balanced: "Work on the active goal while staying aware of teammate threats and chat",
          task_focused: "Focus on gathering, crafting, mining, or building the active blueprint",
        },
      },
    ],
    escalation_codes: [
      "subtask_succeeded",
      "low_health_danger",
      "inventory_full",
      "missing_material",
      "player_request",
      "stuck",
    ],
    domain_tools: buildMinecraftDomainTools(),
    skills: [
      {
        name: "minecraft-ops",
        description:
          "Operational runbook for playing naturally as an orthogonal three-layer multiplayer Minecraft companion.",
        content: loadSkillContent(),
      },
    ],
    require_safety_unlock: false,
    watchdog_ms: 20_000,
    hysteresis_hint: {
      switch_margin: 0.12,
      min_commit_ms: 800,
    },
    max_rate_hz: 5,
  };
}
