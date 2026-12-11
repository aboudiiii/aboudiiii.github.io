#!/usr/bin/env node
// READ-ONLY completeness check of the private R2 bucket. It only runs `wrangler r2 object get --pipe`
// (content is counted and its first bytes inspected, never stored) and never writes, copies or deletes anything.
//
//   node scripts/verify-r2-assets.mjs [--concurrency 6]      (needs `wrangler login`)
//
// Expected objects come from the migrations themselves: product files, covers, 4 free samples and one
// reader-pages/<product>/<n>.webp per page of every reader product. Report: missing, empty, wrong-format objects.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wranglerBin } from './lib/wrangler-exec.mjs';
import { assertStagingBucket, parseToml, productionIdentity } from './lib/staging-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BUCKET = 'hayali-shop-files';
export const SAMPLES = ['Free_Sample_A4.pdf', 'Free_Sample_Letter.pdf', 'Echo_City_Free_Sample.pdf', 'Three_Mirrors_Free_Sample.pdf'];
const KEY_RE = /^[A-Za-z0-9_./-]{1,200}$/;

// Builds the expected inventory from the repository's migrations (no network).
export function expectedObjects(migrationsDir = join(ROOT, 'migrations')) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrationsDir).filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
  const out = [];
  const products = db.prepare('SELECT product_key,file_a4_key,file_letter_key,file_single_key,cover_key,content_type,reader_page_count FROM shop_products ORDER BY sort_order,product_key').all();
  for (const p of products) {
    for (const k of [p.file_a4_key, p.file_letter_key, p.file_single_key]) if (k) out.push({ key: k, kind: 'product-file', product: p.product_key });
    if (p.cover_key) out.push({ key: p.cover_key, kind: 'cover', product: p.product_key });
    if (p.content_type === 'reader') for (let n = 1; n <= p.reader_page_count; n++) out.push({ key: `reader-pages/${p.product_key}/${n}.webp`, kind: 'reader-page', product: p.product_key });
  }
  for (const s of SAMPLES) out.push({ key: 'samples/' + s, kind: 'sample', product: null });
  db.close();
  return out;
}

// Checks the leading bytes of an object against its expected format.
export function formatOk(key, head) {
  if (key.endsWith('.webp')) return head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
  if (key.endsWith('.pdf')) return head.subarray(0, 5).toString('latin1') === '%PDF-';
  if (key.endsWith('.jpg') || key.endsWith('.jpeg')) return head[0] === 0xff && head[1] === 0xd8;
  if (key.endsWith('.docx') || key.endsWith('.zip')) return head[0] === 0x50 && head[1] === 0x4b; // zip container
  return head.length > 0;
}

function getObject(key, bin, bucket = BUCKET) {
  return new Promise((resolve) => {
    if (!KEY_RE.test(key)) return resolve({ ok: false, error: 'unsafe key' });
    const args = [...bin.args, 'r2', 'object', 'get', `${bucket}/${key}`, '--remote', '--pipe'];
    const child = spawn(bin.cmd, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let size = 0, head = Buffer.alloc(0);
    child.stdout.on('data', (d) => { if (head.length < 16) head = Buffer.concat([head, d]).subarray(0, 16); size += d.length; });
    child.stderr.on('data', () => {});
    child.on('close', (code) => resolve({ ok: code === 0, size, head, code }));
    child.on('error', () => resolve({ ok: false, error: 'spawn failed' }));
  });
}

export async function verifyAll({ concurrency = 6, bin, log = console.log, bucket = BUCKET } = {}) {
  const list = expectedObjects();
  const results = [], queue = [...list];
  let done = 0;
  async function worker() {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const r = await getObject(item.key, bin, bucket);
      const status = !r.ok ? 'MISSING' : r.size === 0 ? 'EMPTY' : formatOk(item.key, r.head) ? 'OK' : 'BAD_FORMAT';
      results.push({ ...item, status, size: r.size || 0 });
      if (++done % 50 === 0) log(`  ${done}/${list.length} checked`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

export function summarize(results) {
  const by = (f) => results.filter(f);
  const kinds = {};
  for (const r of results) { (kinds[r.kind] ??= { expected: 0, ok: 0, bytes: 0 }); kinds[r.kind].expected++; if (r.status === 'OK') { kinds[r.kind].ok++; kinds[r.kind].bytes += r.size; } }
  const pages = {};
  for (const r of by((x) => x.kind === 'reader-page')) { (pages[r.product] ??= { expected: 0, ok: 0 }); pages[r.product].expected++; if (r.status === 'OK') pages[r.product].ok++; }
  const bad = by((r) => r.status !== 'OK').map((r) => `${r.status} ${r.key}`);
  return { total: results.length, ok: by((r) => r.status === 'OK').length, kinds, pages, bad, totalBytes: results.reduce((n, r) => n + r.size, 0) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ci = process.argv.indexOf('--concurrency');
  const concurrency = ci > 0 ? Math.max(1, Math.min(12, Number(process.argv[ci + 1]) || 6)) : 6;
  const bin = wranglerBin(); // project-local wrangler run by node, no shell
  const bi = process.argv.indexOf('--bucket');
  let bucket = BUCKET;
  if (bi > 0) { // staging verification: the bucket must pass the staging guard (never the production bucket)
    const prod = productionIdentity(parseToml(readFileSync(join(ROOT, 'wrangler.toml'), 'utf8')));
    try { bucket = assertStagingBucket(process.argv[bi + 1], prod); } catch (e) { console.error('VERIFY STOPPED:', e.message); process.exit(1); }
  }
  console.log(`checking ${expectedObjects().length} expected objects in ${bucket} (read-only, concurrency ${concurrency})...`);
  verifyAll({ concurrency, bin, bucket }).then((res) => {
    const s = summarize(res);
    console.log(JSON.stringify(s, null, 2));
    process.exit(s.bad.length ? 2 : 0);
  });
}
