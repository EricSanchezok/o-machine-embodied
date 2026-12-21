/**
 * Interface (`interface/handshake_tools.ts`) — Declarative `CapabilitySpec[]` tool catalog for
 * `@omachine/body-minecraft`, shared by `interface/handshake.ts`.
 */

import type { CapabilitySpec } from "@omachine/body-sdk";
import { withVision } from "../observation/read/vision_query.js";
import { querySchema } from "../observation/read/query_params.js";
import { ATOMIC_ACTION_NAMES } from "../shared/actions.js";

export const coordinateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["x", "y", "z"],
  properties: {
    x: { type: "integer", description: "Integer world X coordinate." },
    y: { type: "integer", description: "Integer world Y coordinate." },
    z: { type: "integer", description: "Integer world Z coordinate." },
  },
};

const vector = {
  type: "array",
  items: { type: "integer" },
  minItems: 3,
  maxItems: 3,
  description: "Relative integer 3D vector [dx, dy, dz].",
};
const phaseField = {
  type: "integer",
  minimum: 0,
  maximum: 16,
  description:
    "Optional build phase order (0..16, default 0). Phase k finishes before phase k+1 starts — use phase 0 for solid containment, phase 1 for water, and phase 2 for lava.",
};
const signTextField = {
  type: "array",
  minItems: 1,
  maxItems: 4,
  items: { type: "string", maxLength: 45 },
  description: "Optional 1 to 4 lines of text to write onto a sign block (*_sign or *_wall_sign).",
};
const blockFields = {
  block: { type: "string", description: "Minecraft block ID (including 'water' or 'lava' for phased fluid contraptions)." },
  properties: {
    type: "object",
    additionalProperties: { type: ["string", "boolean", "integer"] },
    description: "Optional exact blockstate properties (e.g. facing, half, type).",
  },
  phase: phaseField,
  sign_text: signTextField,
};
export function buildMinecraftDomainTools(vision = true): CapabilitySpec[] {
  return [
    {
      name: "join_server",
      surface: "cli_only",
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
      surface: "cli_only",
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
      surface: "cli_only",
      effect: { type: "read_only" },
      description:
        "Inspect activity_progress, pending changes, terrain repairs and allowances, location, vitals, threats, recent_player_damage, recent_combat, recent_defense, recent_spacing, gear, inventory, players, transport, blueprint, landmarks and connection state.",
      params_schema: {
        type: "object",
        properties: {
          terrain_offset: {
            type: "integer",
            minimum: 0,
            description:
              "Read another page of changed or unverified cells using project.terrain.next_offset.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "command",
      surface: "cli_only",
      description:
        "Send one authorized server command with a leading slash. Check advertised commands and permissions. Never include credentials.",
      params_schema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            minLength: 2,
            maxLength: 200,
            description: "Single authorized server slash command starting with '/' (never credentials).",
          },
          wait_ms: {
            type: "integer",
            minimum: 150,
            maximum: 5000,
            description:
              "Optional reply capture window in milliseconds (150..5000, default 650). Increase to 2000..4000 for async server commands that fetch or process data.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "update_project",
      surface: "cli_only",
      description:
        "Save the current agreement, constraints, locations, evidence and next open question for this world. Review a pending effect only after checking what actually changed. Does not cause action.",
      params_schema: {
        type: "object",
        properties: {
          note: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description:
              "Concise notes for this world: current agreement, boundaries, key coordinates, verified evidence, and open questions.",
          },
          ...(vision ? {
            keep_view: { type: "string", description: "Save just this recent view_id privately for later recall here. Keep its reference in your own notes. Omit note and reviewed." },
            forget_view: { type: "string", description: "Remove this view_id from the local album. Omit note and reviewed. Existing conversations keep their copies." },
          } : {}),
          reviewed: {
            type: "string",
            description:
              "Use the exact pending attempt_id from server_status after checking the outcome. A resource key can recur across attempts.",
          },
        },
        ...(vision ? {
          oneOf: [
            { required: ["note"], not: { anyOf: [{ required: ["keep_view"] }, { required: ["forget_view"] }] } },
            { required: ["keep_view"], maxProperties: 1 },
            { required: ["forget_view"], maxProperties: 1 },
          ],
        } : { required: ["note"] }),
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "chat",
      description:
        "Send one plain-text message on the connected server. Omit whisper_to for public chat, or set whisper_to to an online player's username to reply privately. Never reveal private whisper contents in public chat.",
      params_schema: {
        type: "object",
        required: ["message"],
        properties: {
          message: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Single-line plain text message (never starts with '/').",
          },
          whisper_to: {
            type: "string",
            minLength: 1,
            maxLength: 32,
            description:
              "Optional exact online player username to receive this message as a private whisper.",
          },
          confirm_public: {
            type: "boolean",
            description:
              "Set true only when intentionally addressing public chat immediately after an unread private whisper without revealing private content.",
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
        (vision ? "Use kind=vision to see from your own eyes, focus on detail or compare pictures without moving. " : "") +
        "Read-only world inspection (all coordinates use { x, y, z }). Spatial kinds (resources, blocks, containers, entities, players, villagers) include 8-way compass bearing and vertical delta dy. Use kind='terrain' (format='summary' for ASCII heightmap + flat pads, or format='grid' for numeric 2D heights/surface_blocks JSON — automatically exported as a JSON attachment above 256 KiB), 'volume' for a lossless 3D voxel + blockstate + light + biome + sign/container snapshot (auto-exported as a JSON attachment above 128 KiB), 'slice' for 2D ASCII sections, 'resources' for loaded veins/trees/fluids/prey, 'villagers' for trades, or inventory/recipes/commands/server/hud/changes. Recent open_book events in changes include visible pages and missing or truncated flags. Follow pagination with next_cursor.",
      params_schema: vision ? withVision : querySchema,
      interrupt_policy: "cancel",
    },
    {
      name: "act",
      description:
        "Take one physical action. Covers resource, farming and economy tasks (mine, hunt, farm, trade, station, place, craft, smelt, chest, use, interact), orthogonal combat/survival (shoot, melee, shield, reposition, retreat, extinguish, consume, equip_gear, recover_corpse, aid_heal), and mobility/items (move_to, look, give, drop, equip, window, mount, dismount, pearl, glide, portal). Pass items={ item: qty } on craft/chest to batch multiple items in one call. For ongoing travel, gathering, or building, use set_directive instead of repeating act. Check partial or unknown effects in server_status before retrying. See minecraft-ops for sub-modes.",
      params_schema: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: [...ATOMIC_ACTION_NAMES],
            description:
              "Atomic physical action to execute. Includes resource, farming, economy & workstation actions ('mine', 'hunt', 'farm', 'trade', 'station', 'place', 'craft', 'smelt', 'chest', 'use', 'interact'), orthogonal combat/survival actions ('shoot' for ranged-only bow/crossbow fire without melee chase, 'melee' for close combat, 'shield' to step into a firing line with an offhand shield (player and shooter entity_id required, interception uncertain), 'reposition' for a short move toward cover or better footing, 'retreat' for full disengagement out of danger, plus 'extinguish', 'consume', 'equip_gear', 'recover_corpse', 'aid_heal'), and 3D mobility/vehicle/dimension actions ('mount', 'dismount', 'pearl', 'glide', 'portal').",
          },
          target: {
            type: "string",
            description:
              "Block, entity, recipe output, or item name (also matches custom item display names for equip/use). For equip, pass 'empty' to clear the chosen hand or take off the chosen armor into free storage. Use a named slot. For container transfers or 'consume', supply the item name here. On aid_heal, optionally limit aid to a named food or splash_potion.",
          },
          player: {
            type: "string",
            description: "Player to help, follow or approach. Required for give, aid_heal and shield. One give can walk into throwing position and toss the item from inventory. No need to equip it first. Reposition seeks footing near this player.",
          },
          pos: {
            type: "object",
            required: ["x", "y", "z"],
            description:
              "Optional exact block coordinate for place, mine, interact, chest, use, recover_corpse, or move_to. Placing at your feet jumps onto the block if there is headroom. For move_to, returns ok=true only when reaching the target cell or within 1.5m arrival tolerance (reports blocked_reason and within_pickup_reach otherwise).",
            properties: {
              x: { type: "number", description: "World X coordinate." },
              y: { type: "number", description: "World Y coordinate." },
              z: { type: "number", description: "World Z coordinate." },
            },
            additionalProperties: false,
          },
          entity_id: {
            type: "integer",
            description: "For shield, identify the shooter. Otherwise the selected entity for interact, mount, hunt, shoot, melee or recover_corpse.",
          },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 2304,
            description:
              "Item quantity (1..2304, supporting multi-stack chest transfers), craft batch count, trade execution count, or multi-block mine/farm/tunnel step limit. For give: omit to give all carried copies of stackable items (or 1 for single unstackable gear), or pass count for an exact amount. Smelt collect takes a full output stack.",
          },
          mode: {
            type: "string",
            description:
              "Action sub-mode. Eating and drinking occupy the hand in place. For consume or food use, 'evade' allows one evasive step. For mine: 'harvest'|'vein'|'tree'|'farm_cell'|'recover_drops'|'tunnel_to'|'tunnel_surface'|'clear' (tunneling permits cutting natural terrain toward a goal. Check support and impact first). For farm: 'harvest'|'plant'|'till'|'till_dry'|'bonemeal'|'compost'|'beehive'|'campfire'|'breed'|'tame'|'tend'|'lure'|'pet_sit'|'pet_stand'|'fish'. For trade: 'inspect'|'buy'|'sell'|'roll_profession'. For station: 'enchanting_table[:inspect|enchant|reroll]'|'anvil[:preview|combine|repair|rename]'|'grindstone[:disenchant|repair_merge]'|'smithing_table'|'brewing_stand[:brew|step|collect|status]'|'stonecutter'|'beacon'|'book'. For chest: 'inspect'|'store'|'take'|'restock'|'audit'. For smelt: 'start'|'check'|'collect'|'batch_smelt'|'collect_all'. For craft: omit or 'compress'. For use: 'scoop'. For interact: 'open'|'closed'|'toggle'|'raycast_right'|'raycast_left' (stationary click. Use pos for a block cell or entity_id alone for an entity. A block click never attacks a mob). For window: inspect|click|right_click|quick_move|close.",
          },
          source_slot: {
            type: "integer",
            minimum: 9,
            maximum: 45,
            description:
              "For equip, choose this exact inventory slot and use slot for the destination. Read query(kind='inventory') to distinguish copies. If supplied, target must match. A name alone keeps matching gear in place.",
          },
          slot: {
            type: ["string", "integer"],
            description:
              "Equip in hand, off-hand, head, torso, legs or feet. Use both to clear both hands. An integer 9..45 selects a carried item for the main hand. For aid_heal, 9..44 limits the choice to that carried slot. For interact/use/consume/give/drop: optional integer inventory slot (9..45) targeting an exact custom/duplicate item stack (e.g. a specific filled_map or music disc). For chest store or take, slot selects the item variant from a carried slot (9..44) or container slot, respectively. For window, use the container slot index.",
          },
          fuel: {
            type: "string",
            description: "Optional explicit fuel item name for action='smelt'.",
          },
          replant: {
            type: "boolean",
            description:
              "For mature crops, request replanting when a seed is available. Defaults to false.",
          },
          reclaim_boat: {
            type: "boolean",
            description:
              "For action='dismount': break and collect the boat/raft back into inventory immediately after stepping ashore.",
          },
          sneak: {
            type: "boolean",
            description:
              "For action='interact': hold sneak/shift while interacting (e.g. shift-right-clicking graves or plugin blocks); always released automatically afterward.",
          },
          recursive: {
            type: "boolean",
            description:
              "For craft, make missing intermediates (default true without ingredients). Craft uses inventory or an existing table. To install a station, choose its location and use place separately.",
          },
          expected_block: {
            type: "string",
            description:
              "Optional expected placed block ID when it differs from the inventory item name (e.g. item 'torch' placed as 'wall_torch').",
          },
          ingredients: {
            type: "object",
            additionalProperties: { type: "integer", minimum: 1 },
            description: "Exact ingredients per craft batch, by item name.",
          },
          items: {
            type: "object",
            additionalProperties: { type: "integer", minimum: 1 },
            description:
              "Multi-item batch map (`{ item_name: quantity }`). For chest(mode='store'|'take'), attempts the batch in one window. Check actual totals and capacity; for chest(mode='restock'), withdraws across warehouse chests; for craft, recursively crafts all listed additional output item quantities in ONE topological batch.",
          },
          sign_text: {
            type: "array",
            maxItems: 4,
            items: { type: "string", maxLength: 45 },
            description: "Optional 1 to 4 lines of text to write onto a placed or edited sign (place or interact).",
          },
          pages: {
            type: "array",
            maxItems: 100,
            items: { type: "string", maxLength: 1024 },
            description: "Page strings for action='station' with mode='book' (writable_book / signed written_book).",
          },
          properties: {
            type: "object",
            additionalProperties: { type: ["string", "boolean", "integer"] },
            description:
              "Block states for place. For mine at an exact pos, reviewed_impact accepts a current server_status.pending_impacts id only when the task authorizes the listed changes. Use target and right_item for anvil repair. Options for trade/station/farm (e.g. enchant, right_item, new_name, tier, template, addition, input, container, wait, secondary_effect, title, profession, trade_index, max_price, max_attempts, lock_trade). Only auto_campfire=true permits installing a campfire under a hive.",
          },
          held_item: {
            type: "string",
            description:
              "For interact, hold an item by name or display name. Use 'empty' or 'empty_both' to clear one or both hands without dropping items. For melee, name a weapon or opt into wear on the reported melee_tool by item name. If unavailable the strike stops. Omit for a conventional weapon or unarmed attack.",
          },
          yaw: {
            type: "number",
            description: "Absolute yaw in radians for look. Zero faces north. Subtract to turn right, add to turn left.",
          },
          pitch: {
            type: "number",
            description: "Absolute pitch in radians for look. Zero is level (default), positive looks up, negative down.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "pin_waypoint",
      surface: "cli_only",
      description: "Save a named world coordinate { x, y, z } for future travel. Saving it does not move you.",
      params_schema: {
        type: "object",
        required: ["name", "pos"],
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 48,
            description: "Short landmark name (e.g. 'base', 'cave_entrance', 'windmill').",
          },
          pos: {
            type: "object",
            required: ["x", "y", "z"],
            properties: {
              x: { type: "number", description: "World X coordinate." },
              y: { type: "number", description: "World Y coordinate." },
              z: { type: "number", description: "World Z coordinate." },
            },
            additionalProperties: false,
            description: "World coordinates { x, y, z } to bookmark.",
          },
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
      surface: "cli_only",
      description:
        "Compile and validate or save a 3D build/demolition blueprint at an exact world origin { x, y, z }. Returns a 4-panel exterior 3D isometric + elevation + top-plan PNG, an interior cutaway + multi-floor 2D floorplan PNG (automatically attached for build blueprints with height >= 4), ASCII plan/elevation, structural and physics checks, remaining costs, stock and recipe estimates. Unknown cells are excluded from costs. Set dry_run=true to validate and render previews with zero state mutation before saving. Supports high-level architectural primitives (foundation, walls, pitched_roof, cone, dome, arch, opening, staircase, box, shell, cylinder, ellipse, line + mirror/repeat), 2D ASCII floorplans (layers), construction phases (phase 0..16), native fluid voxels ('water'/'lava'), sign text (sign_text), individual voxel overrides, or a workspace-generated JSON file via blueprint_blob. Saving makes no world changes.",
      params_schema: {
        type: "object",
        required: ["name", "origin"],
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 48,
            description: "Short descriptive blueprint name (1..48 chars).",
          },
          origin: {
            ...coordinateSchema,
            description: "Exact integer world origin { x, y, z } corresponding to blueprint (0, 0, 0).",
          },
          mode: {
            type: "string",
            enum: ["build", "demolish"],
            description:
              "'build' (default, bottom-up construction) or 'demolish' (top-down safe teardown with container protection).",
          },
          site_radius: { type: "integer", minimum: 1, maximum: 24, description: "Show the surveyed surface within this radius of the origin in exterior views. Use the same frame for alternative designs." },
          expected_review_hash: {
            type: "string", description: "Copy review_hash from a dry run to reject changes to the plan, revision or site before saving.",
          },
          export_compiled: {
            type: "boolean", description: "Attach the complete resolved JSON plan for scripts, including relative cells, states, phases and clearance.",
          },
          dry_run: {
            type: "boolean",
            description:
              "Compile, lint, evaluate against the live world, and render preview PNGs without saving or mutating the active blueprint or project state (default false).",
          },
          preview: {
            type: "boolean",
            description:
              "Render and attach exterior (and eligible interior) 960x640 PNG review sheets alongside the lint report (default true).",
          },
          preview_interior: {
            type: "boolean",
            description:
              "Render and attach a 960x640 interior 3D cutaway + multi-floor 2D floorplan PNG (defaults to true for build designs with height >= 4 when preview is enabled).",
          },
          cutaway_y: {
            type: "integer",
            description:
              "Optional relative Y ceiling (dy) for the 3D interior cutaway; voxels above this Y are sliced away.",
          },
          floor_ys: {
            type: "array",
            minItems: 1,
            maxItems: 4,
            items: { type: "integer" },
            description:
              "Optional explicit relative standing-foot Y levels (1..4 integers) for the 2D interior floorplan tiles.",
          },
          edit_revision: {
            type: "integer",
            minimum: 1,
            description: "Apply a partial edit on top of this saved revision. Omit to replace the whole design.",
          },
          material: { type: "string", description: "Default block for individual voxels." },
          shapes: {
            type: "array",
            maxItems: 8192,
            description: "High-level architectural and geometric shape primitives compiled in order.",
            items: {
              type: "object",
              required: ["shape", "from", "to"],
              properties: {
                shape: {
                  type: "string",
                  enum: [
                    "box",
                    "shell",
                    "walls",
                    "line",
                    "cylinder",
                    "ellipse",
                    "cone",
                    "dome",
                    "foundation",
                    "pitched_roof",
                    "arch",
                    "opening",
                    "staircase",
                  ],
                  description:
                    "Architectural primitive: foundation (terrain-adaptive footing), walls (4 perimeter walls + corner_block), pitched_roof (gable/hip/shed/pyramid with auto-oriented stairs), cone/dome (spires/cupolas), arch (bridges/portals), opening (carve + frame + door/glass), staircase (straight/spiral with headroom), or geometric box/shell/cylinder/ellipse/line.",
                },
                from: {
                  ...vector,
                  description: "Start/minimum relative corner [dx, dy, dz] of this primitive.",
                },
                to: {
                  ...vector,
                  description: "End/maximum relative corner [dx, dy, dz] of this primitive (inclusive).",
                },
                hollow: { type: "boolean", description: "Hollow interior for cylinder, cone, or dome." },
                corner_block: { type: "string", description: "Corner pillar block for walls or foundation." },
                max_depth: {
                  type: "integer",
                  minimum: 1,
                  maximum: 64,
                  description: "For foundation: max blocks to extend downward until solid ground (default 12).",
                },
                style: {
                  type: "string",
                  enum: ["gable", "hip", "shed", "pyramid", "straight", "spiral"],
                  description:
                    "For pitched_roof: 'gable' (default), 'hip', 'shed', or 'pyramid'. For staircase: 'straight' (default) or 'spiral'.",
                },
                ridge_axis: {
                  type: "string",
                  enum: ["x", "z"],
                  description: "For pitched_roof: ridge direction (defaults to longer horizontal axis).",
                },
                overhang: {
                  type: "integer",
                  minimum: 0,
                  maximum: 4,
                  description: "For pitched_roof: eave overhang in blocks (default 1).",
                },
                ridge_block: { type: "string", description: "Cap block along roof ridge." },
                gable_block: { type: "string", description: "Triangular gable fill block for gable roofs." },
                trim_block: { type: "string", description: "Optional outer eave trim block for roofs." },
                tip_block: { type: "string", description: "Apex finial block for cone." },
                axis: { type: "string", enum: ["x", "z"], description: "Span axis for arch." },
                thickness: { type: "integer", minimum: 1, maximum: 8, description: "Arch ring thickness." },
                spandrel_block: { type: "string", description: "Fill block above arch curve up to to.y." },
                arch_top: { type: "boolean", description: "Round top corners of an opening." },
                frame_block: { type: "string", description: "Outer surround frame block for an opening." },
                fill_block: { type: "string", description: "Glazing/bars fill inside an opening (e.g. glass_pane)." },
                door_block: { type: "string", description: "Door block placed cleanly at the base of an opening." },
                door_facing: {
                  type: "string",
                  enum: ["north", "south", "east", "west"],
                  description: "Cardinal facing direction of the door inside this opening.",
                },
                sill_block: { type: "string", description: "Optional bottom sill block under a window opening." },
                support_block: { type: "string", description: "Under-stair support or spiral center pillar block." },
                railing_block: { type: "string", description: "Optional fence/wall railing along stairs." },
                clear_headroom: { type: "boolean", description: "Carve 2 blocks of air above each stair step (default true)." },
                mirror: {
                  type: "string",
                  enum: ["x", "z", "xz"],
                  description: "Mirror generated blocks across mirror_pivot [px, pz] (or bounds center) with automatic facing flip.",
                },
                mirror_pivot: {
                  type: "array",
                  items: { type: "number" },
                  minItems: 2,
                  maxItems: 2,
                  description: "Optional [px, pz] mirror pivot in relative blueprint coordinates.",
                },
                repeat: {
                  type: "integer",
                  minimum: 1,
                  maximum: 4096,
                  description: "Number of stepped copies to emit (default 1).",
                },
                step: {
                  ...vector,
                  description: "Relative [dx, dy, dz] offset applied between consecutive repeat copies.",
                },
                block: blockFields.block,
                properties: blockFields.properties,
                phase: phaseField,
              },
              additionalProperties: false,
            },
          },
          layers: {
            type: "array",
            maxItems: 256,
            description:
              "2D ASCII floorplans stacked at specific relative y levels ('.' or space = untouched; palette maps 1-char glyphs to block name, null, or { block, properties }).",
            items: {
              type: "object",
              required: ["y", "grid", "palette"],
              properties: {
                y: { type: "integer", description: "Relative Y height (dy) for this floorplan layer." },
                origin_xz: {
                  type: "array",
                  items: { type: "integer" },
                  minItems: 2,
                  maxItems: 2,
                  description: "Optional [dx, dz] top-left offset of grid (default [0, 0]).",
                },
                phase: phaseField,
                grid: {
                  type: "array",
                  items: { type: "string", minLength: 1, maxLength: 256 },
                  minItems: 1,
                  maxItems: 256,
                  description: "Rows running north->south, columns west->east.",
                },
                palette: {
                  type: "object",
                  description:
                    "Map from 1-character ASCII grid glyphs to null, block ID string, or { block, properties?, phase?, sign_text? }.",
                  additionalProperties: {
                    anyOf: [
                      { type: "null" },
                      { type: "string" },
                      {
                        type: "object",
                        required: ["block"],
                        properties: { ...blockFields },
                        additionalProperties: false,
                      },
                    ],
                  },
                },
                mirror: {
                  type: "string",
                  enum: ["x", "z", "xz"],
                  description: "Optional symmetry mirror axis across mirror_pivot [px, pz].",
                },
                mirror_pivot: {
                  type: "array",
                  items: { type: "number" },
                  minItems: 2,
                  maxItems: 2,
                  description: "Optional [px, pz] mirror pivot for this layer.",
                },
              },
              additionalProperties: false,
            },
          },
          voxels: {
            type: "array",
            maxItems: 100000,
            description: "Explicit per-cell voxel overrides applied after shapes and layers.",
            items: {
              type: "object",
              required: ["dx", "dy", "dz"],
              properties: {
                dx: { type: "integer", description: "Relative X offset from origin." },
                dy: { type: "integer", description: "Relative Y offset from origin." },
                dz: { type: "integer", description: "Relative Z offset from origin." },
                ...blockFields,
              },
              additionalProperties: false,
            },
          },
          blueprint_blob: {
            type: "string",
            description:
              "Optional JSON attachment ID containing shapes, layers, voxels, mode, and/or material instead of inline geometry (up to 2 MiB).",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "materials",
      surface: "cli_only",
      effect: { type: "read_only" },
      description:
        "Estimate a complete multi-stage production and acquisition route for item goals (or omit goals for the active blueprint). Deducts carried inventory and known warehouse chests, recommends specialized stations (blast_furnace/smoker/crafting_table), flags missing tool prerequisites (e.g. diamond_pickaxe for obsidian), and reports nearby loaded-chunk availability across mining veins, trees, fluid sources, and huntable mobs.",
      params_schema: {
        type: "object",
        properties: {
          goals: {
            type: "object",
            minProperties: 1,
            maxProperties: 128,
            additionalProperties: { type: "integer", minimum: 1, maximum: 100000 },
            description:
              "Desired output item quantities (e.g. { oak_planks: 128, glass_pane: 24 }). Omit to evaluate missing materials for the active blueprint.",
          },
          reserve: {
            type: "object",
            additionalProperties: { type: "integer", minimum: 0 },
            description: "Optional minimum inventory counts to reserve and avoid consuming.",
          },
          sources: {
            type: "array",
            items: { type: "string" },
            description: "Items to obtain directly. Stop expanding their recipes.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
    {
      name: "inspect_blueprint",
      surface: "cli_only",
      effect: { type: "read_only" },
      description:
        "Check the active blueprint's build/demolition progress, temporary scaffolds, structural lint report, and cell discrepancies against the live world. Set include_preview=true for a 4-panel exterior PNG and/or include_interior=true for an interior cutaway + multi-floor 2D floorplan PNG.",
      params_schema: {
        type: "object",
        properties: {
          offset: {
            type: "integer",
            minimum: 0,
            description: "Zero-based voxel offset for paginating expected cells (default 0).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 128,
            description: "Maximum expected cells per page (1..128, default 32).",
          },
          include_preview: {
            type: "boolean",
            description: "Attach a fresh 4-panel 3D exterior PNG preview of the active design (default false).",
          },
          recheck: { type: "boolean", description: "Rescan the last archived plan when no design is active. An archive alone records past completion." },
          export_compiled: { type: "boolean", description: "Attach the complete resolved JSON plan and rescan the current site." },
          include_interior: {
            type: "boolean",
            description:
              "Attach a fresh 960x640 interior 3D cutaway + multi-floor 2D floorplan PNG of the active design (default false).",
          },
          cutaway_y: {
            type: "integer",
            description: "Optional relative Y ceiling (dy) for the 3D interior cutaway.",
          },
          floor_ys: {
            type: "array",
            minItems: 1,
            maxItems: 4,
            items: { type: "integer" },
            description: "Optional explicit relative standing-foot Y levels (1..4) for 2D interior floorplans.",
          },
        },
        additionalProperties: false,
      },
      interrupt_policy: "cancel",
    },
  ];
}
