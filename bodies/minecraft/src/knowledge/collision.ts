import loadBlock, { type Shape } from "prismarine-block";
import type { Vec3 } from "vec3";
import { positionedShapes } from "../shared/positioned_collision.js";
import type { MinecraftRegistry } from "./registry.js";

type Boxes = readonly (readonly number[])[];

/** Versioned collision boxes are interned once per survey or compiled plan. */
export class CollisionPalette {
  readonly shapes: (Boxes | null)[] = [null, []];
  private readonly indices = new Map<string, number>();
  private readonly references = new WeakMap<Boxes, number>();
  index(boxes: Boxes | undefined): number {
    if (!boxes) return 0;
    if (!boxes.length) return 1;
    const prior = this.references.get(boxes);
    if (prior !== undefined) return prior;
    const key = JSON.stringify(boxes);
    let index = this.indices.get(key);
    if (index === undefined) {
      index = this.shapes.push(boxes) - 1;
      this.indices.set(key, index);
    }
    this.references.set(boxes, index);
    return index;
  }
}

export function plannedCollisions(registry: MinecraftRegistry) {
  const Block = loadBlock(registry.version.minecraftVersion ?? "1.21.4");
  const palette = new CollisionPalette();
  const states = new Map<string, Shape[]>();
  return {
    palette,
    index(name: string, props: Record<string, unknown> | undefined, cell: Vec3) {
      const key = name + "/" + JSON.stringify(props);
      let shapes = states.get(key);
      if (!shapes) {
        const definition = registry.blocksByName[name];
        if (!definition) return 0;
        const defaults = Block.fromStateId(definition.defaultState, 0).getProperties();
        const values = Object.fromEntries(
          Object.entries({ ...defaults, ...props }).map(([k, v]) => [k, String(v)]),
        );
        const resolved = Block.fromProperties(name, values, 0);
        if (resolved.name !== name || !resolved.shapes) return 0;
        shapes = resolved.shapes;
        states.set(key, shapes);
      }
      return palette.index(positionedShapes(name, shapes, cell));
    },
  };
}
