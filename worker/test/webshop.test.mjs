import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index.js';
import { shopEnv, installTelegram, putReaderPages, rows, one } from './shop-helpers.mjs';

const A4 = 'products/Islamic_Patterns_Coloring_Book_Digital_A4.pdf';
function install() {
  const tg = installTelegram(), telegramFetch = globalThis.fetch;
  const wayl = { status: 'Created', created: [], mails: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.brevo.com/')) { wayl.mails.push(JSON.parse(init.body)); return new Response('{}'); }
    if (!u.startsWith('https://api.thewayl.com/')) return telegramFetch(url, init);
    if (init.method === 'POST') { const b = JSON.parse(init.body); wayl.created.push(b); return Response.json({ data: { url: 'https://checkout.thewayl.com/pay/W' + wayl.created.length } }); }
    const ref = decodeURIComponent(u.split('/').pop()), made = wayl.created.find((c) => c.referenceId === ref);
    return Response.json({ data: { referenceId: ref, status: wayl.status, total: String(made?.total) } });
  };
  return { tg, wayl };
}
async function setup(over = {}) {
  const env = shopEnv({ WAYL_API_KEY: 'k', WAYL_ENV: 'live', WAYL_WEB: 'on', STAGING: undefined, ...over });
  const d = await PDFDocument.create(); d.addPage([595, 842]); d.addPage([595, 842]);
  env.SHOP_FILES.put(A4, new Uint8Array(await d.save()));
  await putReaderPages(env, 'n', 124);
  return env;
}
const get = (env, path) => worker.fetch(new Request('https://reader.test' + path), env);
const post = (env, fields) => worker.fetch(new Request('https://reader.test/buy', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: 'https://reader.test', 'CF-Connecting-IP': '1.2.3.4' }, body: new URLSearchParams(fields) }), env);
const order = (env) => one(env, 'SELECT * FROM shop_web_orders ORDER BY id DESC LIMIT 1');
async function place(env, wayl, items = ['i'], extra = {}) {
  const r = await post(env, [...items.map((x) => ['item', x]), ['size', 'A4'], ...Object.entries(extra)]);
  const path = new URL(wayl.created.at(-1).redirectionUrl).pathname;
  return { r, path, body: await r.text() };
}

test('web checkout is closed without a key, in test mode, or while WAYL_WEB is off', async () => {
  install();
  for (const over of [{ WAYL_API_KEY: undefined }, { WAYL_ENV: 'test' }, { WAYL_WEB: 'off' }]) {
    const env = await setup(over);
    assert.equal((await get(env, '/buy?items=i')).status, 404);
    assert.equal((await post(env, [['item', 'i']])).status, 404);
  }
});

test('the site is told to show the link only when web checkout is "on"', async () => {
  install();
  const config = async (over) => (await get(await setup(over), '/api/shop/config')).json();
  assert.equal((await config({})).webPay, true);
  assert.equal((await config({ WAYL_WEB: 'preview' })).webPay, undefined);
  assert.equal((await get(await setup({ WAYL_WEB: 'preview' }), '/buy?items=i')).status, 200);
});

test('an order is priced by the server and the buyer gets a private link before paying', async () => {
  const { wayl } = install();
  const env = await setup();
  assert.match(await (await get(env, '/buy?items=i,n')).text(), /9,000/);
  const { r, path, body } = await place(env, wayl, ['i', 'n'], { total: '1' });
  assert.equal(r.status, 200);
  assert.equal(wayl.created[0].total, 12750);
  assert.match(path, /^\/my\/[a-f0-9]{48}$/);
  assert.ok(body.includes('https://checkout.thewayl.com/pay/W1') && body.includes(path));
  assert.equal(order(env).status, 'pending');
  assert.ok(!JSON.stringify(order(env)).includes(path.slice(4)), 'the token itself is not stored');
});

