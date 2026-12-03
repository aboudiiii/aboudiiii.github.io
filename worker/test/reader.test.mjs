import test from 'node:test';
import assert from 'node:assert/strict';
import { readerShell, readerAsset, verifyInitData, purgeShopData } from '../src/reader.js';
import { shopEnv, installTelegram, seedOrder, seedUser, putReaderPages, openSession, readerCall, signInitData, rows, one, TOKEN } from './shop-helpers.mjs';

const U = 5001; // buyer
const fresh = () => { installTelegram(); const env = shopEnv(); putReaderPages(env, 'y', 53); putReaderPages(env, 'x', 93); return env; };

test('reader shell: no inline script, strict CSP, no-store, assets served by the worker', async () => {
  const res = readerShell();
  const html = await res.text();
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.match(html, /telegram-web-app\.js/);
  assert.match(html, /نسخة مرخصة/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script>');
  assert.doesNotMatch(html, /style="/, 'no inline style attributes');
  const csp = res.headers.get('content-security-policy');
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.match(csp, /frame-ancestors https:\/\/web\.telegram\.org/);
  const js = await readerAsset('js').text();
  assert.match(js, /api\/shop\/reader\/session/);
  assert.match(js, /api\/shop\/reader\/page/);
  assert.equal(readerAsset('js').headers.get('content-type').startsWith('application/javascript'), true);
  assert.equal(readerAsset('css').headers.get('content-type').startsWith('text/css'), true);
  assert.equal(readerAsset('nope').status, 404);
  new Function(js); // the client script must at least parse
});

test('worker routes serve the reader shell and its assets', async () => {
  const env = fresh();
  for (const p of ['/reader', '/reader/app.js', '/reader/app.css']) assert.equal((await readerCall(env, p)).status, 200, p);
});

test('verifyInitData accepts valid data and rejects tampering / wrong token / expiry / bad hash', async () => {
  const good = signInitData({ id: 42, username: 'ab_c' });
  assert.deepEqual(await verifyInitData(good, TOKEN), { id: '42', username: 'ab_c' });
  assert.equal(await verifyInitData(good, 'other:token'), null, 'wrong bot token');
  assert.equal(await verifyInitData(good.replace('%22id%22%3A42', '%22id%22%3A43'), TOKEN), null, 'tampered user id');
  assert.equal(await verifyInitData(signInitData({ id: 42 }, { authDate: Math.floor(Date.now() / 1000) - 301 }), TOKEN), null, 'expired (>5 min)');
  assert.equal(await verifyInitData(good.replace(/hash=[a-f0-9]+/, 'hash=' + 'a'.repeat(64)), TOKEN), null, 'forged hash');
  assert.equal(await verifyInitData('user=%7B%7D', TOKEN), null, 'no hash');
  assert.equal(await verifyInitData('x'.repeat(9000), TOKEN), null, 'oversize');
  assert.equal(await verifyInitData(good, ''), null, 'no token configured');
});

test('createReaderSession: request validation and Telegram authentication', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  assert.equal((await readerCall(env, '/api/shop/reader/session', { method: 'POST', body: { orderId: 'x', productKey: 'y' } })).status, 400);
  assert.equal((await readerCall(env, '/api/shop/reader/session', { method: 'POST', body: { orderId: 1, productKey: '../etc' , initData: 'a'} })).status, 400);
  assert.equal((await openSession(env, U, 1, 'y', { initData: 'hash=' + 'a'.repeat(64) })).res.status, 401);
  assert.equal((await openSession(env, U, 1, 'y', { initData: signInitData({ id: U }, { token: 'evil:token' }) })).res.status, 401);
  assert.equal(rows(env, 'SELECT * FROM shop_reader_sessions').length, 0);
  const noR2 = shopEnv({ SHOP_FILES: undefined });
  assert.equal((await openSession(noR2, U, 1, 'y')).res.status, 503);
});

test('createReaderSession: ownership and purchase checks', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'approved' });
  await seedOrder(env, { id: 2, user: U, items: ['y'], status: 'pending' });
  await seedOrder(env, { id: 3, user: U, items: ['y'], status: 'rejected' });
  await seedOrder(env, { id: 4, user: U, items: ['y'], status: 'cancelled' });
  await seedOrder(env, { id: 5, user: U, items: ['i'], status: 'approved' }); // download product, not reader
  await seedOrder(env, { id: 6, user: U, items: ['x'], status: 'approved' }); // approved but not containing 'y'
  assert.equal((await openSession(env, 7777, 1, 'y')).res.status, 403, "another user's approved order");
  for (const id of [2, 3, 4]) assert.equal((await openSession(env, U, id, 'y')).res.status, 403, 'order status ' + id);
  assert.equal((await openSession(env, U, 6, 'y')).res.status, 403, 'product not in order');
  assert.equal((await openSession(env, U, 999, 'y')).res.status, 403, 'unknown order');
  assert.equal((await openSession(env, U, 5, 'i')).res.status, 409, 'non-reader product');
  assert.equal(rows(env, 'SELECT * FROM shop_reader_sessions').length, 0, 'no session created by any denied call');
  env.DB.db.prepare("UPDATE shop_products SET active=0 WHERE product_key='y'").run();
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 409, 'inactive product');
});

