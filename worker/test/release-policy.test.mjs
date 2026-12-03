// Release-safety policy, enforced in CI: this repository is PUBLIC, so nothing may upload database backups, and every
// production-touching operation must be manual, separate and approval-gated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { sha256Of } from '../scripts/lib/migrate-guard.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const wfDir = join(root, '.github/workflows');
const wf = Object.fromEntries(readdirSync(wfDir).filter((f) => f.endsWith('.yml')).map((f) => [f, readFileSync(join(wfDir, f), 'utf8')]));
const noComments = (s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const code = (name) => noComments(wf[name]);

test('no workflow uploads artifacts or exports the database (public repository, customer data)', () => {
  for (const [name, text] of Object.entries(wf)) {
    assert.doesNotMatch(noComments(text), /upload-artifact/, name);
    assert.doesNotMatch(noComments(text), /d1 export/, name);
    assert.doesNotMatch(noComments(text), /time-travel restore/, name);
  }
});

test('deploy-worker deploys code only: no migrations, secrets, bucket creation, exports or SQL', () => {
  const t = code('deploy-worker.yml');
  for (const forbidden of [/migrations apply/, /secret put/, /r2 bucket create/, /d1 export/, /d1 execute/, /PUT_D1_ID_HERE/]) assert.doesNotMatch(t, forbidden);
  assert.match(t, /wrangler@4 deploy --dry-run/);
  assert.match(t, /No migrations to apply/, 'refuses to deploy while the database has pending migrations');
  assert.match(t, /environment: production-worker/);
  assert.match(t, /\[ "\$CONFIRM" != "DEPLOY" \]/);
});

test('only d1-migrate applies migrations, and it is gated, one at a time, dry run by default', () => {
  for (const [name, text] of Object.entries(wf)) if (name !== 'd1-migrate.yml') assert.doesNotMatch(noComments(text), /migrations apply|d1-migrate-one/, name);
  const t = wf['d1-migrate.yml'];
  assert.match(t, /environment: production-db/);
  assert.match(t, /execute:\s*\n\s+description:[^\n]*\n\s+type: boolean\s*\n\s+default: false/, 'execute defaults to false (dry run)');
  for (const input of ['migration', 'sha256', 'bookmark', 'confirm']) assert.match(t, new RegExp(`${input}:\\s*\\n\\s+description:[^\\n]*\\n\\s+required: true`));
  assert.match(t, /d1-migrate-one\.mjs/);
  assert.doesNotMatch(code('d1-migrate.yml'), /migrations apply/, 'the workflow delegates to the guarded script');
});

test('only worker-secrets writes secrets, from an allow-list that excludes bot tokens and webhook secrets', () => {
  for (const [name, text] of Object.entries(wf)) if (name !== 'worker-secrets.yml') assert.doesNotMatch(noComments(text), /secret put/, name);
  const t = wf['worker-secrets.yml'];
  assert.match(t, /environment: production-secrets/);
  const options = [...t.matchAll(/^\s+- ([A-Z_]+)\s*$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(options, ['BREVO_API_KEY', 'MAIL_FROM', 'SHOP_OWNER_ID', 'SHOP_PAYMENT_INSTRUCTIONS', 'SHOP_RECEIPTS_CHANNEL_ID']);
  for (const n of ['TG_TOKEN', 'SHOP_TG_TOKEN', 'TG_WEBHOOK_SECRET', 'SHOP_TG_WEBHOOK_SECRET', 'RATE_SALT', 'BOT_API_KEY']) assert.ok(!options.includes(n), n);
  assert.match(t, /\[ "\$CONFIRM" != "SET \$NAME" \]/);
});

test('workflow inputs are never interpolated into shell scripts (script injection) - only passed through env', () => {
  for (const [name, text] of Object.entries(wf)) {
    for (const line of noComments(text).split(/\r?\n/)) {
      if (/^\s*if:/.test(line)) continue; // job/step conditions are evaluated by GitHub, never by a shell
      if (!/\$\{\{\s*(inputs|github\.event\.inputs)\./.test(line)) continue;
      assert.match(line, /^\s+[A-Z_0-9]+: \$\{\{ inputs\.[a-z_0-9]+ \}\}\s*$/, `${name}: ${line.trim()}`);
    }
  }
});

test('workflows triggered by pull requests or pushes use no secrets; production workflows are manual only', () => {
  for (const [name, text] of Object.entries(wf)) {
    const t = noComments(text), auto = /^\s{2}(pull_request|push):/m.test(t);
    if (auto) assert.doesNotMatch(t, /secrets\./, name + ' runs automatically and must not read secrets');
  }
  for (const name of ['deploy-worker.yml', 'd1-migrate.yml', 'worker-secrets.yml', 'telegram-post.yml', 'clear-feedback.yml']) {
    assert.match(code(name), /^on:\s*\n\s+workflow_dispatch:/m, name);
    assert.doesNotMatch(code(name), /^\s{2}(pull_request|push|schedule):/m, name);
  }
});

test('wrangler.toml: public ShopBot vars are declared, no secret value is committed, R2 stays a private binding', () => {
  const toml = readFileSync(join(root, 'worker/wrangler.toml'), 'utf8');
  const val = (k) => new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm').exec(toml)?.[1];
  assert.match(val('SHOP_READER_URL'), /^https:\/\/[a-z0-9.-]+\.workers\.dev$/, 'https origin, no path, no trailing slash');
  assert.match(val('SHOP_BOT_USERNAME'), /^[A-Za-z0-9_]{5,32}$/);
  for (const secret of ['SHOP_TG_TOKEN', 'SHOP_TG_WEBHOOK_SECRET', 'SHOP_OWNER_ID', 'SHOP_PAYMENT_INSTRUCTIONS', 'TG_TOKEN', 'TG_OWNER_ID', 'TG_WEBHOOK_SECRET', 'BOT_API_KEY', 'BREVO_API_KEY', 'RATE_SALT']) {
    assert.equal(val(secret), undefined, secret + ' must never be assigned in wrangler.toml');
  }
  assert.match(toml, /\[\[r2_buckets\]\]\s*\nbinding = "SHOP_FILES"\s*\nbucket_name = "hayali-shop-files"/);
  assert.match(toml, /database_id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/);
  assert.doesNotMatch(toml.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n'), /public|r2\.dev|custom_domain/i);
});

test('.gitignore protects tooling state, env files and database backups', () => {
  const gi = readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/);
  for (const p of ['.wrangler/', 'node_modules/', '.dev.vars', '.env', '.env.*', '*.sqlite', '*.db', '*.bak', 'backup*/', 'hayali-*.sql']) assert.ok(gi.includes(p), p);
  assert.ok(!gi.includes('*.sql'), 'migrations must stay tracked');
});

test('no token-like secret is present in the Worker, scripts, workflows or docs', () => {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (['node_modules', '.git', '.wrangler'].includes(e.name)) continue; const p = join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(join(root, 'worker')); walk(join(root, '.github'));
  const pattern = /([0-9]{8,10}:[A-Za-z0-9_-]{35})|(cfut_[A-Za-z0-9]{20,})|(xkeysib-[A-Za-z0-9]{20,})|(AKIA[0-9A-Z]{16})|(PRIVATE KEY-----)|(X-Amz-Signature=[0-9a-f]{16,})/;
  for (const f of files) if (/\.(js|mjs|md|yml|toml|sql|py|json)$/.test(f) && !f.endsWith('release-policy.test.mjs')) assert.doesNotMatch(readFileSync(f, 'utf8'), pattern, f);
});

test('the local backup / migration / R2 tools exist and the docs point to them', () => {
  for (const f of ['d1-backup.mjs', 'd1-migrate-one.mjs', 'verify-r2-assets.mjs', 'lib/backup-verify.mjs', 'lib/migrate-guard.mjs']) assert.ok(existsSync(join(root, 'worker/scripts', f)), f);
  const readme = readFileSync(join(root, 'worker/README.ar.md'), 'utf8');
  for (const needle of ['d1-backup.mjs', 'd1-migrate-one.mjs', 'verify-r2-assets.mjs', 'worker-secrets.yml', 'd1-migrate.yml', 'SHOP_READER_URL']) assert.ok(readme.includes(needle), 'README.ar.md mentions ' + needle);
  const mig = readFileSync(join(root, 'worker/SHOPBOT-MIGRATION.md'), 'utf8');
  assert.doesNotMatch(mig, /Not production-ready|not a live replacement/i, 'stale status text removed');
  for (const needle of ['0011', 'shoplink', '/receipt', 'cutover']) assert.ok(mig.toLowerCase().includes(needle.toLowerCase()), 'SHOPBOT-MIGRATION.md mentions ' + needle);
});

test('SHOPBOT-MIGRATION.md documents the real sha256 of every shop migration (no drift) and the final order', () => {
  const doc = readFileSync(join(root, 'worker/SHOPBOT-MIGRATION.md'), 'utf8');
  const files = readdirSync(join(root, 'worker/migrations')).filter((f) => /^000[4-9]_|^001[01]_/.test(f)).sort();
  assert.equal(files.length, 8);
  let lastIndex = -1;
  for (const f of files) {
    const row = new RegExp('`' + f.split('.').join('[.]') + '` [|] `([0-9a-f]{64})`').exec(doc);
    assert.ok(row, f + ' has a sha256 row in the doc');
    assert.equal(row[1], sha256Of(join(root, 'worker/migrations', f)), f + ' hash in the doc matches the file');
    const idx = doc.indexOf(f);
    assert.ok(idx > lastIndex, f + ' is listed in order');
    lastIndex = idx;
  }
});

test('every secret a workflow reads is listed in the README inventory, which says never to delete before checking', () => {
  const readme = readFileSync(join(root, 'worker/README.ar.md'), 'utf8');
  const section = readme.slice(readme.indexOf('## جرد الأسرار'), readme.indexOf('## الإعداد اليدوي'));
  assert.ok(section.length > 200, 'inventory section exists');
  assert.match(section, /لا تحذف أي سر/);
  const used = new Set();
  for (const text of Object.values(wf)) for (const m of noComments(text).matchAll(/secrets\.([A-Z0-9_]+)/g)) used.add(m[1]);
  assert.ok(used.has('TG_TOKEN') && used.has('TG_CHANNEL') && used.has('CLOUDFLARE_API_TOKEN'), 'sanity: legacy workflows still use these');
  for (const name of used) assert.ok(section.includes('`' + name + '`'), name + ' is documented as in use');
  // the Worker runtime secrets that no workflow touches are documented too: they are still needed on Cloudflare
  for (const name of ['TG_OWNER_ID', 'TG_WEBHOOK_SECRET', 'RATE_SALT', 'BOT_API_KEY', 'SHOP_TG_TOKEN', 'SHOP_TG_WEBHOOK_SECRET']) assert.ok(section.includes('`' + name + '`'), name);
});

test('production workflows warn that a missing GitHub environment is auto-created without reviewers', () => {
  for (const name of ['deploy-worker.yml', 'd1-migrate.yml', 'worker-secrets.yml', 'clear-feedback.yml']) {
    assert.match(wf[name], /auto-creates a missing environment/, name);
    assert.match(wf[name], /Required reviewers/, name);
  }
  assert.match(readFileSync(join(root, 'worker/README.ar.md'), 'utf8'), /تُنشئها GitHub تلقائياً \*\*بلا مراجعين\*\*/);
});

test('SHOP_READER_URL is exactly the Worker address the website itself uses (config.js and every page CSP)', () => {
  const toml = readFileSync(join(root, 'worker/wrangler.toml'), 'utf8');
  const reader = /^SHOP_READER_URL\s*=\s*"([^"]+)"/m.exec(toml)[1];
  const api = /window\.HAYALI_API\s*=\s*"([^"]+)"/.exec(readFileSync(join(root, 'assets/config.js'), 'utf8'))[1];
  assert.equal(reader, api);
  assert.ok(readFileSync(join(root, 'index.html'), 'utf8').includes(reader), 'index.html CSP allows exactly this host');
  assert.doesNotMatch(reader, /abdillah/, 'known misspelling');
});

// ---- production gate: every production workflow must fail safely when its protected environment is missing/unconfigured
import { spawnSync } from 'node:child_process';

const PROD = { 'deploy-worker.yml': 'production-worker', 'd1-migrate.yml': 'production-db', 'worker-secrets.yml': 'production-secrets', 'clear-feedback.yml': 'production-feedback' };
const lf = (s) => s.replace(/\r\n/g, '\n');
function stepRun(text, stepName) {
  const lines = lf(text).split('\n');
  const i = lines.findIndex((l) => l.includes('- name: ' + stepName));
  assert.ok(i >= 0, 'step found: ' + stepName);
  const j = lines.findIndex((l, k) => k > i && /^\s+run: \|\s*$/.test(l));
  assert.ok(j > i);
  const indent = lines[j].match(/^\s*/)[0].length;
  const body = [];
  for (let k = j + 1; k < lines.length && (lines[k].trim() === '' || lines[k].match(/^\s*/)[0].length > indent); k++) body.push(lines[k].slice(indent + 2));
  return body.join('\n');
}
const bashOk = process.platform !== 'win32'
  && spawnSync('bash', ['--version']).status === 0;

test('production workflows: environment, gate first (before checkout), main only, expected value per environment', () => {
  const expectedValues = new Set();
  for (const [name, envName] of Object.entries(PROD)) {
    const t = lf(wf[name]);
    assert.match(t, new RegExp('^    environment: ' + envName + '$', 'm'), name + ' uses ' + envName);
    const gateAt = t.indexOf('- name: Verify the production gate'), checkoutAt = t.indexOf('actions/checkout');
    assert.ok(gateAt > 0 && gateAt < checkoutAt, name + ': the gate is the first thing that runs, before checkout');
    const firstStep = /^    steps:\n      - (name|uses): (.*)$/m.exec(t);
    assert.equal(firstStep[2], 'Verify the production gate', name + ': gate is the very first step');
    const expected = new RegExp('EXPECTED: (' + envName + ':approvals-enabled)').exec(t);
    assert.ok(expected, name + ': expected gate value is environment specific');
    expectedValues.add(expected[1]);
    assert.match(t, /secrets\.PRODUCTION_GATE/);
    assert.match(stepRun(wf[name], 'Verify the production gate'), /refs\/heads\/main/);
  }
  assert.equal(expectedValues.size, 4, 'no two environments share a gate value');
});

test('the gate step really fails closed: missing, empty, wrong, other-environment value, or a non-main ref', { skip: !bashOk && 'bash not available' }, () => {
  for (const [name, envName] of Object.entries(PROD)) {
    const script = stepRun(wf[name], 'Verify the production gate');
    const right = envName + ':approvals-enabled';
    const run = (env) => spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, EXPECTED: right, ...env }, encoding: 'utf8' });
    assert.notEqual(run({ GITHUB_REF: 'refs/heads/main' }).status, 0, name + ': secret missing (environment auto-created, or never configured)');
    assert.notEqual(run({ GITHUB_REF: 'refs/heads/main', GATE: '' }).status, 0, name + ': empty secret');
    assert.notEqual(run({ GITHUB_REF: 'refs/heads/main', GATE: 'true' }).status, 0, name + ': wrong value');
    assert.notEqual(run({ GITHUB_REF: 'refs/heads/main', GATE: 'production-other:approvals-enabled' }).status, 0, name + ': value copied from another environment');
    assert.notEqual(run({ GITHUB_REF: 'refs/heads/feature/x', GATE: right }).status, 0, name + ': not main');
    assert.notEqual(run({ GATE: right }).status, 0, name + ': no ref at all');
    const ok = run({ GITHUB_REF: 'refs/heads/main', GATE: right });
    assert.equal(ok.status, 0, name + ': only the right value on main passes: ' + ok.stderr);
    const bad = run({ GITHUB_REF: 'refs/heads/main', GATE: 'nope' });
    assert.match(bad.stdout + bad.stderr, /environment is missing or was not set up deliberately/);
  }
});

