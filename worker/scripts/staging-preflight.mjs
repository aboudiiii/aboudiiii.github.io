#!/usr/bin/env node
// Staging preflight. READ-ONLY and offline: it only reads files in this repository. It never contacts Cloudflare or Telegram.
// It FAILS (exit 1) if the staging configuration or workflow could touch a production resource.
//
//   node scripts/staging-preflight.mjs                      check configuration (placeholders are reported, not fatal)
//   node scripts/staging-preflight.mjs --require-provisioned  also fail while staging resources are still placeholders
//   node scripts/staging-preflight.mjs --print-commands     print the exact (not executed) resource-creation commands
//   node scripts/staging-preflight.mjs --json               machine readable result
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStagingConfig, parseToml, productionIdentity, REQUIRED_STAGING_SECRETS, FORBIDDEN_STAGING_SECRETS, rejectProductionArgs } from './lib/staging-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(ROOT, '..');
const lf = (s) => s.replace(/\r\n/g, '\n');

// The staging workflow (if present) must stay inside staging.
export function checkStagingWorkflow(text) {
  const errors = [];
  const t = lf(text).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  if (!/^\s+environment: staging\s*$/m.test(t)) errors.push('staging workflow: the deploy job must use the "staging" environment');
  if (/environment:\s*production/.test(t)) errors.push('staging workflow: references a production environment');
  if (/secrets\.PRODUCTION_GATE/.test(t)) errors.push('staging workflow: must not use the production gate secret');
  for (const m of t.matchAll(/secrets\.([A-Z0-9_]+)/g)) if (!/^STAGING_/.test(m[1])) errors.push(`staging workflow: secret ${m[1]} is not STAGING_ prefixed`);
  for (const m of t.matchAll(/wrangler(?:[.]js|@[0-9]+)?[ ]+(deploy|d1|r2|secret|kv)(?![A-Za-z0-9]).*/g)) {
    if (!/--env[ =]staging(?![A-Za-z0-9-])/.test(m[0])) errors.push(`staging workflow: wrangler ${m[1]} without --env staging`);
  }
  if (/hayali-shop-files(?!-staging)\b/.test(t) || /d1 [a-z]+ hayali(?!-staging)\b/.test(t)) errors.push('staging workflow: mentions a production resource name');
  if (/telegram-post|d1-migrate-one|d1-backup/.test(t)) errors.push('staging workflow: calls a production-only script');
  return errors;
}

export function preflight({ tomlText, workflowText = null, requireProvisioned = false } = {}) {
  const r = checkStagingConfig(tomlText);
  const errors = [...r.errors];
  if (workflowText !== null) errors.push(...checkStagingWorkflow(workflowText));
  if (requireProvisioned) errors.push(...r.pending.map((p) => 'not provisioned: ' + p));
  return { ok: errors.length === 0, errors, pending: r.pending, staging: r.staging, production: r.prod };
}

export function commands(tomlText) {
  const cfg = parseToml(tomlText);
  const st = cfg.env.staging;
  const db = st.d1_databases[0].database_name, bucket = st.r2_buckets[0].bucket_name, name = st.name;
  const w = 'node node_modules/wrangler/bin/wrangler.js';
  const list = [
    ['1. create the staging D1 database (copy the printed database_id into wrangler.toml [[env.staging.d1_databases]])', `${w} d1 create ${db}`],
    ['2. create the staging R2 bucket (private, no public access)', `${w} r2 bucket create ${bucket}`],
    ['3. re-run the preflight with the real ids', 'node scripts/staging-preflight.mjs --require-provisioned'],
    ['4. apply migrations 0001-0012 to STAGING ONLY', `${w} d1 migrations apply DB --env staging --remote`],
    ['5. seed synthetic fixtures (staging only)', `${w} d1 execute DB --env staging --remote --file staging/seed.sql`],
    ['6. upload synthetic assets (dry run first, then --execute)', 'node scripts/staging-assets.mjs --out "<local folder outside the repo>"  and  node scripts/staging-assets.mjs --upload --execute'],
    ['7. verify staging R2 (read-only)', `node scripts/verify-r2-assets.mjs --bucket ${bucket}`],
    ...REQUIRED_STAGING_SECRETS.map((s) => [`8. secret ${s} (typed at the hidden prompt, never in chat/Git/logs)`, `${w} secret put ${s} --env staging`]),
    ['9. deploy the staging Worker (only after the checklist)', `${w} deploy --env staging`],
    ['10. register the TEST bot webhook (only with the test bot token and staging URL)', 'open https://' + name + '.<account-subdomain>.workers.dev/setup-shop/<SHOP_TG_WEBHOOK_SECRET> once'],
  ];
  for (const [, c] of list) rejectProductionArgs(c.split(/\s+/).filter((x) => !x.startsWith('<')));
  return list;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const tomlText = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  const wfPath = join(REPO, '.github', 'workflows', 'staging.yml');
  const res = preflight({ tomlText, workflowText: existsSync(wfPath) ? readFileSync(wfPath, 'utf8') : null, requireProvisioned: args.includes('--require-provisioned') });
  if (args.includes('--print-commands')) {
    for (const [d, c] of commands(tomlText)) console.log('# ' + d + '\n' + c + '\n');
    console.log('# Forbidden in staging (must never be set): ' + FORBIDDEN_STAGING_SECRETS.join(', '));
    process.exit(0);
  }
  if (args.includes('--json')) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(`staging Worker: ${res.staging.worker} | D1: ${res.staging.dbName} | R2: ${res.staging.bucket}`);
    for (const p of res.pending) console.log('PENDING  ' + p);
    for (const e of res.errors) console.log('ERROR    ' + e);
    console.log(res.ok ? 'PREFLIGHT OK (no production resource is referenced by the staging configuration)' : 'PREFLIGHT FAILED');
  }
  process.exit(res.ok ? 0 : 1);
}
