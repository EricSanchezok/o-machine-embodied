import { mkdtempSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateHandshake } from "@omachine/body-sdk";
import { describe, expect, it } from "vitest";

import { ProfileStore, SecretRedactor } from "../src/auth.js";
import { buildHandshake } from "../src/handshake.js";
import { buildPerceptionFrame } from "../src/perception.js";

describe("@omachine/body-minecraft", () => {
  it("produces a 100% om-body/0-alpha compliant handshake with strict domain tools", () => {
    const hs = buildHandshake("mc_test");
    expect(validateHandshake(hs)).toEqual([]);
    expect(hs.supported_action_modes).toEqual(["discrete_choice"]);
    expect(hs.domain_tools?.length).toBeGreaterThanOrEqual(12);
    expect(hs.skills?.[0]?.name).toBe("minecraft-ops");
  });

  it("emits empty options[] in Lobby state so oms-ext-embodied skips Cerebellum safely", () => {
    const redactor = new SecretRedactor();
    const frame = buildPerceptionFrame({
      sequence: 1,
      bot: null,
      serverLabel: null,
      shelterPos: null,
      activeExecution: null,
      recentChat: [],
      redactor,
    });
    expect(frame.options).toEqual([]);
    expect(frame.summary_text).toContain("Lobby");
    expect((frame.state as { connected?: boolean }).connected).toBe(false);
  });

  it("redacts registered AuthMe passwords and persists local profiles with 0600 permissions", () => {
    const redactor = new SecretRedactor();
    redactor.register("SuperSecretPass99!");
    expect(redactor.scrub("Command failed: /login SuperSecretPass99!")).toBe(
      "Command failed: /login [REDACTED]",
    );

    const tmp = mkdtempSync(path.join(os.tmpdir(), "om-mc-prof-"));
    const file = path.join(tmp, "profiles.json");
    const store = new ProfileStore(file);
    store.save("home_srv", {
      host: "127.0.0.1",
      port: 25565,
      username: "OMachineBot",
      auth: "offline",
      version: "1.21.4",
      server_password: "SuperSecretPass99!",
    });

    const loaded = store.get("home_srv");
    expect(loaded?.host).toBe("127.0.0.1");
    expect(loaded?.server_password).toBe("SuperSecretPass99!");
    const mode = statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
