import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMigrations, parsePending, planMigration, sha256Of } from '../scripts/lib/migrate-guard.mjs';
import { migrateMain } from '../scripts/d1-migrate-one.mjs';

const BOOKMARK = '00000001-00000002-00000003-0123456789abcdef0123456789abcdef';
const NAMES = ['0001_init.sql', '0002_x.sql', '0003_y.sql', '0004_shopbot.sql', '0005_shopbot_catalog.sql', '0006_lock.sql'];
const listing = (names) => names.length
  ? ` ⛅️ wrangler 4.169.0\nResource location: remote \n\nMigrations to be applied:\n┌──────┐\n│ Name │\n├──────┤\n${names.map((n) => `│ ${n} │`).join('\n├──────┤\n')}\n└──────┘\n`
  : ' ⛅️ wrangler 4.169.0\nResource location: remote \n\n✅ No migrations to apply!\n';

const sha = (s) => s.padEnd(64, '0');
const baseline = (over = {}) => ({ files: NAMES, pending: ['0004_shopbot.sql', '0005_shopbot_catalog.sql', '0006_lock.sql'], target: '0004_shopbot.sql', expectedSha: sha('ab'), actualSha: sha('ab'), confirm: 'APPLY 0004_shopbot.sql', bookmark: BOOKMARK, ...over });

test('parsePending reads wrangler output: pending names, none pending, unknown format', () => {
  assert.deepEqual(parsePending(listing(['0005_b.sql', '0004_a.sql'])), ['0004_a.sql', '0005_b.sql']);
  assert.deepEqual(parsePending(listing([])), []);
  assert.throws(() => parsePending('error: not logged in'), /unrecognised/);
});

test('planMigration accepts exactly the next pending migration with every guard satisfied', () => {
  const p = planMigration(baseline());
  assert.equal(p.ok, true);
  assert.deepEqual(p.staging, ['0001_init.sql', '0002_x.sql', '0003_y.sql', '0004_shopbot.sql'], 'only files up to the target are staged');
});

test('planMigration refuses every unsafe variation', () => {
  const bad = (over) => planMigration(baseline(over));
  assert.match(bad({ confirm: 'apply 0004_shopbot.sql' }).errors.join(), /confirmation/);
  assert.match(bad({ confirm: 'APPLY 0005_shopbot_catalog.sql' }).errors.join(), /confirmation/);
  assert.match(bad({ confirm: '' }).errors.join(), /confirmation/);
  assert.match(bad({ actualSha: sha('cd') }).errors.join(), /differs from the reviewed sha256/);
  assert.match(bad({ expectedSha: '' }).errors.join(), /sha256/);
  assert.match(bad({ expectedSha: 'xyz' }).errors.join(), /sha256/);
  assert.match(bad({ bookmark: '' }).errors.join(), /bookmark/);
  assert.match(bad({ bookmark: 'abc' }).errors.join(), /bookmark/);
  assert.match(bad({ target: '0005_shopbot_catalog.sql', confirm: 'APPLY 0005_shopbot_catalog.sql' }).errors.join(), /out of order: the next pending migration is 0004_shopbot.sql/);
  assert.match(bad({ pending: ['0005_shopbot_catalog.sql'] }).errors.join(), /not pending/);
  assert.match(bad({ pending: [] }).errors.join(), /not pending/);
  assert.match(bad({ target: '../../etc/passwd', confirm: 'APPLY ../../etc/passwd' }).errors.join(), /invalid/);
  assert.match(bad({ target: '0099_missing.sql', confirm: 'APPLY 0099_missing.sql', pending: ['0099_missing.sql'] }).errors.join(), /not found/);
  for (const o of [{ confirm: 'x' }, { actualSha: sha('cd') }, { bookmark: '' }]) assert.equal(bad(o).ok, false);
});

