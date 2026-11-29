import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertSafeOutputDir, verifyBackupFile, countsQuery, compareCounts, parseBookmark } from '../scripts/lib/backup-verify.mjs';
import { backupMain } from '../scripts/d1-backup.mjs';

const BOOKMARK = '00000001-00000002-00000003-0123456789abcdef0123456789abcdef';
const DUMP = `PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE orders (code TEXT PRIMARY KEY, total REAL);
INSERT INTO orders VALUES('a',1);
INSERT INTO orders VALUES('b',2);
CREATE TABLE rate (k TEXT PRIMARY KEY, n INTEGER);
INSERT INTO rate VALUES('x',1);
CREATE INDEX idx_orders_code ON orders(code);
`;
const tmp = () => mkdtempSync(join(tmpdir(), 'bk-test-'));
function fakeRepo() { const r = tmp(); mkdirSync(join(r, '.git')); mkdirSync(join(r, 'worker')); return r; }

// A scripted stand-in for `npx wrangler@4 ...` that records every call.
function fakeWrangler({ live = { orders: 2, rate: 1 }, exportOk = true, bookmark = BOOKMARK } = {}) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(' '));
    if (args[1] === 'export') {
      if (!exportOk) return { code: 1, out: 'download: https://r2.example/x?X-Amz-Signature=SECRETSIG' };
      writeFileSync(args[args.indexOf('--output') + 1], DUMP);
      return { code: 0, out: 'Downloaded to ... https://r2.example/x?X-Amz-Signature=SECRETSIG' };
    }
    if (args[1] === 'execute') return { code: 0, out: ' ⛅️ wrangler\n' + JSON.stringify([{ results: [live], success: true }]) };
    if (args[1] === 'time-travel') return { code: 0, out: bookmark ? `⚠️ The current bookmark is '${bookmark}'\n` : 'nothing' };
    return { code: 1, out: 'unexpected' };
  };
  return { run, calls };
}

test('assertSafeOutputDir refuses any directory inside a git work tree and accepts outside ones', () => {
  const repo = fakeRepo(), outside = tmp();
  const cwd = join(repo, 'worker');
  assert.throws(() => assertSafeOutputDir(join(repo, 'backups'), { cwd }), /git work tree/);
  assert.throws(() => assertSafeOutputDir(join(repo, 'worker', 'a', 'b'), { cwd }), /git work tree/);
  assert.throws(() => assertSafeOutputDir(repo, { cwd }), /git work tree/);
  assert.throws(() => assertSafeOutputDir(join(repo, 'x'), { cwd: outside }), /git work tree/, 'detected through the target itself even when cwd is elsewhere');
  assert.throws(() => assertSafeOutputDir(join(outside, 'sub'), { cwd, extraRoots: [outside] }), /git work tree/);
  assert.equal(assertSafeOutputDir(join(outside, 'sub'), { cwd }), join(outside, 'sub'));
  assert.throws(() => assertSafeOutputDir('', { cwd }), /required/);
});

test('verifyBackupFile imports the dump, runs integrity_check and counts rows; rejects non-dumps', () => {
  const dir = tmp(), f = join(dir, 'b.sql');
  writeFileSync(f, DUMP);
  const v = verifyBackupFile(f);
  assert.equal(v.integrity, 'ok');
  assert.deepEqual(v.tables, { orders: 2, rate: 1 });
  assert.equal(v.indexes, 1);
  assert.match(v.sha256, /^[0-9a-f]{64}$/);
  assert.equal(v.bytes, Buffer.byteLength(DUMP));
  writeFileSync(f, 'hello world');
  assert.throws(() => verifyBackupFile(f), /D1 dump/);
  writeFileSync(f, 'CREATE TABLE t(a);\nINSERT INTO nope VALUES(1);');
  assert.throws(() => verifyBackupFile(f));
});

