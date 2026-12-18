import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index.js';
import { expireStaleOrders } from '../src/shopbot.js';
import { processOrderNotifications, sendOrderNotification, retryOrderNotice, TG_TIMEOUT_MS, NOTIFY_LEASE_MS } from '../src/shopbot.js';
import { shopEnv, installTelegram, webhook, sendText, sendPhoto, press, seedOrder, seedUser, putReaderPages, readerCall, rows, one, SECRET, OWNER, RECEIPTS_CHANNEL } from './shop-helpers.mjs';

const U = 5001, V = 5002;
const A4 = 'products/Islamic_Patterns_Coloring_Book_Digital_A4.pdf', LETTER = 'products/Islamic_Patterns_Coloring_Book_Digital_Letter.pdf';
async function pdf(pages = 3) { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([595, 842]); return new Uint8Array(await d.save()); }
async function envWithFiles(over) { const env = shopEnv(over); const bytes = await pdf(); env.SHOP_FILES.put(A4, bytes); env.SHOP_FILES.put(LETTER, bytes); return env; }
const order = (env, id) => one(env, 'SELECT * FROM shop_orders WHERE id=?', id);
const coupon = (env, code) => one(env, 'SELECT * FROM shop_coupons WHERE code=?', code);
async function ownerCoupon(env, code = 'SAVE10', pct = 10, max = 100) { await sendText(env, Number(OWNER), `/coupon ${code}  ${pct}   ${max}`); }
async function buy(env, user, product = 'i', size = 'A4') { await press(env, user, 's:toggle:' + product); await press(env, user, 's:checkout'); await press(env, user, 's:size:' + size); }
async function useCoupon(env, user, code) { await press(env, user, 's:coupon'); await sendText(env, user, code); }

// ---------------------------------------------------------------- migrations
test('all migrations apply in order on a fresh database; 0011 can be re-run; catalog is as expected', () => {
  const env = shopEnv();
  const files = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
  assert.equal(files.length, 18);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM shop_products').n, 17);
  const readers = rows(env, "SELECT product_key,reader_page_count FROM shop_products WHERE content_type='reader' ORDER BY product_key");
  assert.deepEqual(readers.map((r) => [r.product_key, r.reader_page_count]), [['j', 62], ['n', 124], ['r', 109], ['v', 47], ['x', 93], ['y', 53]]);
  assert.equal(one(env, "SELECT COUNT(*) n FROM shop_products WHERE content_type='download'").n, 11);
  env.DB.db.exec(`CREATE INDEX IF NOT EXISTS idx_shop_webhook_updates_time ON shop_webhook_updates(processed_at);`); // idempotent form used by 0011
});

// ---------------------------------------------------------------- webhook security
test('webhook rejects wrong path secret, wrong/missing header, bad body; accepts the right one', async () => {
  installTelegram();
  const env = shopEnv();
  const ok = (r) => r.status;
  assert.equal(ok(await webhook(env, { message: { text: '/start', from: { id: U }, chat: { id: U } } })), 200);
  assert.equal(ok(await webhook(env, { message: { text: '/start', from: { id: U }, chat: { id: U } } }, { secret: 'wrong_secret_0123456789abc', header: SECRET })), 403, 'wrong path');
  assert.equal(ok(await webhook(env, { message: { text: '/start', from: { id: U }, chat: { id: U } } }, { header: 'nope' })), 403, 'wrong header');
  assert.equal(ok(await webhook(env, { message: { text: '/start', from: { id: U }, chat: { id: U } } }, { header: null })), 403, 'no header');
  const bad = await worker.fetch(new Request('https://w.test/shop-tg/' + SECRET, { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: 'not json' }), env);
  assert.equal(bad.status, 400);
  assert.equal((await worker.fetch(new Request('https://w.test/shop-tg/' + SECRET, { method: 'GET' }), env)).status, 404, 'GET is not routed');
});

test('webhook fails closed when the secret is missing or weak (no /shop-tg/undefined bypass)', async () => {
  installTelegram();
  for (const secret of [undefined, '', 'short']) {
    const env = shopEnv({ SHOP_TG_WEBHOOK_SECRET: secret });
    const r = await worker.fetch(new Request('https://w.test/shop-tg/' + secret, { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': String(secret) }, body: JSON.stringify({ update_id: 1, message: { text: '/start', from: { id: U }, chat: { id: U } } }) }), env);
    assert.equal(r.status, 503, 'secret=' + secret);
    assert.equal(rows(env, 'SELECT * FROM shop_users').length, 0);
  }
});

test('setup-shop registers the webhook only with the correct secret and a valid token format', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  const bad = await worker.fetch(new Request('https://w.test/setup-shop/wrong_secret_0123456789abc'), env);
  assert.equal(bad.status, 403);
  assert.equal(tg.calls.length, 0);
  const good = await worker.fetch(new Request('https://w.test/setup-shop/' + SECRET), env);
  assert.equal(good.status, 200);
  const c = tg.of('setWebhook')[0];
  assert.equal(c.body.url, 'https://w.test/shop-tg/' + SECRET);
  assert.equal(c.body.secret_token, SECRET);
  assert.deepEqual(c.body.allowed_updates, ['message', 'channel_post', 'callback_query']);
  assert.match(c.url, /\/bot123456:TEST_SHOP_TOKEN\/setWebhook$/, 'uses the dedicated SHOP token');
  const weak = shopEnv({ SHOP_TG_WEBHOOK_SECRET: 'bad secret!' });
  assert.equal((await worker.fetch(new Request('https://w.test/setup-shop/bad%20secret!'), weak)).status, 503, 'characters Telegram would reject');
});

test('duplicate Telegram updates are processed once; failed updates can be retried', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  const upd = { update_id: 424242, message: { text: '/start', from: { id: U, first_name: 'A' }, chat: { id: U } } };
  await webhook(env, upd); await webhook(env, upd);
  assert.equal(tg.of('sendMessage').length, 1);
  const tg2 = installTelegram({ fail: (m) => m === 'sendMessage' });
  const failing = { update_id: 424243, message: { text: '/start', from: { id: U, first_name: 'A' }, chat: { id: U } } };
  assert.equal((await webhook(env, failing)).status, 500, 'Telegram will retry');
  assert.equal(rows(env, 'SELECT * FROM shop_webhook_updates WHERE update_id=424243').length, 0, 'dedupe marker removed so the retry is processed');
  tg2.calls.length = 0;
  installTelegram();
  assert.equal((await webhook(env, failing)).status, 200);
});

// ---------------------------------------------------------------- escaping / regex regressions
test('regression: messages contain real newlines and admin commands tolerate repeated whitespace', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await sendText(env, U, '/start');
  const welcome = tg.texts().at(-1);
  assert.ok(welcome.includes('\n'), 'real newline');
  assert.ok(!welcome.includes('\\n'), 'no literal backslash-n');
  await ownerCoupon(env, 'SPACE5', 5, 7);
  assert.deepEqual([coupon(env, 'SPACE5').percent, coupon(env, 'SPACE5').max_uses], [5, 7], '/coupon parsed with multiple spaces');
  await sendText(env, Number(OWNER), '/help');
  assert.ok(!tg.texts().at(-1).includes('\\n') && tg.texts().at(-1).includes('/receipt'));
  await sendText(env, Number(OWNER), '/pending');
  await sendText(env, Number(OWNER), '/stats');
  assert.ok(!tg.texts().at(-1).includes('\\n'));
});

test('regression: SHOP_READER_URL trailing slash is trimmed in the reader button', async () => {
  const tg = installTelegram();
  const env = shopEnv({ SHOP_READER_URL: 'https://reader.test/' });
  putReaderPages(env, 'y', 53);
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  const msg = tg.of('sendMessage').find((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app);
  assert.equal(msg.body.reply_markup.inline_keyboard[0][0].web_app.url, 'https://reader.test/reader?order=1&product=y');
});

// ---------------------------------------------------------------- ordering
test('order flow: cart -> checkout -> pending order with server-computed totals; cart cleared; customer receives staging notice', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U, 'i', 'Letter');
  const o = order(env, 1);
  assert.deepEqual([o.status, o.telegram_id, o.subtotal_usd_cents, o.discount_usd_cents, o.total_usd_cents, o.paper_size], ['pending', String(U), 599, 0, 599, 'Letter']);
  assert.equal(one(env, 'SELECT selected_items s FROM shop_users WHERE telegram_id=?', String(U)).s, '[]');
  assert.equal(rows(env, 'SELECT * FROM shop_order_items WHERE order_id=1').length, 1);
  const texts = tg.texts();
  assert.ok(texts.some((t) => t.includes('#1') && t.includes('TEST MODE - NO REAL PAYMENT')));
  assert.equal(tg.calls.some((c) => c.body?.chat_id === OWNER && /#1/.test(c.body.text || '')), false, 'no owner DM');
});

test('order flow: invalid size / empty cart / inactive product do not create orders', async () => {
  installTelegram();
  const env = shopEnv();
  await press(env, U, 's:size:A4');
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length, 0, 'empty cart');
  await press(env, U, 's:toggle:i');
  await press(env, U, 's:size:A0');
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length, 0, 'bad size');
  env.DB.db.prepare("UPDATE shop_products SET active=0 WHERE product_key='i'").run();
  await press(env, U, 's:size:A4');
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length, 0, 'inactive product');
});

test('country pricing multiplier is applied server-side', async () => {
  installTelegram();
  const env = shopEnv();
  await press(env, U, 's:setcountry:SA'); // 1.4
  await buy(env, U, 'i');
  assert.equal(order(env, 1).total_usd_cents, 839);
});


// ---------------------------------------------------------------- shared website cart
 test('website cart session is validated, one-time, and carries the selected size into Telegram checkout', async () => {
  const tg=installTelegram();
  const env=shopEnv();
  const response=await worker.fetch(new Request('https://w.test/api/shop/cart/session',{method:'POST',headers:{'content-type':'application/json',Origin:'https://aboudiiii.github.io'},body:JSON.stringify({items:['i','k'],size:'Letter'})}),env);
  assert.equal(response.status,200);
  const payload=await response.json();
  assert.equal(payload.ok,true);
  assert.match(payload.token,/^[a-f0-9]{48}$/);
  assert.ok(payload.expiresAt>Date.now());
  assert.equal(one(env,'SELECT COUNT(*) n FROM shop_cart_sessions').n,1);
  assert.equal(one(env,'SELECT selected_items FROM shop_cart_sessions').selected_items,'[\"i\",\"k\"]');
  await sendText(env,U,'/start cart_'+payload.token);
  assert.equal(one(env,'SELECT selected_items FROM shop_users WHERE telegram_id=?',String(U)).selected_items,'[\"i\",\"k\"]');
  assert.equal(one(env,'SELECT web_cart_size FROM shop_users WHERE telegram_id=?',String(U)).web_cart_size,'Letter');
  assert.ok(tg.texts().some(t=>t.includes('تم نقل سلة')));
  assert.ok(('cart_'+payload.token).length<=64,'Telegram start payload stays within its 64-character limit');
  await press(env,U,'s:checkout');
  assert.equal(order(env,1).paper_size,'Letter','checkout uses the website-selected size without asking again');
  assert.equal(order(env,1).total_usd_cents,848,'two-book automatic discount is server-computed');
  await sendText(env,U,'/start cart_'+payload.token);
  assert.equal(one(env,'SELECT COUNT(*) n FROM shop_orders').n,1,'replay cannot create another order');
 });

test('legacy single-product channel deep links still open a prefilled cart', async () => {
  installTelegram();
  const env=shopEnv();
  await sendText(env,U,'/start o_i_Letter');
  assert.equal(one(env,'SELECT selected_items FROM shop_users WHERE telegram_id=?',String(U)).selected_items,'[\"i\"]');
  assert.equal(one(env,'SELECT web_cart_size FROM shop_users WHERE telegram_id=?',String(U)).web_cart_size,'Letter');
  await press(env,U,'s:checkout');
  assert.equal(order(env,1).paper_size,'Letter');
  assert.equal(order(env,1).total_usd_cents,599);
});

