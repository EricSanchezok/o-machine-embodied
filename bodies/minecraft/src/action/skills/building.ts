/** Declarative designs. No site selection, inventory mutation or movement. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { countInventoryItem } from "../../observation/read/sensors.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { BlueprintProgress } from "../../shared/actions.js";

const integer = z.number().int().min(-30000000).max(30000000);
const coordinate = z.tuple([integer, integer, integer]);
const relative = z.number().int().min(-4096).max(4096);
const block = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(96);
const state = z.record(
  z.string().regex(/^[a-z][a-z0-9_]*$/),
  z.union([z.string().max(48), z.number().int(), z.boolean()]),
);
const cell = z
  .object({
    dx: relative,
    dy: relative,
    dz: relative,
    block: block.optional(),
    properties: state.optional(),
  })
  .strict();
const shape = z
  .object({
    shape: z.enum(["box", "shell", "line", "cylinder", "ellipse"]),
    from: coordinate,
    to: coordinate,
    block,
    properties: state.optional(),
    repeat: z.number().int().positive().max(4096).optional(),
    step: coordinate.optional(),
  })
  .strict();
const design = z
  .object({
    name: z.string().trim().min(1).max(48),
    originX: integer,
    originY: integer,
    originZ: integer,
    material: block.optional(),
    voxels: z.array(cell).max(100000).optional(),
    shapes: z.array(shape).max(8192).optional(),
    editRevision: z.number().int().positive().optional(),
  })
  .strict();
type Design = z.infer<typeof design>;
type VoxelSpec = z.infer<typeof cell> & { block: string };
interface BlueprintDefinition {
  name: string;
  origin: Vec3;
  material?: string;
  revision: number;
  voxels: VoxelSpec[];
}
const faces = [
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
] as const;

const key = (v: VoxelSpec) => [v.dx, v.dy, v.dz].join(",");

const BLOCK_TO_ITEM_MAP: Record<string, string> = {
  wall_torch: "torch",
  soul_wall_torch: "soul_torch",
  redstone_wall_torch: "redstone_torch",
  redstone_wire: "redstone",
  tripwire: "string",
  wheat: "wheat_seeds",
  carrots: "carrot",
  potatoes: "potato",
  beetroots: "beetroot_seeds",
  cocoa: "cocoa_beans",
  pumpkin_stem: "pumpkin_seeds",
  melon_stem: "melon_seeds",
};

/** Maps wall-variant / crop block IDs to the actual inventory item needed to place them. */
export function blockToInventoryItemName(blockName: string): string {
  if (BLOCK_TO_ITEM_MAP[blockName]) return BLOCK_TO_ITEM_MAP[blockName]!;
  if (blockName.endsWith("_wall_sign")) return blockName.replace("_wall_sign", "_sign");
  if (blockName.endsWith("_wall_hanging_sign")) {
    return blockName.replace("_wall_hanging_sign", "_hanging_sign");
  }
  if (blockName.endsWith("_wall_banner")) return blockName.replace("_wall_banner", "_banner");
  if (blockName.endsWith("_wall_head")) return blockName.replace("_wall_head", "_head");
  if (blockName.endsWith("_wall_skull")) return blockName.replace("_wall_skull", "_skull");
  if (blockName.endsWith("_wall_fan")) return blockName.replace("_wall_fan", "_fan");
  return blockName;
}

