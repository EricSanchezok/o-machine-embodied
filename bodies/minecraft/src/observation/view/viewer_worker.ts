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
export async function encodeViewerWorker(): Promise<Buffer> {
  const file = require.resolve("prismarine-viewer/public/worker.js");
  const bundle = await readFile(file);
  const guard = Buffer.from('.name.includes("air")');
  const start = bundle.indexOf(guard);
  if (start < 0 || bundle.indexOf(guard, start + guard.length) !== -1) {
    throw new Error(
      "Unexpected viewer air predicate. Review the installed prismarine-viewer worker.",
    );
  }
  const air = Buffer.from(`.name.match(/^(?:${[...AIR_BLOCK_NAMES].join("|")})$/)`);
  // Keep only the compressed response. The uncompressed asset is over 60 MB.
  const parts = [bundle.subarray(0, start), air, bundle.subarray(start + guard.length)];
  return Buffer.concat(
    await Readable.from(parts)
      .pipe(createGzip({ level: 1 }))
      .toArray(),
  );
}
