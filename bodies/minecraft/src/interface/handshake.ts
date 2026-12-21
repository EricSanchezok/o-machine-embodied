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

const placementGrant = {
  type: "object",
  additionalProperties: false,
  required: ["materials", "max_placements"],
  properties: {
    materials: {
      type: "array",
      minItems: 1,
      maxItems: 32,
      uniqueItems: true,
      items: { type: "string", minLength: 1 },
    },
    max_placements: { type: "integer", minimum: 1, maximum: 256 },
    reference: { type: "string", minLength: 1 },
  },
};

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
          if: { required: ["transfer"] },
          then: { required: ["target", "material", "count"] },
        },
        {
          if: { required: ["activity"], properties: { activity: { const: "travel" } } },
          then: { required: ["destination"] },
        },
        {
          if: { required: ["activity"], properties: { activity: { const: "follow" } } },
          then: { required: ["partner"] },
        },
        {
          if: { required: ["protection"], properties: { protection: { const: "assist" } } },
          then: { required: ["partner"] },
        },
        {
          if: { required: ["radius"] },
          then: { required: ["activity"], properties: { activity: { const: "guard" } } },
        },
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
        activity: {
          type: "string",
          enum: ["travel", "follow", "guard"],
          description:
            "Set activity='follow' with partner to travel together, 'guard' with partner to cover from a post and return, or 'travel' with destination for one trip.",
        },
        allow_attacks: {
          type: "boolean",
          description:
            "Set false to avoid attacking even in self-defense. Following, shielding, aid and evasion stay available within the task. This restriction also applies to direct attacks until the task ends or changes.",
        },
        protection: {
          type: "string",
          enum: ["assist", "self"],
          description:
            "Follow and guard assist the named partner by default. Self limits intervention to personal safety. Explicit allowed limits still apply.",
        },
        radius: {
          type: "number",
          minimum: 0.5,
          maximum: 64,
          description: "Guard radius in blocks around the original post. Defaults to 2.",
        },
        temporary_passage: {
          ...placementGrant,
          description:
            "Permit temporary steps and bridges for this task using these blocks only. Cumulative even after cleanup. Reuse the reference in server_status to resume or explicitly increase a previous ceiling.",
        },
        mining_supplies: {
          ...placementGrant,
          description:
            "Allow these supplies for lighting and sealing fluid hazards while mining. Separate from bridges, cutting and free placement.",
        },
        excavation: {
          type: "object",
          additionalProperties: false,
          required: ["center", "radius", "materials", "max_removals"],
          description:
            "Permit access cuts in the listed blocks within this sphere, subject to a cumulative removal limit. Required to tunnel to buried resources. Separate from support placement.",
          properties: {
            center: coordinateSchema,
            radius: { type: "number", minimum: 1, maximum: 64 },
            materials: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: { type: "string", minLength: 1 },
            },
            max_removals: { type: "integer", minimum: 1, maximum: 512 },
            reference: { type: "string", minLength: 1 },
          },
        },
        allowed: {
          type: "array",
          uniqueItems: true,
          items: {
            type: "string",
            enum: [...DIRECTIVE_ALLOWED_VERBS],
          },
          description:
            "Optional strict action list. ['follow'] excludes both attacks and aid. To avoid combat while still protecting someone use allow_attacks=false and omit this list. Self-preservation remains.",
        },
        quiet: {
          type: "boolean",
          description: "Avoid casual conversation and unsolicited updates.",
        },
        once: {
          type: "boolean",
          description:
            "Stop after a confirmed primary action. Supporting actions do not count. Explicit completion conditions take precedence.",
        },
        partner: {
          type: "string",
          minLength: 1,
          description:
            "Exact companion or recipient. A name alone grants no protection role. For ordinary teamwork set activity='follow' or 'guard' and keep the partner when changing activities.",
        },
        transfer: {
          type: "string",
          enum: ["store", "take"],
          description:
            "Move count of material to (store) or from (take) the container at target. Progress counts verified transfers. For general restock use until.inventory.",
        },
        material: {
          type: "string",
          minLength: 1,
          description: "Item identity only. A name alone does not authorize a transfer.",
        },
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
            "Set the known endpoint, including when following a partner. For one trip, travel handles routing and reports arrival. Set until.distance for a stopping radius.",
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
            "Execute this saved blueprint revision (build or demolish). Covers its own scaffolds and site travel. Can use available workstations and restock shortages unless restricted.",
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