test('countsQuery only builds SELECTs over safe identifiers; compareCounts treats volatile tables as warnings', () => {
  assert.equal(countsQuery({ orders: 1, rate: 2 }), 'SELECT (SELECT COUNT(*) FROM "orders") AS "orders", (SELECT COUNT(*) FROM "rate") AS "rate"');
  assert.throws(() => countsQuery({ 'x"; DROP TABLE orders; --': 1 }), /unsafe/);
  assert.deepEqual(compareCounts({ orders: 2, rate: 1 }, { orders: 2, rate: 1 }), { ok: true, errors: [], warnings: [] });
  const volatile = compareCounts({ orders: 2, rate: 1 }, { orders: 2, rate: 9 });
  assert.equal(volatile.ok, true); assert.equal(volatile.warnings.length, 1);
  const bad = compareCounts({ orders: 2 }, { orders: 3 });
  assert.equal(bad.ok, false); assert.match(bad.errors[0], /orders: backup 2 vs live 3/);
  assert.equal(compareCounts({ gone: 1 }, {}).ok, false);
});

test('parseBookmark extracts a well-formed Time Travel bookmark only', () => {
  assert.equal(parseBookmark(`⚠️ The current bookmark is '${BOOKMARK}'`), BOOKMARK);
  assert.equal(parseBookmark("The current bookmark is 'nope'"), null);
  assert.equal(parseBookmark('nothing'), null);
});

test('backupMain: full run writes a verified dump + manifest, only reads from production, never prints the signed URL', async () => {
  const out = tmp(), repo = fakeRepo(), w = fakeWrangler(), logs = [];
  const r = await backupMain({ argv: ['--out', out], run: w.run, cwd: join(repo, 'worker'), now: () => new Date('2026-11-28T10:20:30.456Z'), log: (m) => logs.push(m) });
  assert.match(r.file, /hayali-20261128T102030Z\.sql$/);
  assert.equal(readFileSync(r.file, 'utf8'), DUMP);
  const m = JSON.parse(readFileSync(r.file + '.manifest.json', 'utf8'));
  assert.equal(m.timeTravelBookmark, BOOKMARK);
  assert.equal(m.integrity, 'ok');
  assert.deepEqual(m.tables, { orders: 2, rate: 1 });
  assert.equal(m.neverUploadToGitHub, true);
  assert.deepEqual(readdirSync(out).sort(), ['hayali-20261128T102030Z.sql', 'hayali-20261128T102030Z.sql.manifest.json']);
  // every wrangler call is read-only: export, SELECT-only execute, time-travel info
  assert.deepEqual(w.calls.map((c) => c.split(' ').slice(0, 2).join(' ')), ['d1 export', 'd1 execute', 'd1 time-travel']);
  assert.ok(w.calls.every((c) => !/migrations|restore|delete|secret|deploy/.test(c)));
  assert.ok(!w.calls[1].match(/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i));
  assert.ok(!logs.join('\n').includes('Signature'), 'signed URL is never printed');
});

test('backupMain refuses a git work tree BEFORE touching production, and fails closed on export/count/bookmark problems', async () => {
  const repo = fakeRepo(), w = fakeWrangler();
  await assert.rejects(backupMain({ argv: ['--out', join(repo, 'backups')], run: w.run, cwd: join(repo, 'worker'), log() {} }), /git work tree/);
  assert.equal(w.calls.length, 0, 'no wrangler call was made');
  assert.equal(existsSync(join(repo, 'backups')), false);

  const out = tmp(), cwd = join(fakeRepo(), 'worker');
  const failing = fakeWrangler({ exportOk: false });
  await assert.rejects(backupMain({ argv: ['--out', out], run: failing.run, cwd, log() {} }), (e) => /export failed/.test(e.message) && !/SECRETSIG|Signature/.test(e.message));
  let t = 0; const tick = () => new Date(Date.UTC(2026, 10, 28, 10, 0, ++t));
  await assert.rejects(backupMain({ argv: ['--out', out], run: fakeWrangler({ live: { orders: 99, rate: 1 } }).run, cwd, now: tick, log() {} }), /row counts differ/);
  await assert.rejects(backupMain({ argv: ['--out', out], run: fakeWrangler({ bookmark: '' }).run, cwd, now: tick, log() {} }), /bookmark/);
  const left = readdirSync(out);
  assert.ok(left.length >= 2 && left.every((f) => f.endsWith('.UNVERIFIED')), 'failed runs leave no file that looks like a good backup: ' + left.join());
  await assert.rejects(backupMain({ argv: ['--out', out, '--db', 'bad name;'], run: fakeWrangler().run, cwd, log() {} }), /database name/);
  await assert.rejects(backupMain({ argv: ['--nope'], run: fakeWrangler().run, cwd, log() {} }), /unknown argument/);
});