test('createReaderSession: success stores only a token hash, logs the event and returns a signed-data label', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { res, json } = await openSession(env, U, 1, 'y');
  assert.equal(res.status, 200);
  assert.equal(json.pageCount, 53);
  assert.equal(json.label, '@user' + U);
  assert.match(json.token, /^[a-f0-9-]{72}$/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const s = rows(env, 'SELECT * FROM shop_reader_sessions');
  assert.equal(s.length, 1);
  assert.notEqual(s[0].session_hash, json.token, 'raw token must not be stored');
  assert.match(s[0].session_hash, /^[a-f0-9]{64}$/);
  const ttl = s[0].expires_at - s[0].created_at;
  assert.equal(ttl, 15 * 60 * 1000);
  assert.deepEqual(rows(env, 'SELECT event,telegram_id FROM shop_reader_access_logs').map((r) => [r.event, r.telegram_id]), [['session_created', String(U)]]);
});

test('permanent reader entitlement survives browser-session expiry and can be renewed for the same approved purchase', async () => {
  const env=fresh();
  await seedOrder(env,{id:1,user:U,items:['y'],status:'approved'});
  const first=await openSession(env,U,1,'y');
  assert.equal(first.res.status,200);
  env.DB.db.prepare('UPDATE shop_reader_sessions SET expires_at=?').run(Date.now()-1);
  assert.equal((await readerCall(env,'/api/shop/reader/page/1',{token:first.json.token})).status,404,'the old browser token expires');
  const renewed=await openSession(env,U,1,'y');
  assert.equal(renewed.res.status,200,'the approved purchase remains entitled permanently');
  assert.notEqual(renewed.json.token,first.json.token);
});

test('reader link works during delivery: review/delivery_failed order allowed only after the reader link was sent', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'review' });
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 403, 'review without a delivered link');
  env.DB.db.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(1,'y:reader-link',1,'sent',1)").run();
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 200, 'link already delivered');
  env.DB.db.prepare("UPDATE shop_orders SET status='delivery_failed' WHERE id=1").run();
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 200);
  env.DB.db.prepare("UPDATE shop_orders SET status='rejected' WHERE id=1").run();
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 403, 'rejected stays denied');
  await seedOrder(env, { id: 2, user: U, items: ['y', 'x'], status: 'review' });
  env.DB.db.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(2,'y:reader-link',1,'sent',1)").run();
  assert.equal((await openSession(env, U, 2, 'x')).res.status, 403, 'link was sent for y, not x');
});

