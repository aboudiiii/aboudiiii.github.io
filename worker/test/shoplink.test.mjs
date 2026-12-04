// Shop <-> website integration: approved ShopBot orders appear in the customer account page (/api/me), /api/stats,
// the admin dashboard and the owner reports, without duplicating orders or touching legacy rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index.js';
import { mirrorShopOrder, syncShopOrders, shopOrderCode } from '../src/shoplink.js';
import { sendScheduledReports } from '../src/reports.js';
import { sha, randomHex } from '../src/util.js';
import { shopEnv, installTelegram, sendText, sendPhoto, press, seedOrder, seedUser, putReaderPages, rows, one, OWNER } from './shop-helpers.mjs';

const U = 5001, V = 5002;
const A4 = 'products/Islamic_Patterns_Coloring_Book_Digital_A4.pdf';
async function pdf() { const d = await PDFDocument.create(); d.addPage([595, 842]); return new Uint8Array(await d.save()); }
async function env_(over = {}) { const e = shopEnv({ TG_OWNER_ID: OWNER, TG_TOKEN: 'T', ...over }); e.SHOP_FILES.put(A4, await pdf()); e.SHOP_FILES.put('products/Islamic_Patterns_Coloring_Book_Digital_Letter.pdf', await pdf());
  for (const f of ['Kids_Nature_Coloring_Book_Digital_A4.pdf', 'Kids_Nature_Coloring_Book_Digital_Letter.pdf']) e.SHOP_FILES.put('products/' + f, await pdf()); putReaderPages(e, 'y', 53); return e; }
const plain = (v) => JSON.parse(JSON.stringify(v)); // node:sqlite rows have a null prototype
const approve = (env, id) => press(env, Number(OWNER), 's:approve:' + id);
const web = (env, id) => one(env, 'SELECT * FROM orders WHERE code=?', shopOrderCode(id));
const items = (env, id) => rows(env, 'SELECT product FROM order_items WHERE code=? ORDER BY product', shopOrderCode(id)).map((r) => r.product);
async function loginAs(env, email) {
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)').bind(await sha(token, 64), email, Date.now() + 3600000).run();
  return token;
}
const api = (env, path, token) => worker.fetch(new Request('https://w.test' + path, { headers: { Authorization: 'Bearer ' + token, Origin: 'https://aboudiiii.github.io' } }), env);

test('approval mirrors the order into orders/order_items with the amount the customer actually paid', async () => {
  installTelegram();
  const env = await env_();
  await press(env, U, 's:setcountry:SA');                 // x1.4
  await sendText(env, Number(OWNER), '/coupon SAVE10 10 100');
  await press(env, U, 's:coupon'); await sendText(env, U, 'SAVE10');
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout'); await press(env, U, 's:size:A4');
  await sendPhoto(env, U);
  assert.equal(web(env, 1), undefined, 'not on the website before approval');
  await approve(env, 1);
  const o = web(env, 1), shop = one(env, 'SELECT * FROM shop_orders WHERE id=1');
  assert.deepEqual([o.code, o.telegram_id, o.email], ['shop-1', String(U), null]);
  assert.equal(o.total_usd, 7.55, '599 - 10% = 539, x1.4 = 755 cents');
  assert.equal(o.total_usd, shop.total_usd_cents / 100);
  assert.equal(o.paid_at, shop.approved_at);
  assert.equal(o.created_at, shop.created_at);
  assert.deepEqual(items(env, 1), ['i']);
});

test('only APPROVED orders reach the website; pending, review, rejected, cancelled and delivery_failed never do', async () => {
  const env = await env_();
  let id = 0;
  for (const status of ['pending', 'review', 'rejected', 'cancelled', 'delivery_failed']) {
    await seedOrder(env, { id: ++id, user: U, items: ['i'], status });
    env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(?,?,?)').run(id, 'i', 700);
    assert.equal(await mirrorShopOrder(env, id), false, status);
  }
  assert.equal(await syncShopOrders(env), 0);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM orders').n, 0);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM order_items').n, 0);
});

test('mirroring is idempotent: repeated approval clicks, mirror calls and syncs never duplicate rows', async () => {
  installTelegram();
  const env = await env_();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:toggle:k'); await press(env, U, 's:checkout'); await press(env, U, 's:size:both');
  await sendPhoto(env, U);
  await approve(env, 1); await approve(env, 1);
  assert.equal(await mirrorShopOrder(env, 1), false, 'already mirrored');
  assert.equal(await syncShopOrders(env), 0);
  assert.equal(one(env, "SELECT COUNT(*) n FROM orders WHERE code='shop-1'").n, 1);
  assert.deepEqual(items(env, 1), ['i', 'k'], 'one row per product');
  assert.equal(one(env, 'SELECT COUNT(*) n FROM order_items').n, 2);
});

