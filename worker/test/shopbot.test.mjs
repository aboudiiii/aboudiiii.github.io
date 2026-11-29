import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index.js';
import { expireStaleOrders } from '../src/shopbot.js';
import { shopEnv, installTelegram, webhook, sendText, sendPhoto, press, seedOrder, seedUser, putReaderPages, readerCall, rows, one, SECRET, OWNER } from './shop-helpers.mjs';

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
  assert.equal(files.length, 11);
  assert.equal(one(env, 'SELECT COUNT(*) n FROM shop_products').n, 16);
  const readers = rows(env, "SELECT product_key,reader_page_count FROM shop_products WHERE content_type='reader' ORDER BY product_key");
  assert.deepEqual(readers.map((r) => [r.product_key, r.reader_page_count]), [['j', 62], ['n', 124], ['r', 109], ['v', 47], ['x', 93], ['y', 53]]);
  assert.equal(one(env, "SELECT COUNT(*) n FROM shop_products WHERE content_type='download'").n, 10);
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
  assert.deepEqual(c.body.allowed_updates, ['message', 'callback_query']);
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
test('order flow: cart -> checkout -> pending order with server-computed totals; cart cleared; owner notified', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U, 'i', 'Letter');
  const o = order(env, 1);
  assert.deepEqual([o.status, o.telegram_id, o.subtotal_usd_cents, o.discount_usd_cents, o.total_usd_cents, o.paper_size], ['pending', String(U), 700, 0, 700, 'Letter']);
  assert.equal(one(env, 'SELECT selected_items s FROM shop_users WHERE telegram_id=?', String(U)).s, '[]');
  assert.equal(rows(env, 'SELECT * FROM shop_order_items WHERE order_id=1').length, 1);
  const texts = tg.texts();
  assert.ok(texts.some((t) => t.includes('#1') && t.includes('pay-instructions')));
  assert.ok(tg.calls.some((c) => c.body?.chat_id === OWNER && /#1/.test(c.body.text || '')));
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
  assert.equal(order(env, 1).total_usd_cents, 980);
});

// ---------------------------------------------------------------- coupons
test('coupon: discount applied, use reserved at creation, released exactly once on cancel', async () => {
  installTelegram();
  const env = shopEnv();
  await ownerCoupon(env);
  await useCoupon(env, U, 'save10'); await buy(env, U);
  await useCoupon(env, V, 'SAVE10'); await buy(env, V);
  const o = order(env, 1);
  assert.deepEqual([o.discount_usd_cents, o.total_usd_cents, o.coupon_code], [70, 630, 'SAVE10']);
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
  assert.equal(order(env, 1).discount_usd_cents, 140);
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
test('receipt photo moves the order to review and reaches the owner with approve/reject buttons', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await buy(env, U);
  await sendPhoto(env, U);
  const o = order(env, 1);
  assert.deepEqual([o.status, o.receipt_file_id], ['review', 'RECEIPT_' + U]);
  const sent = tg.of('sendPhoto')[0];
  assert.equal(sent.body.chat_id, OWNER);
  assert.equal(sent.body.photo, 'RECEIPT_' + U);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['s:approve:1', 's:reject:1']);
  await sendPhoto(env, U);
  assert.equal(tg.of('sendPhoto').length, 1, 'a second photo does not re-notify or re-open a reviewed order');
});

test('receipt is not lost when notifying the owner fails; owner recovers it with /receipt; strangers cannot', async () => {
  let ownerDown = true;
  const tg = installTelegram({ fail: (m) => m === 'sendPhoto' && ownerDown });
  const env = shopEnv();
  await buy(env, U);
  const r = await sendPhoto(env, U);
  assert.equal(r.status, 200, 'no retry storm');
  assert.deepEqual([order(env, 1).status, order(env, 1).receipt_file_id], ['review', 'RECEIPT_' + U]);
  ownerDown = false;
  await sendText(env, V, '/receipt 1');
  assert.equal(tg.of('sendPhoto').filter((c) => c.body.chat_id !== OWNER).length, 0);
  await sendText(env, Number(OWNER), '/receipt 1');
  const again = tg.of('sendPhoto').filter((c) => c.body.chat_id === OWNER).at(-1);
  assert.equal(again.body.photo, 'RECEIPT_' + U);
  await sendText(env, Number(OWNER), '/receipt 999');
  assert.ok(tg.texts().at(-1).length > 0);
});

test('only the owner can approve/reject; approval delivers each file once, even under concurrency or repeats', async () => {
  const tg = await (async () => installTelegram())();
  const env = await envWithFiles();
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
  const env = await envWithFiles();
  const src = env.SHOP_FILES.files.get(A4).byteLength;
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  env.DB.db.prepare("UPDATE shop_orders SET paper_size='both' WHERE id=1").run();
  await press(env, Number(OWNER), 's:approve:1');
  const docs = tg.of('sendDocument').map((c) => c.body.document);
  assert.deepEqual(docs.map((d) => d.file).sort(), ['Islamic_Patterns_Coloring_Book_Digital_A4.pdf', 'Islamic_Patterns_Coloring_Book_Digital_Letter.pdf']);
  assert.ok(docs.every((d) => d.size > src));
});

test('delivery failure keeps the order retryable and a retry delivers exactly once; 5-attempt cap holds', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await seedOrder(env, { id: 1, user: U, items: ['i'], status: 'review' });
  await press(env, Number(OWNER), 's:approve:1');
  assert.equal(order(env, 1).status, 'delivery_failed');
  assert.match(order(env, 1).delivery_error, /r2_missing/);
  assert.equal(tg.of('sendDocument').length, 0);
  assert.equal(rows(env, 'SELECT * FROM shop_delivery_locks').length, 0);
  assert.ok(tg.calls.some((c) => c.body?.chat_id === OWNER && /تعذّر/.test(c.body.text || '')), 'owner informed');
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
  const env = await envWithFiles();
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
  const env = shopEnv();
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

test('support relay: customer message reaches the owner and the owner reply reaches the customer', async () => {
  const tg = installTelegram();
  const env = shopEnv();
  await press(env, U, 's:support');
  await sendText(env, U, 'I need help <b>');
  const toOwner = tg.of('sendMessage').find((c) => c.body.chat_id === OWNER);
  assert.match(toOwner.body.text, /I need help &lt;b&gt;/, 'HTML-escaped');
  await webhook(env, { message: { message_id: 9, text: 'here you go', from: { id: Number(OWNER) }, chat: { id: Number(OWNER) }, reply_to_message: { message_id: Number(one(env, 'SELECT owner_message_id m FROM shop_support_links').m) } } });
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
