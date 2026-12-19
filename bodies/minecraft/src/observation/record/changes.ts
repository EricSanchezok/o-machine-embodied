/** Local revisions order received changes, independent of perception frame numbers. */
export interface ObservationChange {
  revision: number;
  kind: string;
  observed_at: string;
  data: Record<string, unknown>;
}

const HISTORY_MS = 60_000;
const HISTORY_BYTES = 32 * 1024 * 1024;

/** Fast approximate UTF-8 byte estimator avoiding `JSON.stringify` on every hot packet. */
function estimateBytes(value: unknown, depth = 0): number {
  if (depth > 8 || value === null || value === undefined) return 4;
  switch (typeof value) {
    case "boolean":
      return 5;
    case "number":
      return 12;
    case "bigint":
      return 20;
    case "string":
      return value.length + 2;
    case "object": {
      if (Array.isArray(value)) {
        let sum = 2;
        const limit = Math.min(value.length, 64);
        for (let i = 0; i < limit; i++) sum += estimateBytes(value[i], depth + 1) + 1;
        if (value.length > limit) sum += (value.length - limit) * 8;
        return sum;
      }
      let sum = 2;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        sum += k.length + 4 + estimateBytes(v, depth + 1);
      }
      return sum;
    }
    default:
      return 8;
  }
}

export class ChangeHistory {
  private entries: { at: number; bytes: number; change: ObservationChange }[] = [];
  private start = 0;
  private bytes = 0;
  revision = 0;

  record(kind: string, data: Record<string, unknown>, now = Date.now(), alreadyCloned = false) {
    const revision = ++this.revision;
    const storedData = alreadyCloned ? data : structuredClone(data);
    const change: ObservationChange = {
      revision,
      kind,
      observed_at: new Date(now).toISOString(),
      data: storedData,
    };
    const bytes = 64 + kind.length + estimateBytes(storedData);
    this.entries.push({ at: now, bytes, change });
    this.bytes += bytes;
    while (
      this.start < this.entries.length &&
      (this.bytes > HISTORY_BYTES || this.entries[this.start]!.at < now - HISTORY_MS)
    ) {
      this.bytes -= this.entries[this.start++]!.bytes;
    }
    if (this.start && (this.start >= 256 || this.start * 2 >= this.entries.length)) {
      this.entries = this.entries.slice(this.start);
      this.start = 0;
    }
    return revision;
  }

  has(revision: number, now = Date.now()): boolean {
    const index = this.entries.length - 1 - (this.revision - revision);
    if (index < this.start) return false;
    const entry = this.entries[index];
    return entry?.change.revision === revision && entry.at >= now - HISTORY_MS;
  }

  read(since: number | undefined, now = Date.now()) {
    let index = this.start;
    while (index < this.entries.length && this.entries[index]!.at < now - HISTORY_MS) index++;
    const earliest = this.entries[index]?.change.revision ?? this.revision + 1;
    since ??= earliest - 1;
    const expired = since < earliest - 1;
    const first = index + Math.max(0, since - earliest + 1);
    const events = this.entries.slice(first).map((entry) => structuredClone(entry.change));
    const gap =
      since > this.revision
        ? "future_revision"
        : expired
          ? "history_expired"
          : events.some((event) => event.kind === "start_configuration")
            ? "configuration_changed"
            : events.some((event) => event.kind === "observation_gap")
              ? "decode_gap"
              : null;
    const continuous = gap === null;
    return {
      since_revision: since,
      revision: this.revision,
      earliest_revision: earliest,
      continuous,
      ...(continuous
        ? {}
        : {
            gap,
            restart: "Read a new snapshot.",
          }),
      events,
    };
  }

  reset() {
    this.entries = [];
    this.start = 0;
    this.bytes = 0;
    // Establish a discontinuity, including for a client that read immediately before reconnect.
    this.revision++;
  }
}
