#!/usr/bin/env node
// validate-catalog.mjs — zero-dependency deterministic validator for root catalog.json.
// Verifies structural invariants, embodied@1.0 wire enum parity, docs_path existence,
// Body -> Cerebellum cross-references, and zero embedded secrets.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACTION_MODES = new Set(['discrete_choice', 'structured_command', 'action_chunk']);
const PROTOCOLS = new Set(['djev_evaluate', 'open_ai_chat', 'action_chunk', 'http_custom']);
const TRANSPORTS = new Set(['stdio', 'reverse_ws', 'forward_ws']);
const DJEV_DIALECTS = new Set(['typesafe_systemone', 'openrouter_decisions', 'local_evaluate']);
const REASONING_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'max']);
const CATEGORIES = new Set(['game', 'robotics', 'simulation', 'template']);
const TIERS = new Set(['flagship', 'starter', 'community']);

const errors = [];

function check(cond, msg) {
  if (!cond) errors.push(msg);
}

async function checkFileExists(relPath, ctx) {
  check(typeof relPath === 'string' && relPath.length > 0 && !relPath.startsWith('/') && !relPath.includes('..'),
    `${ctx}: invalid relative path '${relPath}'`);
  if (typeof relPath !== 'string') return;
  try {
    const st = await stat(path.join(REPO_ROOT, relPath));
    check(st.isFile(), `${ctx}: '${relPath}' is not a regular file`);
  } catch {
    errors.push(`${ctx}: referenced file '${relPath}' does not exist`);
  }
}

