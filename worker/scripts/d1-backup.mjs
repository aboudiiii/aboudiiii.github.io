#!/usr/bin/env node
// LOCAL D1 backup with verification. Never run in CI: the backup holds customer data and this repository is public.
//
//   node scripts/d1-backup.mjs --out "E:\backups\hayali"            (needs `wrangler login` on this machine)
//
// 1. refuses an output directory inside any git work tree
// 2. exports the live database to <out>/<db>-<UTC timestamp>.sql        (wrangler d1 export, read-only)
// 3. imports the dump into in-memory SQLite: integrity_check + row counts
// 4. compares the counts with the live database (SELECT only)
// 5. records the D1 Time Travel bookmark and a manifest next to the dump
// The wrangler export output contains a pre-signed download URL, so it is never printed.
import { mkdirSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeOutputDir, verifyBackupFile, countsQuery, compareCounts, parseBookmark } from './lib/backup-verify.mjs';

const DB_RE = /^[a-z0-9_-]{1,40}$/;

export function parseArgs(argv) {
  const o = { db: 'hayali', out: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') o.out = argv[++i];
    else if (argv[i] === '--db') o.db = argv[++i];
    else throw new Error('unknown argument: ' + argv[i]);
  }
  return o;
}

export function defaultRun(args) {
  const r = spawnSync('npx', ['wrangler@4', ...args], { encoding: 'utf8', shell: true, maxBuffer: 1 << 26 });
  return { code: r.status ?? 1, out: (r.stdout || '') + (r.stderr || '') };
}

export async function backupMain({ argv, run = defaultRun, now = () => new Date(), cwd = process.cwd(), log = console.log } = {}) {
  const { db, out } = parseArgs(argv);
  if (!DB_RE.test(db)) throw new Error('invalid database name');
  const dir = assertSafeOutputDir(out, { cwd });
  mkdirSync(dir, { recursive: true });
  const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = join(dir, `${db}-${stamp}.sql`);
  if (existsSync(file)) throw new Error('backup file already exists: ' + file);

  log('1/5 exporting (the database may be briefly unavailable)...');
  const ex = run(['d1', 'export', db, '--remote', '--output', file]);
  if (ex.code !== 0 || !existsSync(file)) throw new Error('export failed (exit ' + ex.code + '); output suppressed because it may contain a signed URL');

  try {
  log('2/5 verifying the dump...');
  const v = verifyBackupFile(file);
  if (v.integrity !== 'ok') throw new Error('integrity_check failed: ' + v.integrity);

  log('3/5 comparing row counts with the live database (SELECT only)...');
  const q = run(['d1', 'execute', db, '--remote', '--json', '--command', countsQuery(v.tables)]);
  if (q.code !== 0) throw new Error('could not read live row counts');
  const jsonStart = q.out.indexOf('[');
  const live = JSON.parse(q.out.slice(jsonStart))[0].results[0];
  const cmp = compareCounts(v.tables, live);
  if (!cmp.ok) throw new Error('row counts differ from the live database: ' + cmp.errors.join('; '));

  log('4/5 recording the D1 Time Travel bookmark...');
  const tt = run(['d1', 'time-travel', 'info', db]);
  const bookmark = tt.code === 0 ? parseBookmark(tt.out) : null;
  if (!bookmark) throw new Error('could not read the Time Travel bookmark');

  log('5/5 writing the manifest...');
  const manifest = { database: db, file: basename(file), createdUtc: now().toISOString(), bytes: v.bytes, sha256: v.sha256, integrity: v.integrity, indexes: v.indexes, tables: v.tables, warnings: cmp.warnings, timeTravelBookmark: bookmark, containsCustomerData: true, neverUploadToGitHub: true };
  writeFileSync(file + '.manifest.json', JSON.stringify(manifest, null, 2));
  log(`OK  ${file}\n    ${v.bytes} bytes  sha256 ${v.sha256}\n    bookmark ${bookmark}` + (cmp.warnings.length ? `\n    warnings: ${cmp.warnings.join('; ')}` : ''));
  return { file, manifest };
  } catch (e) {
    // Never leave an unverified dump looking like a good backup.
    try { if (existsSync(file)) renameSync(file, file + '.UNVERIFIED'); } catch { /* keep going */ }
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  backupMain({ argv: process.argv.slice(2) }).catch((e) => { console.error('BACKUP FAILED:', e.message); process.exit(1); });
}
