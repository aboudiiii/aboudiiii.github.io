// scheduled() must keep working in two worlds:
//  1) production TODAY: the database only has migrations 0001-0003 (no shop_* tables) while the new code is live;
//  2) after the shop migrations (0004-0012) are applied: daily housekeeping runs, only at the 05:00 UTC cron.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { setup, get } from './helpers.mjs';
import { shopEnv, installTelegram, seedOrder, seedUser, rows, one } from './shop-helpers.mjs';

const CRONS = [['0 5 * * *', 5], ['0 11 * * *', 11], ['0 17 * * *', 17]];
const at = (h) => Date.UTC(2026, 10, 28, h, 0);
const DAY = 86400000;

async function runCron(env, cron, hour) {
  let pending;
  await worker.scheduled({ cron, scheduledTime: at(hour) }, env, { waitUntil: (p) => { pending = p; } });
  await pending; // rejects if the cron job threw an unhandled error
}
function captureErrors() {
  const original = console.error, logs = [];
  console.error = (...a) => { logs.push(a.join(' ')); };
  return { logs, restore: () => { console.error = original; }, take: () => logs.splice(0) };
}

test('cron on the CURRENT production schema (0001-0003 only): never throws, legacy site data and endpoints are unaffected', async () => {
  const { env, tgCalls } = setup(); // helpers.fakeD1 applies migrations 0001-0003 only
  const db = env.DB.db;
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'shop\\_%' ESCAPE '\\'").get().n, 0, 'precondition: no shop_* tables');

  const now = Date.now();
  db.prepare('INSERT INTO orders(code,email,telegram_id,total_usd,paid_at,created_at) VALUES(?,?,?,?,?,?)').run('legacy-1', 'a@example.com', '555', 7, now - 1000, now - 1000);
  db.prepare('INSERT INTO order_items(code,product) VALUES(?,?)').run('legacy-1', 'i');
  const ev = db.prepare("INSERT INTO analytics_events(id,session_id,event,page,created_at) VALUES(?,?,'page_view','/',?)");
  ev.run('old', 's', now - 91 * DAY); ev.run('recent', 's', now - 1000);

  const cap = captureErrors();
  try {
    for (const [cron, hour] of CRONS) {
      await runCron(env, cron, hour); // an unhandled error here fails the test
      const shopLogs = cap.take().filter((l) => /^shop_(purge|expire|sync)_failed/.test(l));
      if (hour === 5) {
        assert.equal(shopLogs.length, 3, 'only the 05:00 cron attempts shop housekeeping, and its failure is logged, not thrown');
        assert.ok(shopLogs.some((l) => /shop_purge_failed/.test(l)) && shopLogs.some((l) => /shop_expire_failed/.test(l)) && shopLogs.some((l) => /shop_sync_failed/.test(l)));
      } else {
        assert.equal(shopLogs.length, 0, `cron ${cron} must not touch shop tables`);
      }
    }
  } finally { cap.restore(); }

  // Legacy behaviour is intact after the three runs.
  assert.deepEqual(rows(env, 'SELECT id FROM analytics_events ORDER BY id').map((r) => r.id), ['recent'], '90-day analytics retention still works');
  assert.equal(one(env, 'SELECT COUNT(*) n FROM orders').n, 1, 'legacy orders untouched');
  assert.equal(one(env, 'SELECT COUNT(*) n FROM order_items').n, 1);
  const dailyReports = tgCalls('sendMessage').filter((c) => c.body && String(c.body.chat_id) === env.TG_OWNER_ID);
  assert.ok(dailyReports.length >= 1, 'the 05:00 owner report is still sent');

  const stats = await get(env, '/api/stats');
  assert.equal(stats.status, 200);
  const sb = await stats.json();
  assert.equal(sb.total, 1);
  assert.equal(sb.orders.i, 1);
  assert.equal((await get(env, '/api/feed')).status, 200);
  // New shop routes fail safely (JSON error / 404) instead of breaking anything else while tables are missing.
  const reader = await get(env, '/reader');
  assert.equal(reader.status, 200, 'static reader shell does not need the database');
  const page = await get(env, '/api/shop/reader/page/1');
  assert.equal(page.status, 403, 'no token -> forbidden, before any database access');
});