test('Cloudflare credentials are never available at job level: only to the steps after the gate that need them', () => {
  for (const name of Object.keys(PROD)) {
    const t = lf(wf[name]);
    const jobEnv = /^    env:\n((?:      .*\n)+)/m.exec(t);
    if (jobEnv) assert.doesNotMatch(jobEnv[1], /secrets\./, name + ': no secret in job-level env');
    const gate = stepRun(wf[name], 'Verify the production gate');
    assert.doesNotMatch(gate, /CLOUDFLARE/);
    for (const m of t.matchAll(/CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/g)) assert.ok(m.index > t.indexOf('actions/checkout'), name + ': credentials appear only after checkout and the gate');
  }
});

test('steps that run before checkout never use the default working-directory (worker/ does not exist yet)', () => {
  for (const name of Object.keys(PROD)) {
    const t = lf(wf[name]);
    const before = t.slice(t.indexOf('    steps:'), t.indexOf('      - uses: actions/checkout'));
    const steps = before.split(/\n      - /).slice(1);
    for (const s of steps) assert.match(s, /working-directory: \./, name + ': ' + s.split('\n')[0]);
  }
});

test('clear-feedback.yml is no longer a one-click destructive job: approval environment, exact phrase, restore point, counts', () => {
  const t = lf(wf['clear-feedback.yml']);
  assert.doesNotMatch(noComments(t), /github\.event\.inputs\.confirm == 'DELETE'/, 'old single-word condition removed');
  assert.match(t, /Type exactly: DELETE ALL FEEDBACK/);
  assert.match(stepRun(wf['clear-feedback.yml'], 'Check confirmation and restore point'), /DELETE ALL FEEDBACK/);
  assert.match(stepRun(wf['clear-feedback.yml'], 'Check confirmation and restore point'), /Time Travel bookmark/);
  assert.match(t, /before_delete/); assert.match(t, /after_delete/);
  assert.doesNotMatch(noComments(t), /PUT_D1_ID_HERE|sed -i/);
  assert.equal((noComments(t).match(/DELETE FROM/g) || []).length, 1, 'exactly one delete statement, on feedback only');
  assert.match(noComments(t), /DELETE FROM feedback"/);
});

test('telegram-post stays dry-run by default and reads no Cloudflare credentials', () => {
  const t = lf(wf['telegram-post.yml']);
  assert.match(t, /dry_run:\n\s+description:[^\n]*\n\s+type: boolean\n\s+default: true/);
  assert.doesNotMatch(t, /CLOUDFLARE/);
});

test('README documents the production gate, its values and its limits', () => {
  const readme = readFileSync(join(root, 'worker/README.ar.md'), 'utf8');
  assert.match(readme, /## بوابة الإنتاج/);
  for (const [name, envName] of Object.entries(PROD)) { assert.ok(readme.includes(envName + ':approvals-enabled'), envName); assert.ok(readme.includes(name), name); }
  assert.match(readme, /حدود الضمان/);
  assert.match(readme, /داخل البيئة وليس في المستودع/);
});