test('legacy rows are never modified or overwritten, even on a code collision; legacy and shop orders add up', async () => {
  const env = await env_();
  const t = Date.now();
  env.DB.db.prepare('INSERT INTO orders(code,email,telegram_id,total_usd,paid_at,created_at) VALUES(?,?,?,?,?,?)').run('LEG-1', 'old@example.com', '77', 4, t - 5000, t - 5000);
  env.DB.db.prepare('INSERT INTO order_items(code,product) VALUES(?,?)').run('LEG-1', 'k');
  env.DB.db.prepare('INSERT INTO orders(code,email,telegram_id,total_usd,paid_at,created_at) VALUES(?,?,?,?,?,?)').run('shop-1', 'x@example.com', '1', 99, t - 9000, t - 9000);
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'approved', total: 700 });
  env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(1,?,700)').run('i');
  await seedOrder(env, { id: 2, user: U, items: ['y'], status: 'approved', total: 333 });
  env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(2,?,333)').run('y');
  assert.equal(await mirrorShopOrder(env, 1), false, 'colliding legacy code is left alone');
  assert.deepEqual(plain(rows(env, "SELECT email,total_usd FROM orders WHERE code='shop-1'")), [{ email: 'x@example.com', total_usd: 99 }]);
  assert.equal(await mirrorShopOrder(env, 2), true);
  assert.deepEqual(plain(rows(env, "SELECT code,email,total_usd FROM orders WHERE code='LEG-1'")), [{ code: 'LEG-1', email: 'old@example.com', total_usd: 4 }]);
  assert.deepEqual(rows(env, "SELECT product FROM order_items WHERE code='LEG-1'").map((r) => r.product), ['k']);
  const stats = await (await worker.fetch(new Request('https://w.test/api/stats'), env)).json();
  assert.equal(stats.total, 3);
  assert.equal(stats.orders.y, 1);
});

test('the customer account page, /api/stats, the admin dashboard and the owner report all show the shop order', async () => {
  installTelegram();
  const env = await env_();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout'); await press(env, U, 's:size:A4');
  await sendPhoto(env, U); await approve(env, 1);

  // customer account (Telegram login session = tg:<id>)
  const mine = await (await api(env, '/api/me', await loginAs(env, 'tg:' + U))).json();
  assert.equal(mine.ok, true);
  assert.deepEqual(mine.orders.map((o) => [o.code, o.total, o.items]), [['shop-1', 5.99, ['i']]]);
  const other = await (await api(env, '/api/me', await loginAs(env, 'tg:' + V))).json();
  assert.deepEqual(other.orders, [], 'another customer does not see it');
  const emailUser = await (await api(env, '/api/me', await loginAs(env, 'someone@example.com'))).json();
  assert.deepEqual(emailUser.orders, [], 'shop orders carry no email, so email accounts do not see them');

  // public stats ("most ordered")
  const stats = await (await worker.fetch(new Request('https://w.test/api/stats'), env)).json();
  assert.deepEqual([stats.total, stats.orders.i], [1, 1]);

  // admin dashboard (owner session)
  const admin = await (await api(env, '/api/admin/summary', await loginAs(env, 'tg:' + OWNER))).json();
  assert.equal(admin.ok, true);
  assert.equal(admin.orders, 1);
  assert.equal(admin.recorded_revenue_usd, 5.99);
  assert.deepEqual(admin.top_products.map((p) => [p.product, p.n]), [['i', 1]]);
  assert.equal(admin.recent_orders[0].code, 'shop-1');
  assert.equal(admin.customers, 1);

  // owner report
  const tg = installTelegram();
  await sendScheduledReports(env, Date.now() + 3600000);
  const report = tg.texts().find((t) => /التقرير اليومي/.test(t));
  assert.match(report, /الطلبات: 1/);
  assert.match(report, /\$5\.99/);
  assert.match(report, /i \(1\)/);
});

test('reader (book) orders are mirrored too', async () => {
  installTelegram();
  const env = await env_();
  await press(env, U, 's:toggle:y'); await press(env, U, 's:checkout'); await press(env, U, 's:size:A4');
  await sendPhoto(env, U); await approve(env, 1);
  assert.equal(web(env, 1).total_usd, 3.99);
  assert.deepEqual(items(env, 1), ['y']);
});

test('a failing mirror never fails or undoes the delivery, and the daily sync repairs it', async () => {
  const tg = installTelegram();
  const env = await env_();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout'); await press(env, U, 's:size:A4');
  await sendPhoto(env, U);
  const realBatch = env.DB.batch; env.DB.batch = async () => { throw new Error('d1 down'); };
  const logged = []; const orig = console.error; console.error = (...a) => logged.push(a.join(' '));
  try { await approve(env, 1); } finally { console.error = orig; env.DB.batch = realBatch; }
  assert.equal(one(env, 'SELECT status s FROM shop_orders WHERE id=1').s, 'approved');
  assert.equal(tg.of('sendDocument').length, 1, 'file was delivered');
  assert.ok(logged.some((l) => /shop_mirror_failed/.test(l)));
  assert.equal(web(env, 1), undefined, 'not mirrored yet');
  assert.equal(await syncShopOrders(env), 1, 'sync repairs it');
  assert.equal(web(env, 1).total_usd, 5.99);
  assert.equal(await syncShopOrders(env), 0);
});