/** Later writes replace earlier cells, including intentional empty spaces. */
function compile(bot: Bot, input: Design, base?: BlueprintDefinition) {
  const cells = new Map(base?.voxels.map((v) => [key(v), v]));
  const origin = new Vec3(input.originX, input.originY, input.originZ);
  if (base && (!base.origin.equals(origin) || input.name !== base.name))
    throw new Error("An edit must keep the design name and origin.");
  let budget = 500000;
  const put = (
    dx: number,
    dy: number,
    dz: number,
    name?: string,
    properties?: VoxelSpec["properties"],
  ) => {
    const material = name ?? input.material;
    if (
      !material ||
      !Object.hasOwn((bot.registry ?? getMinecraftRegistry(bot)).blocksByName, material)
    )
      throw new Error("Unknown block: " + (material ?? "missing material"));
    const y = origin.y + dy;
    const game = bot.game as { minY?: number; height?: number };
    const low = game?.minY ?? -64;
    if (
      ![dx, dy, dz].every((n) => Number.isInteger(n) && Math.abs(n) <= 4096) ||
      Math.abs(origin.x + dx) >= 30000000 ||
      Math.abs(origin.z + dz) >= 30000000 ||
      y < low ||
      y >= low + (game?.height ?? 384)
    )
      throw new Error("A cell exceeds the local design or world bounds.");
    const v = { dx, dy, dz, block: material, properties };
    cells.set(key(v), v);
    if (cells.size > 100000)
      throw new Error("Split designs larger than 100000 cells into sections.");
  };
  for (const s of input.shapes ?? []) {
    const [x, y, z] = s.from,
      [u, v, w] = s.to;
    const [sx, sy, sz] = s.step ?? [0, 0, 0];
    const a = Math.abs(x - u),
      b = Math.abs(y - v),
      c = Math.abs(z - w);
    const line = s.shape === "line";
    const length = Math.max(1, a, b, c);
    const copies = s.repeat ?? 1;
    budget -= (line ? length + 1 : (a + 1) * (b + 1) * (c + 1)) * copies;
    if (budget < 0) throw new Error("Design expansion exceeds 500000 samples. Split the design.");
    for (let n = 0; n < copies; n++) {
      const write = (i: number, j: number, k: number) =>
        put(i + sx * n, j + sy * n, k + sz * n, s.block, s.properties);
      if (line) {
        for (let h = 0; h <= length; h++)
          write(
            Math.round(x + ((u - x) * h) / length),
            Math.round(y + ((v - y) * h) / length),
            Math.round(z + ((w - z) * h) / length),
          );
        continue;
      }
      const inside = (i: number, k: number) =>
        ((2 * i - a) / (a + 1)) ** 2 + ((2 * k - c) / (c + 1)) ** 2 <= 1;
      for (let i = 0; i <= a; i++)
        for (let j = 0; j <= b; j++)
          for (let k = 0; k <= c; k++) {
            if (s.shape === "shell" && i && i < a && j && j < b && k && k < c) continue;
            if (s.shape === "cylinder" || s.shape === "ellipse") {
              if (!inside(i, k)) continue;
              if (
                s.shape === "ellipse" &&
                inside(i + 1, k) &&
                inside(i - 1, k) &&
                inside(i, k + 1) &&
                inside(i, k - 1)
              )
                continue;
            }
            write(Math.min(x, u) + i, Math.min(y, v) + j, Math.min(z, w) + k);
          }
    }
  }
  for (const v of input.voxels ?? []) put(v.dx, v.dy, v.dz, v.block, v.properties);
  if (!cells.size || (!input.voxels?.length && !input.shapes?.length))
    throw new Error("Supply at least one shape or voxel.");
  return {
    name: input.name,
    origin,
    material: input.material,
    voxels: [...cells.values()].sort((a, b) => {
      if (a.block === "air") return b.block === "air" ? b.dy - a.dy : -1;
      return b.block === "air" ? 1 : a.dy - b.dy || a.dz - b.dz || a.dx - b.dx;
    }),
  };
}