// A scripted stand-in for wrangler that tracks which migrations are still pending.
function fakeRepoDir(files = NAMES) {
  const root = mkdtempSync(join(tmpdir(), 'mig-test-'));
  mkdirSync(join(root, 'migrations'));
  for (const f of files) writeFileSync(join(root, 'migrations', f), `-- ${f}\nSELECT 1;\n`);
  writeFileSync(join(root, 'wrangler.toml'), 'name="x"\n[[d1_databases]]\nbinding="DB"\ndatabase_name="hayali"\ndatabase_id = "11111111-2222-3333-4444-555555555555"\nmigrations_dir="migrations"\n');
  return root;
}
function fakeWrangler(initialPending, { applyOk = true, applyAll = false } = {}) {
  let pending = [...initialPending];
  const calls = [], staged = [];
  const run = (args) => {
    calls.push(args.join(' '));
    if (args[1] === 'migrations' && args[2] === 'list') return { code: 0, out: listing(pending) };
    if (args[1] === 'migrations' && args[2] === 'apply') {
      const cfg = args[args.indexOf('--config') + 1];
      const dir = join(cfg, '..', 'migrations');
      staged.push(...readdirSync(dir));
      if (!applyOk) return { code: 1, out: 'boom' };
      const stagedSet = new Set(readdirSync(dir));
      pending = applyAll ? [] : pending.filter((p) => !stagedSet.has(p));
      return { code: 0, out: 'applied' };
    }
    return { code: 1, out: 'unexpected ' + args.join(' ') };
  };
  return { run, calls, staged, pendingNow: () => pending };
}
const argsFor = (root, over = {}) => {
  const f = over.file ?? '0004_shopbot.sql';
  return ['--file', f, '--sha256', over.sha ?? sha256Of(join(root, 'migrations', f)), '--confirm', over.confirm ?? `APPLY ${f}`, '--bookmark', over.bookmark ?? BOOKMARK, ...(over.execute ? ['--execute'] : [])];
};

test('migrateMain default is a DRY RUN: it only lists migrations and changes nothing', async () => {
  const root = fakeRepoDir(), w = fakeWrangler(NAMES.slice(3)), logs = [];
  const r = await migrateMain({ argv: argsFor(root), run: w.run, root, log: (m) => logs.push(m) });
  assert.equal(r.applied, false);
  assert.deepEqual(w.calls, ['d1 migrations list hayali --remote']);
  assert.ok(logs.some((l) => /DRY RUN/.test(l)));
  assert.deepEqual(w.pendingNow(), NAMES.slice(3));
});

test('migrateMain --execute applies ONLY the target: others stay pending, staged folder holds files up to the target', async () => {
  const root = fakeRepoDir(), w = fakeWrangler(NAMES.slice(3));
  const r = await migrateMain({ argv: argsFor(root, { execute: true }), run: w.run, root, log() {} });
  assert.equal(r.applied, true);
  assert.deepEqual(w.staged.sort(), NAMES.slice(0, 4), 'staged folder must not contain 0005/0006');
  assert.deepEqual(w.pendingNow(), ['0005_shopbot_catalog.sql', '0006_lock.sql']);
  const apply = w.calls.find((c) => c.includes('migrations apply'));
  assert.match(apply, /--remote --config .*wrangler\.toml$/);
  assert.equal(w.calls.filter((c) => c.includes('migrations list')).length, 2, 'listed before and after');
});

test('migrateMain refuses before any production change: wrong confirmation, tampered file, out of order, bad bookmark', async () => {
  const root = fakeRepoDir();
  for (const over of [{ confirm: 'APPLY something_else.sql' }, { sha: sha('de') }, { bookmark: 'nope' }, { file: '0005_shopbot_catalog.sql' }]) {
    const w = fakeWrangler(NAMES.slice(3));
    await assert.rejects(migrateMain({ argv: argsFor(root, { ...over, execute: true }), run: w.run, root, log() {} }), /refused/);
    assert.ok(!w.calls.some((c) => c.includes('migrations apply')), 'apply never called: ' + JSON.stringify(over));
  }
});

