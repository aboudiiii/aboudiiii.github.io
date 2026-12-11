// The expected private-R2 inventory is derived from the migrations; the verifier must find missing/empty/corrupt objects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedObjects, formatOk, summarize, verifyAll, BUCKET, SAMPLES } from '../scripts/verify-r2-assets.mjs';

test('expected inventory = 536 objects: 27 product files, 17 covers, 4 samples, 488 reader pages', () => {
  const all = expectedObjects();
  const count = (k) => all.filter((o) => o.kind === k).length;
  assert.deepEqual([all.length, count('product-file'), count('cover'), count('sample'), count('reader-page')], [536, 27, 17, 4, 488]);
  assert.equal(new Set(all.map((o) => o.key)).size, all.length, 'no duplicate keys');
  assert.ok(all.every((o) => /^[A-Za-z0-9_./-]{1,200}$/.test(o.key) && !o.key.includes('..')), 'safe keys only');
});

test('reader pages per product match migration 0010 (124/109/53/62/47/93) and are numbered 1..n', () => {
  const pages = {};
  for (const o of expectedObjects().filter((x) => x.kind === 'reader-page')) (pages[o.product] ??= []).push(Number(/\/(\d+)\.webp$/.exec(o.key)[1]));
  assert.deepEqual(Object.fromEntries(Object.entries(pages).map(([k, v]) => [k, v.length])), { n: 124, r: 109, y: 53, j: 62, v: 47, x: 93 });
  for (const [p, nums] of Object.entries(pages)) assert.deepEqual(nums, Array.from({ length: nums.length }, (_, i) => i + 1), p);
  assert.equal(Object.values(pages).flat().length, 488);
});

test('samples and covers follow the names the bot and uploader use', () => {
  const all = expectedObjects();
  assert.deepEqual(all.filter((o) => o.kind === 'sample').map((o) => o.key).sort(), SAMPLES.map((s) => 'samples/' + s).sort());
  assert.ok(all.filter((o) => o.kind === 'cover').every((o) => /^covers\/[a-z_]+_cover\.jpg$/.test(o.key)));
  assert.ok(all.filter((o) => o.kind === 'product-file').every((o) => /^products\/.+\.(pdf|docx|zip)$/.test(o.key)));
});

test('formatOk recognises the expected file signatures', () => {
  const b = (s) => Buffer.from(s, 'latin1');
  assert.equal(formatOk('a.webp', b('RIFF\x00\x00\x00\x00WEBPVP8 ')), true);
  assert.equal(formatOk('a.webp', b('RIFF\x00\x00\x00\x00WAVEfmt ')), false);
  assert.equal(formatOk('a.webp', b('<html>')), false);
  assert.equal(formatOk('a.pdf', b('%PDF-1.7')), true);
  assert.equal(formatOk('a.pdf', b('PK\x03\x04')), false);
  assert.equal(formatOk('a.jpg', Buffer.from([0xff, 0xd8, 0xff])), true);
  assert.equal(formatOk('a.jpg', b('GIF89a')), false);
  assert.equal(formatOk('a.docx', b('PK\x03\x04')), true);
  assert.equal(formatOk('a.zip', b('PK\x03\x04')), true);
  assert.equal(formatOk('a.zip', b('%PDF-1.7')), false);
});

test('verifyAll (with a scripted fake wrangler) reports missing, empty and corrupt objects and only issues `r2 object get`', async () => {
  const script = `
    const a = process.argv.slice(1); const full = a.find((x) => x.startsWith(${JSON.stringify(BUCKET + '/')}));
    if (a.slice(0, 3).join(' ') !== 'r2 object get' || !a.includes('--pipe') || !a.includes('--remote')) process.exit(9);
    const k = full.slice(${BUCKET.length + 1});
    if (/\\/7\\.webp$/.test(k)) process.exit(1);
    if (/\\/8\\.webp$/.test(k)) process.exit(0);
    if (/\\/9\\.webp$/.test(k)) { process.stdout.write('JUNKJUNKJUNKJUNKJUNK'); process.exit(0); }
    const sig = k.endsWith('.webp') ? 'RIFF\\0\\0\\0\\0WEBPVP8 ' : k.endsWith('.pdf') ? '%PDF-1.7 ' : k.endsWith('.jpg') ? '\\xff\\xd8\\xff\\xe0' : 'PK\\x03\\x04';
    process.stdout.write(Buffer.from(sig + 'x'.repeat(20), 'latin1'));`;
  const results = await verifyAll({ concurrency: 8, bin: { cmd: process.execPath, args: ['-e', script, '--'], shell: false }, log() {} });
  const s = summarize(results);
  assert.equal(s.total, 536);
  assert.equal(s.ok, 536 - 18, 'pages 7, 8 and 9 of the six reader products are broken');
  assert.equal(s.bad.filter((x) => x.startsWith('MISSING')).length, 6);
  assert.equal(s.bad.filter((x) => x.startsWith('EMPTY')).length, 6);
  assert.equal(s.bad.filter((x) => x.startsWith('BAD_FORMAT')).length, 6);
  assert.equal(s.pages.y.expected, 53); assert.equal(s.pages.y.ok, 50);
  assert.equal(s.kinds.cover.ok, 17);
  assert.ok(s.bad.includes('MISSING reader-pages/y/7.webp') && s.bad.includes('EMPTY reader-pages/y/8.webp') && s.bad.includes('BAD_FORMAT reader-pages/y/9.webp'));
});