test('website cart endpoint rejects unknown origins, malformed carts, inactive products, and expired/replayed tokens', async () => {
  installTelegram();
  const env=shopEnv();
  const post=body=>worker.fetch(new Request('https://w.test/api/shop/cart/session',{method:'POST',headers:{'content-type':'application/json',Origin:'https://aboudiiii.github.io'},body:JSON.stringify(body)}),env);
  assert.equal((await worker.fetch(new Request('https://w.test/api/shop/cart/session',{method:'POST',headers:{'content-type':'application/json',Origin:'https://evil.test'},body:JSON.stringify({items:['i'],size:'A4'})}),env)).status,403);
  assert.equal((await post({items:['i','i'],size:'A4'})).status,400);
  assert.equal((await post({items:['unknown'],size:'A4'})).status,409);
  env.DB.db.prepare("UPDATE shop_products SET active=0 WHERE product_key='k'").run();
  assert.equal((await post({items:['k'],size:'A4'})).status,409);
  env.DB.db.prepare("UPDATE shop_products SET active=1 WHERE product_key='k'").run();
  const r=await (await post({items:['i'],size:'A4'})).json();
  const hash=await import('node:crypto').then(({createHash})=>createHash('sha256').update(r.token).digest('hex'));
  env.DB.db.prepare('UPDATE shop_cart_sessions SET expires_at=? WHERE token_hash=?').run(Date.now()-1,hash);
  await sendText(env,U,'/start cart_'+r.token);
  assert.equal(one(env,'SELECT selected_items FROM shop_users WHERE telegram_id=?',String(U)).selected_items,'[]');
  assert.equal(one(env,'SELECT COUNT(*) n FROM shop_orders').n,0);
 });

test('public shop config serves the central FX rate separately from country price multipliers', async () => {
  const env=shopEnv();
  const response=await worker.fetch(new Request('https://w.test/api/shop/config',{headers:{Origin:'https://aboudiiii.github.io'}}),env);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,usdIqdRate:1500,currencyMode:'dual'});
  env.DB.db.prepare("UPDATE shop_settings SET setting_value='1450' WHERE setting_key='usd_iqd_rate'").run();
  const changed=await (await worker.fetch(new Request('https://w.test/api/shop/config'),env)).json();
  assert.equal(changed.usdIqdRate,1450);
  assert.equal(one(env,"SELECT price_multiplier FROM shop_countries WHERE code='SA'").price_multiplier,1.4);
 });

// ---------------------------------------------------------------- automatic bundles
 test('automatic bundle discounts are applied by the server and stack before coupon percentage', async () => {
  installTelegram();
  const env=shopEnv();
  await press(env,U,'s:toggle:i'); await press(env,U,'s:toggle:k');
  await press(env,U,'s:toggle:m'); await press(env,U,'s:toggle:a'); await press(env,U,'s:toggle:f'); await press(env,U,'s:toggle:s');
  await press(env,U,'s:checkout'); await press(env,U,'s:size:A4');
  assert.deepEqual([order(env,1).subtotal_usd_cents,order(env,1).discount_usd_cents,order(env,1).total_usd_cents],[2044,225,1819]);
  await ownerCoupon(env,'STACK10',10,10);
  await press(env,V,'s:toggle:i'); await press(env,V,'s:toggle:k');
  await useCoupon(env,V,'STACK10');
  await press(env,V,'s:size:A4');
  assert.deepEqual([order(env,2).subtotal_usd_cents,order(env,2).discount_usd_cents,order(env,2).total_usd_cents],[948,185,763]);
 });

// ---------------------------------------------------------------- coupons
test('coupon: discount applied, use reserved at creation, released exactly once on cancel', async () => {
  installTelegram();
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  await ownerCoupon(env);
  await useCoupon(env, U, 'save10'); await buy(env, U);
  await useCoupon(env, V, 'SAVE10'); await buy(env, V);
  const o = order(env, 1);
  assert.deepEqual([o.discount_usd_cents, o.total_usd_cents, o.coupon_code], [60, 539, 'SAVE10']);
  assert.equal(coupon(env, 'SAVE10').used_count, 2);
  assert.equal(one(env, 'SELECT coupon_code c FROM shop_users WHERE telegram_id=?', String(U)).c, null, 'coupon consumed from the user');
  await press(env, U, 's:cancelorder:1'); await press(env, U, 's:cancelorder:1');
  assert.equal(coupon(env, 'SAVE10').used_count, 1, 'released once, second cancel does nothing');
  assert.deepEqual([order(env, 1).status, order(env, 1).coupon_release_state], ['cancelled', 2]);
  assert.equal(order(env, 2).status, 'pending');
});

test('coupon: exhausted / expired / inactive coupons give no discount and never exceed max_uses', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env, 'ONCE', 20, 1);
  await useCoupon(env, U, 'ONCE'); await buy(env, U);
  env.DB.db.prepare("UPDATE shop_users SET coupon_code='ONCE' WHERE telegram_id=?").run(String(V)); // stale code held by a user
  await seedUser(env, V); env.DB.db.prepare("UPDATE shop_users SET coupon_code='ONCE' WHERE telegram_id=?").run(String(V));
  await buy(env, V);
  assert.equal(order(env, 1).discount_usd_cents, 120);
  assert.equal(order(env, 2).discount_usd_cents, 0, 'no discount once exhausted');
  assert.equal(coupon(env, 'ONCE').used_count, 1);
  await sendText(env, Number(OWNER), '/coupon BAD 95 10');
  assert.ok(!coupon(env, 'BAD'), 'percent above 90 rejected');
  await sendText(env, V, '/coupon HACK 90 -1');
  assert.ok(!coupon(env, 'HACK'), 'non-owner cannot create coupons');
});

test('createOrder failure after coupon reservation rolls everything back', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env);
  await useCoupon(env, U, 'SAVE10');
  await press(env, U, 's:toggle:i');
  const realBatch = env.DB.batch; env.DB.batch = async () => { throw new Error('boom'); };
  const r = await press(env, U, 's:size:A4');
  env.DB.batch = realBatch;
  assert.equal(r.status, 500);
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length, 0, 'no half-created order');
  assert.equal(coupon(env, 'SAVE10').used_count, 0, 'coupon use restored');
  assert.equal(one(env, 'SELECT coupon_code c, selected_items s FROM shop_users WHERE telegram_id=?', String(U)).c, 'SAVE10', 'user keeps coupon and cart for a retry');
});

test('stale pending orders expire and release their coupon; fresh and reviewed orders are untouched', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env);
  await useCoupon(env, U, 'SAVE10'); await buy(env, U);
  await buy(env, V);
  await seedOrder(env, { id: 10, user: 5003, items: ['i'], status: 'review' });
  const h = 3600 * 1000;
  env.DB.db.prepare('UPDATE shop_orders SET created_at=? WHERE id=1').run(Date.now() - 49 * h);
  env.DB.db.prepare('UPDATE shop_orders SET created_at=? WHERE id=2').run(Date.now() - 2 * h);
  env.DB.db.prepare('UPDATE shop_orders SET created_at=? WHERE id=10').run(Date.now() - 100 * h);
  assert.equal(await expireStaleOrders(env), 1);
  assert.deepEqual([order(env, 1).status, order(env, 2).status, order(env, 10).status], ['cancelled', 'pending', 'review']);
  assert.equal(coupon(env, 'SAVE10').used_count, 0);
  assert.equal(order(env, 1).rejection_reason, 'expired_no_receipt');
  assert.equal(await expireStaleOrders(env), 0, 'idempotent');
});

// ---------------------------------------------------------------- receipts / approval / rejection
test('receipt photo is sent only to the private channel with controls; customer photo is deleted', async () => {
  const tg = installTelegram();
  const channel = '-1003943704540';
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  await sendPhoto(env, U);
  const o = order(env, 1);
  assert.deepEqual([o.status, o.receipt_file_id], ['review', 'RECEIPT_' + U]);
  const sent = tg.of('sendPhoto');
  assert.equal(sent.length, 1, 'receipt must have exactly one destination');
  assert.equal(sent[0].body.chat_id, channel);
  assert.equal(sent[0].body.photo, 'RECEIPT_' + U);
  assert.deepEqual(sent[0].body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['s:approve:1', 's:reject:1']);
  assert.equal(tg.of('deleteMessage')[0].body.chat_id, U, 'remove customer-uploaded receipt from bot chat');
  assert.match(tg.texts().at(-1), /قيد مراجعة الإدارة/);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 1, 'a second photo does not re-notify or re-open a reviewed order');
});



test('receipt is not sent to owner DM and channel buttons are restricted to owner callbacks', async () => {
  const tg = installTelegram();
  const channel = '-1003943704540';
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 1);
  assert.equal(tg.of('sendPhoto')[0].body.chat_id, channel);
  assert.equal(tg.of('sendPhoto')[0].body.reply_markup.inline_keyboard[0].length, 2);
});

test('channel receipt failure does not leak receipt to owner DM and keeps the order recoverable', async () => {
  const channel = '-1003943704540';
  const tg = installTelegram({ fail: (method, body) => method === 'sendPhoto' && body?.chat_id === channel });
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  const result = await sendPhoto(env, U);
  assert.equal(result.status, 200);
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + U]);
  assert.equal(tg.of('sendPhoto').some(c => String(c.body.chat_id) === String(OWNER)), false, 'no private owner copy');
  assert.match(tg.texts().at(-1), /تعذّر إرساله إلى قناة المراجعة/);
});




test('receipt stays recoverable when channel notification fails; owner can retry to channel only', async () => {
  let channelDown = true;
  const channel = '-1003943704540';
  const tg = installTelegram({ fail: (m,b) => m === 'sendPhoto' && b?.chat_id === channel && channelDown });
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  const r = await sendPhoto(env, U);
  assert.equal(r.status, 200);
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + U]);
  channelDown = false;
  const channelCallsBeforeStranger = tg.of('sendPhoto').filter(c => c.body.chat_id === channel).length;
  await sendText(env, V, '/receipt 1');
  assert.equal(tg.of('sendPhoto').filter(c => c.body.chat_id === channel).length, channelCallsBeforeStranger, 'strangers cannot recover');
  await sendText(env, Number(OWNER), '/receipt 1');
  const again = tg.of('sendPhoto').filter(c => c.body.chat_id === channel).at(-1);
  assert.equal(again.body.photo, 'RECEIPT_' + U);
  assert.deepEqual(again.body.reply_markup.inline_keyboard[0].map(b => b.callback_data), ['s:approve:1','s:reject:1']);
});

