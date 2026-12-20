import type { Vec3 } from "vec3";
import type { MountedVehicleEntity } from "../../shared/mineflayer_ext.js";

type Entry = "login" | "respawn" | "dimension" | "relocation";
type RidePhase = "attached" | "moving" | "detached" | "unknown";

interface Seat {
  entity: MountedVehicleEntity;
  index: number;
  phase: RidePhase;
  origin: Vec3;
  passenger: Vec3;
  vehicle: Vec3;
  observed: number;
  at: number;
  serverMotion: boolean;
  aligning: boolean;
  offset?: Vec3;
  source: "passenger" | "seat";
  settled: boolean;
  reported?: boolean;
  requested: { position: Vec3; at: number }[];
}

const BOARDING_SYNC_MS = 250;

function seatOffset(passenger: Vec3, vehicle: Vec3) {
  if (passenger.distanceTo(vehicle) <= 2.5) return passenger.minus(vehicle);
}

/** Location changes invalidate old evidence, while an ordinary correction only updates pose. */
export class TransitRecord {
  private pending?: Entry;
  private arrival?: { cause: Entry; pos: Vec3; since: number; samples: number };
  private stale = new Map<number, object>();
  private seat?: Seat;
  private correction?: { pos: Vec3; at: number };
  revision = 0;

  enter(cause?: Entry) {
    this.revision++;
    this.pending = cause;
    this.arrival = undefined;
    this.seat = undefined;
    this.correction = undefined;
    this.stale.clear();
  }

  position(pos: Vec3, previous?: Vec3, now = Date.now()) {
    this.correction = { pos: pos.clone(), at: now };
    const seat = this.seat;
    if (seat?.phase === "unknown") this.detach(seat.entity.id, true, now);
    if (seat && (seat.phase === "attached" || seat.phase === "moving")) {
      seat.offset = seatOffset(pos, seat.vehicle);
      this.observePassenger(seat, pos, "passenger", now);
    }
    const cause = this.pending ?? (previous && previous.distanceTo(pos) > 5 ? "relocation" : undefined);
    if (!cause) return;
    this.pending = undefined;
    this.arrival = { cause, pos: pos.clone(), since: now, samples: 0 };
    if (cause === "relocation") this.revision++;
    return cause;
  }

  sample(pos: Vec3, onFoot = false) {
    const seat = this.seat;
    if (onFoot && seat?.phase === "unknown" && pos.distanceTo(seat.passenger) > 0.3)
      this.detach(seat.entity.id, true);
    const entry = this.arrival;
    if (!entry) return;
    if (entry.samples >= 2) return;
    // Measure continuity, not stillness. Walking while chunks arrive is valid.
    if (entry.pos.distanceTo(pos) > 1.25) entry.samples = 0;
    entry.pos = pos.clone();
    entry.samples++;
  }

  landing(loaded: boolean, supported: boolean, now = Date.now()) {
    const entry = this.arrival;
    if (!entry)
      return this.pending ? { cause: this.pending, phase: "awaiting_position" as const } : undefined;
    const stable = entry.samples >= 2;
    if (stable && loaded && supported && now - entry.since > 5000) return;
    return {
      cause: entry.cause,
      phase: stable ? ("stable" as const) : ("position_received" as const),
      since_ms: entry.since,
      chunk_loaded: loaded,
      supported: loaded ? supported : undefined,
    };
  }

  invalidate(entities: Record<number, { id: number }>, self: number) {
    this.stale.clear();
    for (const entity of Object.values(entities))
      if (entity && entity.id !== self) this.stale.set(entity.id, entity);
  }
  refresh(id: number) {
    this.stale.delete(id);
  }
  fresh(entity: { id: number }) {
    return this.stale.get(entity.id) !== entity;
  }

