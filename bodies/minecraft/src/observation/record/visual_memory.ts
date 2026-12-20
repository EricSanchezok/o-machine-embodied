import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface EyeView {
  appearance?: {
    skin: "slim" | "classic" | "unavailable";
    equipment: ReturnType<typeof import("../view/appearance.js").equipment>;
  };
  coverage?: { near_columns?: number; distant: "approximate" | "unverified" | "missing" };
  terrain?: { visible?: boolean; sections: number; outer_section_blocks: number; detail: string };
  eyePos: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  capturedAtMs: number;
  verticalFov: number;
  aspect: number;
  region: [number, number, number, number];
}

export const viewId = /^v_[0-9a-f]{32}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const SHORT_LIFE_MS = 120_000;
const RECENT_LIMIT = 6;
const SAVED_LIMIT = 24;

export interface VisualRecord {
  id: string;
  eye: EyeView;
  width: number;
  height: number;
  jpeg: Buffer;
  coverage: unknown;
  revision: number;
  world: number;
  connection: number;
}

/** Recent views have no list API. The owning agent gets the opaque reference
 * with the picture and may deliberately retain it in its own project notes. */
export class VisualMemory {
  private readonly recent = new Map<string, VisualRecord>();
  private epoch = 0;

  reset() {
    this.epoch++;
    this.recent.clear();
  }

  get generation() {
    return this.epoch;
  }

  private expire() {
    const now = Date.now();
    for (const [id, view] of this.recent) {
      if (now - view.eye.capturedAtMs > SHORT_LIFE_MS) this.recent.delete(id);
    }
  }

  record(input: Omit<VisualRecord, "id">): VisualRecord {
    if (!input.jpeg.length || input.jpeg.length > MAX_BYTES)
      throw Error("View too large. Use a smaller region.");
    this.expire();
    const item = { ...input, id: "v_" + randomUUID().replaceAll("-", "") };
    this.recent.set(item.id, item);
    while (this.recent.size > RECENT_LIMIT) this.recent.delete(this.recent.keys().next().value!);
    return item;
  }

  async find(id: string, directory?: string): Promise<VisualRecord | undefined> {
    if (!viewId.test(id)) return;
    this.expire();
    const current = this.recent.get(id);
    if (current || !directory) return current;
    const epoch = this.epoch;
    try {
      const raw = await readFile(join(directory, id), "utf8");
      if (epoch !== this.epoch || raw.length > MAX_BYTES * 1.5) return;
      const item = JSON.parse(raw);
      if (item.id !== id || !Number.isFinite(item.eye?.capturedAtMs)) return;
      return { ...item, jpeg: Buffer.from(item.jpeg, "base64") };
    } catch {
      return;
    }
  }

  private writes = Promise.resolve();

  private serialize(action: () => Promise<void>) {
    const epoch = this.epoch;
    const next = this.writes.then(() => {
      if (epoch !== this.epoch) throw Error("Session changed before saving.");
      return action();
    });
    this.writes = next.catch(() => {});
    return next;
  }

  keep(directory: string, id: string) {
    return this.serialize(() => this.save(directory, id));
  }

  private async save(directory: string, id: string) {
    this.expire();
    const view = this.recent.get(id);
    if (!view || !viewId.test(id)) throw Error("Only recent views from this session can be saved.");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const names = (await readdir(directory)).filter((n) => viewId.test(n));
    if (names.includes(id)) return;
    if (names.length >= SAVED_LIMIT) throw Error("Visual album full. Choose a saved view to forget first.");
    if (this.recent.get(id) !== view) throw Error("View expired before saving.");
    const encoded = JSON.stringify({ ...view, jpeg: view.jpeg.toString("base64") });
    const staging = join(directory, randomUUID() + ".tmp");
    try {
      await writeFile(staging, encoded, { mode: 0o600, flag: "wx" });
      this.expire();
      if (this.recent.get(id) !== view) throw Error("View expired before saving.");
      await rename(staging, join(directory, id));
    } finally {
      await unlink(staging).catch(() => {});
    }
  }

  forget(directory: string, id: string) {
    return this.serialize(() => this.remove(directory, id));
  }

  private async remove(directory: string, id: string) {
    if (!viewId.test(id)) throw Error("Invalid view reference.");
    this.recent.delete(id);
    try {
      await unlink(join(directory, id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}