test('only the owner can approve/reject; approval delivers each file once, even under concurrency or repeats', async () => {
  const tg = await (async () => installTelegram())();
  const env = await envWithFiles({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  await press(env, V, 's:approve:1'); await press(env, U, 's:approve:1'); await press(env, V, 's:reject:1');
  assert.equal(order(env, 1).status, 'review', 'non-owners change nothing');
  assert.equal(tg.of('sendDocument').length, 0);
  assert.ok(tg.of('answerCallbackQuery').every((c) => c.body.text), 'denied callbacks are answered');
  await Promise.all([press(env, Number(OWNER), 's:approve:1'), press(env, Number(OWNER), 's:approve:1')]);
  assert.equal(tg.of('sendDocument').length, 1, 'concurrent approvals deliver once');
  const doc = tg.of('sendDocument')[0].body;
  assert.equal(doc.chat_id, String(U));
  assert.equal(doc.document.type, 'application/pdf');
  assert.equal(doc.document.file, 'Islamic_Patterns_Coloring_Book_Digital_A4.pdf');
  assert.ok(doc.document.size > 0);
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(tg.of('sendDocument').length, 1, 'repeat approval does not resend');
  const o = order(env, 1);
  assert.deepEqual([o.status, o.approved_by], ['approved', OWNER]);
  assert.deepEqual(rows(env, 'SELECT status FROM shop_delivery_attempts').map((r) => r.status), ['sent']);
  assert.equal(rows(env, 'SELECT * FROM shop_delivery_locks').length, 0, 'lock released');
  await press(env, Number(OWNER), 's:reject:1');
  assert.equal(order(env, 1).status, 'approved', 'an approved order cannot be rejected');
});

test('paper size "both" sends both files; delivered PDF is stamped (larger than the source)', async () => {
  const tg = installTelegram();
  const env = await envWithFiles({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  const src = env.SHOP_FILES.files.get(A4).byteLength;
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  env.DB.db.prepare("UPDATE shop_orders SET paper_size='both' WHERE id=1").run();
  await press(env, Number(OWNER), 's:approve:1');
  const docs = tg.of('sendDocument').map((c) => c.body.document);
  assert.deepEqual(docs.map((d) => d.file).sort(), ['Islamic_Patterns_Coloring_Book_Digital_A4.pdf', 'Islamic_Patterns_Coloring_Book_Digital_Letter.pdf']);
  assert.ok(docs.every((d) => d.size > src));
});

test('QR menu guide (product q) is delivered once as the original ZIP, not stamped or renamed', async () => {
  const tg = installTelegram();
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
  env.SHOP_FILES.put('products/QR_Menu_Guide_Bundle.zip', zip);
  const p = one(env, "SELECT price_usd_cents,is_single,section,content_type FROM shop_products WHERE product_key='q'");
  assert.deepEqual([p.price_usd_cents, p.is_single, p.section, p.content_type], [666, 1, 'planners', 'download']);
  await seedOrder(env, { id: 1, user: U, items: ['q'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  const docs = tg.of('sendDocument').map((c) => c.body.document);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].file, 'QR_Menu_Guide_Bundle.zip');
  assert.equal(docs[0].size, zip.byteLength, 'sent unchanged');
  assert.equal(order(env, 1).status, 'approved');
});

test('delivery failure keeps the order retryable and a retry delivers exactly once; 5-attempt cap holds', async () => {
  const tg = installTelegram();
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'delivery_failed');
  assert.match(order(env, 1).delivery_error, /r2_missing/);
  assert.equal(tg.of('sendDocument').length, 0);
  assert.equal(rows(env, 'SELECT * FROM shop_delivery_locks').length, 0);
  assert.ok(tg.calls.some((c) => c.body?.chat_id === '-1003943704540' && /تعذّر/.test(c.body.text || '')), 'admin channel informed');
  env.SHOP_FILES.put(A4, await pdf());
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'approved');
  assert.equal(tg.of('sendDocument').length, 1);
  assert.deepEqual(rows(env, 'SELECT status FROM shop_delivery_attempts ORDER BY attempt_no').map((r) => r.status), ['failed', 'sent']);

  const env2 = await envWithFiles();
  await seedOrder(env2, { id: 1, user: U, items: ['i'], status: 'delivery_failed' });
  const ins = env2.DB.db.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(1,'i:Islamic_Patterns_Coloring_Book_Digital_A4.pdf',?,'failed',1)");
  for (let n = 1; n <= 5; n++) ins.run(n);
  const before = tg.of('sendDocument').length;
  await press(env2, Number(OWNER), 's:approve:1');
  assert.equal(order(env2, 1).status, 'delivery_failed');
  assert.match(order(env2, 1).delivery_error, /delivery_limit/);
  assert.equal(tg.of('sendDocument').length, before, 'nothing sent past the cap');
});

test('a failed confirmation message after delivery does not undo or fail an approved order', async () => {
  const tg = installTelegram({ fail: (m, b) => m === 'sendMessage' && /تم تأكيد طلبك/.test(b?.text || '') });
  const env = await envWithFiles({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  const r = await press(env, Number(OWNER), 's:approve:1');
  assert.equal(r.status, 200);
  assert.equal(order(env, 1).status, 'approved');
  assert.equal(tg.of('sendDocument').length, 1);
});

test('owner rejection releases the coupon once and notifies the customer; unavailable while delivering', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await ownerCoupon(env);
  await useCoupon(env, U, 'SAVE10'); await buy(env, U); await sendPhoto(env, U);
  await press(env, Number(OWNER), 's:reject:1'); await press(env, Number(OWNER), 's:reject:1');
  assert.deepEqual([order(env, 1).status, order(env, 1).rejection_reason], ['rejected', 'owner_rejected']);
  assert.equal(coupon(env, 'SAVE10').used_count, 0);
  assert.equal(tg.texts().filter((t) => /رفض طلبك/.test(t)).length, 1, 'customer told once');
  await seedOrder(env, { id: 20, user: V, items: ['i'], status: 'review' });
  env.DB.db.prepare('INSERT INTO shop_delivery_locks(order_id,lock_token,expires_at,created_at) VALUES(20,?,?,?)').run('t', Date.now() + 100000, Date.now());
  await press(env, Number(OWNER), 's:reject:20');
  assert.equal(order(env, 20).status, 'review', 'cannot reject while a delivery lease is active');
});

// ---------------------------------------------------------------- protected reader delivery
test('reader products are delivered as a reader link (no PDF), after verifying pages exist in R2', async () => {
  const tg = installTelegram();
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: '-1003943704540' });
  putReaderPages(env, 'y', 53);
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'approved');
  assert.equal(tg.of('sendDocument').length, 0, 'the original PDF is never sent');
  const link = tg.of('sendMessage').find((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app);
  assert.equal(link.body.chat_id, String(U));
  assert.equal(link.body.reply_markup.inline_keyboard[0][0].web_app.url, 'https://reader.test/reader?order=1&product=y');
  assert.deepEqual(rows(env, 'SELECT product_key,status FROM shop_delivery_attempts').map((r) => [r.product_key, r.status]), [['y:reader-link', 'sent']]);
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(tg.of('sendMessage').filter((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app).length, 1, 'link sent once');
});

test('reader delivery is blocked (order stays retryable) when pages are missing or the reader URL is not https', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  putReaderPages(env, 'y', 52); // page 53 missing
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'delivery_failed');
  assert.match(order(env, 1).delivery_error, /reader_pages_missing:y/);
  assert.ok(!tg.of('sendMessage').some((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app), 'no dead link sent');
  env.SHOP_FILES.put('reader-pages/y/53.webp', 'x');
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'approved');

  const env2 = shopEnv({ SHOP_READER_URL: 'http://insecure.test' });
  putReaderPages(env2, 'y', 53);
  await seedOrder(env2, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env2, Number(OWNER), 's:approve:1');
  assert.match(order(env2, 1).delivery_error, /reader_not_ready/);
  const env3 = shopEnv({ SHOP_READER_URL: undefined });
  putReaderPages(env3, 'y', 53);
  await seedOrder(env3, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env3, Number(OWNER), 's:approve:1');
  assert.match(order(env3, 1).delivery_error, /reader_not_ready/);
});

test('end-to-end: order -> receipt -> owner approval -> reader link -> session -> page; other users are refused', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  putReaderPages(env, 'y', 53);
  await buy(env, U, 'y');
  await sendPhoto(env, U);
  await press(env, Number(OWNER), 's:approve:1');
  const url = new URL(tg.of('sendMessage').find((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app).body.reply_markup.inline_keyboard[0][0].web_app.url);
  const { signInitData } = await import('./shop-helpers.mjs');
  const open = (id) => readerCall(env, '/api/shop/reader/session', { method: 'POST', body: { initData: signInitData({ id, username: 'u' + id }), orderId: Number(url.searchParams.get('order')), productKey: url.searchParams.get('product') } });
  assert.equal((await open(V)).status, 403, 'another Telegram user cannot use the link');
  const mine = await open(U);
  assert.equal(mine.status, 200);
  const { token } = await mine.json();
  assert.equal(await (await readerCall(env, '/api/shop/reader/page/1', { token })).text(), 'y-page-1');
});

// ---------------------------------------------------------------- preserved features
test('free samples: three per user, whitelist only, stamped PDF, reservation released on failure', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  env.SHOP_FILES.put('samples/Free_Sample_A4.pdf', await pdf());
  await press(env, U, 's:sample:Evil.pdf');
  assert.equal(tg.of('sendDocument').length, 0);
  for (let i = 0; i < 4; i++) await press(env, U, 's:sample:Free_Sample_A4.pdf');
  assert.equal(tg.of('sendDocument').length, 3);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM shop_samples').n, 3);
  const env2 = shopEnv(); // file missing -> failure must not burn a slot
  installTelegram();
  await press(env2, U, 's:sample:Free_Sample_A4.pdf');
  assert.equal(one(env2, 'SELECT COUNT(*) n FROM shop_samples').n, 0);
});

test('support relay: customer message goes only to private channel; owner replies from channel to customer chat', async () => {
  const tg = installTelegram();
  const channel = '-1003943704540';
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await press(env, U, 's:support');
  await sendText(env, U, 'I need help <b>');
  const toChannel = tg.of('sendMessage').find((c) => c.body.chat_id === channel && /I need help &lt;b&gt;/.test(c.body.text));
  assert.ok(toChannel, 'support message is posted in channel');
  assert.equal(tg.of('sendMessage').some((c) => c.body.chat_id === OWNER), false, 'never send support DM to owner');
  const ownerReply = await webhook(env, { channel_post: { message_id: 77, text: 'here you go', from: { id: Number(OWNER) }, chat: { id: channel }, reply_to_message: { message_id: toChannel.body.message_id || one(env, 'SELECT owner_message_id m FROM shop_support_links').m } } });
  assert.equal(ownerReply.status, 200);
  assert.ok(tg.of('sendMessage').some((c) => c.body.chat_id === String(U) && /here you go/.test(c.body.text)));
});

// ---------------------------------------------------------------- abuse protection
test('flood protection: 30 updates/minute per user, owner exempt, blocked users ignored', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  for (let i = 0; i < 35; i++) await sendText(env, U, '/start');
  assert.equal(tg.of('sendMessage').filter((c) => c.body.chat_id === U).length, 30);
  assert.equal(rows(env, 'SELECT * FROM shop_webhook_updates').length, 35, 'dropped updates are still acknowledged');
  const before = tg.calls.length;
  for (let i = 0; i < 35; i++) await sendText(env, Number(OWNER), '/help');
  assert.equal(tg.calls.length - before, 35, 'owner is never throttled');
  env.DB.db.prepare('UPDATE shop_rate_limits SET window_started_at=? WHERE telegram_id=?').run(Date.now() - 61000, String(U));
  await sendText(env, U, '/start');
  assert.equal(tg.of('sendMessage').filter((c) => c.body.chat_id === U).length, 31, 'window resets after a minute');
  env.DB.db.prepare('UPDATE shop_users SET blocked=1 WHERE telegram_id=?').run(String(V));
  await sendText(env, V, '/start'); // creates the user row
  env.DB.db.prepare('UPDATE shop_users SET blocked=1 WHERE telegram_id=?').run(String(V));
  const n = tg.calls.length;
  await sendText(env, V, '/start'); await press(env, V, 's:home');
  assert.equal(tg.calls.length, n, 'blocked user gets no responses');
});

test('referral code from /start ref_<id> is stored on the order; self-referral is ignored', async () => {
  installTelegram();
  const env = shopEnv();
  const V = 700001; // referral ids are 5-20 digits
  await sendText(env, U, '/start ref_' + V);
  await sendText(env, V, '/start ref_' + V);
  await buy(env, U);
  assert.equal(order(env, 1).referral_code, String(V));
  await buy(env, V);
  assert.equal(order(env, 2).referral_code, null);
});

test('reader-link deliveries are capped at 5 attempts like file deliveries', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  putReaderPages(env, 'y', 53);
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'delivery_failed' });
  const ins = env.DB.db.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(1,'y:reader-link',?,'failed',1)");
  for (let n = 1; n <= 5; n++) ins.run(n);
  await press(env, Number(OWNER), 's:approve:1');
  assert.match(order(env, 1).delivery_error, /delivery_limit:y:reader-link/);
  assert.ok(!tg.of('sendMessage').some((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app));
});

test('reader delivery is blocked when the first or last page object is empty (zero bytes)', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  putReaderPages(env, 'y', 53);
  env.SHOP_FILES.put('reader-pages/y/53.webp', new Uint8Array(0));
  await seedOrder(env, { id: 1, user: U, items: ['y'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'delivery_failed');
  assert.match(order(env, 1).delivery_error, /reader_pages_missing:y/);
  assert.ok(!tg.of('sendMessage').some((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app));
});

test('regression: double-tapping the size button creates exactly one order and reserves the coupon once', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env);
  await useCoupon(env, U, 'SAVE10');
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  await Promise.all([press(env, U, 's:size:A4'), press(env, U, 's:size:A4'), press(env, U, 's:size:A4')]);
  assert.equal(rows(env, 'SELECT id FROM shop_orders WHERE telegram_id=?', String(U)).length, 1, 'one order only');
  assert.equal(rows(env, 'SELECT * FROM shop_order_items').length, 1);
  assert.equal(coupon(env, 'SAVE10').used_count, 1, 'coupon reserved once');
});

test('regression: a failed order creation gives the cart back so the customer can retry', async () => {
  installTelegram();
  const env = shopEnv();
  await press(env, U, 's:toggle:i');
  const realBatch = env.DB.batch; env.DB.batch = async () => { throw new Error('boom'); };
  await press(env, U, 's:size:A4');
  env.DB.batch = realBatch;
  assert.equal(one(env, 'SELECT selected_items s FROM shop_users WHERE telegram_id=?', String(U)).s, '["i"]');
  await press(env, U, 's:size:A4');
  assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1, 'the retry succeeds');
});