  board(vehicle: MountedVehicleEntity, index: number, position: Vec3, now = Date.now()) {
    if (this.attached(vehicle) && this.seat?.index === index) return;
    const correction = this.correction;
    this.correction = undefined;
    this.seat = {
      entity: vehicle,
      index,
      phase: "attached",
      origin: position.clone(),
      passenger: position.clone(),
      vehicle: vehicle.position.clone(),
      observed: now,
      at: now,
      serverMotion: false,
      aligning:
        !!correction && now - correction.at < BOARDING_SYNC_MS && correction.pos.equals(position),
      offset: seatOffset(position, vehicle.position),
      source: "passenger",
      settled: false,
      requested: [],
    };
  }

  detach(id: number, confirmed: boolean, now = Date.now()) {
    if (!this.seat || this.seat.entity.id !== id || this.seat.phase === "detached") return;
    this.seat.phase = confirmed ? "detached" : "unknown";
    this.seat.observed = now;
  }

  takeSeatLoss() {
    const seat = this.seat;
    if (!seat || seat.phase !== "unknown" || seat.reported) return;
    seat.reported = true;
    return (
      "Lost the seat before a new passenger position arrived. Current footing is unknown. " +
      "Check server_status before moving again."
    );
  }

  attached(vehicle: MountedVehicleEntity) {
    return (
      this.seat?.entity === vehicle &&
      vehicle.isValid !== false &&
      (this.seat.phase === "attached" || this.seat.phase === "moving")
    );
  }

  /** Only server samples update displacement. A steering request can explain
   * a later echo but does not move the passenger or prove progress. */
  requestMotion(vehicle: MountedVehicleEntity, position: Vec3, now = Date.now()) {
    const seat = this.seat;
    if (!seat || !this.canDrive(vehicle)) return;
    seat.requested.push({ position, at: now });
    if (seat.requested.length > 24) seat.requested.shift();
  }

  private observePassenger(seat: Seat, pos: Vec3, source: Seat["source"], now: number) {
    seat.settled = now - seat.observed >= 40 && pos.distanceTo(seat.passenger) < 0.05;
    seat.source = source;
    seat.passenger = pos.clone();
    seat.observed = now;
    if (pos.distanceTo(seat.origin) > 0.3) seat.phase = "moving";
  }

  moved(vehicle: MountedVehicleEntity, now = Date.now()) {
    const seat = this.seat;
    if (!seat || !this.attached(vehicle)) return;
    const pos = vehicle.position;
    // Boarding can send the passenger first, then reconcile the mount's height.
    // Only the initial pair may establish the offset. Actual travel must survive.
    if (seat.aligning) {
      seat.aligning = false;
      if (
        !seat.requested.length &&
        now - seat.at < BOARDING_SYNC_MS &&
        pos.x === seat.vehicle.x &&
        pos.z === seat.vehicle.z
      ) {
        const offset = seatOffset(seat.passenger, pos);
        if (offset) {
          seat.vehicle = pos.clone();
          seat.offset = offset;
          return seat.passenger.clone();
        }
      }
    }
    if (pos.distanceTo(seat.vehicle) >= 0.05) {
      const echo = seat.requested.findIndex(
        (p) => now - p.at < 1200 && pos.distanceTo(p.position) < 0.1,
      );
      if (echo < 0) seat.serverMotion = true;
      else seat.requested.splice(0, echo + 1);
    }
    seat.vehicle = pos.clone();
    if (!seat.offset) return;
    this.observePassenger(seat, pos.plus(seat.offset), "seat", now);
    return seat.passenger.clone();
  }

  canDrive(vehicle: MountedVehicleEntity) {
    return this.attached(vehicle) && this.seat?.index === 0 && !this.seat.serverMotion;
  }

  get journey() {
    const seat = this.seat;
    if (!seat) return;
    const distance = seat.passenger.distanceTo(seat.origin);
    return {
      phase: seat.phase,
      entity_id: seat.entity.id,
      seat: seat.index,
      boarded_at_ms: seat.at,
      observed_at_ms: seat.observed,
      server_motion: seat.serverMotion,
      position_source: seat.source,
      settled: seat.settled,
      displacement_m: Math.round(distance * 10) / 10,
      passenger_position: seat.passenger,
    };
  }
}
