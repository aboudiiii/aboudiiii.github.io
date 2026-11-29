// Helpers for the LOCAL D1 backup tool (scripts/d1-backup.mjs). Pure functions so they can be unit-tested.
// A D1 backup contains customer data (emails, orders, sessions): it must never be written inside a git work tree.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname, join, relative, isAbsolute } from 'node:path';

export const IDENT_RE = /^[A-Za-z0-9_]+$/;
export const BOOKMARK_RE = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;
// Tables whose row count can legitimately change between the export and the verification query.
export const VOLATILE_TABLES = new Set(['rate', 'sessions', 'login_codes', 'analytics_events', 'shop_rate_limits', 'shop_webhook_updates']);

export const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

export function findGitRoot(start) {
  let d = resolve(start);
  for (;;) {
    if (existsSync(join(d, '.git'))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// Throws when `dir` is inside a git work tree (the one containing `cwd`, or any ancestor of `dir`).
export function assertSafeOutputDir(dir, { cwd = process.cwd(), extraRoots = [] } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('--out <directory> is required');
  const abs = resolve(dir);
  const roots = [findGitRoot(cwd), findGitRoot(abs), ...extraRoots.map((r) => resolve(r))].filter(Boolean);
  for (const root of new Set(roots)) {
    const rel = relative(root, abs);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new Error('refusing to write a database backup inside a git work tree: ' + abs);
    }
  }
  return abs;
}

// Imports the dump into an in-memory SQLite database and reports integrity, tables and row counts.
export function verifyBackupFile(path) {
  const sql = readFileSync(path, 'utf8');
  if (!/CREATE TABLE/i.test(sql)) throw new Error('backup does not look like a D1 dump (no CREATE TABLE)');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql);
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name").all().map((r) => r.name);
    const tables = {};
    for (const t of names) {
      if (!IDENT_RE.test(t)) throw new Error('unexpected table name: ' + t);
      tables[t] = db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n;
    }
    const indexes = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get().n;
    return { bytes: Buffer.byteLength(sql), sha256: sha256File(path), integrity, tables, indexes };
  } finally { db.close(); }
}

// SQL that counts rows of the given tables on the live database (read-only SELECT).
export function countsQuery(tables) {
  const names = Object.keys(tables);
  for (const t of names) if (!IDENT_RE.test(t)) throw new Error('unsafe table name: ' + t);
  return 'SELECT ' + names.map((t) => `(SELECT COUNT(*) FROM "${t}") AS "${t}"`).join(', ');
}

// Compares backup counts with live counts. Volatile tables only produce warnings.
export function compareCounts(local, remote) {
  const errors = [], warnings = [];
  for (const [t, n] of Object.entries(local)) {
    if (!(t in remote)) { errors.push(`${t}: missing on the live database`); continue; }
    if (Number(remote[t]) === n) continue;
    (VOLATILE_TABLES.has(t) ? warnings : errors).push(`${t}: backup ${n} vs live ${remote[t]}`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function parseBookmark(text) {
  const m = /current bookmark is '([0-9a-f-]+)'/i.exec(String(text));
  return m && BOOKMARK_RE.test(m[1]) ? m[1] : null;
}
