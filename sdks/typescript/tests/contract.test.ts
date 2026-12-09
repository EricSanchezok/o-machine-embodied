import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  BodyHandshakeSchema,
  BodyPerceptionFrameSchema,
  toHandshakeWire,
  toPerceptionWire,
  validateHandshake,
} from "../src/contract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_DIR = path.resolve(__dirname, "../../../protocol/vectors");

describe("om-body/0-alpha contracts & conformance", () => {
  it("validates golden protocol/vectors/handshake_sample.json and perception_sample.json", () => {
    const hsRaw = JSON.parse(
      readFileSync(path.join(VECTORS_DIR, "handshake_sample.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(hsRaw["type"]).toBe("body.handshake");
    const hs = BodyHandshakeSchema.parse(hsRaw);
    expect(validateHandshake(hs)).toEqual([]);
    expect(toHandshakeWire(hs)["type"]).toBe("body.handshake");

    const percRaw = JSON.parse(
      readFileSync(path.join(VECTORS_DIR, "perception_sample.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(percRaw["type"]).toBe("body.perception");
    const perc = BodyPerceptionFrameSchema.parse(percRaw);
    expect(perc.sequence).toBe(42);
    expect(perc.options).toHaveLength(2);
    expect(toPerceptionWire(perc)["type"]).toBe("body.perception");
  });

  it("enforces strict additionalProperties, skill naming, body_id, and action_space_spec rules", () => {
    const errs = validateHandshake({
      protocol_version: "om-body/0-alpha",
      body_id: "none",
      display_name: "Bad Body",
      supported_action_modes: ["action_chunk"],
      domain_tools: [
        {
          name: "unsafe_tool",
          description: "missing additionalProperties",
          params_schema: { type: "object", properties: {} },
        },
      ],
      skills: [
        {
          name: "Bad_Skill",
          description: "bad name",
          content: "x",
        },
      ],
    });
    expect(errs.some((e) => e.includes("invalid body_id"))).toBe(true);
    expect(errs.some((e) => e.includes("action_space_spec"))).toBe(true);
    expect(errs.some((e) => e.includes("additionalProperties"))).toBe(true);
    expect(errs.some((e) => e.includes("Bad_Skill"))).toBe(true);
  });
});
