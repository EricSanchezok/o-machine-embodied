/** Closed directive fields are validated at the interface. The policies see the same scope. */
import type { Position } from "./coords.js";

export interface PassageGrant {
  materials: string[];
  max_placements: number;
  reference?: string;
}

export interface ExcavationGrant {
  center: Position;
  radius: number;
  materials: string[];
  max_removals: number;
  reference?: string;
}

export interface ActivityParams extends Record<string, unknown> {
  activity?: "travel" | "follow" | "guard";
  partner?: string;
  protection?: "assist" | "self";
  transfer?: "store" | "take";
  destination?: Position;
  radius?: number;
  temporary_passage?: PassageGrant;
  excavation?: ExcavationGrant;
  mining_supplies?: PassageGrant;
  protected?: Position[];
  reserve?: Record<string, number>;
  target?: Position;
  material?: string;
  count?: number;
  until?: { inventory?: Record<string, number>; distance?: number; built?: boolean };
}

export function normalizeActivity(input: Record<string, unknown>): ActivityParams {
  const params: ActivityParams = { ...input };
  const companion = params.activity === "follow" || params.activity === "guard";
  if (companion && params.partner) params.protection ??= "assist";
  return params;
}

export function assistsPartner(params: ActivityParams): boolean {
  return Boolean(
    params.partner &&
      params.protection !== "self" &&
      (params.protection === "assist" || params.activity === "guard" || params.activity === "follow"),
  );
}

export function stationaryActivity(params?: ActivityParams): boolean {
  if (!params) return false;
  if (
    params.activity === "guard" ||
    params.once ||
    params.build_revision !== undefined ||
    params.destination ||
    params.target
  )
    return true;
  const verbs = params.allowed;
  return (
    Array.isArray(verbs) &&
    verbs.includes("hold") &&
    verbs.every((verb) => ["hold", "away", "shoot", "reposition", "retreat"].includes(verb))
  );
}
