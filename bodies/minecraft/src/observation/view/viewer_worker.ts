import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { AIR_BLOCK_NAMES } from "../../knowledge/blocks.js";

const require = createRequire(import.meta.url);

/**
 * PrismarineJS/prismarine-viewer 1.33.0 (MIT), viewer/lib/models.js,
 * getModelVariants: the shipped browser worker skips names containing "air",
 * including every staircase. Narrow that single predicate at the HTTP boundary.
 * Keep the dependency and its license intact. Recheck the predicate on upgrades.
 */
export async function encodeViewerWorker(minY = -64): Promise<Buffer> {
  if (!Number.isSafeInteger(minY) || minY % 16) throw Error("Invalid world floor.");
  const file = require.resolve("prismarine-viewer/public/worker.js");
  const bundle = await readFile(file);
  const guard = Buffer.from('.name.includes("air")');
  const start = bundle.indexOf(guard);
  if (start < 0 || bundle.indexOf(guard, start + guard.length) !== -1) {
    throw new Error("Unexpected viewer air predicate. Review the installed prismarine-viewer worker.");
  }
  const air = Buffer.from(`.name.match(/^(?:${[...AIR_BLOCK_NAMES].join("|")})$/)`);
  // Keep only the compressed response. The uncompressed asset is over 60 MB.
  // The worker tests section presence twice using world Y as an array index.
  // Its chunk reader already uses the column's minimum Y. Keep both in agreement.
  const tail = bundle.indexOf("function setSectionDirty(", start + guard.length);
  if (tail < 0) throw Error("Missing viewer section dispatch.");
  const dispatch = bundle.toString("utf8", tail);
  const lookup = /(\w+)\.sections\[Math\.floor\((\w+)\/16\)\]/g;
  if (dispatch.match(lookup)?.length !== 2) throw Error("Unexpected viewer section checks.");
  // The same release's liquid and opaque face cullers discard neighbours
  // below absolute zero. Staircases without cull faces can mask this defect.
  const models = bundle.toString("utf8", 0, start);
  const cutoff = /\.position\.y<0\)continue/g;
  if (models.match(cutoff)?.length !== 2) throw Error("Unexpected viewer floor checks.");
  const parts = [
    Buffer.from(models.replace(cutoff, ".position.y<" + minY + ")continue")),
    air,
    ...javaRegistryParts(models, bundle.subarray(start + guard.length, tail)),
    Buffer.from(dispatch.replace(lookup, "$1.sections[Math.floor(($2-($1.minY||0))/16)]")),
  ];
  return Buffer.concat(
    await Readable.from(parts)
      .pipe(createGzip({ level: 1 }))
      .toArray(),
  );
}

/**
 * The pinned viewer's webpack bundle includes both minecraft-data editions.
 * Keep every PC registry (the mesh library also uses another version's tints)
 * and shared modules. Omit only JSON factories exclusive to the Bedrock table.
 * Slice bytes rather than decoding 60 MB or rewriting a vendor file in place.
 */
function javaRegistryParts(header: string, body: Buffer): Buffer[] {
  const pc = header.indexOf(".exports={pc:{");
  const bedrock = header.indexOf("},bedrock:{", pc);
  const end = header.indexOf("}}},", bedrock);
  if (pc < 0 || bedrock < 0 || end < 0) throw Error("Unexpected viewer registry table.");
  const imports = (table: string) =>
    [...table.matchAll(/get \w+\(\)\{return \w+\((\d+)\)\}/g)].map((match) => match[1]!);
  const excluded = new Set(imports(header.slice(bedrock, end + 3)));
  const retained = imports(header.slice(pc, bedrock));
  if (!retained.length || !excluded.size) throw Error("Missing viewer registry imports.");
  for (const id of retained) excluded.delete(id);

  const parts: Buffer[] = [];
  const factory = Buffer.from(':e=>{"use strict";e.exports=JSON.parse(\'');
  const delimiter = Buffer.from("')},");
  let cursor = 0;
  let offset = body.indexOf(factory);
  while (offset !== -1 && excluded.size) {
    const id = /,(\d+)$/.exec(body.toString("ascii", Math.max(0, offset - 16), offset))?.[1];
    offset += factory.length;
    if (id && excluded.delete(id)) {
      const stop = body.indexOf(delimiter, offset);
      if (stop === -1) throw Error("Incomplete viewer registry factory.");
      parts.push(body.subarray(cursor, offset - factory.length - id.length));
      cursor = stop + delimiter.length;
      offset = cursor;
    }
    offset = body.indexOf(factory, offset);
  }
  if (excluded.size) throw Error("Unexpected viewer registry layout.");
  parts.push(body.subarray(cursor));
  return parts;
}
