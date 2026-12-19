/**
 * Observation Record (`observation/record/world_record.ts`) — Observed spatial facts across a
 * session: named landmarks (distinguished by `kind`), bounded last-seen player locations, and
 * inspected container contents.
 *
 * Responsibility: Persist factual world records gathered from observation, actions (placed
 * stations), or Brain-pinned waypoints so projection and action modules can query them uniformly.
 * Non-responsibility: Does NOT store Cerebellum tabu/outcomes (`policy/cerebellum/option_history.ts`)
 * or unreachable block filters (`action/reachability.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";
import { formatBlockKey } from "../../shared/coords.js";

const MAX_PLAYER_LANDMARKS = 64;

export interface LandmarkRecord {
  name: string;
  pos: Vec3;
  kind: "spawn" | "shelter" | "waypoint" | "player_last_seen" | "death" | "station" | "portal";
  note?: string;
  updatedAtMs: number;
}

export interface PortalLinkRecord {
  id: string;
  kind: "nether" | "end";
  overworldPos: Vec3 | null;
  netherPos: Vec3 | null;
  endPos: Vec3 | null;
  updatedAtMs: number;
}

export interface ContainerRecord {
  key: string;
  pos: Vec3;
  otherHalfPos?: Vec3;
  items: Record<string, number>;
  signLines?: string[];
  label?: string;
  customName?: string;
  updatedAtMs: number;
}

export interface ActiveFurnaceRecord {
  key: string;
  pos: Vec3;
  station: "furnace" | "blast_furnace" | "smoker";
  input: string;
  output: string;
  remainingInput: number;
  startedAtMs: number;
  estimatedReadyAtMs: number;
}

export interface VillagerTradeOffer {
  index: number;
  input1: { name: string; baseCount: number; netCount: number };
  input2?: { name: string; count: number };
  output: {
    name: string;
    count: number;
    custom_name?: string;
    enchants?: Array<{ name: string; level: number }>;
    potion?: string;
  };
  uses: number;
  maxUses: number;
  disabled: boolean;
  xp: number;
  specialPrice: number;
  demand: number;
  priceMultiplier: number;
}

export interface VillagerArchiveRecord {
  uuid: string;
  entityId: number;
  isWanderingTrader: boolean;
  profession: string;
  biome: string;
  level: number;
  experience: number;
  canRestock: boolean;
  lastPos: Vec3;
  offers: VillagerTradeOffer[];
  updatedAtMs: number;
}

export interface ActiveBrewingStandRecord {
  key: string;
  pos: Vec3;
  targetPotion: string;
  containerKind: "potion" | "splash_potion" | "lingering_potion";
  remainingSteps: string[];
  currentIngredient: string | null;
  bottleCount: number;
  fuelRemaining: number;
  startedAtMs: number;
  estimatedReadyAtMs: number;
}

export class WorldRecord {
  private readonly landmarks = new Map<string, LandmarkRecord>();
  private readonly containers = new Map<string, ContainerRecord>();
  private readonly portalLinks = new Map<string, PortalLinkRecord>();
  private readonly activeFurnaces = new Map<string, ActiveFurnaceRecord>();
  private readonly villagers = new Map<string, VillagerArchiveRecord>();
  private readonly activeBrewingStands = new Map<string, ActiveBrewingStandRecord>();

  reset(preservePortalLinks = false): void {
    this.landmarks.clear();
    this.containers.clear();
    this.activeFurnaces.clear();
    this.villagers.clear();
    this.activeBrewingStands.clear();
    if (!preservePortalLinks) {
      this.portalLinks.clear();
    }
  }

  setLandmark(
    name: string,
    position: Vec3,
    kind: LandmarkRecord["kind"],
    note?: string,
    observedAtMs = unixNowMs(),
  ): LandmarkRecord {
    const key = normalizeLandmarkKey(name);
    const record: LandmarkRecord = {
      name: key,
      pos: position.floored(),
      kind,
      note,
      updatedAtMs: Number.isFinite(observedAtMs) && observedAtMs > 0 ? observedAtMs : 0,
    };
    this.landmarks.delete(key);
    this.landmarks.set(key, record);
    if (kind === "player_last_seen") {
      this.prunePlayerLandmarks();
    }
    return record;
  }

  private prunePlayerLandmarks(): void {
    const playerKeys: string[] = [];
    for (const [key, rec] of this.landmarks) {
      if (rec.kind === "player_last_seen") playerKeys.push(key);
    }
    while (playerKeys.length > MAX_PLAYER_LANDMARKS) {
      const oldest = playerKeys.shift();
      if (oldest) this.landmarks.delete(oldest);
    }
  }

  getLandmark(name: string): LandmarkRecord | undefined {
    return this.landmarks.get(normalizeLandmarkKey(name));
  }

  removeLandmark(name: string): boolean {
    return this.landmarks.delete(normalizeLandmarkKey(name));
  }

  listLandmarks(): LandmarkRecord[] {
    return [...this.landmarks.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  recordPlayerSeen(username: string, position: Vec3): void {
    this.setLandmark(`player_${username}`, position, "player_last_seen", `Last seen ${username}`);
  }

  forgetContainer(position: Vec3): void {
    this.containers.delete(formatBlockKey(position));
  }

  unloadColumn(x: number, z: number): void {
    for (const [key, { pos }] of this.containers) {
      if (Math.floor(pos.x / 16) === x && Math.floor(pos.z / 16) === z) this.containers.delete(key);
    }
    for (const [key, { pos }] of this.activeFurnaces) {
      if (Math.floor(pos.x / 16) === x && Math.floor(pos.z / 16) === z) {
        this.activeFurnaces.delete(key);
      }
    }
    for (const [key, { pos }] of this.activeBrewingStands) {
      if (Math.floor(pos.x / 16) === x && Math.floor(pos.z / 16) === z) {
        this.activeBrewingStands.delete(key);
      }
    }
  }

  /**
   * Records observed item counts inside a container (chest, barrel, shulker box) at `position`.
   * Preserves previously discovered physical sign and custom-name metadata unless overridden.
   */
  recordContainerContents(
    position: Vec3,
    items: Record<string, number>,
    meta?: {
      otherHalfPos?: Vec3;
      signLines?: string[];
      label?: string;
      customName?: string;
    },
  ): void {
    const floored = position.floored();
    const key = formatBlockKey(floored);
    const prev = this.containers.get(key);
    if (meta?.otherHalfPos) {
      const otherKey = formatBlockKey(meta.otherHalfPos.floored());
      if (otherKey !== key) this.containers.delete(otherKey);
    }
    this.containers.set(key, {
      key,
      pos: floored,
      otherHalfPos: meta?.otherHalfPos?.floored() ?? prev?.otherHalfPos,
      items: { ...items },
      signLines: meta?.signLines ?? prev?.signLines,
      label: meta?.label ?? prev?.label,
      customName: meta?.customName ?? prev?.customName,
      updatedAtMs: unixNowMs(),
    });
  }

  getContainerAt(position: Vec3): ContainerRecord | undefined {
    const floored = position.floored();
    const direct = this.containers.get(formatBlockKey(floored));
    if (direct) return direct;
    for (const rec of this.containers.values()) {
      if (rec.otherHalfPos && rec.otherHalfPos.equals(floored)) return rec;
    }
    return undefined;
  }

  listKnownContainers(): ContainerRecord[] {
    return [...this.containers.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  /** Aggregates item totals across all remembered shared containers within `maxDistance` (if given). */
  getAggregateContainerStock(origin?: Vec3, maxDistance?: number): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const rec of this.containers.values()) {
      if (origin && maxDistance !== undefined && rec.pos.distanceTo(origin) > maxDistance) {
        continue;
      }
      for (const [name, qty] of Object.entries(rec.items)) {
        if (qty > 0) totals[name] = (totals[name] ?? 0) + qty;
      }
    }
    return totals;
  }

  recordActiveFurnace(
    pos: Vec3,
    station: "furnace" | "blast_furnace" | "smoker",
    input: string,
    output: string,
    remainingInput: number,
  ): ActiveFurnaceRecord {
    const floored = pos.floored();
    const key = formatBlockKey(floored);
    const now = unixNowMs();
    const msPerItem = station === "blast_furnace" || station === "smoker" ? 5_000 : 10_000;
    const record: ActiveFurnaceRecord = {
      key,
      pos: floored,
      station,
      input,
      output,
      remainingInput: Math.max(0, remainingInput),
      startedAtMs: now,
      estimatedReadyAtMs: now + Math.max(1, remainingInput) * msPerItem,
    };
    this.activeFurnaces.set(key, record);
    return record;
  }

  clearActiveFurnace(pos: Vec3): void {
    this.activeFurnaces.delete(formatBlockKey(pos.floored()));
  }

  listActiveFurnaces(): ActiveFurnaceRecord[] {
    return [...this.activeFurnaces.values()].sort(
      (a, b) => a.estimatedReadyAtMs - b.estimatedReadyAtMs,
    );
  }

  /** Persists a villager's or wandering trader's decoded 1.21.4 trade table keyed by entity UUID. */
  recordVillagerTrades(record: Omit<VillagerArchiveRecord, "updatedAtMs">): VillagerArchiveRecord {
    const entry: VillagerArchiveRecord = {
      ...record,
      lastPos: record.lastPos.floored(),
      offers: record.offers.map((o) => ({
        ...o,
        input1: { ...o.input1 },
        ...(o.input2 ? { input2: { ...o.input2 } } : {}),
        output: {
          ...o.output,
          ...(o.output.enchants ? { enchants: o.output.enchants.map((e) => ({ ...e })) } : {}),
        },
      })),
      updatedAtMs: unixNowMs(),
    };
    this.villagers.set(entry.uuid, entry);
    return entry;
  }

  updateVillagerOfferUses(uuid: string, tradeIndex: number, additionalUses: number): void {
    const rec = this.villagers.get(uuid);
    if (!rec) return;
    const offer = rec.offers.find((o) => o.index === tradeIndex);
    if (!offer) return;
    offer.uses = Math.min(offer.maxUses, offer.uses + Math.max(0, additionalUses));
    if (offer.uses >= offer.maxUses) offer.disabled = true;
    rec.updatedAtMs = unixNowMs();
  }

  getVillagerRecord(uuid: string): VillagerArchiveRecord | undefined {
    return this.villagers.get(uuid);
  }

  listVillagerRecords(): VillagerArchiveRecord[] {
    return [...this.villagers.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  recordActiveBrewingStand(
    entry: Omit<ActiveBrewingStandRecord, "key" | "startedAtMs" | "estimatedReadyAtMs"> & {
      brewSecondsRemaining?: number;
    },
  ): ActiveBrewingStandRecord {
    const floored = entry.pos.floored();
    const key = formatBlockKey(floored);
    const now = unixNowMs();
    const waitMs = Math.max(0, Math.round((entry.brewSecondsRemaining ?? 20) * 1000));
    const rec: ActiveBrewingStandRecord = {
      key,
      pos: floored,
      targetPotion: entry.targetPotion,
      containerKind: entry.containerKind,
      remainingSteps: [...entry.remainingSteps],
      currentIngredient: entry.currentIngredient,
      bottleCount: entry.bottleCount,
      fuelRemaining: entry.fuelRemaining,
      startedAtMs: now,
      estimatedReadyAtMs: now + waitMs,
    };
    this.activeBrewingStands.set(key, rec);
    return rec;
  }

  clearActiveBrewingStand(pos: Vec3): void {
    this.activeBrewingStands.delete(formatBlockKey(pos.floored()));
  }

  listActiveBrewingStands(): ActiveBrewingStandRecord[] {
    return [...this.activeBrewingStands.values()].sort(
      (a, b) => a.estimatedReadyAtMs - b.estimatedReadyAtMs,
    );
  }

  findContainerWithItem(itemName: string, origin: Vec3, maxDistance = 28): ContainerRecord | null {
    const matchingContainers = this.listKnownContainers()
      .filter(
        (container) =>
          (container.items[itemName] ?? 0) > 0 && container.pos.distanceTo(origin) <= maxDistance,
      )
      .sort((a, b) => a.pos.distanceTo(origin) - b.pos.distanceTo(origin));
    return matchingContainers[0] ?? null;
  }

  /**
   * Records a paired cross-dimension portal link (Overworld <-> Nether 8:1 or End) so Brain and
   * macro navigation remember linked fast-travel corridors across dimensions.
   */
  recordPortalCrossing(
    fromDimension: string,
    fromPos: Vec3,
    toDimension: string,
    toPos: Vec3,
  ): PortalLinkRecord {
    const norm = (d: string) =>
      d.toLowerCase().includes("nether")
        ? "nether"
        : d.toLowerCase().includes("end")
          ? "end"
          : "overworld";
    const fromDim = norm(fromDimension);
    const toDim = norm(toDimension);
    const kind: "nether" | "end" = fromDim === "end" || toDim === "end" ? "end" : "nether";
    const ow = fromDim === "overworld" ? fromPos.floored() : toDim === "overworld" ? toPos.floored() : null;
    const ne = fromDim === "nether" ? fromPos.floored() : toDim === "nether" ? toPos.floored() : null;
    const en = fromDim === "end" ? fromPos.floored() : toDim === "end" ? toPos.floored() : null;

    // Update existing link if within 16m on either side.
    for (const link of this.portalLinks.values()) {
      if (link.kind !== kind) continue;
      const owMatch = ow && link.overworldPos && link.overworldPos.distanceTo(ow) <= 16;
      const neMatch = ne && link.netherPos && link.netherPos.distanceTo(ne) <= 16;
      const enMatch = en && link.endPos && link.endPos.distanceTo(en) <= 16;
      if (owMatch || neMatch || enMatch) {
        if (ow) link.overworldPos = ow;
        if (ne) link.netherPos = ne;
        if (en) link.endPos = en;
        link.updatedAtMs = unixNowMs();
        return link;
      }
    }

    const anchor = ow ?? ne ?? en ?? toPos.floored();
    const id = `${kind}_${anchor.x}_${anchor.y}_${anchor.z}`;
    const record: PortalLinkRecord = {
      id,
      kind,
      overworldPos: ow,
      netherPos: ne,
      endPos: en,
      updatedAtMs: unixNowMs(),
    };
    this.portalLinks.set(id, record);
    return record;
  }

  listPortalLinks(): PortalLinkRecord[] {
    return [...this.portalLinks.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }
}

export function normalizeLandmarkKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_\u4e00-\u9fff-]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
  return cleaned || "waypoint";
}
