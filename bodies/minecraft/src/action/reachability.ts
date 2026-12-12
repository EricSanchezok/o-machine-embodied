/**
 * Action (`action/reachability.ts`) — Temporary TTL cache of block coordinates that recently
 * failed pathfinding or interaction so `action/skills/*` skip known-unreachable targets.
 *
 * Responsibility: Record and query temporarily unreachable block coordinates (cleared on new
 * directives or reconnects).
 * Non-responsibility: Does NOT store observed world facts (`observation/record/world_record.ts`)
 * or Cerebellum option tabu state (`policy/cerebellum/option_history.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";

function formatBlockKey(position: Vec3): string {
  const floored = position.floored();
  return `${floored.x},${floored.y},${floored.z}`;
}

export class UnreachableBlocks {
  private readonly expiresByKey = new Map<string, number>();

  mark(position: Vec3, ttlMs = 60_000, nowMs = unixNowMs()): void {
    this.expiresByKey.set(formatBlockKey(position), nowMs + ttlMs);
    if (this.expiresByKey.size > 64) {
      for (const [key, expiresAtMs] of this.expiresByKey.entries()) {
        if (expiresAtMs <= nowMs) this.expiresByKey.delete(key);
      }
    }
  }

  isUnreachable(position: Vec3, nowMs = unixNowMs()): boolean {
    const key = formatBlockKey(position);
    const expiresAtMs = this.expiresByKey.get(key);
    if (expiresAtMs === undefined) return false;
    if (expiresAtMs <= nowMs) {
      this.expiresByKey.delete(key);
      return false;
    }
    return true;
  }

  clear(): void {
    this.expiresByKey.clear();
  }
}
