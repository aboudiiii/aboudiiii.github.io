// Safety rules for applying ONE D1 migration at a time (used by scripts/d1-migrate-one.mjs and the d1-migrate workflow).
// wrangler applies every pending migration in one go; these rules make a single, explicitly approved step out of it.
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BOOKMARK_RE } from './backup-verify.mjs';

export const MIGRATION_RE = /^\d{4}_[a-z0-9_]+\.sql$/;
export const SHA_RE = /^[0-9a-f]{64}$/;

export const listMigrations = (dir) => readdirSync(dir).filter((f) => MIGRATION_RE.test(f)).sort();
// Hash of the file with CRLF normalised to LF, so Windows checkouts (autocrlf) and CI/Linux agree on the same value.
export const normalizeEol = (buf) => Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
export const sha256Of = (path) => createHash('sha256').update(normalizeEol(readFileSync(path))).digest('hex');

// `wrangler d1 migrations list --remote` prints the pending names in a table, or "No migrations to apply".
export function parsePending(text) {
  const s = String(text);
  if (/No migrations to apply/i.test(s)) return [];
  const idx = s.search(/Migrations to be applied/i);
  if (idx < 0) throw new Error('unrecognised `migrations list` output; refusing to guess');
  return [...new Set([...s.slice(idx).matchAll(/\b(\d{4}_[a-z0-9_]+\.sql)\b/g)].map((m) => m[1]))].sort();
}

// Returns { ok, errors, staging }. `staging` = every migration file up to and including the target
// (already-applied ones are ignored by wrangler, so only the target is applied).
export function planMigration({ files, pending, target, expectedSha, actualSha, confirm, bookmark }) {
  const errors = [];
  if (!MIGRATION_RE.test(String(target || ''))) errors.push('migration name is invalid');
  else if (!files.includes(target)) errors.push('migration file not found in the repository: ' + target);
  if (confirm !== `APPLY ${target}`) errors.push(`confirmation must be exactly: APPLY ${target}`);
  if (!SHA_RE.test(String(expectedSha || '').toLowerCase())) errors.push('sha256 of the reviewed file is required (64 hex chars)');
  else if (String(expectedSha).toLowerCase() !== actualSha) errors.push('file content differs from the reviewed sha256');
  if (!BOOKMARK_RE.test(String(bookmark || ''))) errors.push('a D1 Time Travel bookmark taken before this step is required');
  if (!pending.includes(target)) errors.push('target is not pending (already applied?)');
  else if (pending[0] !== target) errors.push(`out of order: the next pending migration is ${pending[0]}, not ${target}`);
  const staging = files.filter((f) => f <= target);
  return { ok: errors.length === 0, errors, staging };
}
