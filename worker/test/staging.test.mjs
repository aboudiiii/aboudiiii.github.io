// Staging isolation tooling: preflight, guards, seed fixtures, synthetic assets, workflow policy. All local, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseToml, productionIdentity, checkStagingConfig, assertStagingBucket, assertStagingDatabase, assertStagingWorker, rejectProductionArgs, PROD_BUCKET, PROD_DB_NAME, PROD_WORKER, FORBIDDEN_STAGING_SECRETS } from '../scripts/lib/staging-guard.mjs';
import { preflight, checkStagingWorkflow, commands } from '../scripts/staging-preflight.mjs';
import { main as assetsMain, buildAsset, stagingTarget } from '../scripts/staging-assets.mjs';
import { expectedObjects, formatOk, verifyAll } from '../scripts/verify-r2-assets.mjs';
import { migrateMain } from '../scripts/d1-migrate-one.mjs';
import { shopEnv, installTelegram, press, sendText, rows, one } from './shop-helpers.mjs';

const W = fileURLToPath(new URL('../', import.meta.url));
const TOML = readFileSync(join(W, 'wrangler.toml'), 'utf8').replace(/\r\n/g, '\n');
const WF = readFileSync(join(W, '../.github/workflows/staging.yml'), 'utf8').replace(/\r\n/g, '\n');
const SEED = readFileSync(join(W, 'staging/seed.sql'), 'utf8');
const prod = productionIdentity(parseToml(TOML));
// current staging values are read from the TOML (provisioned resources must not be hard-coded here)
const STG = parseToml(TOML).env.staging;
const STG_ACC = STG.account_id, STG_DB_ID = STG.d1_databases[0].database_id, STG_BOT = STG.vars.SHOP_BOT_USERNAME, STG_URL = STG.vars.SHOP_READER_URL;
const swap = (a, b) => { assert.ok(TOML.includes(a), 'marker present: ' + a); return TOML.replace(a, b); };
const errorsOf = (toml) => checkStagingConfig(toml).errors;

test('toml reader understands wrangler.toml (top level, tables, arrays of tables, inline tables)', () => {
  const c = parseToml(TOML);
  assert.equal(c.name, prod.worker);
  assert.equal(c.d1_databases[0].binding, 'DB');
  assert.deepEqual(c.triggers.crons, ['0 5 * * *', '0 11 * * *', '0 17 * * *', '*/5 * * * *']);
  assert.equal(c.env.staging.d1_databases[0].binding, 'DB');
  assert.deepEqual(c.env.staging.triggers.crons, []);
  assert.deepEqual(parseToml('x = { crons = [] }\n').x, { crons: [] });
});

