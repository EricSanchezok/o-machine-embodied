import type { Bot } from "mineflayer";
import type { ObservationStore } from "../record/store.js";
import type { DeclareCommandsPacket } from "../decode/commands.js";
import { publicEvidence } from "../decode/evidence.js";

/** No advancing simulation time while the remote tick clock is frozen. */
export function readServerTickMs(store: ObservationStore): number | null {
  const clock = store.server.get("set_ticking_state") as
    | { tick_rate?: number; is_frozen?: boolean }
    | undefined;
  if (clock?.is_frozen) return null;
  const rate = clock?.tick_rate;
  return rate && Number.isFinite(rate) && rate > 0 ? 1000 / rate : 50;
}

/** Short status and join responses leave full rosters and command paths to paged queries. */
export function readServerOverview(store: ObservationStore, players: string[]) {
  const { commands, totalCount } = store.getAvailableCommands();
  const preview = commands.filter((command) => command.length <= 120).slice(0, 12);
  return {
    connection: store.connection,
    world: store.world,
    revision: store.revision,
    online_players: players.slice(0, 32),
    listed_players: players.length,
    players_truncated: players.length > 32,
    available_commands: preview,
    advertised_roots: totalCount,
    command_paths: commands.length,
    commands_truncated: preview.length < commands.length,
  };
}

export function readServer(bot: Bot, store: ObservationStore, query?: string, detail = false) {
  const rows: Array<{ name: string; value: unknown }> = [];
  for (const [name, value] of store.server) {
    if (query && !name.toLowerCase().includes(query.toLowerCase())) continue;
    if (detail && name.startsWith("map:")) {
      rows.push({ name, value });
      const pixels = store.maps.get(name.slice(4));
      if (pixels)
        for (let y = 0; y < 128; y++)
          rows.push({ name, value: { y, pixels: pixels.slice(y * 128, y * 128 + 128) } });
    } else if (name.startsWith("registry:") || name === "tags" || name === "statistics") {
      const source = value as Record<string, unknown>;
      const entries = source.entries ?? source.tags;
      if (Array.isArray(entries)) {
        rows.push({ name, value: { entries: entries.length } });
        if (detail) entries.forEach((entry, index) => rows.push({ name, value: { index, entry } }));
      } else rows.push({ name, value });
    } else rows.push({ name, value });
  }
  const channels = [...store.channels].map(([name, seen]) => ({
    name: "channel:" + name,
    value: {
      observed_at: new Date(seen.observedAtMs).toISOString(),
      revision: seen.revision,
    },
  }));
  const environment = [
    { name: "game", value: publicEvidence(bot.game, store.redactor) },
    { name: "version", value: bot.version },
    { name: "registry_version", value: store.registryVersion },
  ];
  const filter = query?.toLowerCase();
  return [...environment, ...rows, ...channels].filter(
    ({ name }) => !filter || name.toLowerCase().includes(filter),
  );
}

/** Node indices are local to one declared tree. Preserve argument parsers and redirect edges. */
export function readCommandNodes(store: ObservationStore, query?: string) {
  const tree = store.commandTree as DeclareCommandsPacket | undefined;
  if (!tree?.nodes) return [];
  const nodes = tree.nodes;
  const root = tree.rootIndex ?? 0;
  const matchingChildren = (nodes[root]?.children ?? []).filter(
    (i) => !query || nodes[i]?.extraNodeData?.name?.toLowerCase().includes(query.toLowerCase()),
  );
  if (query && matchingChildren.length === 0) return [];
  const included = new Set<number>([root]);
  const queue = [...matchingChildren];
  for (let i = 0; i < queue.length; i++) {
    const index = queue[i]!;
    const node = nodes[index];
    if (!node || included.has(index)) continue;
    included.add(index);
    queue.push(...(node.children ?? []));
    if (node.redirectNode !== undefined) queue.push(node.redirectNode);
  }
  return [...included].map((index) => ({ index, ...structuredClone(nodes[index]) }));
}

export function readWorld(bot: Bot, store: ObservationStore) {
  const game = bot.game as Bot["game"] & { minY?: number; height?: number };
  const columns = [...store.columns].map(([key, column]) => {
    const [x, z] = key.split(",").map(Number);
    return {
      x,
      z,
      revision: column.revision,
      block_light_sections: column.blockLight.toString(16),
      sky_light_sections: column.skyLight.toString(16),
      biomes: column.biomes,
    };
  });
  return {
    dimension: game?.dimension ?? null,
    min_y: game?.minY ?? null,
    height: game?.height ?? null,
    difficulty: game?.difficulty,
    age: bot.time?.age?.toString(),
    time: bot.time?.timeOfDay ?? null,
    rain: (bot as { rainState?: number }).rainState ?? null,
    thunder: bot.thunderState ?? null,
    border: structuredClone(store.server.get("initialize_world_border") ?? null),
    view_distance: structuredClone(store.server.get("update_view_distance") ?? null),
    simulation_distance: structuredClone(store.server.get("simulation_distance") ?? null),
    light_mask: "Hex bits, one per vertical section. Bit 1 starts at min_y. Unset means unknown.",
    columns,
  };
}