test('migrateMain fails loudly if apply fails or the post-check shows anything unexpected', async () => {
  const root = fakeRepoDir();
  await assert.rejects(migrateMain({ argv: argsFor(root, { execute: true }), run: fakeWrangler(NAMES.slice(3), { applyOk: false }).run, root, log() {} }), /apply failed/);
  await assert.rejects(migrateMain({ argv: argsFor(root, { execute: true }), run: fakeWrangler(NAMES.slice(3), { applyAll: true }).run, root, log() {} }), /post-check failed/);
  const empty = fakeWrangler([]);
  await assert.rejects(migrateMain({ argv: argsFor(root, { execute: true }), run: empty.run, root, log() {} }), /not pending/);
});

test('the repository migrations are sequential, correctly named and the shop ones come after the website ones', () => {
  const files = listMigrations(new URL('../migrations/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.equal(files.length, 18);
  assert.ok(files.at(-6).startsWith('0013_order_notification_outbox'));
  assert.ok(files.at(-5).startsWith('0014_autopost_dedup'));
  assert.ok(files.at(-4).startsWith('0015_news_telegram_codes'));
  assert.ok(files.at(-3).startsWith('0016_smartzaki_news_subscribers'));
  assert.ok(files.at(-2).startsWith('0017_competitive_catalog_pricing'));
  assert.ok(files.at(-1).startsWith('0018_cinemotion_template'));
  files.forEach((f, i) => assert.equal(Number(f.slice(0, 4)), i + 1, f));
  assert.ok(files[3].startsWith('0004_shopbot'));
  assert.ok(files.at(-8).startsWith('0011_'));
  assert.ok(files.at(-7).startsWith('0012_shared_cart_and_currency'));
  assert.ok(files.at(-6).startsWith('0013_order_notification_outbox'));
});

test('sha256Of ignores CRLF vs LF so Windows and CI compute the same value; real migration hashes are stable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sha-test-'));
  writeFileSync(join(dir, 'lf.sql'), 'A;\nB;\n');
  writeFileSync(join(dir, 'crlf.sql'), 'A;\r\nB;\r\n');
  writeFileSync(join(dir, 'other.sql'), 'A;\nC;\n');
  assert.equal(sha256Of(join(dir, 'lf.sql')), sha256Of(join(dir, 'crlf.sql')));
  assert.notEqual(sha256Of(join(dir, 'lf.sql')), sha256Of(join(dir, 'other.sql')));
  const real = fileURLToPath(new URL('../migrations/0011_shop_housekeeping_indexes.sql', import.meta.url));
  assert.equal(sha256Of(real), '23d33c7bf9e77939688e5979958f7b544d69d5cc9f3aad716761d3d00d028f33');
  const four = fileURLToPath(new URL('../migrations/0004_shopbot.sql', import.meta.url));
  assert.equal(sha256Of(four), '7af2913b62535931dc1f4cc872a6066d573a5f742437328f83e200ad77f4cde2', 'same value on Windows (CRLF working copy) and Linux (LF)');
});

// ---- migration 0010 must not be applied while the R2 inventory is incomplete (e.g. the empty page reader-pages/x/57.webp)
import { R2_PRECONDITION } from '../scripts/d1-migrate-one.mjs';

const FILES_0010 = ['0001_init.sql', '0002_x.sql', '0003_y.sql', '0009_shopbot_protected_reader.sql', '0010_reader_catalog.sql', '0011_housekeeping.sql'];
const clean = { total: 534, ok: 534, bad: [] };
const dirty = { total: 534, ok: 533, bad: ['EMPTY reader-pages/x/57.webp'] };

test('0010 is in the R2 precondition set and really is the migration that switches products to the reader', () => {
  assert.deepEqual([...R2_PRECONDITION], ['0010_reader_catalog.sql']);
  const sql = readFileSync(fileURLToPath(new URL('../migrations/0010_reader_catalog.sql', import.meta.url)), 'utf8');
  assert.match(sql, /content_type='reader'/);
});