test('production identity is unchanged by the staging work (names read from the top-level section)', () => {
  assert.deepEqual([prod.worker, prod.dbName, prod.bucket], [PROD_WORKER, PROD_DB_NAME, PROD_BUCKET]);
  assert.match(prod.dbId, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
});

test('the real configuration passes the preflight; unprovisioned resources are reported as pending, not as errors', () => {
  const r = checkStagingConfig(TOML);
  assert.deepEqual(r.errors, []);
  // fully provisioned: account, D1, bot username and Worker URL are real values; nothing is pending
  assert.match(STG_ACC, /^[0-9a-f]{32}$/);
  assert.match(STG_DB_ID, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(STG_DB_ID, prod.dbId);
  assert.ok(!r.pending.some((p) => /D1 database is not created/.test(p)));
  assert.ok(!r.pending.some((p) => /bot username/.test(p)));
  assert.ok(!r.pending.some((p) => /staging Cloudflare account is not created/.test(p)));
  assert.ok(!r.pending.some((p) => /Worker URL is not known/.test(p)));
  assert.deepEqual(r.pending, [], JSON.stringify(r.pending));
  // the staging URL is a safe https origin: staging name, workers.dev, not the production Worker URL or subdomain
  assert.match(STG_URL, /^https:\/\/hayali-reviews-staging\.[a-z0-9-]+\.workers\.dev$/);
  assert.notEqual(STG_URL, prod.readerUrl);
  assert.notEqual(new URL(STG_URL).hostname.split('.').slice(1).join('.'), new URL(prod.readerUrl).hostname.split('.').slice(1).join('.'), 'staging uses a different workers.dev subdomain than production');
  assert.equal(preflight({ tomlText: TOML, workflowText: WF }).ok, true);
  assert.equal(preflight({ tomlText: TOML, workflowText: WF, requireProvisioned: true }).ok, true, 'fully provisioned: the deploy path accepts the real configuration');
  assert.deepEqual([r.staging.worker, r.staging.dbName, r.staging.bucket], ['hayali-reviews-staging', 'hayali-staging', 'hayali-shop-files-staging']);
});

test('preflight rejects every way staging could touch production', () => {
  const cases = [
    ['name = "hayali-reviews-staging"', 'name = "' + PROD_WORKER + '"', /Worker name equals/],
    ['database_name = "hayali-staging"', 'database_name = "' + PROD_DB_NAME + '"', /database name equals production/],
    [`database_id = "${STG_DB_ID}"`, 'database_id = "' + prod.dbId + '"', /PRODUCTION database id/],
    ['bucket_name = "hayali-shop-files-staging"', 'bucket_name = "' + PROD_BUCKET + '"', /bucket equals the production/],
    [`SHOP_READER_URL = "${STG_URL}"`, 'SHOP_READER_URL = "' + prod.readerUrl + '"', /reader URL/],
    [`SHOP_READER_URL = "${STG_URL}"`, 'SHOP_READER_URL = "https://hayali-reviews-staging.' + String(prod.readerUrl).replace(/^https:\/\/[^.]+\./, '') + '"', /PRODUCTION account workers\.dev subdomain/],
    [`account_id = "${STG_ACC}"`, 'account_id = "not-an-account"', /32-character account id/],
    [`account_id = "${STG_ACC}"`, '', /account_id is missing/],
    [`SHOP_BOT_USERNAME = "${STG_BOT}"`, 'SHOP_BOT_USERNAME = "' + prod.bot + '"', /production bot/],
    ['ALLOWED_ORIGINS = "http://localhost:8080,http://127.0.0.1:8080"', 'ALLOWED_ORIGINS = "https://aboudiiii.github.io"', /production website origin/],
    ['SITE_URL = "http://localhost:8080"', 'SITE_URL = "https://aboudiiii.github.io"', /production site/],
    ['crons = []', 'crons = ["0 5 * * *"]', /cron triggers/],
    ['STAGING = "true"', 'STAGING = "false"', /STAGING must be/],
    ['binding = "SHOP_FILES"\nbucket_name = "hayali-shop-files-staging"', 'binding = "FILES"\nbucket_name = "hayali-shop-files-staging"', /binding must be named SHOP_FILES/],
    ['database_name = "hayali-staging"\ndatabase_id', 'database_name = "other-db"\ndatabase_id', /must contain "staging"/],
  ];
  for (const [a, b, re] of cases) {
    const errs = errorsOf(swap(a, b));
    assert.ok(errs.some((e) => re.test(e)), `${b.slice(0, 50)} -> ${JSON.stringify(errs)}`);
  }
  // production id used while the name still looks like staging
  const sneaky = errorsOf(swap(`database_id = "${STG_DB_ID}"`, 'database_id = "' + prod.dbId + '"'));
  assert.ok(sneaky.length >= 1);
  // missing sections
  assert.ok(errorsOf(TOML.slice(0, TOML.indexOf('[env.staging]'))).some((e) => /\[env\.staging\] is missing/.test(e)));
  assert.ok(errorsOf(swap('[env.staging.triggers]\ncrons = []\n', '')).some((e) => /crons must be declared explicitly/.test(e)));
});

test('secrets can never be vars in wrangler.toml, and the forbidden staging secrets are the ones that reach real customers', () => {
  for (const name of ['SHOP_TG_TOKEN', 'SHOP_OWNER_ID', 'RATE_SALT']) assert.ok(errorsOf(swap('STAGING = "true"', 'STAGING = "true"\n' + name + ' = "abc"')).some((e) => e.includes(name + ' must be a secret')), name);
  for (const s of ['TG_TOKEN', 'TG_CHANNEL', 'TG_OWNER_ID', 'TG_WEBHOOK_SECRET']) assert.ok(FORBIDDEN_STAGING_SECRETS.includes(s), s);
});

test('guards accept staging names and refuse production names for buckets, databases and Workers', () => {
  assert.equal(assertStagingBucket('hayali-shop-files-staging', prod), 'hayali-shop-files-staging');
  assert.throws(() => assertStagingBucket(PROD_BUCKET, prod), /PRODUCTION bucket/);
  assert.throws(() => assertStagingBucket('some-other-bucket', prod), /must contain "staging"/);
  assert.throws(() => assertStagingBucket('', prod), /invalid/);
  assert.throws(() => assertStagingBucket('bad name!', prod), /invalid/);
  assert.equal(assertStagingDatabase('hayali-staging', prod), 'hayali-staging');
  assert.throws(() => assertStagingDatabase(PROD_DB_NAME, prod), /PRODUCTION database/);
  assert.throws(() => assertStagingDatabase('mydb', prod), /staging/);
  assert.equal(assertStagingWorker('hayali-reviews-staging', prod), 'hayali-reviews-staging');
  assert.throws(() => assertStagingWorker(PROD_WORKER, prod), /PRODUCTION Worker/);
  assert.throws(() => rejectProductionArgs(['r2', 'object', 'put', PROD_BUCKET + '/x']), /production resource/);
  assert.throws(() => rejectProductionArgs(['--bucket=' + PROD_BUCKET]), /production resource/);
  assert.throws(() => rejectProductionArgs(['d1', 'execute', PROD_DB_NAME]), /production resource/);
  assert.throws(() => rejectProductionArgs(['--id', prod.dbId], [prod.dbId]), /production resource/);
  assert.equal(rejectProductionArgs(['d1', 'execute', 'DB', '--env', 'staging', 'hayali-staging']), true);
});

test('the printed resource-creation commands never contain a production name or id', () => {
  const list = commands(TOML);
  assert.ok(list.length >= 10);
  const all = list.map(([, c]) => c).join('\n');
  assert.ok(!all.includes(prod.dbId));
  assert.ok(!new RegExp('\\b' + PROD_BUCKET + '(?!-staging)\\b').test(all));
  assert.match(all, /d1 create hayali-staging/);
  assert.match(all, /r2 bucket create hayali-shop-files-staging/);
  assert.match(all, /migrations apply DB --env staging --remote/);
  assert.ok(list.filter(([d]) => /^8\./.test(d)).length === 6, 'one secret command per required staging secret');
});

test('staging workflow policy: staging environment, STAGING_ secrets only, --env staging everywhere, no production references', () => {
  assert.deepEqual(checkStagingWorkflow(WF), []);
  const bad = [
    [WF.replace('environment: staging', 'environment: production-worker'), /staging" environment|production environment/],
    [WF + '\n      - run: echo ${{ secrets.PRODUCTION_GATE }}\n', /production gate/],
    [WF.replace('secrets.STAGING_CLOUDFLARE_API_TOKEN', 'secrets.CLOUDFLARE_API_TOKEN'), /not STAGING_ prefixed/],
    [WF.replace('wrangler.js deploy --env staging\n', 'wrangler.js deploy\n'), /without --env staging/],
    [WF + '\n      - run: node scripts/d1-migrate-one.mjs\n', /production-only script/],
    [WF + '\n      - run: echo hayali-shop-files\n', /production resource name/],
  ];
  for (const [text, re] of bad) assert.ok(checkStagingWorkflow(text).some((e) => re.test(e)), String(re));
  assert.match(WF, /workflow_dispatch/);
  assert.doesNotMatch(WF.replace(/^\s*#.*$/gm, ''), /\n\s*(push|pull_request|schedule):/, 'manual only');
  assert.match(WF, /DEPLOY STAGING/);
  assert.doesNotMatch(WF.replace(/^\s*#.*$/gm, ''), /\$\{\{\s*inputs\.[a-z]+\s*\}\}[^\n]*\n[^\n]*run:/, 'inputs only through env');
  for (const line of WF.split('\n')) if (/^\s+run:/.test(line) || /^\s{10,}\S/.test(line)) assert.doesNotMatch(line, /\$\{\{\s*inputs\./, 'no workflow input is interpolated into a shell script');
});

test('migrate-one refuses any database but the production one (it would otherwise relabel production as staging)', async () => {
  const run = () => { throw new Error('wrangler must not be called'); };
  await assert.rejects(migrateMain({ argv: ['--db', 'hayali-staging', '--file', '0004_shopbot.sql'], run, log() {} }), /only migrates the production database/);
});

// ------------------------------------------------------------------ seed fixtures
function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const dir = join(W, 'migrations');
  for (const f of ['0001_init.sql', '0002_admin_coupons.sql', '0003_analytics.sql', '0004_shopbot.sql', '0005_shopbot_catalog.sql', '0006_shopbot_delivery_lock.sql', '0007_shopbot_country_pricing.sql', '0008_shopbot_coupon_release.sql', '0009_shopbot_protected_reader.sql', '0010_reader_catalog.sql', '0011_shop_housekeeping_indexes.sql', '0012_shared_cart_and_currency.sql', '0013_order_notification_outbox.sql']) db.exec(readFileSync(join(dir, f), 'utf8'));
  return db;
}
test('seed fixtures apply on top of migrations 0001-0013, are idempotent, deterministic and contain no real data', () => {
  const db = freshDb();
  db.exec(SEED); db.exec(SEED);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shop_coupons').get().n, 5);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shop_users').get().n, 4);
  assert.equal(db.prepare("SELECT value v FROM shop_meta WHERE key='environment'").get().v, 'staging');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shop_products').get().n, 16, 'realistic catalog comes from the migrations');
  assert.equal(db.prepare("SELECT SUM(reader_page_count) n FROM shop_products WHERE content_type='reader'").get().n, 488);
  for (const u of db.prepare('SELECT telegram_id, username FROM shop_users').all()) { assert.ok(Number(u.telegram_id) >= 9000000000, 'reserved fake id range'); assert.match(u.username, /^stg_/); }
  assert.doesNotMatch(SEED, /@[a-z0-9-]+\.[a-z]{2,}|\b\d{9,10}:[A-Za-z0-9_-]{30,}/i, 'no e-mail or bot token');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shop_orders').get().n, 0);
  // coupon semantics match the order code's validity condition
  const valid = (code, t = 1800000000000) => !!db.prepare('SELECT 1 FROM shop_coupons WHERE code=? AND active=1 AND (expires_at=0 OR expires_at>?) AND (max_uses<0 OR used_count<max_uses)').get(code, t);
  assert.deepEqual(['STG-VALID10', 'STG-LAST1', 'STG-FULL', 'STG-EXPIRED', 'STG-OFF'].map((c) => valid(c)), [true, true, false, false, false]);
});

test('seed + real shop flow: valid coupon discounts, exhausted/expired/inactive coupons do not, blocked user is ignored, last-use race gives one winner', async () => {
  installTelegram();
  const env = shopEnv();
  env.DB.db.exec(SEED);
  const buy = async (u) => { await press(env, u, 's:toggle:i'); await press(env, u, 's:checkout'); await press(env, u, 's:size:A4'); };
  await buy(9000000002); // STG-VALID10 preset on the account
  const o1 = one(env, 'SELECT * FROM shop_orders WHERE telegram_id=?', '9000000002');
  assert.deepEqual([o1.coupon_code, o1.discount_usd_cents], ['STG-VALID10', 60]);
  for (const [i, code] of ['STG-FULL', 'STG-EXPIRED', 'STG-OFF'].entries()) {
    const u = 9000000100 + i;
    await press(env, u, 's:coupon'); await sendText(env, u, code);
    await buy(u);
    const o = one(env, 'SELECT * FROM shop_orders WHERE telegram_id=?', String(u));
    assert.deepEqual([o.coupon_code, o.discount_usd_cents], [null, 0], code + ' gives no discount');
  }
  await press(env, 9000000004, 's:toggle:i');
  assert.equal(rows(env, "SELECT * FROM shop_users WHERE telegram_id='9000000004' AND selected_items<>'[]'").length, 0, 'blocked user is ignored');
  // race for the single use of STG-LAST1
  await press(env, 9000000003, 's:toggle:i'); await press(env, 9000000003, 's:checkout');
  await press(env, 9000000200, 's:coupon'); await sendText(env, 9000000200, 'STG-LAST1'); await press(env, 9000000200, 's:toggle:i'); await press(env, 9000000200, 's:checkout');
  await Promise.all([press(env, 9000000003, 's:size:A4'), press(env, 9000000200, 's:size:A4')]);
  assert.equal(one(env, "SELECT used_count n FROM shop_coupons WHERE code='STG-LAST1'").n, 1);
  assert.equal(rows(env, "SELECT * FROM shop_orders WHERE coupon_code='STG-LAST1'").length, 1);
});

// ------------------------------------------------------------------ synthetic assets
test('synthetic assets: one valid stand-in for every one of the 534 expected objects (same keys as production)', async () => {
  const objects = expectedObjects();
  assert.equal(objects.length, 534);
  let bytes = 0;
  for (const o of objects) {
    const b = await buildAsset(o);
    bytes += b.length;
    assert.ok(b.length > 0 && formatOk(o.key, b.subarray(0, 16)), 'valid format: ' + o.key);
  }
  assert.ok(bytes < 5 * 1024 * 1024, 'tiny: ' + bytes + ' bytes in total');
  const pdf = await buildAsset({ key: 'products/x.pdf' });
  assert.match(pdf.subarray(0, 5).toString('latin1'), /^%PDF-/);
  await assert.rejects(buildAsset({ key: 'x.exe' }), /unexpected object type/);
});

test('staging assets tool: dry run uploads nothing; --execute uploads only to the staging bucket; production bucket anywhere aborts', async () => {
  const target = stagingTarget(TOML);
  assert.equal(target.bucket, 'hayali-shop-files-staging');
  const calls = [];
  const run = (args) => { calls.push(args); return { code: 0, out: '' }; };
  const logs = [];
  const dry = await assetsMain(['--upload'], { run, tomlText: TOML, log: (m) => logs.push(m) });
  assert.deepEqual([dry.uploaded, dry.planned, calls.length], [0, 534, 0]);
  const real = await assetsMain(['--upload', '--execute'], { run, tomlText: TOML, log() {} });
  assert.equal(real.uploaded, 534);
  assert.equal(calls.length, 534);
  for (const a of calls) { assert.deepEqual(a.slice(0, 3), ['r2', 'object', 'put']); assert.ok(a[3].startsWith('hayali-shop-files-staging/'), a[3]); assert.ok(a.includes('--remote')); assert.ok(!a.some((x) => x === PROD_BUCKET || x.startsWith(PROD_BUCKET + '/'))); }
  // a configuration that points the staging bucket at production aborts before any call
  calls.length = 0;
  await assert.rejects(assetsMain(['--upload', '--execute'], { run, tomlText: swap('bucket_name = "hayali-shop-files-staging"', 'bucket_name = "' + PROD_BUCKET + '"'), log() {} }), /PRODUCTION bucket/);
  await assert.rejects(assetsMain(['--upload', '--execute', '--bucket', PROD_BUCKET], { run, tomlText: TOML, log() {} }), /production resource/);
  assert.equal(calls.length, 0, 'no upload attempted');
  // upload failure stops the run loudly
  await assert.rejects(assetsMain(['--upload', '--execute'], { run: () => ({ code: 1, out: 'x' }), tomlText: TOML, log() {} }), /upload failed/);
  // generation is refused inside the repository
  await assert.rejects(assetsMain(['--out', join(W, 'tmp-assets')], { run, tomlText: TOML, log() {} }), /outside the repository/);
});

test('R2 verifier accepts a bucket parameter and uses exactly that bucket (staging verification path)', async () => {
  const script = "const a=process.argv.slice(1);require('fs').appendFileSync(process.env.REC,a.join(' ')+'\\n');process.stdout.write('RIFF0000WEBPVP8 ');";
  const dir = mkdtempSync(join(tmpdir(), 'v-'));
  const rec = join(dir, 'rec.txt');
  process.env.REC = rec;
  try {
    const res = await verifyAll({ concurrency: 8, bucket: 'hayali-shop-files-staging', bin: { cmd: process.execPath, args: ['-e', script, '--'], shell: false }, log() {} });
    assert.equal(res.length, 534);
    const used = readFileSync(rec, 'utf8').trim().split('\n');
    assert.equal(used.length, 534);
    assert.ok(used.every((l) => l.includes('hayali-shop-files-staging/')), 'only the staging bucket was read');
    assert.ok(!used.some((l) => new RegExp(PROD_BUCKET + '/').test(l)));
  } finally { delete process.env.REC; }
});

test('production configuration is untouched by staging: top-level bindings, crons and the first database_id are the production ones', () => {
  const before = TOML.slice(0, TOML.indexOf('# ===='));
  assert.match(before, /^name = "hayali-reviews"/m);
  assert.match(before, /bucket_name = "hayali-shop-files"/);
  assert.match(before, /crons = \["0 5 \* \* \*", "0 11 \* \* \*", "0 17 \* \* \*", "\*\/5 \* \* \* \*"\]/);
  const first = /database_id\s*=\s*"([0-9a-f-]{36})"/.exec(TOML)[1];
  assert.equal(first, prod.dbId, 'the first database_id in the file (used by the migration tool) is production');
  assert.ok(!existsSync(join(W, '.dev.vars')), 'no local secrets file in the repository');
});

test('placeholders are still detected: a placeholder Worker URL is pending and fails --require-provisioned', () => {
  const withPlaceholder = swap(`SHOP_READER_URL = "${STG_URL}"`, 'SHOP_READER_URL = "REPLACE_WITH_STAGING_WORKER_URL"');
  const r = checkStagingConfig(withPlaceholder);
  assert.deepEqual(r.errors, [], 'a placeholder is pending, not an error');
  assert.ok(r.pending.some((p) => /Worker URL is not known/.test(p)), JSON.stringify(r.pending));
  assert.equal(preflight({ tomlText: withPlaceholder, workflowText: WF }).ok, true);
  const strict = preflight({ tomlText: withPlaceholder, workflowText: WF, requireProvisioned: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => /not provisioned: .*Worker URL is not known/.test(e)), JSON.stringify(strict.errors));
});

test('account pin: a provisioned staging configuration passes only with a 32-hex staging account id different from production', () => {
  const ACC = STG_ACC, PROD_ACC = ACC.replace(/^./, (c) => (c === 'b' ? 'c' : 'b')); // a different 32-hex id
  const provisioned = TOML; // already fully provisioned (account, D1, bot and URL come from the real configuration)
  const r = checkStagingConfig(provisioned);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.pending, [], 'account, D1, bot and URL are all provisioned');
  assert.equal(preflight({ tomlText: TOML, workflowText: WF }).ok, true);
  const old = process.env.HAYALI_PRODUCTION_ACCOUNT_ID;
  try {
    process.env.HAYALI_PRODUCTION_ACCOUNT_ID = ACC; // the staging id equals the production id given by the operator
    assert.ok(checkStagingConfig(provisioned).errors.some((e) => /equals the production account id/.test(e)));
    process.env.HAYALI_PRODUCTION_ACCOUNT_ID = PROD_ACC;
    assert.deepEqual(checkStagingConfig(provisioned).errors, []);
  } finally { if (old === undefined) delete process.env.HAYALI_PRODUCTION_ACCOUNT_ID; else process.env.HAYALI_PRODUCTION_ACCOUNT_ID = old; }
  assert.ok(checkStagingConfig(provisioned.replace(`account_id = "${ACC}"`, 'account_id = "' + ACC.slice(1) + '"')).errors.some((e) => /32-character/.test(e)));
});
