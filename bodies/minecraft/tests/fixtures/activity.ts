import { UnreachableBlocks } from "../../src/action/reachability.js";
import type { AtomicActionContext } from "../../src/action/space.js";
import { CombatTelemetryRecord } from "../../src/observation/record/combat_telemetry.js";
import { WorldRecord } from "../../src/observation/record/world_record.js";
import { Assignment } from "../../src/interface/assignment.js";
import type { ConnectedWorldSnapshot } from "../../src/observation/read/snapshot.js";
import type { BlueprintProgress } from "../../src/shared/actions.js";

export function assignment(params: Record<string, unknown>, combat = new CombatTelemetryRecord()) {
  const task = new Assignment(combat);
  task.accept({ params, directive_revision: 1, created_at_ms: 0, intent: "Work", rules: [] });
  return task;
}

export function completion(
  params: Record<string, unknown>,
  snapshot: ConnectedWorldSnapshot,
  plan: BlueprintProgress | null,
) {
  const milestone = assignment(params).observe(snapshot, plan);
  return milestone?.terminal ? milestone.evidence : undefined;
}

export function actionContext(overrides: Partial<AtomicActionContext> = {}): AtomicActionContext {
  return {
    worldRecord: overrides.store?.worldRecord ?? new WorldRecord(),
    unreachable: new UnreachableBlocks(),
    isCancelled: () => false,
    ...overrides,
  };
}
