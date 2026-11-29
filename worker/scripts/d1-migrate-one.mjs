#!/usr/bin/env node
// Apply exactly ONE D1 migration, only with explicit confirmation. Dry run unless --execute is given.
//
//   node scripts/d1-migrate-one.mjs --file 0004_shopbot.sql --sha256 <sha of the reviewed file> \
//        --confirm "APPLY 0004_shopbot.sql" --bookmark <Time Travel bookmark taken before> [--execute]
//
// Checks (all must pass): file exists, sha256 matches the reviewed file, confirmation text, bookmark present,
// the file is the NEXT pending migration on the live database. Then it stages only the files up to the target
// in a temporary migrations folder and runs `wrangler d1 migrations apply` against that folder.
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrations, sha256Of, parsePending, planMigration } from './lib/migrate-guard.mjs';
import { verifyAll, summarize } from './verify-r2-assets.mjs';
import { runWrangler, wranglerBin } from './lib/wrangler-exec.mjs';
import { parseToml, productionIdentity, assertStagingDatabase, assertStagingBucket, PLACEHOLDER } from './lib/staging-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Migrations that must not be applied until a read-only R2 completeness check passes.
// 0010 switches six products from file delivery to the protected reader, so every reader page must exist and be non-empty first.
export const R2_PRECONDITION = new Set(['0010_reader_catalog.sql']);

export async function defaultVerifyR2({ bucket } = {}) {
  return summarize(await verifyAll({ concurrency: 8, bin: wranglerBin(), ...(bucket ? { bucket } : {}) }));
}

export function parseArgs(argv) {
  const o = { db: 'hayali', env: 'production', confirmStaging: '', file: '', sha256: '', confirm: '', bookmark: '', execute: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--execute') o.execute = true;
    else if (a === '--confirm-staging') o.confirmStaging = argv[++i] ?? '';
    else if (['--db', '--env', '--file', '--sha256', '--confirm', '--bookmark'].includes(a)) o[a.slice(2)] = argv[++i] ?? '';
    else throw new Error('unknown argument: ' + a);
  }
  return o;
}
export function defaultRun(args, opts = {}) {
  return runWrangler(args, opts);
}

// Which database may this run touch? Production mode: ONLY "hayali". Staging mode (--env staging): ONLY the staging database declared in
// [env.staging], after an explicit confirmation. There is no fallback between the two, and a production id can never be used for staging.
export function resolveMigrationTarget(o, tomlText) {
  if (!['production', 'staging'].includes(o.env)) throw new Error('refused: --env must be "production" or "staging"');
  if (o.env === 'production') {
    if (o.confirmStaging) throw new Error('refused: --confirm-staging is only valid with --env staging');
    if (o.db !== 'hayali') throw new Error('refused: production mode only migrates the production database "hayali". For staging use --env staging --db hayali-staging.');
    return { mode: 'production' };
  }
  const cfg = parseToml(tomlText), prod = productionIdentity(cfg), d = cfg.env?.staging?.d1_databases?.[0];
  if (!d) throw new Error('refused: [env.staging] has no D1 database');
  assertStagingDatabase(o.db, prod);
  if (d.database_name !== o.db) throw new Error('refused: ' + o.db + ' is not the staging database declared in wrangler.toml');
  if (!d.database_id || PLACEHOLDER.test(String(d.database_id))) throw new Error('refused: the staging database is not provisioned yet (database_id is a placeholder)');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(d.database_id)) throw new Error('refused: the staging database_id is not a UUID');
  if (d.database_id === prod.dbId) throw new Error('refused: the staging database_id equals the PRODUCTION database id');
  if (o.confirmStaging !== 'MIGRATE STAGING ' + o.db) throw new Error('refused: type --confirm-staging "MIGRATE STAGING ' + o.db + '"');
  const bucket = assertStagingBucket(cfg.env.staging.r2_buckets?.[0]?.bucket_name, prod);
  return { mode: 'staging', dbId: d.database_id, bucket };
}

