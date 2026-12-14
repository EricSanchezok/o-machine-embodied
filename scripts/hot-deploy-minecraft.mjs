#!/usr/bin/env node
/**
 * Fast local-compile hot-deploy for `@omachine/body-minecraft` via host bind-mount overlay.
 *
 * Compiles `bodies/minecraft` locally (~1.5 s), uploads `dist/` + `SKILL.md` to the target OMS
 * BlobStore via `om blob upload` / `om blob presign`, and atomically swaps the read-only host
 * overlay (`/opt/o-machine-ops/runtime/minecraft-overlay/{dist,SKILL.md}`) on the cloud host
 * before restarting `o-machine-oms-body-minecraft-1` (~5-8 s end-to-end vs ~4 min Docker rebuild).
 *
 * Usage:
 *   node scripts/hot-deploy-minecraft.mjs                 # local build + ~6 s overlay hot-deploy
 *   node scripts/hot-deploy-minecraft.mjs --rollback      # restore previous overlay + restart
 *   node scripts/hot-deploy-minecraft.mjs --skip-build    # reuse existing bodies/minecraft/dist
 *   node scripts/hot-deploy-minecraft.mjs --rebuild-image # full host git pull + docker build (for package.json changes)
 *
 * Environment overrides:
 *   OMACHINE_SWAS_REGION    (default: cn-hongkong)
 *   OMACHINE_SWAS_INSTANCE  (default: 7d91a66832a94c71a9abe0b50b6255d5)
 *   OMACHINE_OVERLAY_DIR    (default: /opt/o-machine-ops/runtime/minecraft-overlay)
 *   OMACHINE_MC_CONTAINER   (default: o-machine-oms-body-minecraft-1)
 *   OMACHINE_MACHINE        (optional `om -m <alias>` machine profile)
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const MC_DIR = join(REPO_ROOT, "bodies/minecraft");

const REGION = process.env.OMACHINE_SWAS_REGION ?? "cn-hongkong";
const INSTANCE = process.env.OMACHINE_SWAS_INSTANCE ?? "7d91a66832a94c71a9abe0b50b6255d5";
const OVERLAY_DIR = process.env.OMACHINE_OVERLAY_DIR ?? "/opt/o-machine-ops/runtime/minecraft-overlay";
const CONTAINER = process.env.OMACHINE_MC_CONTAINER ?? "o-machine-oms-body-minecraft-1";
const MACHINE = process.env.OMACHINE_MACHINE ?? "";

const args = new Set(process.argv.slice(2));
const isRollback = args.has("--rollback");
const isRebuild = args.has("--rebuild-image");
const skipBuild = args.has("--skip-build");

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

function runSwasCommand(name, shellScript, timeoutSecs = 120) {
  const invokeRaw = run("aliyun", [
    "swas-open",
    "RunCommand",
    "--RegionId",
    REGION,
    "--InstanceId",
    INSTANCE,
    "--Type",
    "RunShellScript",
    "--Name",
    name,
    "--Timeout",
    String(timeoutSecs),
    "--CommandContent",
    shellScript,
  ]);
  const invoke = JSON.parse(invokeRaw);
  const invokeId = invoke.InvokeId;
  if (!invokeId) throw new Error(`SWAS RunCommand failed: ${invokeRaw}`);

  const deadline = Date.now() + (timeoutSecs + 15) * 1000;
  while (Date.now() < deadline) {
    const resRaw = run("aliyun", [
      "swas-open",
      "DescribeInvocationResult",
      "--RegionId",
      REGION,
      "--InstanceId",
      INSTANCE,
      "--InvokeId",
      invokeId,
    ]);
    const res = JSON.parse(resRaw).InvocationResult;
    const status = res?.InvocationStatus;
    if (status && status !== "Running" && status !== "Pending") {
      const output = res.Output ? Buffer.from(res.Output, "base64").toString("utf8") : "";
      if (res.ExitCode !== 0) {
        throw new Error(`SWAS command '${name}' exited ${res.ExitCode} (${status}):\n${output}`);
      }
      return output;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
  }
  throw new Error(`Timed out waiting for SWAS command '${name}' (${invokeId}).`);
}

function omArgs(subArgs) {
  return MACHINE ? ["-m", MACHINE, ...subArgs] : subArgs;
}

const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

if (isRollback) {
  console.log(`[hot-deploy] Rolling back overlay in ${OVERLAY_DIR}...`);
  const script = `set -euo pipefail
test -d "${OVERLAY_DIR}/.prev/dist"
test -f "${OVERLAY_DIR}/.prev/SKILL.md"
docker stop -t 3 "${CONTAINER}" >/dev/null || true
find "${OVERLAY_DIR}/dist" -mindepth 1 -delete
cp -a "${OVERLAY_DIR}/.prev/dist/." "${OVERLAY_DIR}/dist/"
cp -f "${OVERLAY_DIR}/.prev/SKILL.md" "${OVERLAY_DIR}/SKILL.md"
chmod -R a+rX "${OVERLAY_DIR}/dist" "${OVERLAY_DIR}/SKILL.md"
docker start "${CONTAINER}" >/dev/null
sleep 1
docker ps --filter "name=^/${CONTAINER}$" --format "container={{.Names}} status={{.Status}}"
`;
  const out = runSwasCommand("om-mc-rollback", script, 60);
  console.log(out.trim());
  console.log(`[hot-deploy] Rollback complete in ${elapsed()}.`);
  process.exit(0);
}

if (isRebuild) {
  console.log("[hot-deploy] Running full host image rebuild (use when dependencies change)...");
  const script = `set -euo pipefail
cd /opt/o-machine-ops/src/o-machine-embodied
git fetch origin main && git reset --hard origin/main
docker build --no-cache -t o-machine-body-minecraft:edge -f bodies/minecraft/Dockerfile .
cd /opt/o-machine-ops && docker compose up -d --no-deps --force-recreate oms-body-minecraft
docker ps --filter "name=^/${CONTAINER}$" --format "container={{.Names}} status={{.Status}}"
`;
  const out = runSwasCommand("om-mc-rebuild-image", script, 600);
  console.log(out.trim());
  console.log(`[hot-deploy] Full image rebuild complete in ${elapsed()}.`);
  process.exit(0);
}

if (!skipBuild) {
  console.log("[hot-deploy] 1/4 Building bodies/minecraft locally...");
  run("npm", ["run", "build"], { cwd: MC_DIR, stdio: "inherit" });
}

const stageTmp = mkdtempSync(join(tmpdir(), "om-mc-overlay-"));
try {
  const tarball = join(stageTmp, "mc-overlay.tar.gz");
  console.log(`[hot-deploy] 2/4 Packing dist/ + SKILL.md (${elapsed()})...`);
  run("tar", ["--no-xattrs", "-czf", tarball, "-C", MC_DIR, "dist", "SKILL.md"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const sizeKb = (statSync(tarball).size / 1024).toFixed(1);

  console.log(`[hot-deploy] 3/4 Uploading ${sizeKb} KB tarball to OMS BlobStore (${elapsed()})...`);
  const uploadJson = JSON.parse(
    run("om", omArgs(["blob", "upload", "--json", "--name", "mc-overlay.tar.gz", tarball])),
  );
  const blobId = uploadJson.id ?? uploadJson.blob_id;
  if (!blobId) throw new Error(`Unexpected om blob upload output: ${JSON.stringify(uploadJson)}`);
  const presignJson = JSON.parse(
    run("om", omArgs(["blob", "presign", "--json", "--ttl-secs", "120", blobId])),
  );
  const url = presignJson.url;
  if (!url) throw new Error(`Unexpected om blob presign output: ${JSON.stringify(presignJson)}`);

  const commitSha = run("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT }).trim();
  console.log(`[hot-deploy] 4/4 Swapping host overlay & restarting ${CONTAINER} (${commitSha}, ${elapsed()})...`);

  const script = `set -euo pipefail
test -d "${OVERLAY_DIR}/dist" || { echo "Overlay dir ${OVERLAY_DIR}/dist missing — configure compose.yml bind mounts first."; exit 2; }
STAGE=$(mktemp -d /tmp/mc-overlay-stage.XXXXXX)
trap 'rm -rf "$STAGE" /tmp/mc-overlay.tar.gz' EXIT
curl -kfsSL "${url}" -o /tmp/mc-overlay.tar.gz
tar -xzf /tmp/mc-overlay.tar.gz -C "$STAGE"
test -f "$STAGE/dist/index.js"
test -f "$STAGE/SKILL.md"
chmod -R a+rX "$STAGE"

docker stop -t 3 "${CONTAINER}" >/dev/null || true
rm -rf "${OVERLAY_DIR}/.prev"
mkdir -p "${OVERLAY_DIR}/.prev/dist"
cp -a "${OVERLAY_DIR}/dist/." "${OVERLAY_DIR}/.prev/dist/"
cp -f "${OVERLAY_DIR}/SKILL.md" "${OVERLAY_DIR}/.prev/SKILL.md"

find "${OVERLAY_DIR}/dist" -mindepth 1 -delete
cp -a "$STAGE/dist/." "${OVERLAY_DIR}/dist/"
cp -f "$STAGE/SKILL.md" "${OVERLAY_DIR}/SKILL.md"
chmod -R a+rX "${OVERLAY_DIR}/dist" "${OVERLAY_DIR}/SKILL.md"
printf '%s\\n' "${commitSha}" > "${OVERLAY_DIR}/.deployed_rev"

docker start "${CONTAINER}" >/dev/null
sleep 1
docker ps --filter "name=^/${CONTAINER}$" --format "container={{.Names}} status={{.Status}}"
`;
  const out = runSwasCommand("om-mc-overlay-swap", script, 90);
  console.log(out.trim());
  console.log(`[hot-deploy] Deployed ${commitSha} (${sizeKb} KB) in ${elapsed()}.`);
} finally {
  rmSync(stageTmp, { recursive: true, force: true });
}