test('nothing is served before payment; after it the file downloads, stamped', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  const { path } = await place(env, wayl);
  assert.equal((await get(env, path + '/file/i/A4')).status, 403);
  assert.doesNotMatch(await (await get(env, path)).text(), /\/file\//);
  wayl.status = 'Complete';
  assert.match(await (await get(env, path)).text(), /\/file\/i\/A4/);
  const file = await get(env, path + '/file/i/A4');
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /attachment/);
  assert.equal((await PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false })).getProducer(), 'Al-Hayali Digital Library');
  assert.equal(tg.texts().filter((t) => t.includes('طلب موقع')).length, 1);
  assert.equal(one(env, "SELECT COUNT(*) n FROM order_items WHERE code='web-1'").n, 1);
});

test('download links expire after 7 days and have a download cap', async () => {
  const { wayl } = install();
  const env = await setup();
  const { path } = await place(env, wayl);
  wayl.status = 'Complete'; await get(env, path);
  for (let i = 0; i < 5; i++) assert.equal((await get(env, path + '/file/i/A4')).status, 200);
  assert.equal((await get(env, path + '/file/i/A4')).status, 429);
  env.DB.db.exec('UPDATE shop_web_orders SET downloads=0, paid_at=paid_at-8*86400000');
  assert.equal((await get(env, path + '/file/i/A4')).status, 410);
});

test('a token only reaches what it bought', async () => {
  const { wayl } = install();
  const env = await setup();
  const { path } = await place(env, wayl);
  wayl.status = 'Complete'; await get(env, path);
  assert.equal((await get(env, path + '/file/k/A4')).status, 403);
  assert.equal((await get(env, path + '/page/n/1')).status, 403);
  assert.equal((await get(env, '/my/' + '0'.repeat(48))).status, 404);
});

test('a bought novel opens in the web reader: pages only, never a PDF', async () => {
  const { wayl } = install();
  const env = await setup();
  const { path } = await place(env, wayl, ['n']);
  wayl.status = 'Complete';
  assert.match(await (await get(env, path)).text(), /\/read\/n/);
  const page = await get(env, path + '/read/n?p=2');
  assert.match(await page.text(), /\/page\/n\/2/);
  const img = await get(env, path + '/page/n/2');
  assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.equal(img.headers.get('cache-control').includes('no-store'), true);
  assert.equal((await get(env, path + '/page/n/999')).status, 404);
  assert.equal((await get(env, path + '/file/n/A4')).status, 403);
});

test('the cron finishes a web order the buyer left, and emails the link only if mail is set up', async () => {
  const { wayl } = install();
  const env = await setup({ BREVO_API_KEY: 'b', MAIL_FROM: 'shop@example.com' });
  const { path } = await place(env, wayl, ['i'], { email: 'Buyer@Example.com' });
  wayl.status = 'Complete';
  const jobs = [];
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(order(env).status, 'paid');
  assert.equal(wayl.mails.length, 1);
  assert.equal(wayl.mails[0].to[0].email, 'buyer@example.com');
  assert.ok(wayl.mails[0].htmlContent.includes(path));
  assert.equal(rows(env, 'SELECT * FROM shop_web_orders').length, 1);
});

test('a forged webhook or a wrong amount delivers nothing: only what Wayl reports counts', async () => {
  const { wayl } = install();
  const env = await setup();
  const { path } = await place(env, wayl);
  const hook = () => worker.fetch(new Request('https://reader.test/api/shop/wayl/webhook', { method: 'POST', body: JSON.stringify({ referenceId: wayl.created[0].referenceId, paymentStatus: 'Complete' }) }), env);
  assert.equal((await hook()).status, 200);
  assert.equal(order(env).status, 'pending');
  wayl.status = 'Complete'; wayl.created[0].total = 1000;
  await hook();
  assert.equal(order(env).status, 'pending');
  assert.equal((await get(env, path + '/file/i/A4')).status, 403);
});

test('cross-site form posts and bad carts are refused', async () => {
  const { wayl } = install();
  const env = await setup();
  const evil = await worker.fetch(new Request('https://reader.test/buy', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: 'https://evil.test' }, body: 'item=i' }), env);
  assert.equal(evil.status, 403);
  for (const fields of [[], [['item', 'zzz']]]) assert.equal((await post(env, fields)).status, 400);
  assert.equal(wayl.created.length, 0);
});
