import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  BodyActivityEventSchema,
  BodyHandshakeSchema,
  BodyPerceptionFrameSchema,
  toHandshakeWire,
  toPerceptionWire,
  validateHandshake,
} from "../src/contract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_DIR = path.resolve(__dirname, "../../../protocol/vectors");

describe("om-body/0-beta contracts & conformance", () => {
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
      protocol_version: "om-body/0-beta",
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

  it("preserves a typed request to resume without adding it to legacy frames", () => {
    const frame = {
      sequence: 4,
      timestamp_ms: 1234,
      control_revision: 1,
      summary_text: "available",
      projection: { directive_revision: 2 },
    };
    expect(toPerceptionWire(frame).projection).not.toHaveProperty("request_directive_resume");
    for (const request of [true, false]) {
      const wire = toPerceptionWire({
        ...frame,
        projection: { ...frame.projection, request_directive_resume: request },
      });
      expect(wire.projection).toMatchObject({ request_directive_resume: request });
    }
    const invalid = BodyPerceptionFrameSchema.safeParse({
      ...frame,
      projection: { ...frame.projection, request_directive_resume: "false" },
    });
    expect(invalid.success).toBe(false);
  });

  it("validates structured BodyProjectionTopic and rejects oversized directive_params_schema", () => {
    const perc = BodyPerceptionFrameSchema.parse({
      sequence: 1,
      control_revision: 0,
      timestamp_ms: 1796746000500,
      summary_text: "ok",
      projection: {
        directive_revision: 2,
        topics: {
          danger: {
            summary: "Low health",
            urgency: "urgent",
            halt_cerebellum: true,
          },
        },
      },
    });
    expect(perc.projection?.topics["danger"]?.urgency).toBe("urgent");
    expect(perc.projection?.topics["danger"]?.halt_cerebellum).toBe(true);

    const hugeErrs = validateHandshake({
      protocol_version: "om-body/0-beta",
      body_id: "bot_huge",
      display_name: "Huge Schema",
      supported_action_modes: ["discrete_choice"],
      directive_params_schema: {
        type: "object",
        description: "x".repeat(70_000),
      },
    });
    expect(hugeErrs.some((e) => e.includes("directive_params_schema exceeds"))).toBe(true);
  });

  it("validates cerebellum_guidance round-trip, blank rejection, and 16 KiB byte limit", () => {
    const valid = {
      protocol_version: "om-body/0-beta" as const,
      body_id: "guided_body",
      display_name: "Guided Body",
      supported_action_modes: ["discrete_choice" as const],
      cerebellum_guidance: "Prioritize safety around lava, cliffs, and close hostiles.",
    };
    expect(validateHandshake(valid)).toEqual([]);
    const wire = toHandshakeWire(valid);
    expect(wire["cerebellum_guidance"]).toBe(valid.cerebellum_guidance);

    const blankErrs = validateHandshake({ ...valid, cerebellum_guidance: "   \n  " });
    expect(blankErrs.some((e) => e.includes("must not be blank"))).toBe(true);

    const oversizedErrs = validateHandshake({
      ...valid,
      cerebellum_guidance: "x".repeat(16 * 1024 + 1),
    });
    expect(oversizedErrs.some((e) => e.includes("exceeds"))).toBe(true);
  });

  it("validates BodyHandshake.requires and enforces workspace@1.0(exec) for cli_only tools", () => {
    const cliTool = {
      name: "design_plan",
      description: "CLI-only design command",
      params_schema: { type: "object", properties: {}, additionalProperties: false },
      surface: "cli_only" as const,
    };

    const missingWorkspace = validateHandshake({
      protocol_version: "om-body/0-beta",
      body_id: "cli_body",
      display_name: "CLI Body",
      supported_action_modes: ["discrete_choice"],
      domain_tools: [cliTool],
    });
    expect(missingWorkspace.some((e) => e.includes("workspace@1.0"))).toBe(true);

    const valid = {
      protocol_version: "om-body/0-beta" as const,
      body_id: "cli_body",
      display_name: "CLI Body",
      domain_interface: "craft@1.0",
      requires: [{ interface: "workspace@1.0", operations: ["exec"] }],
      supported_action_modes: ["discrete_choice" as const],
      domain_tools: [cliTool],
    };
    expect(validateHandshake(valid)).toEqual([]);
    const wire = toHandshakeWire(valid);
    expect(wire["requires"]).toEqual([{ interface: "workspace@1.0", operations: ["exec"] }]);
  });

  it("validates multi-file BodySkillSpec trees and rejects traversal, duplicates, and SKILL.md conflicts", () => {
    const valid = {
      protocol_version: "om-body/0-beta" as const,
      body_id: "skill_tree_body",
      display_name: "Skill Tree Body",
      supported_action_modes: ["discrete_choice" as const],
      skills: [
        {
          name: "minecraft-ops",
          description: "Layered handbook with toolkit script",
          files: [
            { path: "SKILL.md", content: "# Router\nRead references." },
            { path: "references/building.md", content: "# Building\nDetails." },
            { path: "scripts/mc_toolkit.py", content: "#!/usr/bin/env python3\n", executable: true },
          ],
        },
      ],
    };
    expect(validateHandshake(valid)).toEqual([]);

    const conflictErrs = validateHandshake({
      ...valid,
      skills: [
        {
          name: "minecraft-ops",
          description: "Both top-level content and SKILL.md",
          content: "# Top-level",
          files: [{ path: "SKILL.md", content: "# Duplicate entry" }],
        },
      ],
    });
    expect(conflictErrs.some((e) => e.includes("must not provide both"))).toBe(true);

    const badPathErrs = validateHandshake({
      ...valid,
      skills: [
        {
          name: "minecraft-ops",
          description: "Bad paths and duplicates",
          content: "# Entry",
          files: [
            { path: "../escape.md", content: "bad" },
            { path: "references/a.md", content: "1" },
            { path: "references/a.md", content: "2" },
          ],
        },
      ],
    });
    expect(badPathErrs.some((e) => e.includes("invalid skill"))).toBe(true);
    expect(badPathErrs.some((e) => e.includes("duplicate file path"))).toBe(true);
  });

  it("validates fire-and-forget body.activity sideband events", () => {
    const toolEv = BodyActivityEventSchema.parse({
      type: "body.activity",
      phase: "tool_running",
      turn_id: 9,
      tool_name: "ext_workspace_ws__exec",
      tool_hint: "om-call minecraft design_blueprint dry_run",
      started_at_ms: 1_700_000_000_000,
      timestamp_ms: 1_700_000_001_000,
    });
    expect(toolEv.phase).toBe("tool_running");
    expect(toolEv.tool_hint).toBe("om-call minecraft design_blueprint dry_run");

    const idleEv = BodyActivityEventSchema.parse({
      type: "body.activity",
      phase: "idle",
      timestamp_ms: 1_700_000_002_000,
    });
    expect(idleEv.phase).toBe("idle");
    expect(idleEv.tool_name).toBeUndefined();

    expect(() =>
      BodyActivityEventSchema.parse({
        phase: "tool_running",
        tool_hint: "x".repeat(81),
        timestamp_ms: 1,
      }),
    ).toThrow();
  });
});
