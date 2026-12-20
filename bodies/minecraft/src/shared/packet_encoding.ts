import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";

type Fields = Record<string, unknown>;
interface PacketSchema {
  play?: { toServer?: { types?: Record<string, unknown> } };
  types?: Record<string, unknown>;
}

function packetFields(schema: PacketSchema | undefined, packet: string) {
  const shape = schema?.play?.toServer?.types?.["packet_" + packet];
  return new Map<string, unknown>(
    Array.isArray(shape) && shape[0] === "container"
      ? shape[1].map((field: { name: string; type: unknown }) => [field.name, field.type])
      : [],
  );
}

// Click slots describe client predictions. A missing prediction makes the server
// reconcile a differing stack. Component payloads cannot stand in for their hashes.
function predictedSlot(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const stack = value as Fields;
  if (!stack.itemCount) return null;
  const components = Array.isArray(stack.components) ? stack.components : [];
  if (components.some((c) => !Number.isInteger(c?.hash))) return null;
  return {
    itemId: stack.itemId,
    itemCount: stack.itemCount,
    components,
    removeComponents: stack.removeComponents ?? [],
  };
}

function entityActions(schema?: PacketSchema): Record<string, string> | undefined {
  const action = packetFields(schema, "entity_action").get("actionId");
  return Array.isArray(action) && action[0] === "mapper" ? action[1]?.mappings : undefined;
}

function hasAttackPacket(bot: Bot, schema?: PacketSchema) {
  return !!schema?.play?.toServer?.types?.packet_attack || !!bot.supportFeature?.("attackUsesOwnPacket");
}

export function connectionEncoding(bot: Bot) {
  const schema = (bot.registry as { protocol?: PacketSchema } | undefined)?.protocol;
  const interact = packetFields(schema, "use_entity");
  const cursor = packetFields(schema, "window_click").get("cursorItem");
  const hashed = Array.isArray(cursor) && cursor[0] === "option" && cursor[1] === "HashedSlot";
  const location = interact.has("location") || bot.supportFeature?.("useEntityHasLocation");
  const separateAttack = hasAttackPacket(bot, schema);
  const mappedHands = new Set(
    ["arm_animation", "block_place", "use_item", "use_entity"].filter((name) => {
      const type = packetFields(schema, name).get("hand");
      return Array.isArray(type) && type[0] === "mapper";
    }),
  );
  const mappings = entityActions(schema);
  const numeric = entityActions(
    (minecraftData("1.21.4") as unknown as { protocol: PacketSchema }).protocol,
  );

  return (name: string, params: Fields, send: (name: string, fields: Fields) => void) => {
    if ((handWritten as readonly string[]).includes(name) && unavailablePacket(bot, [name])) {
      throw new Error(`Unsupported outgoing ${name} layout for ${bot.version}.`);
    }
    if (name === "use_entity") {
      if (params.mouse === 1 && separateAttack) {
        if (unavailablePacket(bot, ["attack"]))
          throw new Error("Attack is unavailable on this connection.");
        return send("attack", { entityId: params.target });
      }
      if (location && !params.location) {
        const target = bot.entities?.[Number(params.target)];
        const hit = {
          x: params.x ?? 0,
          y: params.y ?? (target?.height ?? 1) / 2,
          z: params.z ?? 0,
        };
        params = {
          target: params.target,
          hand: params.hand ?? 0,
          location: hit,
          sneaking: !!params.sneaking,
        };
      }
    }
    if (mappedHands.has(name) && typeof params.hand === "number") {
      params = { ...params, hand: params.hand === 1 ? "off_hand" : "main_hand" };
    }
    if (name === "entity_action" && mappings) {
      // Legacy numeric action IDs move when newer protocols remove sneak actions.
      const action =
        typeof params.actionId === "number" ? numeric?.[params.actionId] : params.actionId;
      if (typeof action !== "string" || !Object.values(mappings).includes(action))
        throw new Error("That movement control is unavailable on this connection.");
      params = { ...params, actionId: action };
    }
    if (name === "window_click" && hashed) {
      const slots = Array.isArray(params.changedSlots) ? params.changedSlots : [];
      params = {
        ...params,
        cursorItem: predictedSlot(params.cursorItem),
        changedSlots: slots.map((s) => ({ location: s.location, item: predictedSlot(s.item) })),
      };
    }
    send(name, params);
  };
}

const verified = new WeakMap<PacketSchema, Map<string, boolean>>();
const handWritten = [
  "window_click",
  "close_window",
  "use_entity",
  "attack",
  "entity_action",
  "player_input",
  "block_place",
  "block_dig",
  "position",
  "look",
  "enchant_item",
  "set_beacon_effect",
  "edit_book",
  "update_sign",
  "select_trade",
  "name_item",
  "arm_animation",
  "use_item",
] as const;

/** Follow named dependencies as well as inline fields. For instance two clicks
 * can name HashedSlot while disagreeing about the contents of that slot. */
function sameLayout(
  schema: PacketSchema,
  baseline: PacketSchema,
  key: string,
  visited = new Set<string>(),
): boolean {
  if (schema === baseline || visited.has(key)) return true;
  visited.add(key);
  const lookup = (data: PacketSchema) => data.play?.toServer?.types?.[key] ?? data.types?.[key];
  const layout = lookup(schema);
  if (JSON.stringify(layout) !== JSON.stringify(lookup(baseline))) return false;
  const matches = (node: unknown): boolean => {
    if (typeof node === "string") {
      if (
        !Object.hasOwn(schema.types ?? {}, node) &&
        !Object.hasOwn(schema.play?.toServer?.types ?? {}, node)
      )
        return (
          !Object.hasOwn(baseline.types ?? {}, node) &&
          !Object.hasOwn(baseline.play?.toServer?.types ?? {}, node)
        );
      return sameLayout(schema, baseline, node, visited);
    }
    return !node || typeof node !== "object" || Object.values(node).every(matches);
  };
  return matches(layout);
}

/** Compare each negotiated packet layout against the layouts exercised by wire tests. */
export function unavailablePacket(bot: Bot, required: Iterable<string>): string | undefined {
  const registry = bot.registry as unknown as { protocol?: PacketSchema };
  const schema = registry?.protocol;
  if (!schema?.play?.toServer?.types) {
    // A negotiated stream with no outgoing schema cannot attest any manual write.
    if (bot.protocolVersion) for (const name of required) return name;
    return;
  }
  // Load a second protocol only when the first known layout differs. A look
  // should never have to parse every inventory, combat and movement packet.
  let checked = verified.get(schema);
  if (!checked) {
    checked = new Map();
    verified.set(schema, checked);
  }
  for (const name of required) {
    const packet = name === "attack" && !hasAttackPacket(bot, schema) ? "use_entity" : name;
    if (!checked.has(packet)) {
      const key = "packet_" + packet;
      const matches =
        (handWritten as readonly string[]).includes(packet) &&
        !!schema.play.toServer.types[key] &&
        ["1.21.4", "26.1"].some((version) => {
          const baseline = (minecraftData(version) as unknown as { protocol: PacketSchema }).protocol;
          return sameLayout(schema, baseline, key);
        });
      checked.set(packet, matches);
    }
    if (!checked.get(packet)) return name;
  }
}
