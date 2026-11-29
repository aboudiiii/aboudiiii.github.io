// Regression tests for how the migration / backup / R2 tools start wrangler (Windows-safe, no shell, no npx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWrangler, wranglerPath, wranglerBin, LOCAL_WRANGLER } from '../scripts/lib/wrangler-exec.mjs';
import { defaultRun as migrateRun } from '../scripts/d1-migrate-one.mjs';
import { verifyAll } from '../scripts/verify-r2-assets.mjs';

const scriptsDir = fileURLToPath(new URL('../scripts/', import.meta.url));
const noComments = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
const fakeWranglerFile = (body) => { const d = mkdtempSync(join(tmpdir(), 'wr-test-')); const f = join(d, 'fake wrangler.js'); writeFileSync(f, body); return f; };
const echoArgv = 'process.stdout.write(JSON.stringify(process.argv.slice(2)));';

test('no tool script uses shell:true or npx; wrangler is always the local file run by node', () => {
  const files = [...readdirSync(scriptsDir), ...readdirSync(scriptsDir + 'lib').map((f) => 'lib/' + f)].filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 6);
  for (const f of files) {
    const code = noComments(readFileSync(scriptsDir + f, 'utf8'));
    assert.doesNotMatch(code, /shell\s*:\s*true/, f + ': shell:true');
    assert.doesNotMatch(code, /['"`]npx['"`]/, f + ': npx');
    for (const l of code.split(String.fromCharCode(10)).filter((x) => x.startsWith('import') && x.includes('node:child_process'))) assert.ok(!l.includes('exec') && !l.includes('shell'), f + ': child_process import must be spawn-only');
  }
  assert.ok(LOCAL_WRANGLER.split(String.fromCharCode(92)).join('/').endsWith('/worker/node_modules/wrangler/bin/wrangler.js'));
  const bin = wranglerBin({ WRANGLER_BIN: LOCAL_WRANGLER });
  assert.deepEqual([bin.cmd, bin.shell], [process.execPath, false]);
});

test('arguments reach wrangler one by one (SQL, spaces, quotes, ; & | $ %, Arabic, paths with spaces)', () => {
  const nasty = ['d1', 'execute', 'hayali', '--command', `SELECT 'a b' AS x; -- "q" & | > < $HOME %PATH% ^ \` (x)`, '--config', ['C:','Users','Some One','my dir','wrangler.toml'].join(String.fromCharCode(92)), 'مكتبة الحيالي', '', '--flag=a b'];
  const f = fakeWranglerFile(echoArgv);
  const r = runWrangler(nasty, {}, undefined, { WRANGLER_BIN: f });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.out), nasty);
});

test('the spawn call is node + wrangler.js + untouched args, shell:false, even if the caller asks for a shell', () => {
  const seen = [];
  const spawn = (cmd, args, o) => { seen.push({ cmd, args, o }); return { status: 0, stdout: 'ok', stderr: '' }; };
  const f = fakeWranglerFile('');
  runWrangler(['d1', 'list'], { shell: true, windowsVerbatimArguments: true, encoding: 'latin1' }, spawn, { WRANGLER_BIN: f });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cmd, process.execPath);
  assert.deepEqual(seen[0].args, [f, 'd1', 'list']);
  assert.strictEqual(seen[0].o.shell, false);
  assert.notStrictEqual(seen[0].o.windowsVerbatimArguments, true);
  assert.equal(seen[0].o.encoding, 'latin1', 'harmless options are still honoured');
});

test('the migrate tool\'s default runner goes through the same safe runner', () => {
  const f = fakeWranglerFile(echoArgv);
  const old = process.env.WRANGLER_BIN; process.env.WRANGLER_BIN = f;
  try {
    const r = migrateRun(['d1', 'migrations', 'list', 'hayali', '--remote'], { shell: true });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), ['d1', 'migrations', 'list', 'hayali', '--remote']);
  } finally { if (old === undefined) delete process.env.WRANGLER_BIN; else process.env.WRANGLER_BIN = old; }
});

test('spawn errors, signals, non-zero exits and a missing wrangler give a clear failure (never a silent success)', () => {
  const f = fakeWranglerFile('');
  const err = runWrangler(['x'], {}, () => ({ status: null, error: new Error('spawn ENOENT'), stdout: '', stderr: '' }), { WRANGLER_BIN: f });
  assert.equal(err.code, 1); assert.match(err.out, /could not be started: spawn ENOENT/);
  const sig = runWrangler(['x'], {}, () => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }), { WRANGLER_BIN: f });
  assert.equal(sig.code, 1); assert.match(sig.out, /terminated by signal SIGTERM/);
  const nz = runWrangler(['x'], {}, () => ({ status: 3, stdout: 'a', stderr: 'b' }), { WRANGLER_BIN: f });
  assert.deepEqual([nz.code, nz.out], [3, 'ab']);
  const none = runWrangler(['x'], {}, () => { throw new Error('must not spawn'); }, { WRANGLER_BIN: join(tmpdir(), 'does-not-exist', 'wrangler.js') });
  assert.equal(none.code, 1); assert.match(none.out, /not installed locally.*npm ci/);
  assert.throws(() => wranglerPath({ WRANGLER_BIN: join(tmpdir(), 'nope.js') }), /npm ci/);
  const real = runWrangler(['x'], {}, undefined, { WRANGLER_BIN: fakeWranglerFile('process.exit(7)') });
  assert.equal(real.code, 7);
});

test('R2 verifier: objects that cannot be read (spawn failure) count as MISSING, so 0010 stays blocked', async () => {
  const res = await verifyAll({ concurrency: 8, bin: { cmd: join(tmpdir(), 'no-such-binary-xyz'), args: [], shell: false }, log() {} });
  assert.equal(res.length, 534);
  assert.ok(res.every((r) => r.status === 'MISSING'));
});

test('d1-migrate workflow installs the pinned local wrangler (npm ci) before the step that holds Cloudflare credentials', () => {
  const t = readFileSync(fileURLToPath(new URL('../../.github/workflows/d1-migrate.yml', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  const ci = t.indexOf('npm ci'), cred = t.indexOf('CLOUDFLARE_API_TOKEN: ${{');
  assert.ok(ci > 0 && ci < cred, 'npm ci before credentials');
  assert.match(t.slice(t.indexOf('Install the pinned local wrangler'), cred), /^(?!.*secrets\.)/s);
});

test('wrangler is pinned: package.json range and lock file agree on 4.169.1', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const lock = JSON.parse(readFileSync(fileURLToPath(new URL('../package-lock.json', import.meta.url)), 'utf8'));
  assert.equal(lock.packages['node_modules/wrangler'].version, '4.169.1');
  assert.equal(lock.packages[''].devDependencies.wrangler, pkg.devDependencies.wrangler);
});