export async function migrateMain({ argv, run = defaultRun, root = ROOT, log = console.log, verifyR2 = defaultVerifyR2 } = {}) {
  const o = parseArgs(argv);
  if (!/^[a-z0-9_-]{1,40}$/.test(o.db)) throw new Error('invalid database name');
  // This tool always targets the database_id of the top-level (production) wrangler.toml. A different name would only relabel it,
  // so refuse anything but the production database: staging has its own path (see STAGING_SETUP_GUIDE.md).
  const target = resolveMigrationTarget(o, readFileSync(join(root, 'wrangler.toml'), 'utf8'));
  // staging runs use the repository's worker/ directory as wrangler's working directory and always carry --env staging
  const wr = target.mode === 'staging' ? (args) => run([...args, '--env', 'staging'], { cwd: root }) : (args) => run(args);
  const dir = join(root, 'migrations');
  const files = listMigrations(dir);
  const actualSha = files.includes(o.file) ? sha256Of(join(dir, o.file)) : '';
  const listing = wr(['d1', 'migrations', 'list', o.db, '--remote']);
  if (listing.code !== 0) throw new Error('could not list migrations on the live database');
  const pending = parsePending(listing.out);
  const plan = planMigration({ files, pending, target: o.file, expectedSha: o.sha256, actualSha, confirm: o.confirm, bookmark: o.bookmark });
  if (!plan.ok) throw new Error('refused:\n - ' + plan.errors.join('\n - '));
  log(`plan: apply ${o.file} (sha256 ${actualSha}); pending now: ${pending.join(', ')}`);
  if (R2_PRECONDITION.has(o.file)) {
    log('precondition: read-only R2 completeness check (every product file, cover, sample and reader page)...');
    const r2 = await verifyR2(target.mode === 'staging' ? { bucket: target.bucket } : undefined);
    if (!r2 || r2.bad.length || r2.ok !== r2.total || r2.total < 1) {
      throw new Error('refused: precondition failed, the R2 inventory is not complete (' + (r2 ? r2.bad.slice(0, 5).join('; ') + (r2.bad.length > 5 ? ' ...' : '') : 'no result') + '). Fix the objects, re-run scripts/verify-r2-assets.mjs, then retry.');
    }
    log(`precondition OK: ${r2.ok}/${r2.total} objects present and valid`);
  }
  if (!o.execute) { log('DRY RUN: nothing was changed. Add --execute to apply.'); return { applied: false, pending }; }

  const tmp = mkdtempSync(join(tmpdir(), 'd1-migrate-'));
  try {
    const mig = join(tmp, 'migrations');
    mkdirSync(mig, { recursive: true });
    for (const f of plan.staging) copyFileSync(join(dir, f), join(mig, f));
    const toml = readFileSync(join(root, 'wrangler.toml'), 'utf8');
    const dbId = target.mode === 'staging' ? target.dbId : /database_id\s*=\s*"([0-9a-f-]{36})"/.exec(toml)?.[1];
    if (!dbId) throw new Error('database_id not found in wrangler.toml');
    const cfg = join(tmp, 'wrangler.toml');
    writeFileSync(cfg, `name = "d1-migrate-one"\ncompatibility_date = "2025-01-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "${o.db}"\ndatabase_id = "${dbId}"\nmigrations_dir = "migrations"\n`);
    const ap = run(['d1', 'migrations', 'apply', o.db, '--remote', '--config', cfg]);
    if (ap.code !== 0) throw new Error('apply failed (exit ' + ap.code + ')');
    const after = wr(['d1', 'migrations', 'list', o.db, '--remote']);
    const left = after.code === 0 ? parsePending(after.out) : null;
    const expected = pending.filter((p) => p !== o.file);
    if (!left || left.join() !== expected.join()) throw new Error('post-check failed: pending list is ' + JSON.stringify(left) + ', expected ' + JSON.stringify(expected));
    log(`APPLIED ${o.file}. Still pending: ${left.length ? left.join(', ') : 'none'}`);
    return { applied: true, pending: left };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrateMain({ argv: process.argv.slice(2) }).catch((e) => { console.error('MIGRATION STOPPED:', e.message); process.exit(1); });
}
