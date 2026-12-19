/**
 * Interface (`interface/handshake.ts`) — Pure zero-side-effect `BodyHandshake` builder for
 * `@omachine/body-minecraft`.
 *
 * Responsibility: Declare the `om-body/0-beta` body identity, domain tools, 3 media streams,
 * the activity agreement, and multi-file skills loaded from `skills/`.
 * Non-responsibility: Zero runtime side effects so `om-body-check --module ./src/interface/handshake.ts`
 * validates offline cleanly.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyHandshake, BodySkillFileSpec } from "@omachine/body-sdk";
import { DIRECTIVE_ALLOWED_VERBS } from "../shared/actions.js";
import { MINECRAFT_CEREBELLUM_GUIDANCE } from "./cerebellum_guidance.js";
import { buildMinecraftDomainTools, coordinateSchema } from "./handshake_tools.js";

export { buildMinecraftDomainTools } from "./handshake_tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IGNORED_SKILL_ENTRIES = new Set([".git", ".DS_Store", "Thumbs.db", "__pycache__"]);

function loadSkillFiles(skillName: string, fallbackEntry: string): BodySkillFileSpec[] {
  const candidates = [
    path.resolve(__dirname, "../skills", skillName),
    path.resolve(__dirname, "../../skills", skillName),
    path.resolve(__dirname, "../../../skills", skillName),
    path.resolve(process.cwd(), "skills", skillName),
  ];
  const root = candidates.find((dir) => existsSync(dir) && statSync(dir).isDirectory());
  if (!root) {
    return [{ path: "SKILL.md", content: fallbackEntry }];
  }

  const collected: BodySkillFileSpec[] = [];
  const walk = (absDir: string, relPrefix: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_SKILL_ENTRIES.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        const mode = statSync(absPath).mode;
        const executable =
          (mode & 0o111) !== 0 || relPath.endsWith(".py") || relPath.endsWith(".sh");
        collected.push({
          path: relPath,
          content: readFileSync(absPath, "utf8"),
          ...(executable ? { executable: true } : {}),
        });
      }
    }
  };
  walk(root, "");
  collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return collected.length > 0 ? collected : [{ path: "SKILL.md", content: fallbackEntry }];
}

export function buildHandshake(bodyId = "minecraft", vision = true, auxiliary = true): BodyHandshake {
  return {
    protocol_version: "om-body/0-beta",
    body_id: bodyId,
    display_name: "Minecraft Companion Avatar",
    kind_label: "game_avatar",
    description:
      "Play Minecraft alongside people. Explore the world, chat, inspect surroundings and inventory, handle items, craft and build.",
    domain_interface: "minecraft@1.0",
    requires: [{ interface: "workspace@1.0", operations: ["exec"] }],
    supported_action_modes: ["discrete_choice"],
    supports_projection_context: true,
    media_streams: !vision ? [] : ([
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
    ] satisfies BodyHandshake["media_streams"]).slice(0, auxiliary ? 3 : 1),
    default_activity:
      "Enjoy life here freely, alone or with friends. Explore, rest, take care of yourself or pursue something interesting. Be considerate and ask about unclear consequences.",
    cerebellum_guidance: MINECRAFT_CEREBELLUM_GUIDANCE,
    directive_params_schema: {
      type: "object",
      allOf: [
        {
          if: { required: ["until"], properties: { until: { required: ["distance"] } } },
          then: { required: ["destination"] },
        },
        {
          if: { required: ["until"], properties: { until: { required: ["built"] } } },
          then: { required: ["build_revision"] },
        },
      ],
      additionalProperties: false,
      properties: {
        allowed: {
          type: "array",
          uniqueItems: true,
          items: {
            type: "string",
            enum: [...DIRECTIVE_ALLOWED_VERBS],
          },
          description:
            "Optional allowlist to restrict actions (e.g. ['hold'] to stand still, or ['follow','approach','away','nod'] for a pure walk). Free placement needs allowed containing place and a named material. Omit allowed for blueprints, gathering or exploration. Survival actions always remain active.",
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
        destination: {
          ...coordinateSchema,
          description:
            "Travel destination { x, y, z }. Pair with until: { distance } so arrival reports automatically.",
        },
        until: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          description:
            "Pause and notify automatically once all requested conditions hold (e.g. { distance: 8 } with destination, { inventory: { oak_log: 8 } }, or { built: true } with build_revision).",
          properties: {
            inventory: {
              type: "object",
              minProperties: 1,
              propertyNames: { minLength: 1 },
              additionalProperties: { type: "integer", minimum: 1 },
              description: "Minimum carried counts by exact item name.",
            },
            distance: {
              type: "number",
              minimum: 0.5,
              maximum: 128,
              description: "Maximum 3D distance in blocks from destination. Supply destination.",
            },
            built: {
              const: true,
              description: "All cells of the assigned build_revision are observed and match.",
            },
          },
        },
        build_revision: {
          type: "integer",
          minimum: 1,
          description:
            "Execute this saved blueprint revision (build or demolish). Temporary scaffolding, multi-sector travel, nearby chest restock, and on-site crafting work automatically when allowed is omitted.",
        },
        allow_chest_restock: {
          type: "boolean",
          description:
            "Allow taking missing blueprint materials from nearby known chests during construction (default true).",
        },
        allow_container_demolition: {
          type: "boolean",
          description:
            "Allow breaking non-empty or uninspected chests/furnaces during demolition (default false; inspect and empty containers first).",
        },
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
        replant: {
          type: "boolean",
          description: "Automatically replant harvested mature crops when seeds are available.",
        },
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
    domain_tools: buildMinecraftDomainTools(vision),
    non_actuating_tools: [
      "chat",
      "pin_waypoint",
      "update_project",
      "design_blueprint",
      "server_status",
      "join_server",
      "leave_server",
      "materials",
      "inspect_blueprint",
    ],
    tool_blob_inputs: [
      {
        tool_name: "design_blueprint",
        arg_name: "blueprint_blob",
        max_bytes: 2 * 1024 * 1024,
        allowed_mimes: ["application/json"],
      },
    ],
    skills: [
      {
        name: "minecraft-ops",
        description:
          "Play Minecraft fluently with layered handbooks covering live goals, combat/escort, mining/warehouse logistics, scripted 3D architecture, farming/villagers, and CLI/watcher scripts.",
        files: loadSkillFiles(
          "minecraft-ops",
          "# Minecraft companion\nUse available actions to play alongside the player. Verify results before repeating an action.\n",
        ),
        requires: [
          { interface: "minecraft@1.0", operations: ["query", "act", "server_status"] },
          { interface: "workspace@1.0", operations: ["exec"] },
        ],
      },
      {
        name: "minecraft-reference",
        description:
          "Look up visual architectural references when a player requests inspiration or a specific style.",
        files: loadSkillFiles(
          "minecraft-reference",
          "# Visual architectural references\nInspect public reference examples and adapt proportions into terrain-fitting blueprints.\n",
        ),
        requires: [
          { interface: "minecraft@1.0", operations: ["design_blueprint"] },
          { interface: "browser@1.0", operations: ["open", "snapshot"] },
        ],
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
