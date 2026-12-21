import { vi } from "vitest";
import { MinecraftBodyAdapter } from "../../src/interface/adapter.js";
import { MinecraftSession } from "../../src/connection/session.js";
import { createFakeBot } from "./world.js";

export function command(
  sequence: number,
  option_id: string,
  revision = 1,
  axes: Record<string, string> = {},
) {
  return {
    sequence: 1,
    control_revision: 0,
    source_perception_sequence: sequence,
    directive_revision: revision,
    valid_until_ms: Date.now() + 2000,
    payload: { mode: "discrete" as const, params: {}, option_id, axis_choices: axes },
  };
}

export async function issued() {
  const adapter = new MinecraftBodyAdapter({ enableVision: false, logger: () => {} });
  const bot = createFakeBot();
  vi.spyOn(MinecraftSession.prototype, "getBot").mockReturnValue(bot);
  const activity = {
    directive_revision: 1,
    intent: "Explore",
    params: {},
    rules: [],
    created_at_ms: 0,
  };
  await adapter.onProjectionContext(activity);
  const emitPerception = vi.fn(
    async (_frame: import("@omachine/body-sdk").BodyPerceptionFrame) => {},
  );
  const emitEvent = vi.fn(async (_event: { code: string }) => {});
  Object.assign(adapter, { activeSession: { emitPerception, emitEvent } });
  const sense = async () => {
    await adapter.emitPerceptionIfReady(true);
    return emitPerception.mock.calls.at(-1)![0];
  };
  const frame = await sense();
  return { bot, adapter, activity, frame, sense, emitPerception, emitEvent };
}
