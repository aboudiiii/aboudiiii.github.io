#!/usr/bin/env node
// Synthetic STAGING assets. Generates tiny, valid, non-sensitive stand-ins for every object the catalog expects
// (same keys as production, so the code paths are identical) and uploads them ONLY to a staging bucket.
//
//   node scripts/staging-assets.mjs --out <folder>              generate locally (nothing is uploaded)
//   node scripts/staging-assets.mjs --upload                    dry run: list what would be uploaded
//   node scripts/staging-assets.mjs --upload --execute          really upload (needs the staging bucket to exist + wrangler login)
//
// Safeguards: the target bucket is read from [env.staging] in wrangler.toml and must pass assertStagingBucket(); a production bucket
// name anywhere on the command line aborts. Nothing in this script can delete, list or read a production object.
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { expectedObjects } from './verify-r2-assets.mjs';
import { parseToml, productionIdentity, assertStagingBucket, rejectProductionArgs } from './lib/staging-guard.mjs';
import { runWrangler } from './lib/wrangler-exec.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// A real 1x1 WebP, a minimal JPEG (SOI + EOI) and a ZIP end-of-central-directory record (empty .docx container).
const WEBP = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);

export async function syntheticPdf(label, pages = 2) {
  const d = await PDFDocument.create();
  for (let i = 1; i <= pages; i++) { const p = d.addPage([595, 842]); p.drawText('STAGING TEST FILE - NOT A REAL PRODUCT', { x: 60, y: 780, size: 16 }); p.drawText(`${label} page ${i}`, { x: 60, y: 750, size: 12 }); }
  return Buffer.from(await d.save());
}
export async function buildAsset(obj) {
  const k = obj.key;
  if (k.endsWith('.webp')) return WEBP;
  if (k.endsWith('.jpg') || k.endsWith('.jpeg')) return JPEG;
  if (k.endsWith('.docx') || k.endsWith('.zip')) return ZIP;
  if (k.endsWith('.pdf')) return syntheticPdf(k);
  throw new Error('unexpected object type: ' + k);
}
export function stagingTarget(tomlText) {
  const cfg = parseToml(tomlText);
  const prod = productionIdentity(cfg);
  const bucket = cfg.env?.staging?.r2_buckets?.[0]?.bucket_name;
  return { bucket: assertStagingBucket(bucket, prod), prod };
}

export async function main(argv, { run = runWrangler, tomlText = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8'), log = console.log } = {}) {
  const { bucket, prod } = stagingTarget(tomlText);
  rejectProductionArgs(argv, [prod.bucket]);
  const flag = (n) => argv.includes(n);
  const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const objects = expectedObjects();
  if (val('--out')) {
    const out = val('--out');
    const repo = resolve(ROOT, '..');
    const target = resolve(out);
    if (target === repo || target.startsWith(repo + sep)) throw new Error('refused: write the generated assets outside the repository');
    for (const o of objects) { const f = join(out, o.key); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, await buildAsset(o)); }
    log(`generated ${objects.length} synthetic objects in ${out} (nothing uploaded)`);
  }
  if (flag('--upload')) {
    const execute = flag('--execute');
    log(`target bucket: ${bucket} (staging)  objects: ${objects.length}  mode: ${execute ? 'UPLOAD' : 'DRY RUN'}`);
    if (!execute) return { uploaded: 0, planned: objects.length };
    const tmp = mkdtempSync(join(tmpdir(), 'stg-assets-'));
    let uploaded = 0;
    try {
      for (const o of objects) {
        const f = join(tmp, 'obj'); writeFileSync(f, await buildAsset(o));
        const ct = o.key.endsWith('.webp') ? 'image/webp' : o.key.endsWith('.pdf') ? 'application/pdf' : o.key.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
        const r = run(['r2', 'object', 'put', `${bucket}/${o.key}`, '--file', f, '--content-type', ct, '--remote']);
        if (r.code !== 0) throw new Error('upload failed for ' + o.key);
        uploaded++;
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    log(`uploaded ${uploaded} synthetic objects to ${bucket}`);
    return { uploaded, planned: objects.length };
  }
  return { uploaded: 0, planned: objects.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((e) => { console.error('STAGING ASSETS STOPPED:', e.message); process.exit(1); });
}
