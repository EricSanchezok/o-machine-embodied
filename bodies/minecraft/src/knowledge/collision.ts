import loadBlock from "prismarine-block";
import type { MinecraftRegistry } from "./registry.js";

type Boxes = readonly (readonly number[])[];

/** Versioned collision boxes are interned once per survey or compiled plan. */
export class CollisionPalette {
  readonly shapes: (Boxes | null)[] = [null, []];
  private readonly indices = new Map<string, number>([["[]", 1]]);
  index(boxes: Boxes | undefined): number {
    if (!boxes) return 0;
    if (!boxes.length) return 1;
    const key = JSON.stringify(boxes);
    const existing = this.indices.get(key);
    if (existing !== undefined) return existing;
    this.indices.set(key, this.shapes.length);
    return this.shapes.push(boxes) - 1;
  }
}

export function plannedCollisions(registry: MinecraftRegistry) {
  const Block = loadBlock(registry.version.minecraftVersion ?? "1.21.4");
  const palette = new CollisionPalette();
  const states = new Map<string, number>();
  return {
    palette,
    index(name: string, props: Record<string, unknown> | undefined) {
      const key = name + "/" + JSON.stringify(props);
      const prior = states.get(key);
      if (prior !== undefined) return prior;
      const definition = registry.blocksByName[name];
      if (!definition) return 0;
      const defaults = Block.fromStateId(definition.defaultState, 0).getProperties();
      const values = Object.fromEntries(
        Object.entries({ ...defaults, ...props }).map(([k, v]) => [k, String(v)]),
      );
      const resolved = Block.fromProperties(name, values, 0);
      const index = resolved.name === name ? palette.index(resolved.shapes) : 0;
      states.set(key, index);
      return index;
    },
  };
}