test('0010 is refused (dry run AND execute) while any R2 object is missing/empty; apply is never called', async () => {
  for (const execute of [false, true]) {
    const root = fakeRepoDir(FILES_0010), w = fakeWrangler(['0010_reader_catalog.sql', '0011_housekeeping.sql']);
    let calls = 0;
    await assert.rejects(
      migrateMain({ argv: argsFor(root, { file: '0010_reader_catalog.sql', execute }), run: w.run, root, log() {}, verifyR2: async () => { calls++; return dirty; } }),
      (e) => /precondition failed/.test(e.message) && /reader-pages\/x\/57\.webp/.test(e.message));
    assert.equal(calls, 1);
    assert.ok(!w.calls.some((c) => c.includes('migrations apply')), 'apply never called, execute=' + execute);
    assert.deepEqual(w.pendingNow(), ['0010_reader_catalog.sql', '0011_housekeeping.sql']);
  }
});

test('0010 is also refused when the verifier gives an incomplete or empty answer', async () => {
  for (const answer of [{ total: 534, ok: 534, bad: ['MISSING x'] }, { total: 534, ok: 500, bad: [] }, { total: 0, ok: 0, bad: [] }, null]) {
    const root = fakeRepoDir(FILES_0010), w = fakeWrangler(['0010_reader_catalog.sql']);
    await assert.rejects(migrateMain({ argv: argsFor(root, { file: '0010_reader_catalog.sql', execute: true }), run: w.run, root, log() {}, verifyR2: async () => answer }), /precondition failed/);
    assert.ok(!w.calls.some((c) => c.includes('migrations apply')));
  }
});

test('0010 proceeds only after a complete R2 check; other migrations never trigger the R2 check', async () => {
  const root = fakeRepoDir(FILES_0010), w = fakeWrangler(['0010_reader_catalog.sql', '0011_housekeeping.sql']);
  const r = await migrateMain({ argv: argsFor(root, { file: '0010_reader_catalog.sql', execute: true }), run: w.run, root, log() {}, verifyR2: async () => clean });
  assert.equal(r.applied, true);
  assert.deepEqual(w.pendingNow(), ['0011_housekeeping.sql']);

  const root2 = fakeRepoDir(), w2 = fakeWrangler(NAMES.slice(3));
  let called = 0;
  await migrateMain({ argv: argsFor(root2, { execute: true }), run: w2.run, root: root2, log() {}, verifyR2: async () => { called++; return dirty; } });
  assert.equal(called, 0, '0004 does not depend on R2');
});

// ------------------------------------------------------------------ environment-aware migration tool (production vs staging)
import { resolveMigrationTarget, parseArgs } from '../scripts/d1-migrate-one.mjs';

const PROD_ID = '11111111-2222-3333-4444-555555555555';
const STG_ID = '99999999-8888-7777-6666-555555555555';
const MIG_FILES = ['0001_init.sql', '0002_a.sql', '0003_b.sql', '0004_shopbot.sql', '0005_c.sql', '0006_d.sql', '0007_e.sql', '0008_f.sql', '0009_g.sql', '0010_reader_catalog.sql'];
const BM = '00000001-00000002-00000003-0123456789abcdef0123456789abcdef';
const fakeToml = (over = {}) => `name = "hayali-reviews"
[[d1_databases]]
binding = "DB"
database_name = "hayali"
database_id = "${PROD_ID}"
migrations_dir = "migrations"
[[r2_buckets]]
binding = "SHOP_FILES"
bucket_name = "hayali-shop-files"
[env.staging]
name = "hayali-reviews-staging"
[[env.staging.d1_databases]]
binding = "DB"
database_name = "${over.dbName ?? 'hayali-staging'}"
database_id = "${over.stgId ?? STG_ID}"
migrations_dir = "migrations"
[[env.staging.r2_buckets]]
binding = "SHOP_FILES"
bucket_name = "${over.bucket ?? 'hayali-shop-files-staging'}"
`;
function repoWith(toml, files = MIG_FILES) {
  const root = mkdtempSync(join(tmpdir(), 'mig-env-'));
  mkdirSync(join(root, 'migrations'));
  for (const f of files) writeFileSync(join(root, 'migrations', f), `-- ${f}\nSELECT 1;\n`);
  writeFileSync(join(root, 'wrangler.toml'), toml);
  return root;
}
function recorder(pendingNames) {
  let pending = [...pendingNames];
  const calls = [];
  const run = (args, opts) => {
    const rec = { args, cwd: opts?.cwd, cfg: null };
    if (args[2] === 'apply') { const cfg = args[args.indexOf('--config') + 1]; rec.cfg = readFileSync(cfg, 'utf8'); const staged = new Set(readdirSync(join(cfg, '..', 'migrations'))); pending = pending.filter((p) => !staged.has(p)); calls.push(rec); return { code: 0, out: 'ok' }; }
    calls.push(rec);
    return { code: 0, out: listing(pending) };
  };
  return { run, calls };
}
const stArgs = (root, over = {}) => ['--env', 'staging', '--db', over.db ?? 'hayali-staging', ...(over.noConfirm ? [] : ['--confirm-staging', over.confirmStaging ?? 'MIGRATE STAGING hayali-staging']), ...argsFor(root, over)];
const NEXT = MIG_FILES.slice(3);