export class BlueprintBuilder {
  private revision = 0;
  private active: BlueprintDefinition | null = null;
  private lastSurvey?: {
    plan: BlueprintDefinition;
    store: ObservationStore;
    key: string;
    progress: BlueprintProgress;
  };
  getActive() {
    return this.active;
  }
  clear() {
    this.active = null;
    this.lastSurvey = undefined;
  }
  restore(bot: Bot, saved: BlueprintDefinition) {
    const { origin, voxels, name, revision, material } = saved;
    if (!Number.isSafeInteger(revision) || revision <= 0)
      throw new Error("Invalid saved revision.");
    const parsed = design.parse({
      originX: origin.x,
      originY: origin.y,
      originZ: origin.z,
      voxels,
      name,
      material,
    });
    this.revision = Math.max(this.revision, revision);
    this.active = { ...compile(bot, parsed), revision };
  }
  registerBlueprint(bot: Bot, params: Design) {
    const input = design.parse(params);
    if (input.editRevision !== undefined && input.editRevision !== this.active?.revision)
      throw new Error("The design changed. Inspect the current revision before editing.");
    const compiled = compile(bot, input, input.editRevision ? this.active! : undefined);
    this.active = { ...compiled, revision: ++this.revision };
    return this.active;
  }
  evaluateProgress(
    bot: Bot,
    store: ObservationStore,
    page?: { offset: number; limit: number },
  ): BlueprintProgress | null {
    const plan = this.active;
    if (!plan) return null;

    const here = bot.entity.position;
    const feet = here.floored();
    const invTotals = new Map<string, number>();
    for (const item of bot.inventory.items()) {
      invTotals.set(item.name, (invTotals.get(item.name) ?? 0) + item.count);
    }
    const invSig = [...invTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([n, c]) => `${n}:${c}`)
      .join(",");

    // Cache by integer feet cell, world block version, and compact inventory totals (not float coords!).
    const key =
      !page && store.channels.has("map_chunk")
        ? `${store.connection}|${store.world}|${store.blockVersion}|${feet.x},${feet.y},${feet.z}|${invSig}`
        : undefined;
    if (
      key &&
      this.lastSurvey?.plan === plan &&
      this.lastSurvey.store === store &&
      this.lastSurvey.key === key
    )
      return this.lastSurvey.progress;

    const footprint = new Set<string>();
    const cells: BlueprintProgress["cells"] = [];
    const missing: Record<string, number> = {};
    let placed = 0,
      unknown = 0,
      conflicts = 0,
      clear = 0;
    const local: Array<{ index: number; distance: number }> = [];
    const total = plan.voxels.length;
    for (let index = 0; index < total; index++) {
      const v = plan.voxels[index]!;
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      if (here.distanceTo(pos) <= 32) footprint.add([pos.x, pos.y, pos.z].join(","));
      const block = bot.blockAt(pos);
      const isAir = Boolean(block && isAirBlock(block.name));
      // Replaceable terrain (grass, fern, snow, water) counts as placeable empty for solid blocks.
      const isPlaceableSpace = Boolean(
        block && (isAir || (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name))),
      );
      const matches =
        block &&
        (block.name === v.block || (isAir && v.block === "air")) &&
        (!v.properties ||
          Object.entries(v.properties).every(
            ([k, value]) => (block.getProperties() as Record<string, unknown>)[k] === value,
          ));
      if (matches) {
        placed++;
        continue;
      }
      if (!block) unknown++;
      else if (v.block === "air") clear++;
      else if (!isPlaceableSpace) conflicts++;
      if (
        block &&
        v.block !== "air" &&
        v.properties?.half !== "upper" &&
        v.properties?.part !== "head"
      ) {
        const itemName = blockToInventoryItemName(v.block);
        missing[itemName] = (missing[itemName] ?? 0) + 1;
      }
      if (page) {
        if (index >= page.offset && index < page.offset + page.limit)
          local.push({ index, distance: 0 });
      } else if (block) {
        const distance = here.distanceTo(pos);
        if (distance <= 16) local.push({ index, distance });
      }
    }
    if (!page) local.sort((a, b) => a.distance - b.distance || a.index - b.index);
    let ready = false;
    for (const { index } of local) {
      const v = plan.voxels[index]!;
      const pos = plan.origin.offset(v.dx, v.dy, v.dz);
      const block = bot.blockAt(pos);
      const isAir = Boolean(block && isAirBlock(block.name));
      const isPlaceableSpace = Boolean(
        block && (isAir || (v.block !== "air" && REPLACEABLE_BLOCK_NAMES.has(block.name))),
      );
      const state = !block
        ? "unknown"
        : v.block === "air"
          ? "clear"
          : isPlaceableSpace
            ? "empty"
            : "conflict";
      // Match `placeBlockAtPosition`'s support rule: any non-replaceable adjacent block provides support.
      const supported =
        state === "empty" &&
        faces.some(([x, y, z]) => {
          const neighbor = bot.blockAt(pos.offset(x, y, z));
          return Boolean(neighbor && !REPLACEABLE_BLOCK_NAMES.has(neighbor.name));
        });
      const itemName = blockToInventoryItemName(v.block);
      const buildable =
        supported &&
        v.properties?.half !== "upper" &&
        v.properties?.part !== "head" &&
        countInventoryItem(bot, itemName) > 0;
      ready ||= buildable;
      if (page || cells.length < 24 || buildable || state === "clear" || state === "conflict")
        cells.push({
          index,
          pos,
          ref: store.blockRef(pos),
          expected: itemName,
          properties: v.properties,
          actual: block?.name ?? null,
          actualProperties: v.properties && block ? block.getProperties() : undefined,
          state,
          supported,
        });
      if (!page && cells.length >= 80) break;
    }
    const progress: BlueprintProgress = {
      name: plan.name,
      revision: plan.revision,
      origin: plan.origin.clone(),
      material: plan.material,
      placed,
      total,
      remaining: total - placed,
      unknown,
      conflicts,
      clear,
      missing,
      cells,
      pctDone: Math.floor((100 * placed) / total),
      readyToBuildNow: ready,
      complete: placed === total,
    };
    Object.defineProperty(progress, "footprint", { value: footprint, enumerable: false });
    this.lastSurvey = key ? { plan, store, key, progress } : undefined;
    return progress;
  }
}
