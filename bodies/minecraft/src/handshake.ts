/**
 * Pure zero-side-effect `BodyHandshake` builder for `@omachine/body-minecraft`.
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
  return "# Minecraft Ops\nCall join_server first, then coordinate survival directives and System-2 tools.";
}

export function buildMinecraftDomainTools(): CapabilitySpec[] {
  return [
    {
      name: "join_server",
      description:
        "Connect the Minecraft avatar from Lobby to a Java Edition server (supports offline LAN, private servers with AuthMe auto /register & /login, saved profiles, and Microsoft Device Code Flow).",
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
        "Inspect connection status, current server, coordinates, health/food, inventory summary, shelter location, and saved profile names.",
      params_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "inspect_surroundings",
      description:
        "Scan nearby blocks (trees, stone, ores, crafting tables, furnaces, chests), entities (players, hostiles, drops), and terrain around the avatar.",
      params_schema: {
        type: "object",
        properties: {
          radius: { type: "integer", minimum: 4, maximum: 48, description: "Scan radius in blocks (default 24)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "chat",
      description: "Send a chat message to players in the current Minecraft server.",
      params_schema: {
        type: "object",
        required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, maxLength: 200, description: "Message text to send." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "goto",
      description: "Navigate to target world coordinates using Mineflayer pathfinding.",
      params_schema: {
        type: "object",
        required: ["x", "z"],
        properties: {
          x: { type: "number", description: "Target X coordinate." },
          y: { type: "number", description: "Optional target Y coordinate (omit for surface XZ navigation)." },
          z: { type: "number", description: "Target Z coordinate." },
          range: { type: "number", minimum: 0, maximum: 10, description: "Acceptable arrival radius in blocks (default 1.5)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "collect_resource",
      description:
        "Locate, mine/chop, and collect a requested count of a specific block/resource (e.g. 'oak_log', 'stone', 'cobblestone', 'coal_ore', 'dirt').",
      params_schema: {
        type: "object",
        required: ["block_name"],
        properties: {
          block_name: { type: "string", minLength: 1, description: "Minecraft block or wood category name (e.g. 'oak_log', 'log', 'stone', 'coal_ore')." },
          count: { type: "integer", minimum: 1, maximum: 64, description: "Target number of blocks to harvest (default 4)." },
          max_distance: { type: "integer", minimum: 6, maximum: 64, description: "Maximum search distance in blocks (default 36)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "craft_item",
      description:
        "Craft an item using 2x2 inventory crafting or a nearby/inventory crafting_table (auto-places crafting_table if needed).",
      params_schema: {
        type: "object",
        required: ["item_name"],
        properties: {
          item_name: { type: "string", minLength: 1, description: "Exact Minecraft item name (e.g. 'oak_planks', 'stick', 'crafting_table', 'wooden_pickaxe', 'stone_pickaxe', 'furnace', 'oak_door')." },
          count: { type: "integer", minimum: 1, maximum: 64, description: "Number of recipe executions or target craft batches (default 1)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "smelt_item",
      description: "Smelt items in a nearby or inventory furnace using available fuel.",
      params_schema: {
        type: "object",
        required: ["input_item"],
        properties: {
          input_item: { type: "string", minLength: 1, description: "Raw item name to smelt (e.g. 'raw_iron', 'cobblestone', 'oak_log')." },
          fuel_item: { type: "string", minLength: 1, description: "Optional fuel item name (defaults to coal/charcoal/planks/logs)." },
          count: { type: "integer", minimum: 1, maximum: 32, description: "Number of items to smelt (default 1)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "equip_item",
      description: "Equip an item from inventory into hand, off-hand, or armor slot.",
      params_schema: {
        type: "object",
        required: ["item_name"],
        properties: {
          item_name: { type: "string", minLength: 1, description: "Item name to equip (e.g. 'stone_pickaxe', 'wooden_sword', 'cooked_beef')." },
          destination: {
            type: "string",
            enum: ["hand", "off-hand", "head", "torso", "legs", "feet"],
            description: "Target equipment slot (default 'hand').",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "manage_chest",
      description: "List, deposit, or withdraw items from the nearest placed chest.",
      params_schema: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["list", "deposit", "withdraw"], description: "Chest operation." },
          item_name: { type: "string", minLength: 1, description: "Item name (required for deposit/withdraw)." },
          count: { type: "integer", minimum: 1, maximum: 64, description: "Item count (default 1)." },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "build_structure",
      description:
        "Construct a real 3D structure (e.g., an enclosed 5x5 starter_house with walls, doorway, windows, roof, and interior crafting table/torches) using inventory materials.",
      params_schema: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: {
            type: "string",
            enum: ["starter_house", "shelter_box", "watchtower", "crafting_station"],
            description: "Blueprint kind to construct.",
          },
          material: {
            type: "string",
            minLength: 1,
            description: "Preferred building block (e.g. 'oak_planks', 'cobblestone', 'dirt'; auto-selects from inventory/logs if omitted).",
          },
          origin_x: { type: "integer", description: "Optional center X coordinate (defaults to flat ground near bot)." },
          origin_y: { type: "integer", description: "Optional ground Y coordinate." },
          origin_z: { type: "integer", description: "Optional center Z coordinate." },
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
    display_name: "Minecraft Survival Avatar",
    kind_label: "game_avatar",
    description:
      "Mineflayer Minecraft Java survival avatar supporting dynamic Lobby -> Server joining (Offline/AuthMe/MSA), TypeSafe Jev discrete tactics, crafting, mining, and 3D shelter construction.",
    supported_action_modes: ["discrete_choice"],
    media_streams: [
      {
        stream_id: "pov_rgb",
        media_kind: "image",
        mime: "image/jpeg",
        width: 960,
        height: 540,
        max_rate_hz: 2,
      },
    ],
    decision_axes: [
      {
        name: "combat_stance",
        instructions: "Choose how aggressively to respond to nearby hostile mobs.",
        choices: {
          defensive: "Prioritize survival, evade creepers/skeletons, and retreat to shelter when hurt",
          balanced: "Fight isolated weak hostiles when healthy; flee overwhelming danger",
          aggressive: "Actively engage nearby hostile mobs with best equipped weapon",
        },
      },
      {
        name: "movement_pace",
        instructions: "Choose movement speed and caution level.",
        choices: {
          cautious: "Avoid risky drops and sprint only when fleeing",
          normal: "Standard survival pathfinding pace",
          urgent: "Sprint whenever hunger allows to escape danger or reach shelter quickly",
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
          "Operational runbook for connecting, gathering, crafting, building houses, and surviving in Minecraft via dual-brain control.",
        content: loadSkillContent(),
      },
    ],
    require_safety_unlock: false,
    watchdog_ms: 20_000,
    hysteresis_hint: {
      switch_margin: 0.15,
      min_commit_ms: 1_500,
    },
    max_rate_hz: 2,
  };
}
