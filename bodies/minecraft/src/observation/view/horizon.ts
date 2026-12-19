import type { Bot } from "mineflayer";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  position,
  channel,
  init,
  key,
  parse,
  plan,
  request,
  type Tile,
  type Focus,
  type Limit,
} from "./horizon_protocol.js";

export interface HorizonOptions {
  directory?: string;
  dimension: string;
  offered: boolean;
}
type Surface = Tile & { stamp: number; pixels: Buffer };
type Job = Tile & { distance: number };
type Pending = { tile: Job; started: number; cached?: Surface };

class Cache {
  private keys = new Set<string>();
  private ready: Promise<void>;
  constructor(private dir: string) {
    this.ready = this.scan().catch(() => {});
  }
  private async scan() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.keys = new Set((await readdir(this.dir)).filter((k) => /^-?\d+,-?\d+$/.test(k)));
  }
  async read(tile: Tile) {
    await this.ready;
    if (!this.keys.has(key(tile))) return;
    const file = await readFile(join(this.dir, key(tile))).catch(() => null);
    if (!file || file.length !== 5128) return;
    const stamp = Number(file.readBigInt64BE());
    if (Number.isSafeInteger(stamp) && stamp > 0 && stamp < Date.now() + 60000)
      return { ...tile, stamp, pixels: file.subarray(8) };
  }
  async save(tile: Surface) {
    await this.ready;
    const id = key(tile);
    this.keys.delete(id);
    this.keys.add(id);
    if (this.keys.size > 4096) {
      const old = this.keys.values().next().value!;
      this.keys.delete(old);
      await rm(join(this.dir, old), { force: true });
    }
    const data = Buffer.alloc(5128);
    data.writeBigInt64BE(BigInt(tile.stamp));
    tile.pixels.copy(data, 8);
    const path = join(this.dir, id),
      temp = path + "." + randomUUID();
    try {
      await writeFile(temp, data, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }
}

const counters = new WeakMap<Bot, number>();
export class Horizon {
  private limits?: Limit;
  private level?: string;
  private cache?: Cache;
  private focus?: Focus;
  private queue: Job[] = [];
  private pending = new Map<number, Pending>();
  private fragments = new Map<number, Buffer[]>();
  private surfaces = new Map<string, Surface & { empty: boolean }>();
  private work: { data: Buffer; tile: Tile }[] = [];
  private worker?: Worker;
  private timer?: NodeJS.Timeout;
  private until = 0;
  private next = 0;
  private reconsider = 0;
  private priming = true;
  private started = false;
  private closed = false;

  private sent = new Map<string, string>();
  readonly stats = { requests: 0, bytes: 0, hits: 0, decoded: 0, rejected: 0, updates: 0 };
  constructor(
    private bot: Bot,
    private options: HorizonOptions,
  ) {
    bot._client.on("custom_payload", this.receive);
    if (options.offered) this.start();
  }
  private write(data: Buffer) {
    this.bot._client.write("custom_payload", { channel, data });
  }
  private start() {
    if (this.closed || this.started) return;
    this.started = true;
    try {
      this.bot._client.write("custom_payload", { channel: "minecraft:register", data: Buffer.from(channel) });
      for (const message of init(this.options.dimension)) this.write(message);
    } catch {
      this.close();
    }
  }
  private receive = (packet: { channel: string; data: unknown }) => {
    if (this.closed) return;
    if (packet.channel === "minecraft:register" || packet.channel === "minecraft:unregister") {
      const names = Buffer.isBuffer(packet.data) ? packet.data.toString().split("\0") : packet.data;
      if (Array.isArray(names) && names.includes(channel)) {
        if (packet.channel === "minecraft:register") this.start();
        else this.close();
      }
      return;
    }
    if (!this.started || packet.channel !== channel || !Buffer.isBuffer(packet.data)) return;
    this.stats.bytes += packet.data.length;
    const rate = this.limits?.bandwidth;
    if (rate && rate > 0)
      this.next = Math.max(Date.now(), this.next) + (packet.data.length * 1000) / (1024 * rate);
    try {
      const m = parse(packet.data);
      if (!m) return;
      switch (m.type) {
        case "unsupported":
          this.close();
          return;
        case "config":
          if (m.limit <= 0 || m.radius <= 0) {
            this.close();
            return;
          }
          this.limits = m;
          this.refresh();
          return;
        case "level": {
          if (m.dimension !== this.options.dimension || (this.level && this.level !== m.level)) return;
          if (this.level === m.level) return;
          this.level = m.level;
          if (this.options.directory) {
            const scope = createHash("sha256")
              .update(JSON.stringify([15, 1, m.server, m.level, m.dimension]))
              .digest("hex");
            this.cache = new Cache(join(this.options.directory, scope));
          }
          if (!this.focus && this.bot.entity?.position) {
            const { position, yaw } = this.bot.entity;
            this.focus = { x: position.x, z: position.z, yaw };
            this.until = Date.now() + 8000;
          }
          this.refresh();
          return;
        }
        case "part": {
          if (!this.level || !this.limits) return;
          if (m.first && this.fragments.size >= 8) this.fragments.delete(this.fragments.keys().next().value!);
          const chunks = m.first ? [] : this.fragments.get(m.buffer);
          if (
            !chunks ||
            chunks.length >= 64 ||
            m.bytes.length > 1048576 ||
            chunks.reduce((s, b) => s + b.length, 0) + m.bytes.length > 1048576
          ) {
            this.fragments.delete(m.buffer);
            return;
          }
          chunks.push(m.bytes);
          this.fragments.set(m.buffer, chunks);
          return;
        }
        case "error":
          if (this.pending.delete(m.id)) this.stats.rejected++;
          return;
        case "reply":
        case "update": {
          const pending = m.type === "reply" ? this.pending.get(m.id) : undefined;
          if (m.type === "reply") this.pending.delete(m.id);
          if (m.buffer === undefined) {
            if (pending?.cached) {
              this.put(pending.cached);
              this.stats.hits++;
            }
            return;
          }
          const chunks = this.fragments.get(m.buffer);
          this.fragments.delete(m.buffer);
          if (!chunks || !this.limits || !this.focus) return;
          const data = Buffer.concat(chunks),
            tile = position(data);
          if (m.type === "reply" && (!pending || key(pending.tile) !== key(tile))) return;
          if (m.type === "update") {
            if (m.level !== this.level || !this.limits.updates || !this.surfaces.has(key(tile))) return;
            this.stats.updates++;
          }
          if (
            this.work.length >= 12 ||
            Math.hypot(tile.x * 64 + 32 - this.focus.x, tile.z * 64 + 32 - this.focus.z) >
              this.limits.radius * 16
          )
            return;
          this.work.push({ tile, data });
          if (this.work.length === 1) this.decode();
          return;
        }
      }
    } catch {
      this.stats.rejected++;
    }
  };
  private decode() {
    if (this.closed || !this.work.length) return;
    if (!this.worker) {
      this.worker = new Worker(
        new URL(import.meta.url.endsWith(".ts") ? "./horizon_terrain.ts" : "./horizon_terrain.js", import.meta.url),
        { workerData: "terrain" },
      );
      this.worker.unref();
      this.worker.on("error", () => this.close());
      this.worker.on("message", (bytes?: Uint8Array) => {
        const current = this.work.shift();
        if (!current || this.closed) return;
        if (bytes && bytes.length === 5120) {
          const stamp = Number(current.data.readBigInt64BE(current.data.length - 8));
          const surface = { ...current.tile, stamp, pixels: Buffer.from(bytes) };
          if (Number.isSafeInteger(stamp) && stamp > 0 && this.put(surface)) {
            this.stats.decoded++;
            void this.cache?.save(surface).catch(() => {});
          }
        } else this.stats.rejected++;
        this.decode();
      });
    }
    this.worker.postMessage(this.work[0]!.data);
  }
  private put(surface: Surface) {
    const k = key(surface),
      old = this.surfaces.get(k);
    if (old && old.stamp >= surface.stamp) return false;
    this.surfaces.set(k, { ...surface, empty: !surface.pixels.some(Boolean) });
    if (this.surfaces.size > 3500) this.surfaces.delete(this.surfaces.keys().next().value!);
    return true;
  }
  private refresh() {
    if (!this.focus || !this.level || !this.limits || this.closed) return;
    this.queue = plan(this.focus, this.limits);
    this.reconsider = Date.now() + 30000;
    if (this.priming) this.queue = this.queue.slice(0, 16);

    if (!this.timer) this.timer = setInterval(() => this.pump(), 100).unref();
    this.pump();
  }
  private pump() {
    const now = Date.now();
    for (const [id, job] of this.pending) if (now - job.started > 8000) this.pending.delete(id);
    if (now > this.until || !this.queue.length) {
      if (!this.pending.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      return;
    }
    const c = this.limits!;
    while (this.queue.length && now >= this.next && this.pending.size < c.limit && this.work.length < 6) {
      const tile = this.queue.shift()!;
      if (
        this.surfaces.has(key(tile)) ||
        this.work.some((j) => key(j.tile) === key(tile)) ||
        [...this.pending.values()].some((j) => key(j.tile) === key(tile))
      )
        continue;
      const id = (counters.get(this.bot) ?? 0) + 1;
      counters.set(this.bot, id);
      const job: Pending = { tile, started: now };
      this.pending.set(id, job);
      const send = (cached?: Surface) => {
        if (this.closed || !this.pending.has(id)) return;
        job.cached = cached;
        try {
          this.write(request(id, this.level!, tile, cached?.stamp));
          this.stats.requests++;
        } catch {
          this.close();
        }
      };
      if (this.cache && tile.distance <= c.sync * 16 && this.pending.size <= c.syncLimit)
        void this.cache.read(tile).then(send, () => send());
      else send();
    }
  }
  resetClient() {
    this.sent.clear();
  }
  frame(focus: Focus) {
    if (this.closed) return;
    const now = Date.now();
    const p = this.focus;
    this.until = now + 45000;
    if (
      this.priming ||
      !p ||
      (!this.timer && (this.queue.length || now > this.reconsider)) ||
      Math.hypot(p.x - focus.x, p.z - focus.z) > 24 ||
      Math.cos(p.yaw - focus.yaw) < 0.94
    ) {
      this.priming = false;
      this.focus = focus;
      this.refresh();
    }
    if (!this.limits || !this.level) return;
    const next = new Map<string, string>();
    const add: { x: number; z: number; step: number; bytes: string }[] = [];
    let farthest = 0;
    for (const [k, s] of this.surfaces) {
      const dx = s.x * 64 + 32 - focus.x,
        dz = s.z * 64 + 32 - focus.z;
      const distance = Math.hypot(dx, dz);
      if (
        s.empty ||
        distance > this.limits.radius * 16 ||
        -dx * Math.sin(focus.yaw) - dz * Math.cos(focus.yaw) < distance * 0.45 - 66
      )
        continue;
      const step = distance < 160 ? 2 : distance < 320 ? 4 : distance < 672 ? 8 : 16;
      const tag = s.stamp + "@" + step;
      next.set(k, tag);
      farthest = Math.max(farthest, Math.floor(distance));
      if (this.sent.get(k) !== tag) add.push({ x: s.x, z: s.z, step, bytes: sample(s.pixels, step) });
    }
    const remove = [...this.sent.keys()].filter((k) => !next.has(k));
    this.sent = next;
    return { add, remove, floor: (this.bot.game as { minY?: number }).minY ?? 0, count: next.size, farthest };
  }
  close() {
    this.closed = true;
    this.bot._client.off("custom_payload", this.receive);
    clearInterval(this.timer);
    void this.worker?.terminate();
    this.pending.clear();
    this.fragments.clear();
    this.work = [];
    this.surfaces.clear();
    this.sent.clear();
  }
}

function sample(source: Buffer, step: number) {
  if (step === 2) return source.toString("base64");
  const size = 64 / step,
    stride = step / 2;
  const out = Buffer.alloc(5 * size * size);
  for (let x = 0; x < size; x++)
    for (let z = 0; z < size; z++) {
      let top = 0,
        best = -1;
      for (let a = 0; a < stride; a++)
        for (let b = 0; b < stride; b++) {
          const offset = ((x * stride + a) * 32 + z * stride + b) * 5;
          const h = source.readUInt16BE(offset);
          if (h > top) {
            best = offset;
            top = h;
          }
        }
      if (best >= 0) source.copy(out, (x * size + z) * 5, best, best + 5);
    }
  return out.toString("base64");
}