test('staging mode: allowed only for hayali-staging with the explicit confirmation; every wrangler call carries --env staging and runs inside worker/', async () => {
  const root = repoWith(fakeToml());
  const w = recorder(NEXT);
  const dry = await migrateMain({ argv: stArgs(root), run: w.run, root, log() {} });
  assert.equal(dry.applied, false);
  assert.ok(w.calls.length >= 1 && w.calls.every((c) => c.args.includes('--env') && c.args[c.args.indexOf('--env') + 1] === 'staging' && c.cwd === root), 'list calls are staging-scoped');
  assert.ok(w.calls.every((c) => c.args[3] === 'hayali-staging'));
  assert.ok(!w.calls.some((c) => c.args[2] === 'apply'), 'dry run applies nothing');
  const w2 = recorder(NEXT);
  const done = await migrateMain({ argv: stArgs(root, { execute: true }), run: w2.run, root, log() {} });
  assert.equal(done.applied, true);
  const apply = w2.calls.find((c) => c.args[2] === 'apply');
  assert.ok(apply.cfg.includes(`database_id = "${STG_ID}"`), 'applied against the STAGING id');
  assert.ok(!apply.cfg.includes(PROD_ID), 'the production id never appears in the staging apply config');
  assert.ok(apply.cfg.includes('database_name = "hayali-staging"'));
  assert.ok(apply.args.includes('hayali-staging') && !apply.args.includes('hayali'));
});

test('production mode is unchanged: only "hayali", production id from the top-level config, no --env flag, no staging confirmation accepted', async () => {
  const root = repoWith(fakeToml());
  const w = recorder(NEXT);
  const done = await migrateMain({ argv: argsFor(root, { execute: true }), run: w.run, root, log() {} });
  assert.equal(done.applied, true);
  const apply = w.calls.find((c) => c.args[2] === 'apply');
  assert.ok(apply.cfg.includes(`database_id = "${PROD_ID}"`) && !apply.cfg.includes(STG_ID));
  assert.ok(w.calls.every((c) => !c.args.includes('--env') && c.cwd === undefined), 'no staging flags in production mode');
  assert.deepEqual(parseArgs([]).env, 'production', 'production is the default');
});