test('readerPage: serves the right page, rejects bad/unknown/expired tokens and out-of-range pages', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env, U, 1, 'y');
  const ok = await readerCall(env, '/api/shop/reader/page/3', { token: json.token });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/webp');
  assert.match(ok.headers.get('cache-control'), /no-store/);
  assert.equal(await ok.text(), 'y-page-3');
  assert.equal((await readerCall(env, '/api/shop/reader/page/3')).status, 403, 'no token');
  assert.equal((await readerCall(env, '/api/shop/reader/page/3', { token: 'abc' })).status, 403, 'malformed token');
  assert.equal((await readerCall(env, '/api/shop/reader/page/3', { token: 'a'.repeat(72) })).status, 404, 'unknown token');
  assert.equal((await readerCall(env, '/api/shop/reader/page/54', { token: json.token })).status, 404, 'beyond page count');
  assert.equal((await readerCall(env, '/api/shop/reader/page/0', { token: json.token })).status, 403, 'page 0');
  env.DB.db.prepare('UPDATE shop_reader_sessions SET expires_at=?').run(Date.now() - 1);
  assert.equal((await readerCall(env, '/api/shop/reader/page/3', { token: json.token })).status, 404, 'expired session');
  const views = rows(env, "SELECT page_number FROM shop_reader_access_logs WHERE event='page_view'");
  assert.deepEqual(views.map((v) => v.page_number), [3], 'only the successful view is logged');
});

test('readerPage: a session cannot read another product, and is revoked when the order stops being valid', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env, U, 1, 'y');
  assert.equal(await (await readerCall(env, '/api/shop/reader/page/1', { token: json.token })).text(), 'y-page-1', 'never x-page-1');
  env.DB.db.prepare("UPDATE shop_orders SET status='cancelled' WHERE id=1").run();
  assert.equal((await readerCall(env, '/api/shop/reader/page/1', { token: json.token })).status, 404, 'order cancelled mid-session');
  env.DB.db.prepare("UPDATE shop_orders SET status='approved' WHERE id=1").run();
  env.DB.db.prepare("UPDATE shop_products SET active=0 WHERE product_key='y'").run();
  assert.equal((await readerCall(env, '/api/shop/reader/page/1', { token: json.token })).status, 404, 'product deactivated');
  env.DB.db.prepare("UPDATE shop_products SET active=1 WHERE product_key='y'").run();
  await seedUser(env, 1);
  env.DB.db.prepare("UPDATE shop_orders SET telegram_id='1' WHERE id=1").run();
  assert.equal((await readerCall(env, '/api/shop/reader/page/1', { token: json.token })).status, 404, 'order no longer belongs to the session owner');
});

test('readerPage: missing R2 object returns 404 without logging a view', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env, U, 1, 'y');
  env.SHOP_FILES.delete('reader-pages/y/2.webp');
  assert.equal((await readerCall(env, '/api/shop/reader/page/2', { token: json.token })).status, 404);
  assert.equal(rows(env, "SELECT * FROM shop_reader_access_logs WHERE event='page_view'").length, 0);
});

test('rate limiting: session creation, page burst and total view budget', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  let last;
  for (let i = 0; i < 10; i++) last = await openSession(env, U, 1, 'y');
  assert.equal(last.res.status, 200);
  assert.equal((await openSession(env, U, 1, 'y')).res.status, 429, '11th session in 10 minutes');
  assert.equal((await openSession(env, U, 1, 'y')).json.error, 'rate_limited');

  const env2 = fresh();
  await seedOrder(env2, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env2, U, 1, 'y');
  const codes = [];
  for (let i = 0; i < 62; i++) codes.push((await readerCall(env2, '/api/shop/reader/page/' + ((i % 53) + 1), { token: json.token })).status);
  assert.equal(codes.filter((c) => c === 200).length, 60, 'burst limit is 60/min');
  assert.equal(codes.filter((c) => c === 429).length, 2);

  const env3 = fresh();
  env3.DB.db.prepare("UPDATE shop_products SET reader_page_count=2 WHERE product_key='y'").run(); // budget = 2*3 = 6 views
  await seedOrder(env3, { id: 1, user: U, items: ['y'] });
  const s3 = (await openSession(env3, U, 1, 'y')).json;
  const c3 = [];
  for (let i = 0; i < 8; i++) c3.push((await readerCall(env3, '/api/shop/reader/page/1', { token: s3.token })).status);
  assert.deepEqual(c3, [200, 200, 200, 200, 200, 200, 429, 429], 'total budget stops scraping');
});