test('syncShopOrders respects its batch limit and handles orders in id order', async () => {
  const env = await env_();
  for (let id = 1; id <= 5; id++) {
    await seedOrder(env, { id, user: U, items: ['i'], status: 'approved', total: 100 * id });
    env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(?,?,?)').run(id, 'i', 100 * id);
  }
  assert.equal(await syncShopOrders(env, 2), 2);
  assert.deepEqual(rows(env, 'SELECT code FROM orders ORDER BY code').map((r) => r.code), ['shop-1', 'shop-2']);
  assert.equal(await syncShopOrders(env, 10), 3);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM orders').n, 5);
  await assert.rejects(mirrorShopOrder(env, 0), /invalid_order_id/);
  await assert.rejects(mirrorShopOrder(env, 'x'), /invalid_order_id/);
  await seedUser(env, V);
});

test('a legacy order with the same code keeps its own items: shop items are never attached to it', async () => {
  const env = await env_();
  const t = Date.now();
  env.DB.db.prepare('INSERT INTO orders(code,email,telegram_id,total_usd,paid_at,created_at) VALUES(?,?,?,?,?,?)').run('shop-1', 'legacy@example.com', '77', 5, t, t);
  env.DB.db.prepare('INSERT INTO order_items(code,product) VALUES(?,?)').run('shop-1', 'k');
  await seedOrder(env, { id: 1, user: U, items: ['i', 'y'], status: 'approved', total: 1033 });
  env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(1,?,700),(1,?,333)').run('i', 'y');
  assert.equal(await mirrorShopOrder(env, 1), false);
  assert.deepEqual(items(env, 1), ['k'], 'legacy items unchanged, nothing added');
  assert.deepEqual(plain(rows(env, "SELECT email,telegram_id,total_usd FROM orders WHERE code='shop-1'")), [{ email: 'legacy@example.com', telegram_id: '77', total_usd: 5 }]);
  assert.equal(await syncShopOrders(env), 0, 'the colliding order is not retried forever');
});

test('one failing order never blocks the others in the daily sync; it is logged and retried next run', async () => {
  const env = await env_();
  for (let id = 1; id <= 3; id++) {
    await seedOrder(env, { id, user: U, items: ['i'], status: 'approved', total: 700 });
    env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(?,?,700)').run(id, 'i');
  }
  env.DB.db.exec("CREATE TRIGGER poison BEFORE INSERT ON orders WHEN NEW.code = 'shop-2' BEGIN SELECT RAISE(ABORT, 'poisoned'); END;");
  const logged = []; const orig = console.error; console.error = (...a) => logged.push(a.join(' '));
  let first;
  try { first = await syncShopOrders(env); } finally { console.error = orig; }
  assert.equal(first, 2, 'orders 1 and 3 were mirrored');
  assert.deepEqual(rows(env, 'SELECT code FROM orders ORDER BY code').map((r) => r.code), ['shop-1', 'shop-3']);
  assert.ok(logged.some((l) => /shop_sync_order_failed 2 .*poisoned/.test(l)), logged.join('|'));
  assert.equal(await mirrorShopOrder(env, 1), false, 'already mirrored orders stay untouched');
  env.DB.db.exec('DROP TRIGGER poison');
  assert.equal(await syncShopOrders(env), 1, 'the next run retries only the missing order');
  assert.deepEqual(rows(env, 'SELECT code FROM orders ORDER BY code').map((r) => r.code), ['shop-1', 'shop-2', 'shop-3']);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM order_items').n, 3, 'one item row per order, no duplicates');
  assert.equal(await syncShopOrders(env), 0);
});

test('a mirror that fails midway leaves no half-written website order (batch is atomic)', async () => {
  const env = await env_();
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'approved', total: 700 });
  env.DB.db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(1,?,700)').run('i');
  env.DB.db.exec("CREATE TRIGGER poison_items BEFORE INSERT ON order_items BEGIN SELECT RAISE(ABORT, 'items down'); END;");
  await assert.rejects(mirrorShopOrder(env, 1), /items down/);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM orders').n, 0, 'orders row rolled back with the failed items insert');
  env.DB.db.exec('DROP TRIGGER poison_items');
  assert.equal(await mirrorShopOrder(env, 1), true, 'retry succeeds');
  assert.deepEqual(items(env, 1), ['i']);
});