async function main() {
  const catalogRaw = await readFile(path.join(REPO_ROOT, 'catalog.json'), 'utf8');
  const schemaRaw = await readFile(path.join(REPO_ROOT, 'protocol/schemas/catalog.schema.json'), 'utf8');
  const catalog = JSON.parse(catalogRaw);
  const schema = JSON.parse(schemaRaw);

  check(schema?.type === 'object' && schema?.properties?.bodies && schema?.properties?.cerebellums,
    'protocol/schemas/catalog.schema.json must define root object with bodies and cerebellums');
  check(catalog.schema_version === 1, `expected schema_version === 1, got ${catalog.schema_version}`);
  check(catalog.protocol_version === 'om-body/0-beta', `unexpected protocol_version '${catalog.protocol_version}'`);
  check(catalog.embodied_contract === 'embodied@1.0', `unexpected embodied_contract '${catalog.embodied_contract}'`);
  check(Array.isArray(catalog.bodies) && catalog.bodies.length > 0, 'catalog.bodies must be a non-empty array');
  check(Array.isArray(catalog.cerebellums) && catalog.cerebellums.length > 0, 'catalog.cerebellums must be a non-empty array');

  // Guard against accidental plaintext secret leakage.
  check(!/apikey_[0-9a-f]{16,}|sk-[A-Za-z0-9]{16,}|om-bt-[A-Za-z0-9_-]{16,}/.test(catalogRaw),
    'catalog.json must never contain API keys or Bearer tokens');

  const cerebIds = new Set();
  for (const c of catalog.cerebellums ?? []) {
    const ctx = `cerebellum '${c?.id}'`;
    check(ID_RE.test(c?.id ?? '') && c.id.toLowerCase() !== 'none', `${ctx}: invalid identifier`);
    check(!cerebIds.has(c.id), `${ctx}: duplicate cerebellum id`);
    cerebIds.add(c.id);
    check(TIERS.has(c.tier), `${ctx}: invalid tier '${c.tier}'`);
    check(['cloud_api', 'self_hosted'].includes(c.hosting), `${ctx}: invalid hosting '${c.hosting}'`);
    await checkFileExists(c.docs_path, ctx);

    const tmpl = c.upsert_template ?? {};
    check(PROTOCOLS.has(tmpl.protocol), `${ctx}: invalid protocol '${tmpl.protocol}'`);
    check(typeof tmpl.endpoint === 'string' && /^https?:\/\/.+/.test(tmpl.endpoint), `${ctx}: invalid endpoint '${tmpl.endpoint}'`);
    check(Array.isArray(tmpl.supported_action_modes) && tmpl.supported_action_modes.length > 0,
      `${ctx}: supported_action_modes must be non-empty`);
    for (const mode of tmpl.supported_action_modes ?? []) {
      check(ACTION_MODES.has(mode), `${ctx}: invalid action_mode '${mode}'`);
    }
    check(!('api_key' in tmpl), `${ctx}: upsert_template must never include api_key`);
    check(!('observation_space_id' in tmpl), `${ctx}: observation_space_id is removed`);
    if (tmpl.protocol === 'djev_evaluate' && tmpl.extra?.dialect !== undefined) {
      check(DJEV_DIALECTS.has(tmpl.extra.dialect), `${ctx}: invalid djev_evaluate dialect '${tmpl.extra.dialect}'`);
    }
    if (tmpl.reasoning_effort !== undefined) {
      check(REASONING_EFFORTS.has(tmpl.reasoning_effort), `${ctx}: invalid reasoning_effort '${tmpl.reasoning_effort}'`);
    }
    if (c.auth?.env_hint !== undefined) {
      check(ENV_KEY_RE.test(c.auth.env_hint), `${ctx}: invalid auth.env_hint '${c.auth.env_hint}'`);
    }
  }

  const bodyIds = new Set();
  for (const b of catalog.bodies ?? []) {
    const ctx = `body '${b?.id}'`;
    check(ID_RE.test(b?.id ?? '') && b.id.toLowerCase() !== 'none', `${ctx}: invalid identifier`);
    check(!bodyIds.has(b.id), `${ctx}: duplicate body id`);
    bodyIds.add(b.id);
    check(CATEGORIES.has(b.category), `${ctx}: invalid category '${b.category}'`);
    check(TIERS.has(b.tier), `${ctx}: invalid tier '${b.tier}'`);
    await checkFileExists(b.docs_path, ctx);
    check(Array.isArray(b.supported_action_modes) && b.supported_action_modes.length > 0,
      `${ctx}: supported_action_modes must be non-empty`);
    for (const mode of b.supported_action_modes ?? []) {
      check(ACTION_MODES.has(mode), `${ctx}: invalid action_mode '${mode}'`);
    }
    for (const cid of b.recommended_cerebellum_ids ?? []) {
      check(cerebIds.has(cid), `${ctx}: recommended_cerebellum_id '${cid}' not found in catalog.cerebellums`);
    }
    check(Array.isArray(b.transports) && b.transports.length > 0, `${ctx}: transports must be non-empty`);
    const recommendedCount = (b.transports ?? []).filter((t) => t.recommended).length;
    check(recommendedCount === 1, `${ctx}: expected exactly 1 recommended transport, got ${recommendedCount}`);
    for (const t of b.transports ?? []) {
      check(TRANSPORTS.has(t.kind), `${ctx}: invalid transport kind '${t.kind}'`);
      const wire = t.upsert_template?.transport;
      check(wire?.kind === t.kind, `${ctx}: upsert_template.transport.kind must match transport.kind`);
      if (t.kind === 'stdio') {
        check(typeof wire?.command === 'string' && wire.command.trim().length > 0, `${ctx}: stdio transport requires command`);
      } else if (t.kind === 'forward_ws') {
        check(typeof wire?.url === 'string' && /^wss?:\/\/.+/.test(wire.url), `${ctx}: forward_ws transport requires ws(s):// url`);
      }
      for (const field of t.optional_fields ?? []) {
        if (field.env_key !== undefined) {
          check(ENV_KEY_RE.test(field.env_key), `${ctx}: invalid optional_field env_key '${field.env_key}'`);
        }
      }
    }
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`validate-catalog: ${err}`);
    process.exit(1);
  }
  console.log(`validate-catalog: OK (${bodyIds.size} bodies, ${cerebIds.size} cerebellums)`);
}

main().catch((err) => {
  console.error(`validate-catalog: fatal ${err.message}`);
  process.exit(2);
});
