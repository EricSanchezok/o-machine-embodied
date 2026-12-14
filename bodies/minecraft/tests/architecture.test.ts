/**
 * Automated POMDP architecture boundary, acyclicity & anti-rot gate for `@omachine/body-minecraft`.
 *
 * Enforces:
 * 1. Every `.ts` file in `src/` lives strictly inside an approved POMDP directory or root entrypoint.
 * 2. Module-to-module imports strictly satisfy the POMDP dependency matrix.
 * 3. Intra-module isolation rules:
 *    - `observation/decode/*` cannot import `observation/{ingest,record,read,view}/*`.
 *    - `action/skills/*` cannot import `action/arbiter.ts`.
 *    - `action/skills/primitives/*` (strict Tier-0) cannot import Tier-1/Tier-2 skill subdirs.
 *    - `policy/reflex/*`, `policy/cerebellum/*`, and `policy/brain/*` cannot import each other.
 * 4. Zero circular dependencies across the full source graph.
 * 5. Zero live world queries inside static `knowledge/*`.
 * 6. Zero hidden `.__*` monkey-patches on runtime objects in business code.
 * 7. Business module size ceiling (<= 960 lines; standalone HTML/Three.js viewer bundles exempted).
 * 8. Single-source `ATOMIC_ACTION_SPEC` stays 1:1 synchronized with `buildHandshake()` enums.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { buildHandshake } from "../src/interface/handshake.js";
import { ATOMIC_ACTION_NAMES, DIRECTIVE_ALLOWED_VERBS } from "../src/shared/actions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

const ALLOWED_ROOT_FILES = new Set(["index.ts", "main.ts"]);

// Exact whitelist of allowed directory prefixes (relative to `src/`).
// Loose flat files directly under `action/skills` are forbidden — every skill belongs to a domain subdir.
const ALLOWED_DIRECTORIES = new Set([
  "shared",
  "knowledge",
  "connection",
  "observation/decode",
  "observation/ingest",
  "observation/record",
  "observation/read",
  "observation/view",
  "projection",
  "projection/menu",
  "action",
  "action/skills/primitives",
  "action/skills/mobility",
  "action/skills/combat",
  "action/skills/building",
  "action/skills/logistics",
  "action/skills/life",
  "action/skills/stations",
  "action/skills/social",
  "policy/reflex",
  "policy/cerebellum",
  "policy/brain",
  "interface",
]);

const HIGHER_TIER_SKILL_PREFIXES = [
  "action/skills/mobility/",
  "action/skills/combat/",
  "action/skills/building/",
  "action/skills/logistics/",
  "action/skills/life/",
  "action/skills/stations/",
  "action/skills/social/",
];

const BUSINESS_MODULE_LINE_CEILING = 960;
const VIEWER_BUNDLE_EXEMPTIONS = new Set([
  "observation/view/viewer.ts",
  "observation/view/viewer_client_script.ts",
]);

// POMDP module dependency matrix (allowed target top-level modules per source top-level module).
const POMDP_ALLOWED_TARGETS: Record<string, Set<string>> = {
  shared: new Set(["shared"]),
  knowledge: new Set(["knowledge", "shared"]),
  connection: new Set(["connection", "shared"]),
  observation: new Set(["observation", "knowledge", "shared"]),
  projection: new Set(["projection", "observation", "knowledge", "shared"]),
  action: new Set(["action", "observation", "knowledge", "shared"]),
  policy: new Set(["policy", "projection", "action", "observation", "knowledge", "shared"]),
  interface: new Set([
    "interface",
    "policy",
    "action",
    "projection",
    "observation",
    "connection",
    "knowledge",
    "shared",
  ]),
};

function collectTypeScriptFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      results.push(...collectTypeScriptFiles(fullPath));
    } else if (entry.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function getRelativeSourcePath(absolutePath: string): string {
  return path.relative(SRC_ROOT, absolutePath).replaceAll(path.sep, "/");
}

function getTopModule(relativePath: string): string | "root" {
  const parts = relativePath.split("/");
  if (parts.length === 1) return "root";
  return parts[0]!;
}

function getParentDir(relativePath: string): string {
  const dir = path.posix.dirname(relativePath);
  return dir === "." ? "" : dir;
}

function extractInternalImports(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const imports: string[] = [];
  const pattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?["'](\.\.?\/[^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]!;
    const resolvedTs = path.resolve(
      path.dirname(filePath),
      specifier.replace(/\.js$/, ".ts"),
    );
    imports.push(getRelativeSourcePath(resolvedTs));
  }
  return [...new Set(imports)].sort();
}

describe("Minecraft Body POMDP architecture boundaries & anti-rot gates", () => {
  const allFiles = collectTypeScriptFiles(SRC_ROOT);
  const importGraph = new Map<string, string[]>();
  for (const file of allFiles) {
    importGraph.set(getRelativeSourcePath(file), extractInternalImports(file));
  }

  it("places every source file strictly inside approved POMDP directories or root entrypoints", () => {
    const misplaced: string[] = [];
    for (const relPath of importGraph.keys()) {
      const parentDir = getParentDir(relPath);
      if (parentDir === "") {
        if (!ALLOWED_ROOT_FILES.has(relPath)) misplaced.push(relPath);
      } else if (!ALLOWED_DIRECTORIES.has(parentDir)) {
        misplaced.push(relPath);
      }
    }
    expect(misplaced).toEqual([]);
  });

  it("enforces the POMDP dependency matrix, Tier-0 unidirectionality, and intra-module boundaries", () => {
    const violations: string[] = [];
    for (const [sourceFile, targets] of importGraph.entries()) {
      const sourceMod = getTopModule(sourceFile);
      if (sourceMod === "root") continue;

      const allowedTargets = POMDP_ALLOWED_TARGETS[sourceMod];
      expect(allowedTargets, `Unknown module ${sourceMod} for ${sourceFile}`).toBeDefined();

      for (const targetFile of targets) {
        expect(importGraph.has(targetFile), `Broken import ${sourceFile} -> ${targetFile}`).toBe(
          true,
        );
        const targetMod = getTopModule(targetFile);
        if (targetMod === "root") {
          violations.push(`${sourceFile} -> ${targetFile} (root)`);
          continue;
        }
        if (!allowedTargets!.has(targetMod)) {
          violations.push(`${sourceFile} (${sourceMod}) -> ${targetFile} (${targetMod})`);
        }
        // Rule 1: observation/decode may only import observation/decode (plus knowledge/shared).
        if (
          sourceFile.startsWith("observation/decode/") &&
          targetFile.startsWith("observation/") &&
          !targetFile.startsWith("observation/decode/")
        ) {
          violations.push(`${sourceFile} -> ${targetFile} (decode cannot depend on ${targetFile})`);
        }
        // Rule 2: action/skills/* may never import action/arbiter.ts.
        if (sourceFile.startsWith("action/skills/") && targetFile === "action/arbiter.ts") {
          violations.push(`${sourceFile} -> ${targetFile} (skills cannot depend on arbiter)`);
        }
        // Rule 3: policy/{reflex,cerebellum,brain} must never import each other.
        if (sourceFile.startsWith("policy/") && targetFile.startsWith("policy/")) {
          const sourcePolicy = sourceFile.split("/")[1];
          const targetPolicy = targetFile.split("/")[1];
          if (sourcePolicy !== targetPolicy) {
            violations.push(
              `${sourceFile} -> ${targetFile} (policy/${sourcePolicy} cannot import policy/${targetPolicy})`,
            );
          }
        }
        // Rule 4: strict Tier-0 unidirectionality (`action/skills/primitives/*` never imports Tier-1/Tier-2 skills).
        if (
          sourceFile.startsWith("action/skills/primitives/") &&
          HIGHER_TIER_SKILL_PREFIXES.some((prefix) => targetFile.startsWith(prefix))
        ) {
          violations.push(
            `${sourceFile} -> ${targetFile} (Tier-0 primitives cannot import higher-tier skills)`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("preserves zero circular dependencies across all source files", () => {
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const cycles: string[] = [];

    const visit = (node: string, trail: string[]) => {
      visited.add(node);
      onStack.add(node);
      for (const neighbor of importGraph.get(node) ?? []) {
        if (!visited.has(neighbor)) {
          visit(neighbor, [...trail, neighbor]);
        } else if (onStack.has(neighbor)) {
          const cycleStart = trail.indexOf(neighbor);
          cycles.push([...trail.slice(Math.max(0, cycleStart)), neighbor].join(" -> "));
        }
      }
      onStack.delete(node);
    };

    for (const file of importGraph.keys()) {
      if (!visited.has(file)) {
        visit(file, [file]);
      }
    }
    expect(cycles).toEqual([]);
  });

  it("forbids static knowledge modules from performing live world queries", () => {
    const violations: string[] = [];
    const liveWorldQueryPattern = /\b(?:bot|world)\.(?:blockAt|findBlock|findBlocks)\s*\(/g;
    for (const file of allFiles) {
      const relPath = getRelativeSourcePath(file);
      if (!relPath.startsWith("knowledge/")) continue;
      const source = readFileSync(file, "utf8");
      const matches = source.match(liveWorldQueryPattern);
      if (matches && matches.length > 0) {
        violations.push(`${relPath}: ${matches.join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids hidden ad-hoc monkey-patch properties (.__*) on runtime objects in business code", () => {
    const violations: string[] = [];
    const monkeyPatchPattern = /\.__[A-Za-z][A-Za-z0-9_]*/g;
    for (const file of allFiles) {
      const relPath = getRelativeSourcePath(file);
      // Browser-injected Three.js DOM hooks in `viewer_client_script.ts` & `vision.ts` are page globals, not bot state.
      if (
        relPath === "observation/view/viewer_client_script.ts" ||
        relPath === "observation/view/vision.ts"
      ) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      const matches = source.match(monkeyPatchPattern);
      if (matches && matches.length > 0) {
        violations.push(`${relPath}: ${[...new Set(matches)].join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it(`keeps every business source module within the ${BUSINESS_MODULE_LINE_CEILING}-line complexity ceiling`, () => {
    const oversized: string[] = [];
    for (const file of allFiles) {
      const relPath = getRelativeSourcePath(file);
      if (VIEWER_BUNDLE_EXEMPTIONS.has(relPath)) continue;
      const lines = readFileSync(file, "utf8").split("\n").length;
      if (lines > BUSINESS_MODULE_LINE_CEILING) {
        oversized.push(`${relPath} (${lines} lines > ${BUSINESS_MODULE_LINE_CEILING})`);
      }
    }
    expect(oversized).toEqual([]);
  });

  it("keeps ATOMIC_ACTION_SPEC 1:1 synchronized with buildHandshake() tool & directive enums", () => {
    const handshake = buildHandshake("minecraft");
    const actTool = handshake.domain_tools.find((tool) => tool.name === "act");
    expect(actTool).toBeDefined();
    const actActionProp = (
      actTool!.params_schema as { properties?: { action?: { enum?: string[] } } }
    ).properties?.action;
    expect(actActionProp?.enum).toEqual([...ATOMIC_ACTION_NAMES]);

    const directiveAllowedEnum = (
      handshake.directive_params_schema as {
        properties?: { allowed?: { items?: { enum?: string[] } } };
      }
    )?.properties?.allowed?.items?.enum;
    expect(directiveAllowedEnum).toEqual([...DIRECTIVE_ALLOWED_VERBS]);
  });
});