test('cron after the shop migrations: housekeeping runs only at 05:00 UTC and removes only stale shop data', async () => {
  installTelegram();
  const env = shopEnv({ TG_TOKEN: 'T', TG_OWNER_ID: '111' });
  const db = env.DB.db, now = Date.now(), H = 3600000;
  await seedOrder(env, { id: 1, user: 7001, items: ['i'], status: 'pending' });
  await seedOrder(env, { id: 2, user: 7002, items: ['i'], status: 'pending' });
  db.prepare('UPDATE shop_orders SET created_at=? WHERE id=1').run(now - 49 * H); // stale
  db.prepare('UPDATE shop_orders SET created_at=? WHERE id=2').run(now - 2 * H);  // fresh
  db.prepare('INSERT INTO shop_reader_sessions(session_hash,telegram_id,order_id,product_key,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)').run('old', '7001', 1, 'y', now - 2 * DAY, now - 3 * DAY, now - 3 * DAY);
  db.prepare('INSERT INTO shop_webhook_updates(update_id,processed_at) VALUES(?,?)').run(1, now - 8 * DAY);

  await seedOrder(env, { id: 3, user: 7003, items: ['i'], status: 'approved', total: 700 });
  db.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) VALUES(3,?,700)').run('i');
  await runCron(env, '0 11 * * *', 11);
  await runCron(env, '0 17 * * *', 17);
  assert.equal(rows(env, "SELECT * FROM orders WHERE code='shop-3'").length, 0, 'not mirrored by the 11:00 / 17:00 crons');
  assert.equal(one(env, 'SELECT status s FROM shop_orders WHERE id=1').s, 'pending', 'not touched by the 11:00 / 17:00 crons');
  assert.equal(rows(env, 'SELECT * FROM shop_reader_sessions').length, 1);
  assert.equal(rows(env, 'SELECT * FROM shop_webhook_updates').length, 1);

  await runCron(env, '0 5 * * *', 5);
  assert.deepEqual(rows(env, 'SELECT id,status FROM shop_orders ORDER BY id').map((r) => [r.id, r.status]), [[1, 'cancelled'], [2, 'pending'], [3, 'approved']]);
  assert.equal(rows(env, 'SELECT * FROM shop_reader_sessions').length, 0);
  assert.equal(rows(env, 'SELECT * FROM shop_webhook_updates').length, 0);
  assert.equal(rows(env, "SELECT * FROM orders WHERE code='shop-3'").length, 1, 'the 05:00 cron mirrors approved shop orders to the website');
  assert.equal(rows(env, "SELECT * FROM order_items WHERE code='shop-3'").length, 1);
  await seedUser(env, 7004); // sanity: the database is still fully usable afterwards
});

test('regression: a failing owner report (Telegram down) must not stop channel posting or the shop housekeeping', async () => {
  const env = shopEnv({ TG_TOKEN: '1:report_token', TG_OWNER_ID: '123' });
  const H = 3600000;
  await seedOrder(env, { id: 1, user: 7101, items: ['i'], status: 'pending' });
  env.DB.db.prepare('UPDATE shop_orders SET created_at=? WHERE id=1').run(Date.now() - 49 * H);
  const realFetch = globalThis.fetch, cap = captureErrors();
  globalThis.fetch = async () => new Response('down', { status: 500 });
  try {
    await runCron(env, '0 5 * * *', 5); // must not throw
    assert.equal(one(env, 'SELECT status s FROM shop_orders WHERE id=1').s, 'cancelled', 'stale order still expired although the report failed');
    assert.ok(cap.logs.some((l) => /^cron_reports_failed/.test(l)), 'the report failure is logged');
  } finally { globalThis.fetch = realFetch; cap.restore(); }
});

test('cron isolation: each job fails independently, the others still run, and logs never contain tokens or ids', async () => {
  const env = shopEnv({ TG_TOKEN: '1:SECRET_report_token', TG_OWNER_ID: '123456789', TG_CHANNEL: '@chan' });
  const H = 3600000;
  await seedOrder(env, { id: 1, user: 7201, items: ['i'], status: 'pending' });
  env.DB.db.prepare('UPDATE shop_orders SET created_at=? WHERE id=1').run(Date.now() - 49 * H);
  env.DB.db.exec('DROP TABLE analytics_events'); // the analytics purge fails too
  const realFetch = globalThis.fetch, cap = captureErrors();
  globalThis.fetch = async (u) => { throw new Error('network down for https://api.telegram.org/bot1:SECRET_report_token/sendMessage'); };
  try {
    await runCron(env, '0 5 * * *', 5); // nothing may throw
    assert.equal(one(env, 'SELECT status s FROM shop_orders WHERE id=1').s, 'cancelled', 'shop housekeeping ran after the other jobs failed');
    assert.ok(cap.logs.some((l) => /^cron_analytics_purge_failed/.test(l)), 'analytics failure isolated and logged');
    assert.ok(cap.logs.some((l) => /^cron_reports_failed/.test(l)));
    for (const l of cap.logs) { assert.ok(l.length < 400, 'log lines are bounded'); assert.ok(!l.includes('SECRET_report_token') && !l.includes('123456789'), 'no token/id in logs: ' + l); }
  } finally { globalThis.fetch = realFetch; cap.restore(); }
});
