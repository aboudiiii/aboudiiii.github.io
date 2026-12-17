import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, post, get, old, say } from './helpers.mjs';

const codeFrom = (mails) => /(\d{6})/.exec(mails()[mails().length - 1].body.htmlContent)[1];

async function login(ctx, email = 'a@test.com') {
  await post(ctx.env, '/api/auth/request', { email, t: old() });
  const r = await post(ctx.env, '/api/auth/verify', { email, code: codeFrom(ctx.mails) });
  return (await r.json()).token;
}

test('public news channel link is returned only when a valid Telegram channel URL is configured', async () => {
  const ctx = setup();
  const absent = await get(ctx.env, '/api/news/channel');
  assert.deepEqual(await absent.json(), { ok: true, channel_url: '' });
  ctx.env.CHANNEL_URL = 'https://t.me/hayali_news';
  const present = await get(ctx.env, '/api/news/channel');
  assert.deepEqual(await present.json(), { ok: true, channel_url: 'https://t.me/hayali_news' });
  ctx.env.CHANNEL_URL = 'javascript:alert(1)';
  const unsafe = await get(ctx.env, '/api/news/channel');
  assert.deepEqual(await unsafe.json(), { ok: true, channel_url: '' });
});

test('email code login -> my purchases -> logout', async () => {
  const ctx = setup();
  await post(ctx.env, '/api/orders', { code: 'A1', items: ['y', 'n'], email: 'a@test.com', total_usd: 10, paid_at: 1700000000000 }, { headers: { 'X-Bot-Key': 'botkey' } });
  await post(ctx.env, '/api/orders', { code: 'Z9', items: ['x'], email: 'other@test.com' }, { headers: { 'X-Bot-Key': 'botkey' } });
  const token = await login(ctx);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(ctx.env.DB.db.prepare('SELECT COUNT(*) n FROM sessions WHERE token_hash = ?').get(token).n, 0); // only a hash is stored
  const me = await (await get(ctx.env, '/api/me', { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.equal(me.email, 'a@test.com');
  assert.equal(me.orders.length, 1);
  assert.deepEqual(me.orders[0].items.sort(), ['n', 'y']);
  assert.equal((await get(ctx.env, '/api/me')).status, 401);
  await post(ctx.env, '/api/auth/logout', {}, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await get(ctx.env, '/api/me', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
});

test('wrong code is rejected and locks after 5 attempts; code is single use', async () => {
  const ctx = setup();
  await post(ctx.env, '/api/auth/request', { email: 'b@test.com', t: old() });
  const good = codeFrom(ctx.mails);
  const wrong = good === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await post(ctx.env, '/api/auth/verify', { email: 'b@test.com', code: wrong })).status, 400);
  assert.equal((await post(ctx.env, '/api/auth/verify', { email: 'b@test.com', code: good })).status, 400); // locked
  const c2 = setup();
  await post(c2.env, '/api/auth/request', { email: 'c@test.com', t: old() });
  const ok = codeFrom(c2.mails);
  assert.equal((await post(c2.env, '/api/auth/verify', { email: 'c@test.com', code: ok })).status, 200);
  assert.equal((await post(c2.env, '/api/auth/verify', { email: 'c@test.com', code: ok })).status, 400);
});

test('expired code, bad email, bots, cooldown and rate limits', async () => {
  const ctx = setup();
  assert.equal((await post(ctx.env, '/api/auth/request', { email: 'nope', t: old() })).status, 400);
  assert.equal((await post(ctx.env, '/api/auth/request', { email: 'a@test.com', t: Date.now() })).status, 429);
  assert.equal((await post(ctx.env, '/api/auth/request', { email: 'a@test.com', website: 'x', t: old() })).status, 200);
  assert.equal(ctx.mails().length, 0);
  await post(ctx.env, '/api/auth/request', { email: 'a@test.com', t: old() });
  await post(ctx.env, '/api/auth/request', { email: 'a@test.com', t: old() }); // within 60s: no second mail
  assert.equal(ctx.mails().length, 1);
  ctx.env.DB.db.prepare('UPDATE login_codes SET expires_at = 1').run();
  assert.equal((await post(ctx.env, '/api/auth/verify', { email: 'a@test.com', code: codeFrom(ctx.mails) })).status, 400);
  for (let i = 0; i < 6; i++) await post(ctx.env, '/api/auth/request', { email: `u${i}@test.com`, t: old() }, { ip: '9.9.9.9' });
  assert.equal((await post(ctx.env, '/api/auth/request', { email: 'late@test.com', t: old() }, { ip: '9.9.9.9' })).status, 429);
});

test('same answer whether or not the email has orders (no account enumeration)', async () => {
  const ctx = setup();
  await post(ctx.env, '/api/orders', { code: 'K1', items: ['y'], email: 'known@test.com' }, { headers: { 'X-Bot-Key': 'botkey' } });
  const a = await (await post(ctx.env, '/api/auth/request', { email: 'known@test.com', t: old() })).json();
  const b = await (await post(ctx.env, '/api/auth/request', { email: 'unknown@test.com', t: old() }, { ip: '8.8.8.8' })).json();
  assert.deepEqual(a, b);
});

test('Smart Zaki ShopBot webhook completes website Telegram login and loads Telegram-linked purchases', async () => {
  const { shopEnv, installTelegram, sendText } = await import('./shop-helpers.mjs');
  const env = shopEnv({ BOT_API_KEY: 'botkey' });
  const tg = installTelegram();
  await post(env, '/api/orders', { code: 'SMART-ZAKI-1', items: ['y'], telegram_id: 777, total_usd: 3.33 }, { headers: { 'X-Bot-Key': 'botkey' } });
  const start = await post(env, '/api/auth/tg/start', { t: old() });
  assert.equal(start.status, 200);
  const { s, c: code } = await start.json();
  assert.match(s, /^[a-f0-9]{32}$/);
  assert.match(code, /^\d{6}$/);
  await sendText(env, 777, '/start login_' + s);
  assert.match(tg.texts().at(-1), /الرمز/);
  assert.equal((await (await post(env, '/api/auth/tg/poll', { s })).json()).pending, true);
  await sendText(env, 777, code);
  assert.match(tg.texts().at(-1), /تم تأكيد الدخول/);
  const result = await (await post(env, '/api/auth/tg/poll', { s })).json();
  assert.equal(result.email, 'tg:777');
  const me = await (await get(env, '/api/me', { headers: { Authorization: 'Bearer ' + result.token } })).json();
  assert.equal(me.email, 'tg:777');
  assert.equal(me.orders.length, 1);
  assert.deepEqual(me.orders[0].items, ['y']);
});

test('Telegram login: start -> bot /start login_<s> -> type the on-site code -> poll gives a session', async () => {
  const ctx = setup();
  await post(ctx.env, '/api/orders', { code: 'T1', items: ['y'], telegram_id: 777, total_usd: 3.33 }, { headers: { 'X-Bot-Key': 'botkey' } });
  const { s, c } = await (await post(ctx.env, '/api/auth/tg/start', { t: old() })).json();
  assert.match(s, /^[a-f0-9]{32}$/);
  assert.match(c, /^\d{6}$/);
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
  await say(ctx.env, '/start login_' + s, 777);
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true); // tapping the link alone is not enough
  await say(ctx.env, c, 777);
  const r = await (await post(ctx.env, '/api/auth/tg/poll', { s })).json();
  assert.equal(r.email, 'tg:777');
  const me = await (await get(ctx.env, '/api/me', { headers: { Authorization: 'Bearer ' + r.token } })).json();
  assert.equal(me.orders.length, 1);
  assert.equal((await post(ctx.env, '/api/auth/tg/poll', { s })).status, 400); // single use
  assert.equal((await post(ctx.env, '/api/auth/tg/poll', { s: 'a'.repeat(32) })).status, 400);
});

test('Telegram login phishing: a victim who only taps the attacker link never gives the attacker a session', async () => {
  const ctx = setup();
  const { s, c } = await (await post(ctx.env, '/api/auth/tg/start', { t: old() })).json(); // attacker's page
  await say(ctx.env, '/start login_' + s, 111); // victim (here: the owner) taps the link and presses Start
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
  await say(ctx.env, '123456', 111); // victim cannot know the code
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
  await say(ctx.env, c, 222); // a different chat knowing the code cannot complete the victim's login
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
  for (let i = 0; i < 5; i++) await say(ctx.env, String(111111 + i), 111);
  await say(ctx.env, c, 111); // too many wrong attempts: even the right code is refused
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
});

test('worker refuses to run without RATE_SALT (fail closed)', async () => {
  const { salt } = await import('../src/util.js');
  assert.throws(() => salt({}), /RATE_SALT/);
  assert.equal(salt({ RATE_SALT: 'x' }), 'x');
});

test('parallel wrong guesses cannot get past the 5-attempt lock (no read-then-write race)', async () => {
  const ctx = setup();
  await post(ctx.env, '/api/auth/request', { email: 'race@test.com', t: old() });
  const good = codeFrom(ctx.mails);
  const wrongs = Array.from({ length: 40 }, (_, i) => String(100000 + i)).filter((c) => c !== good).slice(0, 30);
  // A burst of 30 wrong guesses plus the right one, all at the same moment.
  const res = await Promise.all([...wrongs, good].map((code, i) => post(ctx.env, '/api/auth/verify', { email: 'race@test.com', code }, { ip: '10.0.0.' + i })));
  const attempts = ctx.env.DB.db.prepare('SELECT attempts FROM login_codes WHERE email = ?').get('race@test.com')?.attempts;
  assert.ok(attempts === undefined || attempts <= 5, `only 5 guesses may be checked, ${attempts} were`);
  assert.equal(res.at(-1).status, 400, 'the right code sent after 5 wrong ones in the same burst must be refused');
});

test('code checks are also limited per IP, across emails', async () => {
  const ctx = setup();
  let last;
  for (let i = 0; i < 31; i++) last = await post(ctx.env, '/api/auth/verify', { email: `x${i}@test.com`, code: '123456' }, { ip: '7.7.7.7' });
  assert.equal(last.status, 429);
  assert.equal((await post(ctx.env, '/api/auth/verify', { email: 'x0@test.com', code: '123456' }, { ip: '8.8.8.8' })).status, 400);
});

test('Telegram login: a burst of wrong codes from the bound chat cannot get past the 5-try lock', async () => {
  const ctx = setup();
  const { s, c } = await (await post(ctx.env, '/api/auth/tg/start', { t: old() })).json();
  await say(ctx.env, '/start login_' + s, 777);
  const wrong = Array.from({ length: 30 }, (_, i) => String(100000 + i)).filter((x) => x !== c);
  await Promise.all(wrong.map((x) => say(ctx.env, x, 777)));
  await say(ctx.env, c, 777); // even the right code is refused once the tries are used up
  assert.equal((await (await post(ctx.env, '/api/auth/tg/poll', { s })).json()).pending, true);
  const row = ctx.env.DB.db.prepare("SELECT attempts FROM login_codes WHERE email LIKE 'tgq:%'").get();
  assert.ok(row.attempts <= 5, 'attempts=' + row.attempts);
});
