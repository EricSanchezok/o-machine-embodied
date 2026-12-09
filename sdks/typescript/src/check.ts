#!/usr/bin/env node
/**
 * Protocol conformance checker (`om-body-check`) for TypeScript `om-body/0-alpha` Body Adapters.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateHandshake, type BodyHandshake } from "./contract.js";
import { verifyOmbfSelfTest } from "./ombf.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const modIdx = args.indexOf("--module");
  const target = modIdx >= 0 ? args[modIdx + 1] : args[0];

  if (!target) {
    console.error("Usage: om-body-check <module-path> | om-body-check --module <module-path>");
    process.exit(2);
  }

  const resolved = pathToFileURL(path.resolve(target)).href;
  const mod = (await import(resolved)) as { buildHandshake?: () => BodyHandshake };
  if (typeof mod.buildHandshake !== "function") {
    console.error(`FAIL: module '${target}' does not export a buildHandshake() function`);
    process.exit(1);
  }

  const handshake = mod.buildHandshake();
  const errors = [...validateHandshake(handshake), ...verifyOmbfSelfTest()];
  if (errors.length > 0) {
    console.error(`FAIL: ${errors.length} conformance violation(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const tools = handshake.domain_tools?.length ?? 0;
  const skills = handshake.skills?.length ?? 0;
  const streams = handshake.media_streams?.length ?? 0;
  console.log(
    `PASS: '${handshake.body_id}' (${handshake.protocol_version ?? "om-body/0-alpha"}) is 100% compliant (${tools} domain tools, ${skills} skills, ${streams} media streams).`,
  );
}

void main();