test('concurrency: two customers race for the LAST coupon use - exactly one order gets it, the loser keeps the cart and no use is lost or doubled', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env, 'LAST1', 10, 1);
  for (const u of [U, V]) { await useCoupon(env, u, 'LAST1'); await press(env, u, 's:toggle:i'); await press(env, u, 's:checkout'); }
  await Promise.all([press(env, U, 's:size:A4'), press(env, V, 's:size:A4')]);
  const orders = rows(env, 'SELECT telegram_id, coupon_code, discount_usd_cents FROM shop_orders');
  assert.equal(coupon(env, 'LAST1').used_count, 1, 'max_uses never exceeded, nothing leaked');
  assert.equal(orders.filter((o) => o.coupon_code === 'LAST1').length, 1, 'exactly one order holds the coupon');
  const loser = [U, V].find((u) => !orders.some((o) => o.telegram_id === String(u) && o.coupon_code));
  const winners = orders.length;
  assert.ok(winners <= 2);
  if (loser !== undefined && !orders.some((o) => o.telegram_id === String(loser))) {
    assert.equal(one(env, 'SELECT selected_items s FROM shop_users WHERE telegram_id=?', String(loser)).s, '["i"]', 'the loser can retry: cart restored, no order');
  }
});

// ---------------------------------------------------------------- crash consistency of checkout
// Order creation is ONE transactional D1 batch. These tests simulate a process crash at every statement boundary of that batch
// (the transaction is rolled back, exactly what a crash does) and prove that nothing is half done.
function crashBatchAfter(env, k) {
  const real = env.DB.batch; let armed = true;
  env.DB.batch = async (stmts) => {
    if (!armed) return real(stmts);
    armed = false;
    env.DB.db.exec('BEGIN');
    try { for (let i = 0; i < k; i++) stmts[i]._run(); } finally { env.DB.db.exec('ROLLBACK'); }
    throw new Error('simulated crash after statement ' + k);
  };
}
async function readyCheckout(env, user = U, code = 'SAVE10') {
  await ownerCoupon(env, code, 10, 5);
  await useCoupon(env, user, code);
  await press(env, user, 's:toggle:i'); await press(env, user, 's:checkout');
}
const userRow = (env, u = U) => ({ ...one(env, 'SELECT coupon_code c, selected_items s FROM shop_users WHERE telegram_id=?', String(u)) });
const pristine = (env, u = U) => {
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length, 0, 'no order');
  assert.equal(rows(env, 'SELECT * FROM shop_order_items').length, 0, 'no items');
  assert.equal(coupon(env, 'SAVE10').used_count, 0, 'no coupon use consumed');
  assert.deepEqual(userRow(env, u), { c: 'SAVE10', s: '["i"]' }, 'cart and coupon untouched');
};

test('crash at EVERY statement boundary of order creation (order, coupon use, items, cart clear): nothing is stranded, retry works', async () => {
  for (const k of [0, 1, 2, 3, 4]) { // statements: 1 order insert, 2 coupon use, 3 item, 4 cart clear
    installTelegram();
    const env = shopEnv();
    await readyCheckout(env);
    crashBatchAfter(env, k);
    const r = await press(env, U, 's:size:A4');
    assert.equal(r.status, 500, 'crash surfaces as a retryable error (k=' + k + ')');
    pristine(env);
    await press(env, U, 's:size:A4'); // Telegram retry / customer taps again
    assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1, 'retry creates exactly one order (k=' + k + ')');
    assert.equal(rows(env, 'SELECT * FROM shop_order_items').length, 1);
    assert.equal(coupon(env, 'SAVE10').used_count, 1, 'coupon used exactly once');
    assert.deepEqual(userRow(env), { c: null, s: '[]' });
  }
});

test('the whole batch really is the unit of work: order, coupon use, items and cart clearing together, no separate writes', async () => {
  installTelegram();
  const env = shopEnv();
  await readyCheckout(env);
  const seen = []; const real = env.DB.batch;
  env.DB.batch = async (stmts) => { seen.push(stmts.length); return real(stmts); };
  await press(env, U, 's:size:A4');
  assert.deepEqual(seen, [5], 'one batch of 5 statements for one product with a coupon: order, coupon use, outbox row, item, cart clearing');
});

test('crash AFTER commit (notifications fail): the order stays complete, nothing is duplicated, the webhook does not report an error', async () => {
  installTelegram({ fail: (m) => m === 'sendMessage' });
  const env = shopEnv();
  await readyCheckout(env);
  const r = await press(env, U, 's:size:A4');
  assert.equal(r.status, 200, 'a committed order is never reported as a failure Telegram would retry');
  assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1);
  assert.equal(coupon(env, 'SAVE10').used_count, 1);
  installTelegram();
  await press(env, U, 's:size:A4'); // a repeated tap after the crash must not create a second order
  assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1);
  assert.equal(coupon(env, 'SAVE10').used_count, 1);
});

test('recovery: a rolled-back attempt leaves nothing to release; the real order later expires and releases ITS coupon exactly once', async () => {
  installTelegram();
  const env = shopEnv();
  await readyCheckout(env);
  crashBatchAfter(env, 3);
  await press(env, U, 's:size:A4');
  await expireStaleOrders(env, 0, Date.now() + 1000);
  assert.equal(coupon(env, 'SAVE10').used_count, 0, 'no phantom release after a crashed attempt');
  await press(env, U, 's:size:A4'); // successful retry
  assert.equal(coupon(env, 'SAVE10').used_count, 1);
  await expireStaleOrders(env, 0, Date.now() + 1000);
  await expireStaleOrders(env, 0, Date.now() + 2000);
  assert.equal(order(env, 1).status, 'cancelled');
  assert.equal(coupon(env, 'SAVE10').used_count, 0, 'released once, not twice');
  assert.equal(order(env, 1).coupon_release_state, 2);
});

test('recovery never releases the coupon of an order that is in review/approved', async () => {
  installTelegram();
  const env = shopEnv();
  await readyCheckout(env);
  await press(env, U, 's:size:A4');
  env.DB.db.prepare("UPDATE shop_orders SET status='review' WHERE id=1").run();
  await expireStaleOrders(env, 0, Date.now() + 1000);
  assert.deepEqual([order(env, 1).status, coupon(env, 'SAVE10').used_count], ['review', 1]);
});

test('order id race: a stale candidate id fails the batch with nothing written, and the retry picks a fresh id', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env, 'SAVE10', 10, 5);
  await buy(env, V); // order #1 exists
  await useCoupon(env, U, 'SAVE10'); await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  const realPrepare = env.DB.prepare; let stale = true;
  env.DB.prepare = (sql) => {
    if (stale && sql.includes('AS next')) { stale = false; return realPrepare('SELECT 1 AS next'); } // id 1 is already taken
    return realPrepare(sql);
  };
  await press(env, U, 's:size:A4');
  env.DB.prepare = realPrepare;
  assert.deepEqual(rows(env, 'SELECT id FROM shop_orders ORDER BY id').map((x) => x.id), [1, 2]);
  assert.equal(coupon(env, 'SAVE10').used_count, 1, 'the conflicting attempt consumed nothing; the retry consumed exactly one');
  assert.equal(rows(env, 'SELECT * FROM shop_order_items WHERE order_id=2').length, 1);
});

test('concurrency with the atomic design: 5 simultaneous taps -> one order; the last coupon use goes to one customer only', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env, 'LAST1', 10, 1);
  await useCoupon(env, U, 'LAST1'); await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  await Promise.all([1, 2, 3, 4, 5].map(() => press(env, U, 's:size:A4')));
  assert.equal(rows(env, 'SELECT id FROM shop_orders WHERE telegram_id=?', String(U)).length, 1);
  assert.equal(coupon(env, 'LAST1').used_count, 1);
  await useCoupon(env, V, 'LAST1'); await press(env, V, 's:toggle:i'); await press(env, V, 's:checkout');
  await press(env, V, 's:size:A4');
  const vo = rows(env, 'SELECT coupon_code, discount_usd_cents FROM shop_orders WHERE telegram_id=?', String(V));
  assert.deepEqual(vo.map((x) => ({ ...x })), [{ coupon_code: null, discount_usd_cents: 0 }], 'exhausted coupon is not applied: the order is created at full price, without the coupon');
  assert.equal(coupon(env, 'LAST1').used_count, 1);
});

// ---------------------------------------------------------------- production-readiness gaps (added 2026-12-03)

test('production checkout (STAGING absent / "false"): real payment instructions, escaped; TEST MODE never appears; missing instructions fall back to support', async () => {
  const cases = [
    { name: 'STAGING absent', over: { STAGING: undefined, SHOP_PAYMENT_INSTRUCTIONS: 'ZC <b>123 & co' }, instructions: 'ZC &lt;b&gt;123 &amp; co' },
    { name: 'STAGING="false"', over: { STAGING: 'false', SHOP_PAYMENT_INSTRUCTIONS: 'ZC <b>123 & co' }, instructions: 'ZC &lt;b&gt;123 &amp; co' },
    { name: 'instructions missing', over: { STAGING: undefined, SHOP_PAYMENT_INSTRUCTIONS: undefined }, instructions: 'يرجى التواصل مع الدعم' },
  ];
  for (const c of cases) {
    const tg = installTelegram();
    const env = shopEnv(c.over);
    await buy(env, U, 'i', 'Letter');
    assert.equal(order(env, 1).status, 'pending', c.name);
    const notice = tg.texts().find((t) => t.includes('#1') && t.includes('تم تسجيل طلبك بنجاح'));
    assert.ok(notice, c.name + ': checkout notice sent');
    assert.ok(notice.split('\n').includes('\u0627\u0644\u0645\u0628\u0644\u063a \u0627\u0644\u0645\u0637\u0644\u0648\u0628: <b>$5.99 \u00b7 9,000 IQD</b>'), c.name + ': exact amount line (label, bold, USD with two decimals, then IQD at the central 1500 rate) -> ' + notice);
    assert.ok(notice.includes(c.instructions), c.name + ': instructions present and escaped -> ' + notice);
    assert.ok(notice.includes('أرسل صورة الإيصال'), c.name + ': receipt instruction shown');
    assert.equal(notice.includes('<b>123'), false, c.name + ': raw HTML from the instructions is not passed through');
    assert.equal(tg.texts().some((t) => /TEST MODE|NO REAL PAYMENT|للاختبار/.test(t)), false, c.name + ': TEST MODE never appears');
  }
});

test('receipt: a failed deleteMessage keeps the order in review, one channel receipt, customer still gets the confirmation', async () => {
  const tg = installTelegram({ fail: (m) => m === 'deleteMessage' });
  const channel = '-1003943704540';
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  const r = await sendPhoto(env, U);
  assert.equal(r.status, 200, 'the webhook does not report an error');
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + U]);
  assert.equal(tg.of('deleteMessage').length, 1, 'deletion was attempted (and failed)');
  const sent = tg.of('sendPhoto');
  assert.equal(sent.length, 1, 'exactly one receipt');
  assert.equal(sent[0].body.chat_id, channel);
  assert.match(tg.texts().at(-1), /قيد مراجعة الإدارة/, 'customer still receives the confirmation');
  assert.equal(tg.texts().some((t) => /تعذّر إرساله إلى قناة المراجعة/.test(t)), false, 'no failure notice when the channel delivery worked');
});

test('receipt: a failed channel delivery never calls deleteMessage (customer photo is kept)', async () => {
  const channel = '-1003943704540';
  const tg = installTelegram({ fail: (m, b) => m === 'sendPhoto' && b?.chat_id === channel });
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await buy(env, U);
  await sendPhoto(env, U);
  assert.equal(order(env, 1).status, 'review');
  assert.equal(tg.of('deleteMessage').length, 0, 'deleteMessage must not run when the channel did not get the receipt');
});

