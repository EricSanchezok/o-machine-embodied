/**
 * Observation View (`observation/view/player_skins.ts`) — Live Java 1.21.4 Mojang &
 * `SkinsRestorer` player skin decoder and SSRF-safe in-memory PNG cache for the 3D viewer.
 *
 * Responsibility: Decode player `textures` properties (both from `bot.players[name].skinData`
 * and live `player_info` packets sent by `SkinsRestorer`), strictly validate texture URLs
 * against `textures.minecraft.net`, validate PNG payloads, and cache them in bounded RAM.
 * Non-responsibility: Does NOT bind HTTP ports, mutate gameplay state, or touch disk.
 */

import { createHash } from "node:crypto";
import type { Bot } from "mineflayer";

const ALLOWED_SKIN_HOST = "textures.minecraft.net";
const DEFAULT_MAX_CACHE_ENTRIES = 64;
const DEFAULT_MAX_PNG_BYTES = 128 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
const FAILED_URL_RETRY_MS = 30_000;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export interface ResolvedSkinMeta {
  url: string;
  model: "classic" | "slim";
  ver: string;
}

export type SkinFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Validates and normalizes a Minecraft skin texture URL strictly against Mojang's official
 * `textures.minecraft.net` host (upgrading `http:` -> `https:` and rejecting all other hosts,
 * custom ports, credentials, or non-HTTP schemes).
 */
export function normalizeTrustedSkinUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname.toLowerCase() !== ALLOWED_SKIN_HOST) return null;
  if (parsed.port !== "" || parsed.username !== "" || parsed.password !== "") return null;
  if (!parsed.pathname.startsWith("/texture/") || parsed.pathname.length < 16) return null;
  parsed.protocol = "https:";
  return parsed.toString();
}

/** Computes a deterministic 8-hex-character cache-busting version tag for a skin URL. */
export function computeSkinVersion(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 8);
}

