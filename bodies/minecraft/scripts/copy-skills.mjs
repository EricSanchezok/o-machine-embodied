#!/usr/bin/env node
/**
 * Copies `bodies/minecraft/skills/` into `bodies/minecraft/dist/skills/` after `tsc`, preserving
 * file permissions (including executable bits on `scripts/*.py`) so built packages and fast
 * host overlays always ship the complete multi-file skill tree alongside compiled JS.
 */

import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const srcSkills = path.join(pkgRoot, "skills");
const distSkills = path.join(pkgRoot, "dist", "skills");

if (!existsSync(srcSkills)) {
  console.error(`copy-skills: missing source directory '${srcSkills}'`);
  process.exit(1);
}

rmSync(distSkills, { recursive: true, force: true });
mkdirSync(path.dirname(distSkills), { recursive: true });
cpSync(srcSkills, distSkills, {
  recursive: true,
  preserveTimestamps: true,
  filter: (file) => path.basename(file) !== "__pycache__" && !file.endsWith(".pyc"),
});
