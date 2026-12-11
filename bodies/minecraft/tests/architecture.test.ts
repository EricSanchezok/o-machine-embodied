/**
 * Automated architecture boundary & acyclicity gate for `@omachine/body-minecraft`.
 *
 * Mechanically enforces the 5-layer unidirectional information flow:
 *   L0 protocol -> L1 perception -> L2 motor -> L3 control -> L4 runtime -> root (index/main)
 *
 * Fails immediately if any file introduces an upward import, a sideways coupling violation,
 * an unrecognized top-level source file, or a circular dependency.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

const LAYER_RANK: Record<string, number> = {
  protocol: 0,
  perception: 1,
  motor: 2,
  control: 3,
  runtime: 4,
};

const ALLOWED_ROOT_FILES = new Set(["index.ts", "main.ts"]);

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

function getLayerOfFile(relativePath: string): string | "root" {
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

describe("Minecraft Body 5-layer architecture boundaries", () => {
  const allFiles = collectTypeScriptFiles(SRC_ROOT);
  const importGraph = new Map<string, string[]>();
  for (const file of allFiles) {
    importGraph.set(getRelativeSourcePath(file), extractInternalImports(file));
  }

  it("places every source file strictly inside L0-L4 layer directories or root entrypoints", () => {
    const misplaced: string[] = [];
    for (const relPath of importGraph.keys()) {
      const layer = getLayerOfFile(relPath);
      if (layer === "root") {
        if (!ALLOWED_ROOT_FILES.has(relPath)) {
          misplaced.push(relPath);
        }
      } else if (!(layer in LAYER_RANK)) {
        misplaced.push(relPath);
      }
    }
    expect(misplaced).toEqual([]);
  });

  it("enforces strictly unidirectional L0 -> L1 -> L2 -> L3 -> L4 dependencies with zero upward imports", () => {
    const violations: string[] = [];
    for (const [sourceFile, targets] of importGraph.entries()) {
      const sourceLayer = getLayerOfFile(sourceFile);
      if (sourceLayer === "root") continue;
      const sourceRank = LAYER_RANK[sourceLayer]!;

      for (const targetFile of targets) {
        expect(importGraph.has(targetFile), `Broken import ${sourceFile} -> ${targetFile}`).toBe(
          true,
        );
        const targetLayer = getLayerOfFile(targetFile);
        if (targetLayer === "root") {
          violations.push(`${sourceFile} (${sourceLayer}) -> ${targetFile} (root)`);
          continue;
        }
        const targetRank = LAYER_RANK[targetLayer]!;
        if (targetRank > sourceRank) {
          violations.push(
            `${sourceFile} (L${sourceRank} ${sourceLayer}) -> ${targetFile} (L${targetRank} ${targetLayer})`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids tactics -> reflex sideways coupling and preserves zero circular dependencies", () => {
    expect(importGraph.get("control/tactics.ts") ?? []).not.toContain("control/reflex.ts");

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
