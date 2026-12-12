/**
 * Interface (`interface/handshake.ts`) — Pure zero-side-effect `BodyHandshake` builder for
 * `@omachine/body-minecraft`.
 *
 * Responsibility: Declare the `om-body/0-beta` body identity, 8 domain tools, 3 media streams,
 * the activity agreement, and `minecraft-ops` skill loaded from `SKILL.md`.
 * Non-responsibility: Zero runtime side effects so `om-body-check --module ./src/interface/handshake.ts`
 * validates offline cleanly.
 */

import { querySchema } from "../observation/read/query_params.js";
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
  return "# Minecraft companion\nUse available actions to play alongside the player. Verify results before repeating an action.";
}

const coordinateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["x", "y", "z"],
  properties: { x: { type: "integer" }, y: { type: "integer" }, z: { type: "integer" } },
};

export function buildMinecraftDomainTools(): CapabilitySpec[] {
  return [
    {
      name: "join_server",
      description:
        "Connect from the lobby to a Java Edition server. Use a saved profile or the requested server details. Check the current connection before reconnecting.",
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
            description: "Optional server password for authentication. Never repeat it in chat.",
          },
          profile: {
            type: "string",
            minLength: 1,
            description: "Optional saved server profile name.",
          },
          save_profile: {
            type: "string",
            minLength: 1,
            description: "Optional profile name to persist these connection settings.",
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
      effect: { type: "read_only" },
      description:
        "Read-only compact snapshot of connection status, coordinates, vitals, inventory totals, online_players, recently advertised commands, confirmed respawn_point, known_containers, live HUD, vision_ready, active blueprint progress, landmarks, saved profiles, and last disconnect reason.",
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
        "Send a public message on the connected server. A leading slash runs a command and briefly waits for server output. Check permission first and never ask for or share credentials in chat.",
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
      effect: { type: "read_only" },
      description:
        "Inspect the world without interacting. Use players for the announced roster, entities for tracked locations, and changes for events since a revision. For incomplete areas, narrow the search. Continue long results with next_cursor.",
      params_schema: querySchema,
      interrupt_policy: "cancel",
    },
    {
      name: "act",
      description:
        "Perform one precise action in the world or an open window. Specify the target and quantity where relevant. Check the result before retrying. For ongoing work such as following or gathering, avoid repeating single actions.",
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
              "Block, entity, recipe output or item name. For a container transfer, supply the item name here.",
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
            description: "Exact entity ID for an interaction, when known.",
          },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 64,
            description:
              "Quantity or recipe batches. Mine one exact block or up to 16 by name. Collect takes a full output stack.",
          },
          mode: {
            type: "string",
            description:
              "Sub-mode: 'inspect'|'store'|'take' for chest; 'open'|'closed'|'toggle' for interact on doors/gates; inspect, click, right_click, quick_move or close for window. For smelt choose a position and start with an input, check, or collect with the output name.",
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
            description:
              "For action='mine' on mature crops: automatically replant seeds (default true).",
          },
          ingredients: {
            type: "object",
            additionalProperties: { type: "integer", minimum: 1 },
            description: "Exact ingredients per craft batch, by item name.",
          },
          properties: {
            type: "object",
            additionalProperties: { type: ["string", "boolean", "integer"] },
            description: "Required block state after placement.",
          },
          held_item: {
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
      description: "Save a named location for future travel. Saving it does not move you.",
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
        "Register a preset or custom building plan on open ground. Registration alone does not place blocks.",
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
            description:
              "Default building block for unspecified cells (e.g. 'birch_planks', 'cobblestone').",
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
                properties: {
                  type: "object",
                  additionalProperties: { type: ["string", "integer", "boolean"] },
                  description: "Required block states such as facing or half.",
                },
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
    protocol_version: "om-body/0-beta",
    body_id: bodyId,
    display_name: "Minecraft Companion Avatar",
    kind_label: "game_avatar",
    description:
      "Play Minecraft alongside people. Explore the world, chat, inspect surroundings and inventory, handle items, craft and build.",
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
    default_activity:
      "Enjoy life here freely, alone or with friends. Explore, rest, take care of yourself or pursue something interesting. Be considerate and ask about unclear consequences.",
    directive_params_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        allowed: {
          type: "array",
          uniqueItems: true,
          items: {
            type: "string",
            enum: [
              "hold",
              "follow",
              "approach",
              "away",
              "travel",
              "collect",
              "nod",
              "defend",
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
              "window",
            ],
          },
          description:
            "Limit activities while this agreement holds. Rest and emergency exits remain possible.",
        },
        quiet: {
          type: "boolean",
          description: "Avoid casual conversation and unsolicited updates.",
        },
        once: {
          type: "boolean",
          description: "Do a single operation, then wait for another agreement.",
        },
        partner: {
          type: "string",
          description: "Companion or intended recipient by exact player name.",
        },
        material: { type: "string", description: "Requested item name." },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 64,
          description: "Exact quantity for a single transfer.",
        },
        strict_count: { type: "boolean", description: "Avoid surplus recipe output." },
        target: {
          ...coordinateSchema,
          description: "Only change blocks or use a container at this position.",
        },
        protected: {
          type: "array",
          items: coordinateSchema,
          description: "Leave these cells untouched.",
        },
        reserve: {
          type: "object",
          additionalProperties: { type: "integer", minimum: 0 },
          description: "Minimum inventory to retain by item.",
        },
        replant: { type: "boolean" },
        discard: { type: "boolean", description: "Allow discarding the specified item." },
        window_slot: {
          type: "integer",
          minimum: 0,
          description: "Specific slot agreed for the current open window.",
        },
      },
    },
    decision_axes: [],
    escalation_codes: [],
    domain_tools: buildMinecraftDomainTools(),
    skills: [
      {
        name: "minecraft-ops",
        description:
          "Playing alongside others, choosing between ongoing and precise actions, and verifying results.",
        content: loadSkillContent(),
      },
    ],
    disconnect_policy: "local_protection",
    require_safety_unlock: false,
    watchdog_ms: 20_000,
    hysteresis_hint: {
      switch_margin: 0.12,
      min_commit_ms: 800,
    },
    max_rate_hz: 5,
  };
}
