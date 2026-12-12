/**
 * Automated architecture boundary & acyclicity gate for `@omachine/body-minecraft`.
 *
 * Enforces the POMDP dependency rules on migrated directories (`shared`, `knowledge`, `connection`,
 * `observation`, `projection`, `action`, `policy`, `interface`) and zero circular dependencies.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

const ALLOWED_ROOT_FILES = new Set(["index.ts", "main.ts"]);

// POMDP module dependency matrix (allowed target modules per source module).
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

// Remaining legacy directories permitted temporarily during phased migration (removed in Stage 6).
const LEGACY_RANK: Record<string, number> = {
  protocol: 0,
  perception: 1,
  motor: 2,
  control: 3,
  runtime: 4,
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

  it("places every source file strictly inside approved directories or root entrypoints", () => {
    const misplaced: string[] = [];
    for (const relPath of importGraph.keys()) {
      const mod = getTopModule(relPath);
      if (mod === "root") {
        if (!ALLOWED_ROOT_FILES.has(relPath)) misplaced.push(relPath);
      } else if (!(mod in POMDP_ALLOWED_TARGETS) && !(mod in LEGACY_RANK)) {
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

      for (const targetFile of targets) {
        expect(importGraph.has(targetFile), `Broken import ${sourceFile} -> ${targetFile}`).toBe(
          true,
        );
        const targetMod = getTopModule(targetFile);
        if (targetMod === "root") {
          violations.push(`${sourceFile} -> ${targetFile} (root)`);
          continue;
        }
        if (sourceMod in POMDP_ALLOWED_TARGETS) {
          if (!POMDP_ALLOWED_TARGETS[sourceMod]!.has(targetMod)) {
            violations.push(`${sourceFile} (${sourceMod}) -> ${targetFile} (${targetMod})`);
          }
          // observation/decode may only import observation/decode or knowledge/shared
          if (
            sourceFile.startsWith("observation/decode/") &&
            targetFile.startsWith("observation/") &&
            !targetFile.startsWith("observation/decode/")
          ) {
            violations.push(`${sourceFile} -> ${targetFile} (decode cannot depend on ${targetFile})`);
          }
          // action/skills/* may never import action/arbiter.ts
          if (sourceFile.startsWith("action/skills/") && targetFile === "action/arbiter.ts") {
            violations.push(`${sourceFile} -> ${targetFile} (skills cannot depend on arbiter)`);
          }
          // policy/{reflex,cerebellum,brain} must never import each other
          if (sourceFile.startsWith("policy/") && targetFile.startsWith("policy/")) {
            const sourcePolicy = sourceFile.split("/")[1];
            const targetPolicy = targetFile.split("/")[1];
            if (sourcePolicy !== targetPolicy) {
              violations.push(
                `${sourceFile} -> ${targetFile} (policy/${sourcePolicy} cannot import policy/${targetPolicy})`,
              );
            }
          }
        } else if (sourceMod in LEGACY_RANK && targetMod in LEGACY_RANK) {
          if (LEGACY_RANK[targetMod]! > LEGACY_RANK[sourceMod]!) {
            violations.push(`${sourceFile} -> ${targetFile}`);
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
});
