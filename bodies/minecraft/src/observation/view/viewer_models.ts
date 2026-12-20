import minecraftData from "minecraft-data";
import { AIR_BLOCK_NAMES, isBedBlock, isContainerBlock, isSignBlock } from "../../knowledge/blocks.js";

/**
 * PrismarineJS/prismarine-viewer 1.33.0 (MIT), viewer/lib/models.js.
 * Adapt the cached block variant, before the normal mesh and depth passes.
 * The original air predicate also excluded stairs. Its face cullers used
 * absolute zero even in dimensions with a negative floor.
 */
export function adaptBlockModels(source: string, version: string, minY: number): string {
  const resolver = /function (\w+)\((\w+),(\w+)\)\{if\(\2\.name\.includes\("air"\)\)return\[\];/g;
  const cutoff = /\.position\.y<0\)continue/g;
  if (source.match(resolver)?.length !== 1 || source.match(cutoff)?.length !== 2)
    throw Error("Unexpected viewer model resolver. Review the installed prismarine-viewer worker.");

  const names = minecraftData(version).blocksArray.map((block) => block.name);
  const separate = names.filter(
    (name) => isBedBlock(name) || isSignBlock(name) || name.endsWith("_banner"),
  );
  const hinged = names.filter((name) => isContainerBlock(name) && name.endsWith("chest"));
  const air = JSON.stringify([...AIR_BLOCK_NAMES]);
  return source.replace(cutoff, ".position.y<" + minY + ")continue").replace(
    resolver,
    (_, name, block, states) => `
      const airBlocks = new Set(${air});
      const sceneBlocks = new Set(${JSON.stringify(separate)});
      const hingedBlocks = new Set(${JSON.stringify(hinged)});
      ${solidModels}
      function ${name}(block, table) {
        if (airBlocks.has(block.name)) return [];
        const model = table[block.name]?.variants?.['']?.model;
        if (model?.elements?.length === 0 && model.textures?.particle && block.shapes?.length &&
            !sceneBlocks.has(block.name)) {
          return solidVariants(block, table, model.textures.particle);
        }
        return atlasVariants(block, table);
      }
      function atlasVariants(${block},${states}){`,
  );
}

// Runs inside the viewer worker. A particle-only atlas entry normally expects
// a game-client block entity renderer. Reuse the matching state bounds and
// material without loading contents, messages, skins or other block NBT.
const solidModels = `
function solidVariants(block, table, material) {
  const elements = [];
  function box(from, to, texture) {
    const faces = {};
    for (const face of ['north','south','east','west','up','down']) faces[face] = {texture};
    elements.push({from, to, faces});
  }

  const particle = name => table[name]?.variants?.['']?.model?.textures?.particle;
  for (const shape of block.shapes) {
    const from = shape.slice(0, 3).map(n => n * 16);
    const to = shape.slice(3).map(n => n * 16);
    box(from, to, material);
    if (!hingedBlocks.has(block.name)) continue;

    // The open edge of each half meets its partner. Center the clasp on
    // that seam, or on the front face when all edges are inset.
    const facing = block.getProperties().facing;
    const depth = facing === 'north' || facing === 'south' ? 2 : 0;
    const across = 2 - depth;
    const front = facing === 'south' || facing === 'east' ? to[depth] : from[depth] - 1;
    const seam = to[1] - 5;
    const lower = from.slice(), upper = to.slice();
    lower[1] = seam - 0.5;
    upper[1] = seam + 0.5;
    for (const axis of [0,2]) {
      if (from[axis] > 0) lower[axis] -= 0.1;
      if (to[axis] < 16) upper[axis] += 0.1;
    }
    box(lower, upper, particle('dark_oak_planks') ?? material);
    const center = from[across] === 0 ? 0 : to[across] === 16 ? 16 : 8;
    const start = [0, seam - 2, 0], end = [0, seam + 2, 0];
    start[depth] = front;
    end[depth] = front + 1;
    start[across] = Math.max(0, center - 1);
    end[across] = Math.min(16, center + 1);
    box(start, end, particle('iron_block') ?? material);
  }
  return [{model: {elements, ao: true}}];
}
`;
