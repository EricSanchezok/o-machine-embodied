import { createRequire } from "node:module";
import minecraftData from "minecraft-data";
import blocks from "prismarine-block";

const require = createRequire(import.meta.url);
const { supportedVersions } = require("prismarine-viewer/viewer/lib/version") as {
  supportedVersions: string[];
};
// prismarine-chunk stores global palettes as packed, non-spanning longs in its JSON format.
const Bits = require("prismarine-chunk/src/pc/common/BitArrayNoSpan") as {
  fromJson(data: string): { toArray(): number[] };
  fromArray(values: number[], width: number): { toJson(): string };
};

function translatePalette(raw: string, translate: (n: number) => number): string {
  const data = JSON.parse(raw);
  switch (data.type) {
    case "single":
      data.value = translate(data.value);
      break;
    case "indirect":
      data.palette = data.palette.map(translate);
      break;
    case "direct": {
      const mapped = Bits.fromJson(data.data).toArray().map(translate);
      const width = Math.max(
        JSON.parse(data.data).bitsPerValue,
        Math.ceil(Math.log2(1 + Math.max(...mapped))),
      );
      data.data = Bits.fromArray(mapped, width).toJson();
      break;
    }
    default:
      throw Error("Unknown chunk palette format");
  }
  return JSON.stringify(data);
}

/** State IDs are local to a registry, even for adjacent protocol versions.
 * Only the display reads the translated copy. Gameplay always uses the source. */
export class ViewerRegistry {
  readonly version: string;
  private readonly source;
  private readonly target;
  private readonly read;
  private readonly write;
  private readonly translated = new Map<number, number>();
  private readonly missing = new Set<string>();
  private readonly approximate = new Set<string>();
  private skipped = 0;

  constructor(readonly sourceVersion: string) {
    this.source = minecraftData(sourceVersion);
    if (!this.source) throw Error("No block registry for this connection");
    const index = minecraftData.versions.pc;
    const releases = index.filter((v) => supportedVersions.includes(v.minecraftVersion));
    const protocol = this.source.version.version ?? Number.MAX_SAFE_INTEGER;
    const nearest = releases.sort(
      (a, b) => Math.abs(a.version - protocol) - Math.abs(b.version - protocol),
    )[0];
    if (!nearest) throw Error("No renderable block atlas");
    this.version = supportedVersions.includes(sourceVersion) ? sourceVersion : nearest.minecraftVersion;
    this.target = minecraftData(this.version);
    this.read = blocks(sourceVersion);
    this.write = blocks(this.version);
  }

  block = (id: number): number => {
    if (this.translated.has(id)) return this.translated.get(id)!;
    const source = this.source.blocksByStateId[id];
    const name = source?.name ?? "unrecognized";
    const known = this.target.blocksByName[name];
    let result: number;
    if (!known) {
      this.missing.add(name);
      // A missing solid must still occlude the scene, without implying a real material.
      result = (this.target.blocksByName.magenta_concrete ?? this.target.blocksByName.stone)!.defaultState;
    } else if (this.sourceVersion === this.version) {
      result = id;
    } else {
      const properties = this.read.fromStateId(id, 0).getProperties();
      try {
        const shared = Object.fromEntries(
          (known.states ?? []).flatMap(({ name }) => (name in properties ? [[name, properties[name]]] : [])),
        );
        const block = this.write.fromProperties(
          name,
          shared as Parameters<typeof this.write.fromProperties>[1],
          0,
        );
        if (block.name !== name) throw Error("Unsupported state");
        const projected = block.getProperties();
        if (Object.keys(properties).some((k) => String(properties[k]) !== String(projected[k]))) {
          this.approximate.add(name);
        }
        result = block.stateId;
      } catch {
        this.approximate.add(name);
        result = known.defaultState;
      }
    }
    this.translated.set(id, result);
    return result;
  };

  private biome = (id: number): number => {
    const biome = this.source.biomes[id];
    return (biome && this.target.biomesByName[biome.name]?.id) ?? this.target.biomesByName.plains!.id;
  };

  column(raw: string): string {
    const data = JSON.parse(raw);
    // Containers and arbitrary NBT never belong to the scene transport.
    data.blockEntities = {};
    if (this.sourceVersion !== this.version) {
      data.sections = data.sections.map((value: string) => {
        if (!value) return value;
        const section = JSON.parse(value);
        section.data = translatePalette(section.data, this.block);
        return JSON.stringify(section);
      });
      data.biomes = data.biomes.map((value: string) => translatePalette(value, this.biome));
    }
    return JSON.stringify(data);
  }

  noteSkipped() {
    this.skipped++;
  }

  coverage() {
    return {
      source: this.sourceVersion,
      assets: this.version,
      missing: [...this.missing].slice(0, 12),
      approximate: [...this.approximate].slice(0, 12),
      skipped: this.skipped,
    };
  }
}