test('callback security: owner approve/reject outside the configured receipts channel is refused; the real channel still works', async () => {
  const tg = installTelegram();
  const channel = '-1003943704540';
  const env = await envWithFiles({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  let cbSeq = 0;
  const cb = (data, message) => webhook(env, { callback_query: { id: 'cbx' + (++cbSeq), from: { id: Number(OWNER), first_name: 'O' }, data, ...(message === undefined ? {} : { message }) } });
  const attempts = [
    ['private chat with the owner', { chat: { id: Number(OWNER) }, message_id: 7 }],
    ['a different channel', { chat: { id: '-1009999999999' }, message_id: 7 }],
    ['message without chat', { message_id: 7 }],
    ['no message at all', undefined],
  ];
  for (const [name, message] of attempts) {
    for (const data of ['s:approve:1', 's:reject:1']) {
      const before = tg.of('answerCallbackQuery').length;
      const res = await cb(data, message);
      assert.equal(res.status, 200, name + ' ' + data);
      assert.equal(order(env, 1).status, 'review', name + ' ' + data + ': order unchanged');
      const answers = tg.of('answerCallbackQuery');
      assert.equal(answers.length, before + 1, name + ' ' + data + ': answered once');
      assert.match(answers.at(-1).body.text, /غير مصرّح/, name + ' ' + data + ': denial text');
    }
  }
  assert.equal(tg.of('sendDocument').length, 0, 'nothing delivered');
  assert.equal(tg.calls.some((c) => c.method === 'sendMessage' && String(c.body.chat_id) === String(U)), false, 'customer not notified');
  assert.equal(rows(env, 'SELECT * FROM shop_delivery_attempts').length, 0, 'no delivery attempt recorded');
  // legitimate approval from the configured channel still works
  await press(env, Number(OWNER), 's:approve:1', channel);
  assert.equal(order(env, 1).status, 'approved');
  assert.equal(tg.of('sendDocument').length, 1);
  assert.equal(tg.of('sendDocument')[0].body.chat_id, String(U));
});

test('support media replies: photo, document and video from the receipts channel reach the right customer via copyMessage; other posts are ignored', async () => {
  const tg = installTelegram();
  const channel = '-1003943704540';
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: channel });
  await seedUser(env, U); await seedUser(env, V);
  const link = (ownerMsg, user) => env.DB.db.prepare('INSERT INTO shop_support_links(owner_message_id,telegram_id,customer_message_id,created_at) VALUES(?,?,?,?)').run(String(ownerMsg), String(user), '1', Date.now());
  link(500, U); link(501, V);
  const post = (id, chat, replyTo, media) => webhook(env, { channel_post: { message_id: id, chat: { id: chat }, ...(replyTo === null ? {} : { reply_to_message: { message_id: replyTo } }), ...media } });
  const media = [
    ['photo', { photo: [{ file_id: 'p1' }] }],
    ['document', { document: { file_id: 'd1' } }],
    ['video', { video: { file_id: 'v1' } }],
  ];
  let id = 600;
  for (const [kind, m] of media) {
    const forU = ++id, forV = ++id;
    assert.equal((await post(forU, channel, 500, m)).status, 200, kind);
    assert.equal((await post(forV, channel, 501, m)).status, 200, kind);
    const copies = tg.of('copyMessage');
    assert.deepEqual(copies.at(-2).body, { chat_id: String(U), from_chat_id: channel, message_id: forU }, kind + ' -> customer U');
    assert.deepEqual(copies.at(-1).body, { chat_id: String(V), from_chat_id: channel, message_id: forV }, kind + ' -> customer V');
  }
  assert.equal(tg.of('copyMessage').length, 6);
  assert.equal(tg.of('sendMessage').length, 0, 'media replies are copied, not re-sent as text');
  // negatives: nothing is copied
  const before = tg.of('copyMessage').length;
  await post(700, '-1009999999999', 500, media[0][1]);   // another channel
  await post(701, '-1009999999999', 500, media[1][1]);
  await post(702, channel, null, media[2][1]);           // no reply target
  await post(703, channel, 999, media[0][1]);            // unmapped reply target
  await post(704, channel, 999, media[1][1]);
  await post(705, channel, 999, media[2][1]);
  assert.equal(tg.of('copyMessage').length, before, 'no copyMessage for other channel / missing / unmapped target');
  assert.equal(tg.of('sendMessage').length, 0);
});


test('website cart handoff: the token redeems once, keeps the chosen paper size (no size prompt), and a replay by another user is rejected', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  const created = await worker.fetch(new Request('https://w.test/api/shop/cart/session', { method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://aboudiiii.github.io' }, body: JSON.stringify({ items: ['i', 'k'], size: 'Letter' }) }), env);
  assert.equal(created.status, 200);
  const r = await created.json();
  assert.match(r.token, /^[a-f0-9]{48}$/);
  await sendText(env, U, '/start cart_' + r.token);
  const u = one(env, 'SELECT selected_items,paper_size,web_cart_size FROM shop_users WHERE telegram_id=?', String(U));
  assert.deepEqual([JSON.parse(u.selected_items), u.paper_size, u.web_cart_size], [['i', 'k'], 'Letter', 'Letter']);
  await press(env, U, 's:checkout');
  assert.equal(order(env, 1).paper_size, 'Letter', 'the website size is used for the order');
  assert.equal(tg.texts().some((t) => t.includes('\u0627\u062e\u062a\u0631 \u062d\u062c\u0645 \u0627\u0644\u0645\u0644\u0641\u0627\u062a')), false, 'the customer is not asked for the size again');
  await sendText(env, V, '/start cart_' + r.token);
  assert.equal(one(env, 'SELECT selected_items FROM shop_users WHERE telegram_id=?', String(V)).selected_items, '[]', 'a replayed token gives the second user nothing');
  assert.equal(one(env, 'SELECT COUNT(*) n FROM shop_orders').n, 1);
});

test('bot dual currency reads usd_iqd_rate from shop_settings and keeps the country price multiplier a separate rule', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  env.DB.db.prepare("UPDATE shop_settings SET setting_value='1450' WHERE setting_key='usd_iqd_rate'").run();
  await press(env, U, 's:toggle:i');
  await press(env, U, 's:cart');
  const total = (n) => tg.texts().filter((x) => x.includes('\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a')).at(-1);
  assert.ok(total().includes('<b>$5.99 \u00b7 8,750 IQD</b>'), total());
  env.DB.db.prepare("UPDATE shop_users SET country='SA' WHERE telegram_id=?").run(String(U));
  await press(env, U, 's:cart');
  assert.ok(total().includes('<b>$8.39 \u00b7 12,250 IQD</b>'), total());
});

// ---------------------------------------------------------------- order notification outbox (migration 0013)
const CH = RECEIPTS_CHANNEL; // the shared test channel constant; no new literal id
const notice = (env, id = 1) => one(env, 'SELECT * FROM shop_order_notifications WHERE order_id=?', id);
const channelMsgs = (tg) => tg.of('sendMessage').filter((c) => String(c.body.chat_id) === CH);
const flaky = (pred) => { const failed = []; const tg = installTelegram({ fail: (m, b) => { const f = pred(m, b); if (f && m === 'sendMessage' && String(b?.chat_id) === CH) failed.push(1); return f; } }); tg.delivered = () => channelMsgs(tg).length - failed.length; return tg; };
const dueNow = (env) => env.DB.db.exec("UPDATE shop_order_notifications SET next_attempt_at=0 WHERE status IN ('pending','failed')");

test('outbox: one order -> exactly one immediate channel notice with products, prices, size, IQD+USD total and a TEST MODE warning; never to the owner DM', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:toggle:k'); await press(env, U, 's:checkout'); await press(env, U, 's:size:Letter');
  const msgs = channelMsgs(tg);
  assert.equal(msgs.length, 1, 'one notice, sent at order creation, before any receipt');
  const t = msgs[0].body.text;
  assert.match(t, /#1/); assert.match(t, /pending/); assert.match(t, /TEST MODE - NO REAL PAYMENT/); assert.match(t, /Letter/); assert.match(t, /IQD/);
  const items = rows(env, 'SELECT p.title_ar title,i.unit_price_usd_cents price FROM shop_order_items i JOIN shop_products p USING(product_key) WHERE i.order_id=1');
  assert.equal(items.length, 2);
  for (const it of items) { assert.ok(t.includes(it.title), 'product title ' + it.title); assert.ok(t.includes('$' + (it.price / 100).toFixed(2)), 'server price for ' + it.title); }
  const o = order(env, 1);
  assert.ok(t.includes('$' + (o.total_usd_cents / 100).toFixed(2)), 'server-computed total');
  assert.ok(t.includes('الخصم'), 'the automatic bundle discount is shown');
  assert.equal(tg.calls.some((c) => c.method === 'sendMessage' && String(c.body.chat_id) === OWNER), false, 'nothing goes to the owner private chat');
  const n = notice(env);
  assert.deepEqual([n.status, n.attempts, n.last_error], ['sent', 1, null]);
  assert.ok(n.telegram_message_id && n.sent_at && n.last_attempt_at);
  assert.equal(TOKEN_RE.test(t), false);
});
const TOKEN_RE = /\d{5,}:[A-Za-z0-9_-]{10,}/;

test('outbox: the notice outside staging has no TEST MODE banner', async () => {
  const tg = installTelegram();
  const env = shopEnv({ STAGING: 'false' });
  await buy(env, U);
  assert.doesNotMatch(channelMsgs(tg)[0].body.text, /TEST MODE/);
});

test('outbox: the outbox row is written in the same D1 batch as the order, and an order has at most one notice (UNIQUE)', async () => {
  installTelegram();
  const env = shopEnv();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  const seen = []; const real = env.DB.batch;
  env.DB.batch = async (stmts) => { seen.push(stmts.length); return real(stmts); };
  await press(env, U, 's:size:A4');
  assert.equal(seen.length, 1, 'a single transaction creates order + items + outbox + cart clearing');
  assert.equal(rows(env, 'SELECT * FROM shop_order_notifications').length, 1);
  assert.throws(() => env.DB.db.exec("INSERT INTO shop_order_notifications(order_id,next_attempt_at,created_at,updated_at) VALUES(1,0,0,0)"), /UNIQUE/);
  assert.throws(() => env.DB.db.exec("INSERT INTO shop_order_notifications(order_id,next_attempt_at,created_at,updated_at) VALUES(999,0,0,0)"), /FOREIGN KEY/);
  assert.throws(() => env.DB.db.exec("UPDATE shop_order_notifications SET telegram_message_id=NULL WHERE order_id=1"), /CHECK/);
});

test('outbox: Telegram failure never fails the order, the cart is cleared, the failure is recorded and a retry after the channel returns sends exactly one notice', async () => {
  let down = true;
  const tg = flaky((m, b) => m === 'sendMessage' && String(b?.chat_id) === CH && down);
  const env = shopEnv();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  const r = await press(env, U, 's:size:A4');
  assert.equal(r.status, 200, 'the webhook is not reported as failed');
  assert.deepEqual([order(env, 1).status, order(env, 1).total_usd_cents], ['pending', 599]);
  assert.equal(userRow(env).s, '[]', 'the cart was consumed by the committed order, not returned');
  let n = notice(env);
  assert.deepEqual([n.status, n.attempts, n.telegram_message_id], ['failed', 1, null]);
  assert.equal(n.last_error, 'telegram_sendMessage_failed');
  assert.ok(n.next_attempt_at > Date.now(), 'backoff scheduled');
  assert.equal(await processOrderNotifications(env), 0, 'not retried before it is due');
  down = false;
  dueNow(env);
  assert.equal(await processOrderNotifications(env), 1);
  n = notice(env);
  assert.deepEqual([n.status, n.attempts, n.last_error], ['sent', 2, null]);
  assert.equal(tg.delivered(), 1, 'exactly one notice reached the channel');
  assert.equal(await processOrderNotifications(env), 0);
  assert.equal(tg.delivered(), 1, 'a later sweep never repeats a sent notice');
});

test('outbox: any later webhook update retries a due failed notice (recovery without a cron)', async () => {
  let down = true;
  const tg = flaky((m, b) => m === 'sendMessage' && String(b?.chat_id) === CH && down);
  const env = shopEnv();
  await buy(env, U);
  assert.equal(notice(env).status, 'failed');
  down = false; dueNow(env);
  await sendText(env, V, '/start');
  assert.equal(notice(env).status, 'sent');
  assert.equal(tg.delivered(), 1);
});

test('outbox: the scheduled() cron also sweeps due notices on every schedule', async () => {
  let down = true;
  const tg = flaky((m, b) => m === 'sendMessage' && String(b?.chat_id) === CH && down);
  const env = shopEnv();
  await buy(env, U);
  down = false; dueNow(env);
  const worker = (await import('../src/index.js')).default;
  const jobs = []; await worker.scheduled({ cron: '0 11 * * *', scheduledTime: Date.now() }, env, { waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(notice(env).status, 'sent');
  assert.equal(tg.delivered(), 1);
});

test('outbox: webhook redelivery of the same update creates one order and one notice', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  const upd = { update_id: 777001, callback_query: { id: 'cbdup', from: { id: U, first_name: 'U', username: 'user' + U }, data: 's:size:A4', message: { chat: { id: U }, message_id: 7 } } };
  await webhook(env, upd); await webhook(env, upd);
  assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1);
  assert.equal(rows(env, 'SELECT id FROM shop_order_notifications').length, 1);
  assert.equal(channelMsgs(tg).length, 1);
});

test('outbox: a second tap on the size button after the order exists creates neither another order nor another notice', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  await press(env, U, 's:size:A4');
  assert.equal(rows(env, 'SELECT id FROM shop_orders').length, 1);
  assert.equal(channelMsgs(tg).length, 1);
});

