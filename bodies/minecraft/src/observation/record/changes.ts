/** Local revisions order received changes, independent of perception frame numbers. */
export interface ObservationChange {
  revision: number;
  kind: string;
  observed_at: string;
  data: Record<string, unknown>;
}

const HISTORY_MS = 60_000;
const HISTORY_BYTES = 32 * 1024 * 1024;

export class ChangeHistory {
  private entries: { at: number; bytes: number; change: ObservationChange }[] = [];
  private start = 0;
  private bytes = 0;
  revision = 0;

  record(kind: string, data: Record<string, unknown>, now = Date.now()) {
    const revision = ++this.revision;
    const change = {
      revision,
      kind,
      observed_at: new Date(now).toISOString(),
      data: structuredClone(data),
    };
    const bytes = Buffer.byteLength(JSON.stringify(change));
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
