import { createHash, randomUUID } from "node:crypto";
import type { Vec3 } from "vec3";
import { z } from "zod";
import type { ActivityParams } from "../shared/activity.js";
import { distanceBetween, type Position } from "../shared/coords.js";

const purposes = ["temporary_passage", "excavation", "mining_supplies"] as const;
const coordinate = z.number().finite();
const units = z.number().int().safe().nonnegative();
export const allowanceSchema = z
  .object({
    reference: z.string().min(1),
    purpose: z.enum(purposes),
    task: z.string().min(1),
    materials: z.array(z.string().min(1)).min(1),
    center: z.object({ x: coordinate, y: coordinate, z: coordinate }).optional(),
    radius: coordinate.positive().optional(),
    limit: units.positive(),
    used: units,
    reserved: units,
  })
  .refine((entry) =>
    entry.purpose === "excavation"
      ? entry.center !== undefined && entry.radius !== undefined
      : entry.center === undefined && entry.radius === undefined,
  );

export type Allowance = z.infer<typeof allowanceSchema>;
export type Purpose = Allowance["purpose"];

function goalKey(params: ActivityParams, purpose: Purpose) {
  const point = (p?: Position) => p && [p.x, p.y, p.z];
  // Price, route, rules and changing inventory cannot create a new goal.
  const identity = [
    purpose,
    params.activity,
    params.partner,
    point(params.destination),
    point(params.target),
    params.material,
    params.build_revision,
    Object.keys(params.until?.inventory ?? {}).sort(),
  ];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
}

/** Counters survive a restart. Execution authority lives only on the current assignment. */
export class TerrainGrants {
  private readonly active = new Map<Purpose, { entry: Allowance; limit: number; materials: string[] }>();
  private readonly gaps: string[] = [];
  private assignment?: ActivityParams;

  constructor(private readonly records: Allowance[]) {}

  accept(params: ActivityParams, ongoing?: ActivityParams) {
    if (this.assignment === params) return;
    // Only a direct revision of a live task can carry forward its existing authority.
    const previous = ongoing && ongoing === this.assignment ? new Map(this.active) : undefined;
    this.assignment = params;
    this.active.clear();
    this.gaps.length = 0;
    for (const purpose of purposes) {
      const request = params[purpose];
      if (!request) continue;
      const limit = "max_placements" in request ? request.max_placements : request.max_removals;
      const materials = request.materials;
      const bounds = "center" in request ? { center: request.center, radius: request.radius } : {};
      if (!Number.isSafeInteger(limit) || limit <= 0 || !Array.isArray(materials) || !materials.length) {
        this.gaps.push("Invalid " + purpose + " limit or materials.");
        continue;
      }
      const task = goalKey(params, purpose);
      let entry = this.records.find((candidate) => candidate.task === task);
      if (!entry && !request.reference && this.records.length < 256) {
        entry = {
          reference: randomUUID().slice(0, 12),
          purpose,
          task,
          materials: [...materials],
          ...bounds,
          limit,
          used: 0,
          reserved: 0,
        };
        this.records.push(entry);
      } else if (
        !entry ||
        (request.reference
          ? request.reference !== entry.reference
          : previous?.get(purpose)?.entry !== entry)
      ) {
        this.gaps.push(
          "No current " +
            purpose +
            " grant. Supply the matching task reference" +
            (entry ? " " + entry.reference : "") +
            " and limits.",
        );
        continue;
      }
      if (
        "center" in request &&
        (!entry.center ||
          distanceBetween(request.center, entry.center) !== 0 ||
          entry.radius !== request.radius)
      ) {
        this.gaps.push("The excavation boundary changed. Retain the original center and radius.");
        continue;
      }
      if (request.reference) {
        entry.limit = limit;
        entry.materials = [...materials];
      }
      if (limit > entry.limit || materials.some((material) => !entry.materials.includes(material))) {
        this.gaps.push("Use the task reference to increase the limit or change materials.");
      }
      this.active.set(purpose, {
        entry,
        limit: Math.min(entry.limit, limit),
        materials: materials.filter((material) => entry.materials.includes(material)),
      });
    }
  }

  available(
    params: ActivityParams | undefined,
    purpose: Purpose,
    material: string,
    pos?: Vec3,
    cleanup = false,
  ) {
    if (this.assignment !== params || !params) return;
    const active = this.active.get(purpose);
    if (!active || !active.materials.includes(material)) return;
    const { entry, limit } = active;
    if (!cleanup && entry.used + entry.reserved >= limit) return;
    if (entry.center && (!pos || distanceBetween(pos, entry.center) > entry.radius!)) return;
    return entry;
  }

  remaining(params: ActivityParams | undefined, purpose: Purpose) {
    const active = this.assignment === params && this.active.get(purpose);
    return active ? Math.max(0, active.limit - active.entry.used - active.entry.reserved) : 0;
  }

  summary(params?: ActivityParams) {
    const active = this.assignment === params && !!params;
    const records = new Set([
      ...this.records.slice(-4),
      ...[...this.active.values()].map((v) => v.entry),
    ]);
    return {
      grants: [...records].map(({ task: _task, ...record }) => {
        const current = active && this.active.get(record.purpose);
        return current && current.entry.reference === record.reference
          ? { ...record, active: true, materials: current.materials, limit: current.limit }
          : { ...record, active: false };
      }),
      gaps: active ? this.gaps : [],
    };
  }
}