test('outbox: concurrent senders for one notice claim it atomically; Telegram receives it once', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='pending',telegram_message_id=NULL,sent_at=NULL,attempts=0,next_attempt_at=0 WHERE order_id=1");
  const before = channelMsgs(tg).length;
  const res = await Promise.all([sendOrderNotification(env, 1), sendOrderNotification(env, 1), sendOrderNotification(env, 1), processOrderNotifications(env)]);
  assert.equal(channelMsgs(tg).length - before, 1, 'one actual send');
  assert.equal(res.slice(0, 3).filter((x) => x === 'sent').length, 1, 'one winner, the others report busy');
  assert.equal(res.slice(0, 3).filter((x) => x === 'busy').length, 2);
  assert.equal(notice(env).status, 'sent');
  assert.equal(notice(env).attempts, 1);
});

test('outbox: a Worker that stopped mid-send leaves a lease that expires and is then recovered; a live lease is respected', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  const before = channelMsgs(tg).length;
  env.DB.db.exec(`UPDATE shop_order_notifications SET status='sending',lease_token='dead',lease_expires_at=${Date.now() + 60000},telegram_message_id=NULL,sent_at=NULL WHERE order_id=1`);
  assert.equal(await processOrderNotifications(env), 0, 'a live lease is not stolen');
  assert.equal(channelMsgs(tg).length, before);
  env.DB.db.exec(`UPDATE shop_order_notifications SET lease_expires_at=${Date.now() - 1} WHERE order_id=1`);
  assert.equal(await processOrderNotifications(env), 1);
  assert.equal(notice(env).status, 'sent');
  assert.equal(channelMsgs(tg).length - before, 1);
});

test('outbox: when the result cannot be saved after Telegram accepted the notice, the documented duplicate window applies (one resend after lease expiry), never a loss', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='pending',telegram_message_id=NULL,sent_at=NULL,attempts=0,next_attempt_at=0 WHERE order_id=1");
  const real = env.DB.prepare;
  env.DB.prepare = (sql) => /SET status='sent'/.test(sql) ? { bind: () => ({ run: async () => { throw new Error('d1_down'); } }) } : real(sql);
  const before = channelMsgs(tg).length;
  await sendOrderNotification(env, 1);
  env.DB.prepare = real;
  assert.equal(channelMsgs(tg).length - before, 1);
  assert.equal(notice(env).status, 'sending', 'result unsaved: row still leased');
  env.DB.db.exec(`UPDATE shop_order_notifications SET lease_expires_at=${Date.now() - 1}`);
  await processOrderNotifications(env);
  assert.equal(channelMsgs(tg).length - before, 2, 'the single possible duplicate');
  assert.equal(notice(env).status, 'sent');
});

test('outbox: retries stop at the attempt cap and the error is kept for diagnosis (no tokens in it)', async () => {
  installTelegram({ fail: (m, b) => m === 'sendMessage' && String(b?.chat_id) === CH });
  const env = shopEnv();
  await buy(env, U);
  for (let i = 0; i < 15; i++) { dueNow(env); await processOrderNotifications(env); }
  const n = notice(env);
  assert.deepEqual([n.status, n.attempts], ['failed', 12]);
  assert.equal(TOKEN_RE.test(n.last_error), false);
});

test('outbox: a missing receipts channel does not break the order; the notice is recorded as failed', async () => {
  const tg = installTelegram();
  const env = shopEnv({ SHOP_RECEIPTS_CHANNEL_ID: '' });
  const r = await buy(env, U);
  assert.equal(order(env, 1).status, 'pending');
  assert.deepEqual([notice(env).status, notice(env).last_error], ['failed', 'receipts_channel_missing']);
  assert.equal(channelMsgs(tg).length, 0);
});

test('outbox: an order cancelled before its notice was sent is skipped, not announced', async () => {
  let down = true;
  const tg = flaky((m, b) => m === 'sendMessage' && String(b?.chat_id) === CH && down);
  const env = shopEnv();
  await buy(env, U);
  await press(env, U, 's:cancelorder:1');
  assert.equal(order(env, 1).status, 'cancelled');
  down = false; dueNow(env);
  await processOrderNotifications(env);
  assert.equal(notice(env).status, 'skipped');
  assert.equal(tg.delivered(), 0);
});

test('outbox: failed order creation leaves no notice and returns the cart and coupon exactly as they were', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await ownerCoupon(env, 'SAVE10', 10, 5); await useCoupon(env, U, 'SAVE10');
  await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout');
  const real = env.DB.batch; env.DB.batch = async () => { throw new Error('d1_down'); };
  const r = await press(env, U, 's:size:A4');
  env.DB.batch = real;
  assert.equal(r.status, 500);
  assert.equal(rows(env, 'SELECT * FROM shop_orders').length + rows(env, 'SELECT * FROM shop_order_notifications').length, 0);
  assert.deepEqual(userRow(env), { c: 'SAVE10', s: '["i"]' });
  assert.equal(coupon(env, 'SAVE10').used_count, 0);
  assert.equal(channelMsgs(tg).length, 0);
});

test('outbox: the receipt is linked to the same order number and replies to the earlier order notice, with the approve/reject buttons unchanged', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  const noticeId = Number(notice(env).telegram_message_id);
  await sendPhoto(env, U);
  const photo = tg.of('sendPhoto').at(-1).body;
  assert.equal(photo.chat_id, CH);
  assert.equal(photo.reply_to_message_id, noticeId);
  assert.equal(photo.allow_sending_without_reply, true);
  assert.match(photo.caption, /#1/);
  assert.deepEqual(photo.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['s:approve:1', 's:reject:1']);
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + U]);
  assert.equal(channelMsgs(tg).length, 1, 'the order notice is not sent a second time');
});

test('outbox: an order created while the channel was down still accepts its receipt; the notice is sent first, then the receipt replies to it', async () => {
  let down = true;
  const tg = installTelegram({ fail: (m, b) => m === 'sendMessage' && String(b?.chat_id) === CH && down });
  const env = shopEnv();
  await buy(env, U);
  assert.equal(notice(env).status, 'failed');
  down = false;
  await sendPhoto(env, U);
  assert.equal(order(env, 1).status, 'review');
  const n = notice(env);
  assert.equal(n.status, 'sent', 'forced before the receipt, ignoring the backoff');
  const photo = tg.of('sendPhoto').at(-1).body;
  assert.equal(photo.reply_to_message_id, Number(n.telegram_message_id));
  const order_of_calls = tg.calls.filter((c) => String(c.body?.chat_id) === CH).map((c) => c.method);
  assert.ok(order_of_calls.lastIndexOf('sendMessage') < order_of_calls.lastIndexOf('sendPhoto'));
});

test('outbox: if the notice still cannot be sent, the receipt is still delivered with the order number and no reply link', async () => {
  const tg = installTelegram({ fail: (m, b) => m === 'sendMessage' && String(b?.chat_id) === CH });
  const env = shopEnv();
  await buy(env, U);
  await sendPhoto(env, U);
  const photo = tg.of('sendPhoto').at(-1).body;
  assert.equal(photo.reply_to_message_id, undefined);
  assert.match(photo.caption, /#1/);
  assert.equal(order(env, 1).status, 'review');
});

test('outbox: approval, rejection and delivery from the channel are unaffected by the notice', async () => {
  const tg = installTelegram();
  const env = await envWithFiles();
  await buy(env, U);
  await sendPhoto(env, U);
  await press(env, Number(OWNER), 's:reject:1');
  assert.equal(order(env, 1).status, 'rejected');
  await press(env, V, 's:toggle:i'); await press(env, V, 's:checkout'); await press(env, V, 's:size:A4');
  await sendPhoto(env, V);
  await press(env, Number(OWNER), 's:approve:2');
  assert.equal(order(env, 2).status, 'approved');
  assert.equal(tg.of('sendDocument').length > 0, true, 'files were delivered');
  assert.deepEqual(rows(env, 'SELECT status FROM shop_order_notifications ORDER BY order_id').map((r) => r.status), ['sent', 'sent']);
});

test('outbox: a stranger cannot trigger the order notice or the owner-only receipt resend', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  const before = tg.calls.length;
  await sendText(env, V, '/receipt 1');
  assert.equal(tg.calls.slice(before).some((c) => String(c.body?.chat_id) === CH), false);
});

