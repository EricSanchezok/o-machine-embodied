/**
 * Automated POMDP architecture boundary & acyclicity gate for `@omachine/body-minecraft`.
 *
 * Enforces:
 * 1. Every `.ts` file in `src/` lives strictly inside an approved POMDP directory or root entrypoint.
 * 2. Module-to-module imports strictly satisfy the POMDP dependency matrix.
 * 3. Intra-module isolation rules:
 *    - `observation/decode/*` cannot import `observation/{ingest,record,read,view}/*`.
 *    - `action/skills/*` cannot import `action/arbiter.ts`.
 *    - `policy/reflex/*`, `policy/cerebellum/*`, and `policy/brain/*` cannot import each other.
 * 4. Zero circular dependencies across the full source graph.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

const ALLOWED_ROOT_FILES = new Set(["index.ts", "main.ts"]);

// Exact whitelist of allowed directory prefixes (relative to `src/`).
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
  "action",
  "action/skills",
  "policy/reflex",
  "policy/cerebellum",
  "policy/brain",
  "interface",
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

describe("Minecraft Body POMDP architecture boundaries", () => {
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

  it("enforces the POMDP dependency matrix and intra-module boundaries", () => {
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
});
