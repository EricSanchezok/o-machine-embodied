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
    bundle.subarray(start + guard.length, tail),
    Buffer.from(dispatch.replace(lookup, "$1.sections[Math.floor(($2-($1.minY||0))/16)]")),
  ];
  return Buffer.concat(
    await Readable.from(parts)
      .pipe(createGzip({ level: 1 }))
      .toArray(),
  );
}

/** The companion addColumn and removeColumn loops in the same MIT viewer
 * hard-code 0..255. Bind both to the connected dimension, including negative Y. */
export async function viewerEntry(minY = -64, height = 384): Promise<string> {
  if (
    !Number.isSafeInteger(minY) ||
    !Number.isSafeInteger(height) ||
    minY % 16 ||
    height % 16 ||
    height <= 0 ||
    height > 4096
  )
    throw Error("Invalid world dimensions.");
  const source = await readFile(require.resolve("prismarine-viewer/public/index.js"), "utf8");
  const loops = /for\(let (\w+)=0;\1<256;\1\+=16\)/g;
  if (source.match(loops)?.length !== 2) throw Error("Unexpected viewer height loops.");
  return source.replace(loops, "for(let $1=" + minY + ";$1<" + (minY + height) + ";$1+=16)");
}