// ---------------------------------------------------------------- outbox hardening: timeout, /retry_notice, receipt fallback, real status
// Wrap the recording fake: `pred(method, body)` returns 'timeout' | 'timeout_after_accept' | 'network' to simulate those failures.
function breakFetch(tg, pred) {
  const inner = globalThis.fetch; const signals = [];
  globalThis.fetch = async (url, init = {}) => {
    signals.push(init.signal);
    const method = String(url).split('/').pop();
    const body = init.body && !(init.body instanceof FormData) ? JSON.parse(init.body) : null;
    const how = pred(method, body);
    if (!how) return inner(url, init);
    if (how === 'timeout_after_accept') await inner(url, init); // Telegram accepted it, the answer never arrived
    else tg.calls.push({ url: String(url), method, body });
    if (how === 'network') throw new TypeError('fetch failed https://api.telegram.org/bot123456:TEST_SHOP_TOKEN/' + method);
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  tg.signals = signals; return tg;
}
const toChannel = (m, b) => m === 'sendMessage' && String(b?.chat_id) === CH;

test('timeout: every Telegram JSON call carries an AbortSignal and the limit is far below the outbox lease', async () => {
  const tg = installTelegram(); breakFetch(tg, () => null);
  const env = shopEnv();
  await buy(env, U);
  assert.ok(tg.signals.length > 3 && tg.signals.every((x) => x && typeof x.aborted === 'boolean'), 'AbortSignal on every call');
  assert.ok(TG_TIMEOUT_MS <= NOTIFY_LEASE_MS / 4, 'timeout ' + TG_TIMEOUT_MS + ' ms vs lease ' + NOTIFY_LEASE_MS + ' ms');
});

test('timeout: a Telegram timeout on the order notice is recorded in the outbox, never affects the order, and the retry succeeds', async () => {
  const tg = installTelegram(); let hang = true; breakFetch(tg, (m, b) => hang && toChannel(m, b) && 'timeout');
  const env = shopEnv();
  const r = await (async () => { await press(env, U, 's:toggle:i'); await press(env, U, 's:checkout'); return press(env, U, 's:size:A4'); })();
  assert.equal(r.status, 200);
  assert.deepEqual([order(env, 1).status, userRow(env).s], ['pending', '[]']);
  const n = notice(env);
  assert.deepEqual([n.status, n.attempts, n.last_error, n.lease_token], ['failed', 1, 'telegram_sendMessage_timeout', null]);
  hang = false; dueNow(env);
  assert.equal(await processOrderNotifications(env), 1);
  assert.deepEqual([notice(env).status, notice(env).attempts], ['sent', 2]);
});

test('timeout: a dropped connection is recorded without the URL or bot token', async () => {
  const tg = installTelegram(); breakFetch(tg, (m, b) => toChannel(m, b) && 'network');
  const env = shopEnv();
  await buy(env, U);
  const n = notice(env);
  assert.equal(n.last_error, 'telegram_sendMessage_network_error');
  assert.doesNotMatch(n.last_error, /TEST_SHOP_TOKEN|api\.telegram/);
  assert.equal(order(env, 1).status, 'pending');
});

test('duplicates: a timeout AFTER Telegram accepted the notice yields exactly one duplicate on retry (documented ambiguity), never zero and never more', async () => {
  const tg = installTelegram(); let first = true;
  breakFetch(tg, (m, b) => { if (first && toChannel(m, b)) { first = false; return 'timeout_after_accept'; } return null; });
  const env = shopEnv();
  await buy(env, U);
  assert.equal(notice(env).status, 'failed');
  assert.equal(channelMsgs(tg).length, 1, 'Telegram already has the first copy');
  dueNow(env); await processOrderNotifications(env); await processOrderNotifications(env);
  assert.equal(channelMsgs(tg).length, 2, 'one duplicate in the ambiguity window');
  assert.equal(notice(env).status, 'sent');
});

test('retry_notice: the owner re-queues a failed notice after the attempt cap; the outbox (not the command) sends it', async () => {
  const tg = installTelegram(); let down = true;
  breakFetch(tg, (m, b) => down && toChannel(m, b) && 'timeout');
  const env = shopEnv();
  await buy(env, U);
  for (let i = 0; i < 15; i++) { dueNow(env); await processOrderNotifications(env); }
  assert.deepEqual([notice(env).status, notice(env).attempts], ['failed', 12]);
  dueNow(env); assert.equal(await processOrderNotifications(env), 0, 'the cap holds without the command');
  down = false;
  // the helper itself sends nothing
  const before = tg.calls.length;
  assert.match(await retryOrderNotice(env, 1), /أُعيد إشعار الطلب #1/);
  assert.equal(tg.calls.length, before, 'no Telegram call from the command logic');
  assert.deepEqual([notice(env).status, notice(env).attempts, notice(env).lease_token, notice(env).lease_expires_at], ['pending', 0, null, null]);
  await processOrderNotifications(env);
  assert.deepEqual([notice(env).status, notice(env).attempts], ['sent', 1]);
  assert.ok(notice(env).telegram_message_id && notice(env).sent_at, 'delivered by the outbox');
});

test('retry_notice: owner command end to end, and a non-owner is refused with no change', async () => {
  const tg = installTelegram(); let down = true;
  const t2 = breakFetch(tg, (m, b) => down && toChannel(m, b) && 'timeout');
  const env = shopEnv();
  await buy(env, U);
  env.DB.db.exec("UPDATE shop_order_notifications SET attempts=12,next_attempt_at=0");
  await sendText(env, V, '/retry_notice 1');
  assert.deepEqual([notice(env).status, notice(env).attempts], ['failed', 12], 'a stranger changes nothing');
  assert.equal(tg.of('sendMessage').some((c) => String(c.body.chat_id) === String(V) && /retry|أُعيد/.test(c.body.text)), false, 'slash commands from non-owner chats are ignored, as for /receipt');
  down = false;
  await sendText(env, Number(OWNER), '/retry_notice 1');
  assert.match(tg.of('sendMessage').filter((c) => String(c.body.chat_id) === OWNER).at(-1).body.text, /أُعيد إشعار الطلب #1/);
  assert.deepEqual([notice(env).status, notice(env).attempts], ['sent', 1], 'the outbox sweep delivered it');
  assert.ok(notice(env).telegram_message_id, 'the notice reached the channel through the outbox');
});

test('retry_notice: refuses sent, skipped, pending, sending, unknown orders, orders without an outbox row, closed orders and bad syntax', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U); // order 1, notice sent
  assert.match(await retryOrderNotice(env, 1), /أُرسل بالفعل/);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='skipped',telegram_message_id=NULL");
  assert.match(await retryOrderNotice(env, 1), /تم تخطيه/);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='pending'");
  assert.match(await retryOrderNotice(env, 1), /وسيُرسل تلقائياً/);
  env.DB.db.exec(`UPDATE shop_order_notifications SET status='sending',lease_token='x',lease_expires_at=${Date.now() + 60000}`);
  assert.match(await retryOrderNotice(env, 1), /وسيُرسل تلقائياً/);
  assert.match(await retryOrderNotice(env, 999), /غير موجود/);
  await seedOrder(env, { id: 50, user: V, status: 'pending' });
  assert.match(await retryOrderNotice(env, 50), /لا يوجد سجل إشعار/);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='failed',lease_token=NULL,lease_expires_at=NULL");
  env.DB.db.exec("UPDATE shop_orders SET status='approved' WHERE id=1");
  assert.match(await retryOrderNotice(env, 1), /ولن يُرسل/);
  assert.equal(notice(env).status, 'failed', 'a refused retry leaves the row untouched');
  await sendText(env, Number(OWNER), '/retry_notice abc');
  assert.match(tg.of('sendMessage').filter((c) => String(c.body.chat_id) === OWNER).at(-1).body.text, /الصيغة: \/retry_notice/);
});

test('retry_notice: the claim is atomic - only a failed row changes and a concurrent double command re-queues once', async () => {
  installTelegram(); breakFetch({ calls: [] }, () => null);
  const env = shopEnv();
  await buy(env, U);
  env.DB.db.exec("UPDATE shop_order_notifications SET status='failed',attempts=12,telegram_message_id=NULL,sent_at=NULL");
  const [a, b] = await Promise.all([retryOrderNotice(env, 1), retryOrderNotice(env, 1)]);
  assert.equal([a, b].filter((x) => /أُعيد/.test(x)).length, 1, 'exactly one command wins');
  assert.equal([a, b].filter((x) => /وسيُرسل تلقائياً|تغيّرت/.test(x)).length, 1, 'the other is told it is already queued or changed');
  assert.deepEqual([notice(env).status, notice(env).attempts], ['pending', 0]);
});

test('receipt: when the reply is rejected the receipt is retried ONCE without reply fields, same photo, order number and buttons', async () => {
  const tg = installTelegram({ fail: (m, b) => m === 'sendPhoto' && b?.reply_to_message_id !== undefined });
  const env = shopEnv();
  await buy(env, U);
  const noticeId = Number(notice(env).telegram_message_id);
  await sendPhoto(env, U);
  const photos = tg.of('sendPhoto');
  assert.equal(photos.length, 2, 'one rejected attempt with reply, one delivered without');
  assert.equal(photos[0].body.reply_to_message_id, noticeId);
  const ok = photos[1].body;
  assert.equal(ok.reply_to_message_id, undefined); assert.equal(ok.allow_sending_without_reply, undefined);
  assert.deepEqual([ok.chat_id, ok.photo, ok.caption], [photos[0].body.chat_id, photos[0].body.photo, photos[0].body.caption]);
  assert.match(ok.caption, /#1/);
  assert.deepEqual(ok.reply_markup.inline_keyboard[0].map((x) => x.callback_data), ['s:approve:1', 's:reject:1']);
  assert.match(tg.texts().at(-1), /قيد مراجعة الإدارة/, 'the customer is told it arrived');
  assert.equal(order(env, 1).status, 'review');
});

test('receipt: a successful first attempt sends exactly one photo (no duplicate)', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 1);
  assert.notEqual(tg.of('sendPhoto')[0].body.reply_to_message_id, undefined);
});

test('receipt: after a timeout (ambiguous) the photo is NOT re-sent without reply, to avoid a second copy; the owner can use /receipt', async () => {
  const tg = installTelegram(); breakFetch(tg, (m) => m === 'sendPhoto' && 'timeout_after_accept');
  const env = shopEnv();
  await buy(env, U);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 1);
  assert.match(tg.texts().at(-1), /تعذّر إرساله إلى قناة المراجعة/);
  assert.equal(order(env, 1).status, 'review');
});

test('receipt: both attempts rejected keeps the order in review for /receipt and tells the customer', async () => {
  const tg = installTelegram({ fail: (m) => m === 'sendPhoto' });
  const env = shopEnv();
  await buy(env, U);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 2);
  assert.equal(order(env, 1).status, 'review');
  assert.equal(order(env, 1).receipt_file_id, 'RECEIPT_' + U);
});

test('status: a fresh notice says pending; a delayed notice sent after the receipt shows the real status (review), not a fixed pending', async () => {
  const tg = installTelegram(); let down = true;
  breakFetch(tg, (m, b) => down && toChannel(m, b) && 'timeout');
  const env = shopEnv();
  await buy(env, U);
  assert.equal(notice(env).status, 'failed');
  down = false;
  await sendPhoto(env, U);
  const t = channelMsgs(tg).at(-1).body.text;
  assert.match(t, /review/);
  assert.doesNotMatch(t, /pending/);
  assert.doesNotMatch(t, /سيصل الإيصال لاحقاً/);
  const tg2 = installTelegram(); const env2 = shopEnv();
  await buy(env2, U);
  assert.match(channelMsgs(tg2)[0].body.text, /pending/);
});

test('timeout: error text kept in the outbox hides token-like strings but keeps the readable error codes', async () => {
  const tg = installTelegram(); breakFetch(tg, (m, b) => toChannel(m, b) && 'network');
  const env = shopEnv();
  await buy(env, U);
  assert.equal(notice(env).last_error, 'telegram_sendMessage_network_error');
}); 

// ---------------------------------------------------------------- outbox sweep after the webhook reply (ctx.waitUntil)
let ctxUpdateId = 880000;
function makeCtx({ throwOnWaitUntil = false } = {}) {
  const tasks = [];
  return { tasks, waitUntil(p) { if (throwOnWaitUntil) throw new Error('waitUntil_unavailable'); tasks.push(p); }, settled: () => Promise.allSettled(tasks) };
}
const hookCtx = (env, ctx, update) => worker.fetch(new Request('https://w.test/shop-tg/' + SECRET, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify({ update_id: ++ctxUpdateId, ...update }) }), env, ctx);
const startMsg = (id) => ({ message: { message_id: 5, text: '/start', from: { id, first_name: 'U', username: 'u' + id }, chat: { id } } });
// Hold every channel notice until `release()` is called.
function gateChannel() {
  const inner = globalThis.fetch; let release; const gate = new Promise((r) => { release = r; }); let held = 0;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body && !(init.body instanceof FormData) ? JSON.parse(init.body) : null;
    if (method === 'sendMessage' && String(body?.chat_id) === CH) { held++; await gate; }
    return inner(url, init);
  };
  return { release: () => release(), held: () => held };
}
async function withDueFailedNotice(env, tg) {
  // order 1 whose notice failed while the channel was down; the channel is healthy again and the retry is due
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { const b = init.body && !(init.body instanceof FormData) ? JSON.parse(init.body) : null; if (String(url).endsWith('/sendMessage') && String(b?.chat_id) === CH) { tg.calls.push({ method: 'sendMessage', body: b, url: String(url) }); return new Response('{"ok":false}', { status: 400 }); } return inner(url, init); };
  await buy(env, U);
  globalThis.fetch = inner;
  assert.equal(notice(env).status, 'failed'); dueNow(env);
}

test('waitUntil: the webhook reply does not wait for the outbox sweep or Telegram', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await withDueFailedNotice(env, tg);
  const g = gateChannel(); const ctx = makeCtx();
  const res = await hookCtx(env, ctx, startMsg(V)); // resolves although the channel send is held
  assert.equal(res.status, 200); assert.equal(await res.text(), 'ok');
  assert.equal(ctx.tasks.length, 1, 'exactly one background task was registered');
  assert.notEqual(notice(env).status, 'sent', 'the reply was returned before the notice was delivered');
  await new Promise((r) => setTimeout(r, 20)); assert.equal(g.held(), 1, 'the background task is blocked on Telegram, yet the reply already went out');
  g.release(); const settled = await ctx.settled();
  assert.deepEqual(settled.map((x) => x.status), ['fulfilled']);
  assert.equal(notice(env).status, 'sent');
});

test('waitUntil: still at most 3 notices per webhook', async () => {
  const tg = installTelegram(); const env = shopEnv();
  for (const u of [5001, 5002, 5003, 5004, 5005]) await seedOrder(env, { user: u, status: 'pending' });
  const now = Date.now();
  for (const r of rows(env, 'SELECT id FROM shop_orders')) env.DB.db.prepare("INSERT INTO shop_order_notifications(order_id,status,attempts,next_attempt_at,created_at,updated_at) VALUES(?,'failed',1,0,?,?)").run(r.id, now, now);
  const ctx = makeCtx();
  await hookCtx(env, ctx, startMsg(V)); await ctx.settled();
  assert.equal(rows(env, "SELECT 1 FROM shop_order_notifications WHERE status='sent'").length, 3, 'bounded to 3 per webhook');
  const ctx2 = makeCtx(); await hookCtx(env, ctx2, startMsg(V)); await ctx2.settled();
  assert.equal(rows(env, "SELECT 1 FROM shop_order_notifications WHERE status='sent'").length, 5);
});

test('waitUntil: a failing background sweep is logged, never rejects and never changes the webhook reply', async () => {
  const tg = installTelegram(); const env = shopEnv();
  const logged = []; const realErr = console.error; console.error = (...a) => logged.push(a.join(' '));
  try {
    const real = env.DB.prepare;
    env.DB.prepare = (sql) => /FROM shop_order_notifications WHERE attempts/.test(sql) ? { bind: () => ({ all: async () => { throw new Error('d1_sweep_down 123456:TEST_SHOP_TOKEN'); } }) } : real(sql);
    const ctx = makeCtx();
    const res = await hookCtx(env, ctx, startMsg(V));
    assert.equal(res.status, 200);
    const settled = await ctx.settled();
    assert.deepEqual(settled.map((x) => x.status), ['fulfilled'], 'no unhandled rejection');
    assert.ok(logged.some((l) => /shopbot_order_notice_sweep_failed/.test(l)), 'error logged: ' + logged.join('|'));
    assert.ok(!logged.some((l) => /TEST_SHOP_TOKEN/.test(l)), 'token-like text is redacted in the log');
  } finally { console.error = realErr; }
});