/** Verifies the 8-byte PNG file signature (`\x89PNG\r\n\x1a\n`). */
export function isPngBuffer(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (buf[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Extracts and validates a skin URL from raw Java Edition `GameProfile` properties
 * (either array `[{ name: "textures", value: "<base64>" }]` or keyed object `{ textures: ... }`).
 */
export function extractSkinUrlFromProperties(
  properties: unknown,
): ResolvedSkinMeta | null {
  if (!properties || typeof properties !== "object") return null;
  let encodedValue: string | null = null;
  if (Array.isArray(properties)) {
    for (const entry of properties) {
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { name?: unknown }).name === "textures" &&
        typeof (entry as { value?: unknown }).value === "string"
      ) {
        encodedValue = (entry as { value: string }).value;
        break;
      }
    }
  } else {
    const rec = properties as Record<string, unknown>;
    const tex = rec["textures"];
    if (typeof tex === "string") {
      encodedValue = tex;
    } else if (tex && typeof tex === "object" && typeof (tex as { value?: unknown }).value === "string") {
      encodedValue = (tex as { value: string }).value;
    }
  }
  if (!encodedValue) return null;

  try {
    const decoded = Buffer.from(encodedValue, "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as {
      textures?: {
        SKIN?: {
          url?: unknown;
          metadata?: { model?: unknown };
        };
      };
    };
    const skin = parsed?.textures?.SKIN;
    const normalized = normalizeTrustedSkinUrl(skin?.url);
    if (!normalized) return null;
    const model = skin?.metadata?.model === "slim" ? "slim" : "classic";
    return { url: normalized, model, ver: computeSkinVersion(normalized) };
  } catch {
    return null;
  }
}

interface MineflayerPlayerLike {
  username?: string;
  uuid?: string;
  skinData?: { url?: unknown; model?: unknown } | null;
  profile?: { properties?: unknown } | null;
  properties?: unknown;
}

/** Reads the live decoded skin URL for `username` from `bot.players`. */
export function readPlayerSkinUrl(bot: Bot, username: string): ResolvedSkinMeta | null {
  const players = (bot.players ?? {}) as Record<string, MineflayerPlayerLike | undefined>;
  const targetLower = username.toLowerCase();
  const entry =
    players[username] ??
    Object.values(players).find(
      (p) => typeof p?.username === "string" && p.username.toLowerCase() === targetLower,
    );
  if (!entry) return null;

  const directUrl = normalizeTrustedSkinUrl(entry.skinData?.url);
  if (directUrl) {
    const model = entry.skinData?.model === "slim" ? "slim" : "classic";
    return { url: directUrl, model, ver: computeSkinVersion(directUrl) };
  }

  return (
    extractSkinUrlFromProperties(entry.profile?.properties) ??
    extractSkinUrlFromProperties(entry.properties)
  );
}

/**
 * Bounded, SSRF-safe in-memory player skin cache supporting live `SkinsRestorer` updates via
 * `player_info` packets and instant localhost delivery to the 3D WebGL viewer.
 */
export class PlayerSkinCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly fetcher: SkinFetcher;

  private readonly playerSkins = new Map<string, ResolvedSkinMeta>();
  private readonly uuidToUserLower = new Map<string, string>();
  private readonly pngByUrl = new Map<string, Buffer>();
  private readonly inFlight = new Map<string, Promise<Buffer | null>>();
  private readonly failedUntil = new Map<string, number>();

  constructor(options?: {
    maxEntries?: number;
    maxBytes?: number;
    timeoutMs?: number;
    fetcher?: SkinFetcher;
  }) {
    this.maxEntries = Math.max(4, options?.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
    this.maxBytes = Math.max(4096, options?.maxBytes ?? DEFAULT_MAX_PNG_BYTES);
    this.timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
    this.fetcher = options?.fetcher ?? ((input, init) => fetch(input, init));
  }

  /** Records a player's latest trusted skin metadata and asynchronously pre-warms its PNG. */
  recordSkin(username: string, meta: ResolvedSkinMeta, uuid?: string): void {
    const key = username.toLowerCase();
    if (uuid) this.uuidToUserLower.set(uuid.toLowerCase(), key);
    const prev = this.playerSkins.get(key);
    this.playerSkins.set(key, meta);
    if (!prev || prev.url !== meta.url || !this.pngByUrl.has(meta.url)) {
      void this.warmUrl(meta.url);
    }
  }

  /** Scans all currently tracked players on `bot.players` and pre-warms their skins. */
  observeBotPlayers(bot: Bot): void {
    const players = (bot.players ?? {}) as Record<string, MineflayerPlayerLike | undefined>;
    for (const [mapName, entry] of Object.entries(players)) {
      const username = entry?.username || mapName;
      if (!username) continue;
      if (entry?.uuid) {
        this.uuidToUserLower.set(entry.uuid.toLowerCase(), username.toLowerCase());
      }
      const meta = readPlayerSkinUrl(bot, username);
      if (meta) {
        this.recordSkin(username, meta, entry?.uuid);
      }
    }
  }

  /**
   * Handles raw Java 1.21.4 `player_info` packets (including live `SkinsRestorer` skin switches
   * that re-add a player profile with updated Base64 `textures` properties).
   */
  handlePlayerInfoPacket(packet: unknown, bot?: Bot): void {
    if (!packet || typeof packet !== "object") return;
    const data = (packet as { data?: unknown }).data;
    if (!Array.isArray(data)) return;
    for (const row of data) {
      if (!row || typeof row !== "object") continue;
      const rec = row as {
        uuid?: unknown;
        UUID?: unknown;
        name?: unknown;
        properties?: unknown;
        player?: { name?: unknown; properties?: unknown };
      };
      const uuid =
        typeof rec.uuid === "string"
          ? rec.uuid
          : typeof rec.UUID === "string"
            ? rec.UUID
            : undefined;
      const rawName =
        typeof rec.player?.name === "string"
          ? rec.player.name
          : typeof rec.name === "string"
            ? rec.name
            : undefined;

      let resolvedName = rawName;
      if (!resolvedName && uuid) {
        resolvedName = this.uuidToUserLower.get(uuid.toLowerCase());
        if (!resolvedName && bot?.players) {
          for (const p of Object.values(bot.players as Record<string, MineflayerPlayerLike>)) {
            if (p?.uuid && p.uuid.toLowerCase() === uuid.toLowerCase() && p.username) {
              resolvedName = p.username;
              break;
            }
          }
        }
      }
      if (!resolvedName) continue;
      if (uuid) this.uuidToUserLower.set(uuid.toLowerCase(), resolvedName.toLowerCase());

      const meta =
        extractSkinUrlFromProperties(rec.player?.properties) ??
        extractSkinUrlFromProperties(rec.properties);
      if (meta) {
        this.recordSkin(resolvedName, meta, uuid);
      }
    }
  }

  /** Returns the active skin version hash for `username` (and lazily pre-warms if newly seen). */
  getSkinVersion(bot: Bot, username: string): string | null {
    const key = username.toLowerCase();
    const live = readPlayerSkinUrl(bot, username);
    if (live) {
      const existing = this.playerSkins.get(key);
      if (!existing || existing.url !== live.url) {
        this.recordSkin(username, live);
      }
      return live.ver;
    }
    return this.playerSkins.get(key)?.ver ?? null;
  }

  /** Fetches (or returns cached) validated PNG bytes for `username`'s active skin. */
  async getSkinPng(bot: Bot, username: string): Promise<{ png: Buffer; ver: string; model: ResolvedSkinMeta["model"] } | null> {
    const key = username.toLowerCase();
    const live = readPlayerSkinUrl(bot, username);
    if (live) {
      this.playerSkins.set(key, live);
    }
    const meta = live ?? this.playerSkins.get(key);
    if (!meta) return null;
    const png = await this.warmUrl(meta.url);
    return png ? { png, ver: meta.ver, model: meta.model } : null;
  }

  /** Pre-warms and caches a validated PNG buffer for a trusted `textures.minecraft.net` URL. */
  async warmUrl(rawUrl: string): Promise<Buffer | null> {
    const url = normalizeTrustedSkinUrl(rawUrl);
    if (!url) return null;

    const cached = this.pngByUrl.get(url);
    if (cached) {
      // Refresh LRU position.
      this.pngByUrl.delete(url);
      this.pngByUrl.set(url, cached);
      return cached;
    }

    const failedAt = this.failedUntil.get(url);
    if (failedAt !== undefined && Date.now() < failedAt) {
      return null;
    }

    const pending = this.inFlight.get(url);
    if (pending) return pending;

    const task = this.fetchAndValidatePng(url).finally(() => {
      this.inFlight.delete(url);
    });
    this.inFlight.set(url, task);
    return task;
  }

  private async fetchAndValidatePng(url: string): Promise<Buffer | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetcher(url, {
        signal: controller.signal,
        redirect: "error",
      });
      if (!res.ok) {
        this.failedUntil.set(url, Date.now() + FAILED_URL_RETRY_MS);
        return null;
      }
      const declaredLength = Number(res.headers?.get("content-length") ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
        this.failedUntil.set(url, Date.now() + FAILED_URL_RETRY_MS);
        return null;
      }
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > this.maxBytes) {
        this.failedUntil.set(url, Date.now() + FAILED_URL_RETRY_MS);
        return null;
      }
      const buf = Buffer.from(arr);
      if (!isPngBuffer(buf)) {
        this.failedUntil.set(url, Date.now() + FAILED_URL_RETRY_MS);
        return null;
      }
      this.failedUntil.delete(url);
      this.putCachedPng(url, buf);
      return buf;
    } catch {
      this.failedUntil.set(url, Date.now() + FAILED_URL_RETRY_MS);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private putCachedPng(url: string, buf: Buffer): void {
    if (this.pngByUrl.has(url)) this.pngByUrl.delete(url);
    this.pngByUrl.set(url, buf);
    while (this.pngByUrl.size > this.maxEntries) {
      const oldestKey = this.pngByUrl.keys().next().value;
      if (oldestKey === undefined) break;
      this.pngByUrl.delete(oldestKey);
    }
  }

  getCachedCount(): number {
    return this.pngByUrl.size;
  }

  clear(): void {
    this.playerSkins.clear();
    this.uuidToUserLower.clear();
    this.pngByUrl.clear();
    this.inFlight.clear();
    this.failedUntil.clear();
  }
}