test('purgeShopData removes only stale sessions, old logs and old webhook markers', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const now = Date.now(), day = 86400000;
  const ins = env.DB.db.prepare('INSERT INTO shop_reader_sessions(session_hash,telegram_id,order_id,product_key,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)');
  ins.run('old', String(U), 1, 'y', now - 2 * day, now - 3 * day, now - 3 * day);
  ins.run('recent_expired', String(U), 1, 'y', now - 1000, now - 2000, now - 2000);
  ins.run('live', String(U), 1, 'y', now + 1000, now, now);
  const log = env.DB.db.prepare("INSERT INTO shop_reader_access_logs(telegram_id,order_id,product_key,event,created_at) VALUES('1',1,'y','page_view',?)");
  log.run(now - 91 * day); log.run(now - 5 * day);
  const up = env.DB.db.prepare('INSERT INTO shop_webhook_updates(update_id,processed_at) VALUES(?,?)');
  up.run(1, now - 8 * day); up.run(2, now - day);
  await purgeShopData(env, now);
  assert.deepEqual(rows(env, 'SELECT session_hash FROM shop_reader_sessions ORDER BY 1').map((r) => r.session_hash), ['live', 'recent_expired']);
  assert.equal(rows(env, 'SELECT * FROM shop_reader_access_logs').length, 1);
  assert.deepEqual(rows(env, 'SELECT update_id FROM shop_webhook_updates').map((r) => r.update_id), [2]);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM shop_orders').n, 1, 'orders are never touched');
});

test('a zero-byte page object is treated as not ready: 404, nothing logged', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env, U, 1, 'y');
  env.SHOP_FILES.put('reader-pages/y/57.webp', new Uint8Array(0));
  env.SHOP_FILES.put('reader-pages/y/3.webp', 'ok-page');
  assert.equal((await readerCall(env, '/api/shop/reader/page/57', { token: json.token })).status, 404);
  assert.equal((await readerCall(env, '/api/shop/reader/page/3', { token: json.token })).status, 200);
  assert.deepEqual(rows(env, "SELECT page_number FROM shop_reader_access_logs WHERE event='page_view'").map((r) => r.page_number), [3]);
});

test('server/client contract: an empty or missing page answers 404 "page not ready", an invalid session answers 404 "not found"', async () => {
  const env = fresh();
  await seedOrder(env, { id: 1, user: U, items: ['y'] });
  const { json } = await openSession(env, U, 1, 'y');
  env.SHOP_FILES.put('reader-pages/y/5.webp', new Uint8Array(0));
  env.SHOP_FILES.delete('reader-pages/y/6.webp');
  for (const n of [5, 6]) {
    const r = await readerCall(env, '/api/shop/reader/page/' + n, { token: json.token });
    assert.equal(r.status, 404);
    assert.equal(await r.text(), 'page not ready');
  }
  const bad = await readerCall(env, '/api/shop/reader/page/1', { token: 'a'.repeat(72) });
  assert.equal(bad.status, 404);
  assert.equal(await bad.text(), 'not found');
  assert.equal(rows(env, "SELECT * FROM shop_reader_access_logs WHERE event='page_view'").length, 0, 'neither case is logged as a view');
});