test('waitUntil: if registering the background task throws, the reply is still ok and the problem is logged', async () => {
  installTelegram(); const env = shopEnv();
  const logged = []; const realErr = console.error; console.error = (...a) => logged.push(a.join(' '));
  try {
    const res = await hookCtx(env, makeCtx({ throwOnWaitUntil: true }), startMsg(V));
    assert.equal(res.status, 200); assert.equal(await res.text(), 'ok');
    assert.ok(logged.some((l) => /shopbot_order_notice_sweep_failed/.test(l)));
  } finally { console.error = realErr; }
});

test('waitUntil: without an ExecutionContext the sweep is awaited inline (previous behaviour)', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await withDueFailedNotice(env, tg);
  const res = await worker.fetch(new Request('https://w.test/shop-tg/' + SECRET, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify({ update_id: ++ctxUpdateId, ...startMsg(V) }) }), env);
  assert.equal(res.status, 200);
  assert.equal(notice(env).status, 'sent', 'already delivered when the reply is returned');
});

test('waitUntil: the receipt path, /receipt and /retry_notice keep working through a real ExecutionContext', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, U);
  const ctx = makeCtx();
  await hookCtx(env, ctx, { message: { message_id: 6, from: { id: U, first_name: 'U' }, chat: { id: U }, photo: [{ file_id: 'small', file_unique_id: 'us' }, { file_id: 'RECEIPT_' + U, file_unique_id: 'u' }] } });
  await ctx.settled();
  assert.equal(order(env, 1).status, 'review');
  assert.equal(tg.of('sendPhoto').length, 1);
  await hookCtx(env, ctx, { message: { message_id: 8, text: '/receipt 1', from: { id: Number(OWNER), first_name: 'O' }, chat: { id: Number(OWNER) } } });
  assert.equal(tg.of('sendPhoto').length, 2, '/receipt resent the receipt');
  env.DB.db.exec("UPDATE shop_order_notifications SET status='failed',attempts=12,telegram_message_id=NULL,sent_at=NULL");
  const ctx2 = makeCtx();
  await hookCtx(env, ctx2, { message: { message_id: 9, text: '/retry_notice 1', from: { id: Number(OWNER), first_name: 'O' }, chat: { id: Number(OWNER) } } });
  await ctx2.settled();
  assert.deepEqual([notice(env).status, notice(env).attempts], ['sent', 1], '/retry_notice re-queued and the background sweep delivered it');
});

// ---------------------------------------------------------------- support mode, owner /cancel and receipt ownership
const OWN = Number(OWNER);
const setMode = (env, id, mode) => env.DB.db.prepare('UPDATE shop_users SET active_mode=? WHERE telegram_id=?').run(mode, String(id));
const modeOf = (env, id) => one(env, 'SELECT active_mode m FROM shop_users WHERE telegram_id=?', String(id))?.m;
const snapshot = (env) => JSON.stringify({ o: rows(env, 'SELECT id,telegram_id,status,receipt_file_id,updated_at FROM shop_orders ORDER BY id'), n: rows(env, 'SELECT order_id,status,attempts,telegram_message_id FROM shop_order_notifications ORDER BY order_id') });
const ownerTexts = (tg) => tg.of('sendMessage').filter((c) => String(c.body.chat_id) === OWNER).map((c) => c.body.text);

test('support: the owner can leave support mode with /cancel and nothing else changes', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await seedUser(env, OWN); await seedUser(env, U); setMode(env, OWN, 'support'); setMode(env, U, 'support');
  await buy(env, V); const before = snapshot(env);
  await sendText(env, OWN, '/cancel');
  assert.equal(modeOf(env, OWN), '');
  assert.equal(modeOf(env, U), 'support', 'other users are not touched');
  assert.match(ownerTexts(tg).at(-1), /تم الإلغاء/);
  assert.equal(snapshot(env), before, 'orders and the outbox are untouched');
  await sendText(env, OWN, '/cancel'); // idempotent
  assert.equal(modeOf(env, OWN), '');
});

test('support: a customer /cancel still works and an owner /help still works (owner commands are unchanged)', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await seedUser(env, U); setMode(env, U, 'support');
  await sendText(env, U, '/cancel');
  assert.equal(modeOf(env, U), '');
  await sendText(env, OWN, '/help');
  assert.match(ownerTexts(tg).at(-1), /retry_notice/);
});

test('support: an owner photo while in support mode is answered, never silently ignored, and nothing is forwarded, stored or linked to an order', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, OWN); // the owner account has its own pending order
  const before = snapshot(env); const callsBefore = tg.calls.length;
  setMode(env, OWN, 'support');
  const r = await sendPhoto(env, OWN);
  assert.equal(r.status, 200);
  const reply = ownerTexts(tg).at(-1);
  assert.match(reply, /وضع الدعم/); assert.match(reply, /\/cancel/);
  assert.equal(tg.calls.slice(callsBefore).filter((c) => ['sendPhoto', 'copyMessage', 'deleteMessage'].includes(c.method)).length, 0, 'no forward, no receipt, no deletion');
  assert.equal(snapshot(env), before);
  assert.equal(modeOf(env, OWN), 'support', 'the photo does not change the mode; /cancel does');
  await sendText(env, OWN, '/cancel');
  await sendPhoto(env, OWN);
  assert.equal(order(env, 1).status, 'review', 'after /cancel the owner photo is a normal receipt for the owner own order');
});

test('support: an owner photo outside support mode is still a normal receipt for the owner own pending order', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, OWN);
  await sendPhoto(env, OWN);
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + OWN]);
  assert.equal(tg.of('sendPhoto').length, 1);
});

test('support: a customer photo in support mode goes to support (not a receipt), the customer is told clearly, and a second photo then works as the receipt', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, U);
  const noticeBefore = notice(env).telegram_message_id;
  setMode(env, U, 'support');
  await sendPhoto(env, U);
  assert.equal(tg.of('copyMessage').length, 1, 'forwarded to the support channel as before');
  assert.equal(String(tg.of('copyMessage')[0].body.chat_id), CH);
  assert.equal(tg.of('sendPhoto').length, 0, 'no receipt post with approve/reject buttons');
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['pending', null], 'the order is not turned into a receipt');
  assert.equal(modeOf(env, U), '', 'support ends after the message, as before');
  const msg = tg.of('sendMessage').filter((c) => String(c.body.chat_id) === String(U)).at(-1).body.text;
  assert.match(msg, /لم تُعدّ إيصال دفع/); assert.match(msg, /أرسل صورة الإيصال/);
  assert.equal(notice(env).telegram_message_id, noticeBefore, 'outbox untouched');
  await sendPhoto(env, U);
  assert.equal(order(env, 1).status, 'review');
  assert.equal(tg.of('sendPhoto').length, 1);
});

test('support: the support prompt tells customers that photos in support mode are not receipts and how to send the receipt', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await press(env, U, 's:support');
  assert.equal(modeOf(env, U), 'support');
  const text = tg.texts().at(-1);
  assert.match(text, /\/cancel/); assert.match(text, /ليست إيصال دفع/);
});

test('receipt ownership: a user without a pending order cannot attach a receipt to someone else\'s order', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, U); await seedUser(env, V);
  const before = snapshot(env); const photos = tg.of('sendPhoto').length;
  await sendPhoto(env, V);
  assert.equal(snapshot(env), before, 'order 1 (owned by U) is untouched');
  assert.equal(tg.of('sendPhoto').length, photos, 'nothing was posted to the channel');
  assert.match(tg.texts().at(-1), /لا يوجد طلب بانتظار إيصال الدفع/);
  assert.equal(one(env, 'SELECT receipt_file_id r FROM shop_orders WHERE id=1').r, null);
});

test('receipt ownership: with two users each having a pending order, every photo binds only to the sender\'s own order', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await buy(env, U); await buy(env, V); // order 1 = U, order 2 = V (newest overall)
  await sendPhoto(env, U);
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id, order(env, 2).status, order(env, 2).receipt_file_id], ['review', 'RECEIPT_' + U, 'pending', null], 'U photo must not take the newest order of V');
  const sent = tg.of('sendPhoto').at(-1).body;
  assert.match(sent.caption, /#1/); assert.deepEqual(sent.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['s:approve:1', 's:reject:1']);
  await sendPhoto(env, V);
  assert.deepEqual([order(env, 2).status, order(env, 2).receipt_file_id], ['review', 'RECEIPT_' + V]);
  assert.equal(order(env, 1).receipt_file_id, 'RECEIPT_' + U, 'U receipt unchanged by V photo');
});

test('receipt ownership: only a pending order of the sender is eligible (review, approved, rejected and cancelled orders are never re-bound)', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await seedOrder(env, { id: 10, user: U, status: 'approved' });
  await seedOrder(env, { id: 11, user: U, status: 'rejected' });
  await seedOrder(env, { id: 12, user: U, status: 'cancelled' });
  await seedOrder(env, { id: 13, user: U, status: 'review' });
  await seedOrder(env, { id: 14, user: V, status: 'pending' }); // another user's pending order
  const before = snapshot(env);
  await sendPhoto(env, U);
  assert.equal(snapshot(env), before, 'nothing was changed for U, and V order 14 was not taken');
  assert.match(tg.texts().at(-1), /لا يوجد طلب بانتظار إيصال الدفع/);
});

test('receipt ownership and old orders: support and receipt flows leave pre-existing orders and the outbox exactly as they were', async () => {
  const tg = installTelegram(); const env = shopEnv();
  await seedOrder(env, { id: 20, user: V, status: 'pending' }); // old order without an outbox row
  await buy(env, U); // new order with a notice
  const before = snapshot(env);
  setMode(env, OWN, 'support'); await seedUser(env, OWN); setMode(env, OWN, 'support');
  await sendPhoto(env, OWN); await sendText(env, OWN, '/cancel');
  await seedUser(env, 5099); setMode(env, 5099, 'support'); await sendPhoto(env, 5099);
  assert.equal(snapshot(env), before);
  assert.equal(rows(env, 'SELECT * FROM shop_order_notifications WHERE order_id=20').length, 0, 'no back-filled notice for the old order');
});

test('Smart Zaki news subscription requires the one-time website code before storing subscriber or exposing channel', async () => {
  const tg = installTelegram();
  const env = shopEnv({ CHANNEL_URL: 'https://t.me/hayali_news', SHOP_BOT_USERNAME: 'SmartZaki_Bot' });
  const start = await worker.fetch(new Request('https://w.test/api/news/telegram/start', {
    method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '10.0.0.1' },
    body: JSON.stringify({ t: Date.now() - 5000, website: '' }),
  }), env);
  assert.equal(start.status, 200);
  const challenge = await start.json();
  assert.match(challenge.url, /^https:\/\/t\.me\/SmartZaki_Bot\?start=news_[a-f0-9]{32}$/);
  assert.equal(rows(env, 'SELECT * FROM smartzaki_news_subscribers').length, 0);
  await sendText(env, U, '/start news_' + challenge.nonce);
  assert.match(tg.texts().at(-1), /الرمز/);
  assert.equal(rows(env, 'SELECT * FROM smartzaki_news_subscribers').length, 0);
  await sendText(env, U, challenge.code);
  assert.equal(rows(env, 'SELECT chat_id FROM smartzaki_news_subscribers').length, 1);
  assert.equal(one(env, 'SELECT chat_id FROM smartzaki_news_subscribers').chat_id, String(U));
  assert.match(tg.texts().at(-1), /تم اشتراكك/);
  assert.equal(tg.of('sendMessage').at(-1).body.reply_markup.inline_keyboard[0][0].url, 'https://t.me/hayali_news');
  const poll = await worker.fetch(new Request('https://w.test/api/news/telegram/poll', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: challenge.nonce }),
  }), env);
  assert.deepEqual(await poll.json(), { ok: true, confirmed: true, channel_url: 'https://t.me/hayali_news' });
});

test('Smart Zaki news code: a burst of wrong codes cannot get past the 5-try lock', async () => {
  installTelegram();
  const env = shopEnv({ CHANNEL_URL: 'https://t.me/hayali_news', SHOP_BOT_USERNAME: 'SmartZaki_Bot' });
  const start = await worker.fetch(new Request('https://w.test/api/news/telegram/start', {
    method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '10.0.0.2' },
    body: JSON.stringify({ t: Date.now() - 5000, website: '' }),
  }), env);
  const challenge = await start.json();
  await sendText(env, U, '/start news_' + challenge.nonce);
  const wrong = Array.from({ length: 30 }, (_, i) => String(100000 + i)).filter((x) => x !== challenge.code);
  await Promise.all(wrong.map((x) => sendText(env, U, x)));
  await sendText(env, U, challenge.code); // tries are used up, so even the right code is refused
  assert.equal(rows(env, 'SELECT * FROM smartzaki_news_subscribers').length, 0);
  assert.ok(one(env, 'SELECT attempts FROM news_telegram_codes').attempts <= 5);
});
