/**
 * Pure zero-side-effect `BodyHandshake` builder for `@omachine/body-minecraft` v0.2.
 * Exported standalone so `om-body-check --module ./src/handshake.ts` validates offline.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyHandshake, CapabilitySpec } from "@omachine/body-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadSkillContent(): string {
  const candidates = [
    path.resolve(__dirname, "../SKILL.md"),
    path.resolve(__dirname, "../../SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  return "# Minecraft Companion\nCall join_server, reply in chat(), and steer gameplay with natural-language set_directive.";
}

export function buildMinecraftDomainTools(): CapabilitySpec[] {
  return [
    {
      name: "join_server",
      description:
        "Connect the Minecraft avatar from Lobby to a Java Edition server (Offline LAN, AuthMe auto /register & /login, saved 0600 profiles, or Microsoft Device Code Flow).",
      params_schema: {
        type: "object",
        properties: {
          host: { type: "string", minLength: 1, description: "Server hostname or IP address." },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "Server port (default 25565)." },
          username: { type: "string", minLength: 1, description: "Bot username for offline/AuthMe servers." },
          auth: { type: "string", enum: ["offline", "microsoft"], description: "Authentication mode (default offline)." },
          version: { type: "string", description: "Optional explicit Minecraft protocol version (e.g. '1.21.4')." },
          server_password: {
            type: "string",
            description: "Optional AuthMe password executed silently via /register or /login (strictly redacted from logs/telemetry).",
          },
          profile: { type: "string", minLength: 1, description: "Optional saved server profile name from local 0600 profiles file." },
          save_profile: { type: "string", minLength: 1, description: "Optional profile name to persist these connection settings locally (0600)." },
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
        "Inspect connection status, coordinates, vitals, inventory, online_players, currently permitted available_commands, confirmed respawn_point, vision_ready, active blueprint progress, landmarks, saved profiles, and last disconnect reason.",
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
        "Send a chat message or execute a '/'-prefixed server command on the connected Minecraft server. Plain chat is instant and non-blocking; '/'-prefixed commands briefly capture and return immediate server output. Check available_commands from join_server or server_status before running commands.",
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
      name: "pin_waypoint",
      description:
        "Instantly pin a named coordinate landmark (e.g. spoken by a player) so System-1 Jev can travel there safely via travel_to:<name> while monitoring threats.",
      params_schema: {
        type: "object",
        required: ["name", "x", "z"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 48, description: "Short landmark name (e.g. 'base', 'cave_entrance', 'eric_home')." },
          x: { type: "number", description: "Target X coordinate." },
          y: { type: "number", description: "Optional target Y coordinate." },
          z: { type: "number", description: "Target Z coordinate." },
          note: { type: "string", maxLength: 120, description: "Optional short description of this landmark." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "design_blueprint",
      description:
        "Instantly register a building blueprint (preset or custom voxel blocks) on open ground so System-1 Jev constructs it incrementally via build_next:<name> without freezing combat/survival reflexes.",
      params_schema: {
        type: "object",
        required: ["kind"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 48, description: "Short blueprint name (defaults to kind)." },
          kind: {
            type: "string",
            enum: ["starter_house", "watchtower", "shelter_box", "bridge", "fence_enclosure", "crafting_station", "custom"],
            description: "Architectural preset or 'custom' voxel design.",
          },
          material: { type: "string", minLength: 1, description: "Optional preferred building block (e.g. 'birch_planks', 'cobblestone')." },
          origin_x: { type: "integer", description: "Optional ground center X (auto-picks clear open ground if omitted)." },
          origin_y: { type: "integer", description: "Optional ground Y." },
          origin_z: { type: "integer", description: "Optional ground center Z." },
          length: { type: "integer", minimum: 3, maximum: 16, description: "Optional span length for 'bridge' preset." },
          voxels: {
            type: "array",
            maxItems: 400,
            description: "Relative voxel list when kind='custom'.",
            items: {
              type: "object",
              required: ["dx", "dy", "dz"],
              properties: {
                dx: { type: "integer" },
                dy: { type: "integer" },
                dz: { type: "integer" },
                block: { type: "string", minLength: 1 },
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
      "Jev-native multiplayer Minecraft Java companion with rich 8-dimension world perception, biome & teammate gaze awareness, built-in multi-angle vision (first-person, overview, 360-degree surround), bidirectional player chat, smooth co-op survival/farming/combat/blueprints, and 4 Hz local reflexes.",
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
          "Operational runbook for playing naturally as a dual-brain multiplayer Minecraft companion via pure natural-language directives.",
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
