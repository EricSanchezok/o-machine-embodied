/** Closed directive fields are validated at the interface. The policies see the same scope. */
import type { Position } from "./coords.js";

/** The standard open-ground envelope also defines a shared stop. */
export const FOLLOW_DISTANCE = 4.6;
export const FOLLOW_HEIGHT = 1.25;
/** Ignore sub-block drift at a shared stop or the edge of a post. */
export const STATIONARY_TOLERANCE = 0.5;
export const ACTIVITY_SETTLE_MS = 3_000;

export function inFollowRange(body: Position, partner: Position, radius = FOLLOW_DISTANCE) {
  return (
    Math.abs(partner.y - body.y) <= FOLLOW_HEIGHT &&
    Math.hypot(partner.x - body.x, partner.z - body.z) <= radius
  );
}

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
  allowed?: string[];
  quiet?: boolean;
  protection?: "assist" | "self";
  allow_attacks?: boolean;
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

/** A legacy follow can establish motion without granting aid or attacks. */
export function followingPartner(params?: ActivityParams) {
  if (!params?.partner) return;
  if (
    params.activity === "follow" ||
    (!params.activity && Array.isArray(params.allowed) && params.allowed.includes("follow"))
  )
    return params.partner;
}

/** A stop belongs to an observable joint walk, including one already under way. */
export function sharedTravelPartner(params: ActivityParams, movingWith?: string) {
  if (params.quiet || params.destination || params.target) return;
  return params.partner === movingWith ? movingWith : followingPartner(params);
}

export function companionLimit(
  params: ActivityParams,
  context: { previous?: string; following?: string } = {},
) {
  if (params.protection === "self") return;
  const escort = followingPartner(params) ?? context.following;
  const partner = escort ?? (assistsPartner(params) ? params.partner : undefined);
  if (
    partner &&
    Array.isArray(params.allowed) &&
    !params.allowed.some(
      (verb) =>
        verb === "aid_heal" ||
        verb === "shield" ||
        (params.allow_attacks !== false && (verb === "melee" || verb === "shoot")),
    )
  )
    return `Attacks and aid for ${partner} are excluded by allowed. For nonviolent escort use activity="follow" or "guard" with partner and allow_attacks=false. Omit allowed for ordinary teamwork. A name alone does not assign protection`;
  if (escort && !assistsPartner(params))
    return `No protection role assigned for ${escort}. For ordinary teamwork set activity="follow" with partner. Keep any explicit limits`;
  if (context.previous && params.activity === "guard" && !params.partner)
    return `Guarding the post alone. The new assignment no longer covers ${context.previous}. Set partner on guard to cover them and return`;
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
