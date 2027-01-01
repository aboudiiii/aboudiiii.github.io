import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index.js';
import { shopEnv, installTelegram, press, rows, one, OWNER } from './shop-helpers.mjs';

const U = 5001;
const A4 = 'products/Islamic_Patterns_Coloring_Book_Digital_A4.pdf';

// Fake Wayl in front of the fake Telegram. `wayl.status` is what GET returns for every link.
function install() {
  const tg = installTelegram();
  const telegramFetch = globalThis.fetch;
  const wayl = { status: 'Created', created: [], invalidated: [], down: false, total: null, keys: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith('https://api.thewayl.com/')) return telegramFetch(url, init);
    wayl.keys.push(init.headers?.['X-WAYL-AUTHENTICATION']);
    if (wayl.down) return new Response('oops', { status: 500 });
    if (u.endsWith('/invalidate-if-pending')) { wayl.invalidated.push(u.split('/').at(-2)); return Response.json({ data: {} }); }
    if (init.method === 'POST') {
      const body = JSON.parse(init.body); wayl.created.push(body);
      return Response.json({ data: { referenceId: body.referenceId, url: 'https://checkout.thewayl.com/pay/X' + wayl.created.length } }, { status: 201 });
    }
    const ref = decodeURIComponent(u.split('/').pop());
    const made = wayl.created.find((c) => c.referenceId === ref);
    return Response.json({ data: { referenceId: ref, status: wayl.status, total: String(wayl.total ?? made?.total) } });
  };
  return { tg, wayl };
}
async function setup(over = {}) {
  const env = shopEnv({ WAYL_API_KEY: 'k-test', WAYL_ENV: 'live', STAGING: undefined, ...over });
  const d = await PDFDocument.create(); d.addPage([595, 842]); d.addPage([595, 842]);
  env.SHOP_FILES.put(A4, new Uint8Array(await d.save()));
  return env;
}
async function buy(env, user = U) { await press(env, user, 's:toggle:i'); await press(env, user, 's:checkout'); await press(env, user, 's:size:A4'); }
const order = (env) => one(env, 'SELECT * FROM shop_orders ORDER BY id DESC LIMIT 1');
const buttons = (tg) => tg.of('sendMessage').flatMap((c) => c.body.reply_markup?.inline_keyboard?.flat() ?? []);
const hook = (env, referenceId) => worker.fetch(new Request('https://w.test/api/shop/wayl/webhook', { method: 'POST', body: JSON.stringify({ referenceId, paymentStatus: 'Complete' }) }), env);

test('without an API key nothing changes: no Wayl call, no pay button', async () => {
  const { tg, wayl } = install();
  const env = await setup({ WAYL_API_KEY: undefined });
  await buy(env);
  assert.equal(order(env).status, 'pending');
  assert.equal(wayl.keys.length, 0);
  assert.ok(!buttons(tg).some((b) => b.url));
});

test('test mode shows Wayl to the owner only, so nobody can get files with test money', async () => {
  const { wayl } = install();
  const env = await setup({ WAYL_ENV: 'test' });
  await buy(env);
  assert.equal(wayl.created.length, 0);
  await buy(env, Number(OWNER));
  assert.equal(wayl.created.length, 1);
  assert.equal(wayl.created[0].env, 'test');
});

test('checkout creates one link in IQD with no address step and shows the pay button', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  const [link] = wayl.created;
  assert.equal(link.total, 9000);
  assert.equal(link.lineItem.reduce((n, x) => n + x.amount, 0), 9000);
  assert.equal(link.currency, 'IQD');
  assert.equal(link.apiAddressOptional, true);
  assert.equal(link.redirectionUrl, 'https://reader.test/pay/return');
  assert.equal(wayl.keys[0], 'k-test');
  assert.ok(buttons(tg).some((b) => b.url === 'https://checkout.thewayl.com/pay/X1'));
  assert.ok(buttons(tg).some((b) => b.callback_data === 's:paycheck:' + order(env).id));
});

test('unpaid stays pending; paid is delivered once, however many signals arrive', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  const { id } = order(env), ref = wayl.created[0].referenceId;
  await press(env, U, 's:paycheck:' + id);
  assert.equal(order(env).status, 'pending');
  assert.equal(tg.of('sendDocument').length, 0);
  wayl.status = 'Complete';
  await press(env, U, 's:paycheck:' + id);
  await hook(env, ref);
  await worker.fetch(new Request('https://w.test/pay/return?referenceId=' + ref + '&orderid=1'), env);
  assert.equal(order(env).status, 'approved');
  assert.equal(order(env).payment_method, 'wayl');
  assert.equal(tg.of('sendDocument').length, 1);
});

test('a forged webhook delivers nothing: only the status Wayl reports counts', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  assert.equal((await hook(env, wayl.created[0].referenceId)).status, 200);
  assert.equal((await hook(env, 'hy-999-nope')).status, 200);
  assert.equal(order(env).status, 'pending');
  assert.equal(tg.of('sendDocument').length, 0);
});

test('a wrong amount is never delivered', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  wayl.status = 'Complete'; wayl.total = 1000;
  await press(env, U, 's:paycheck:' + order(env).id);
  assert.equal(order(env).status, 'pending');
  assert.equal(tg.of('sendDocument').length, 0);
});

test('another user cannot check or receive my order', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  wayl.status = 'Complete';
  await press(env, 7777, 's:paycheck:' + order(env).id);
  assert.equal(order(env).status, 'pending');
  assert.equal(tg.of('sendDocument').length, 0);
});

test('the 5-minute cron delivers when the buyer never comes back, and does no channel posting', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  wayl.status = 'Complete';
  const jobs = [];
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(order(env).status, 'approved');
  assert.equal(tg.of('sendDocument').length, 1);
  assert.equal(tg.of('sendPhoto').length, 0);
});

test('Wayl being down keeps the order and the manual payment instructions', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  wayl.down = true;
  await buy(env);
  assert.equal(order(env).status, 'pending');
  assert.ok(tg.texts().some((t) => t.includes('pay-instructions')));
});

test('cancel invalidates the link; money arriving afterwards alerts the owner once and delivers nothing', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  const { id } = order(env), ref = wayl.created[0].referenceId;
  await press(env, U, 's:cancelorder:' + id);
  assert.deepEqual(wayl.invalidated, [ref]);
  wayl.status = 'Complete';
  await hook(env, ref); await hook(env, ref);
  assert.equal(order(env).status, 'cancelled');
  assert.equal(tg.of('sendDocument').length, 0);
  assert.equal(tg.texts().filter((t) => t.includes('دفعة على طلب ملغى')).length, 1);
});

test('a failed delivery after payment gives the owner a retry button', async () => {
  const { tg, wayl } = install();
  const env = await setup();
  await buy(env);
  env.SHOP_FILES.delete(A4);
  wayl.status = 'Complete';
  await press(env, U, 's:paycheck:' + order(env).id);
  assert.equal(order(env).status, 'delivery_failed');
  assert.ok(buttons(tg).some((b) => b.callback_data === 's:approve:' + order(env).id));
  assert.equal(rows(env, 'SELECT * FROM shop_wayl_links').length, 1);
});