test('cross-environment mix-ups are refused BEFORE any wrangler call', async () => {
  const noCall = () => { throw new Error('wrangler must not be called'); };
  const refuse = async (toml, extra, re, files) => {
    const root = repoWith(toml);
    await assert.rejects(migrateMain({ argv: extra(root), run: noCall, root, log() {} }), re);
  };
  await refuse(fakeToml(), (r) => argsFor(r).concat(['--db', 'hayali-staging']), /production mode only migrates/);               // staging db without --env staging
  await refuse(fakeToml(), (r) => ['--db', 'hayali-staging', ...argsFor(r)], /production mode only migrates/);
  await refuse(fakeToml(), (r) => stArgs(r, { db: 'hayali' }), /PRODUCTION database/);                                            // production db in staging mode
  await refuse(fakeToml(), (r) => stArgs(r, { noConfirm: true }), /--confirm-staging/);                                           // no confirmation
  await refuse(fakeToml(), (r) => stArgs(r, { confirmStaging: 'yes' }), /--confirm-staging/);
  await refuse(fakeToml(), (r) => stArgs(r, { confirmStaging: 'MIGRATE STAGING hayali' }), /--confirm-staging/);
  await refuse(fakeToml({ stgId: 'REPLACE_WITH_STAGING_D1_ID' }), (r) => stArgs(r), /not provisioned/);                           // placeholder id
  await refuse(fakeToml({ stgId: PROD_ID }), (r) => stArgs(r), /PRODUCTION database id/);                                         // production id in staging config
  await refuse(fakeToml({ stgId: 'not-a-uuid' }), (r) => stArgs(r), /not a UUID/);
  await refuse(fakeToml({ dbName: 'hayali' }), (r) => stArgs(r, { db: 'hayali' }), /PRODUCTION database/);                        // config renamed to production
  await refuse(fakeToml({ dbName: 'other-staging' }), (r) => stArgs(r), /not the staging database declared/);                      // name differs from config
  await refuse(fakeToml({ bucket: 'hayali-shop-files' }), (r) => stArgs(r), /PRODUCTION bucket/);                                 // production bucket in staging config
  await refuse(fakeToml(), (r) => ['--env', 'prod', ...argsFor(r)], /--env must be/);                                             // unknown environment
  await refuse(fakeToml(), (r) => argsFor(r).concat(['--confirm-staging', 'MIGRATE STAGING hayali-staging']), /only valid with --env staging/); // staging confirmation in production mode
  await refuse(fakeToml().split('[env.staging]')[0], (r) => stArgs(r), /no D1 database/);                                        // no staging section: never falls back to production
});

test('resolveMigrationTarget returns the staging id/bucket only from [env.staging]', () => {
  const o = { env: 'staging', db: 'hayali-staging', confirmStaging: 'MIGRATE STAGING hayali-staging' };
  assert.deepEqual(resolveMigrationTarget(o, fakeToml()), { mode: 'staging', dbId: STG_ID, bucket: 'hayali-shop-files-staging' });
  assert.deepEqual(resolveMigrationTarget({ env: 'production', db: 'hayali', confirmStaging: '' }, fakeToml()), { mode: 'production' });
});

test('migration 0010 in staging is gated by the STAGING bucket check, never the production bucket', async () => {
  const root = repoWith(fakeToml());
  const seen = [];
  const w = recorder(['0010_reader_catalog.sql']);
  const clean = { total: 534, ok: 534, bad: [] };
  await migrateMain({ argv: stArgs(root, { file: '0010_reader_catalog.sql', execute: true }), run: w.run, root, log() {}, verifyR2: async (a) => { seen.push(a); return clean; } });
  assert.deepEqual(seen, [{ bucket: 'hayali-shop-files-staging' }]);
  const root2 = repoWith(fakeToml());
  const seenProd = [];
  const w2 = recorder(['0010_reader_catalog.sql']);
  await migrateMain({ argv: argsFor(root2, { file: '0010_reader_catalog.sql', execute: true }), run: w2.run, root: root2, log() {}, verifyR2: async (a) => { seenProd.push(a); return clean; } });
  assert.deepEqual(seenProd, [undefined], 'production mode keeps its default (production bucket) check');
  // an incomplete staging inventory still blocks 0010 in staging
  const root3 = repoWith(fakeToml());
  const w3 = recorder(['0010_reader_catalog.sql']);
  await assert.rejects(migrateMain({ argv: stArgs(root3, { file: '0010_reader_catalog.sql', execute: true }), run: w3.run, root: root3, log() {}, verifyR2: async () => ({ total: 534, ok: 533, bad: ['MISSING x'] }) }), /precondition failed/);
  assert.ok(!w3.calls.some((c) => c.args[2] === 'apply'));
});
