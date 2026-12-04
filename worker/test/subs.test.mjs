import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, post, say } from './helpers.mjs';

test('email news subscription endpoint is retired; account email login remains separate', async () => {
  const { env } = setup();
  const res = await post(env, '/api/subscribe', { email: 'x@test.com' });
  assert.equal(res.status, 410);
  assert.equal((await res.json()).error, 'telegram_only');
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM subscribers WHERE channel='email'").get().n, 0);
});

test('legacy news bot /start no longer creates a direct subscription', async () => {
  const { env, tgCalls } = setup();
  await say(env, '/start', 555);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM subscribers WHERE channel='telegram'").get().n, 0);
  assert.match(tgCalls('sendMessage')[0].body.text, /Smart Zaki/);
  await say(env, '/stop', 555);
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM subscribers').get().n, 0);
});

test('old news bot never reveals the channel before the Smart Zaki code confirmation', async () => {
  const { env, tgCalls } = setup();
  env.CHANNEL_URL = 'https://t.me/hayali_news';
  await say(env, '/start', 556);
  assert.equal(tgCalls('sendMessage')[0].body.reply_markup, undefined);
});
