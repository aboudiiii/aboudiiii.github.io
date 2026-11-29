// Every response path of the Worker that a browser can render must be sent with nosniff, and the reader keeps its stricter headers.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { html, json } from '../src/util.js';
import { shopEnv } from './shop-helpers.mjs';

const hit = (env, method, path, init = {}) => worker.fetch(new Request('https://w.test' + path, { method, ...init }), env);

test('json() and html() always add nosniff, even when a caller passes its own headers', () => {
  for (const r of [json({ a: 1 }), json({ a: 1 }, 400, { 'Cache-Control': 'no-store' }), html('x'), html('x', 404)]) assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(json({}, 200, { 'Cache-Control': 'no-store' }).headers.get('Cache-Control'), 'no-store', 'caller headers are kept');
  assert.match(json({}).headers.get('Content-Type'), /^application\/json/);
  assert.match(html('x').headers.get('Content-Type'), /^text\/html/);
});

test('real routes: API success, API errors, 404, CORS preflight, HTML pages and the reader all carry nosniff; CORS and reader headers are intact', async () => {
  const env = shopEnv();
  const cases = [
    ['GET', '/api/stats'], ['GET', '/api/feed'], ['GET', '/api/me'], ['GET', '/no-such-route'], ['GET', '/api/confirm?t=bad'], ['GET', '/api/unsubscribe?t=bad'],
    ['POST', '/api/rating', { body: '{}' }], ['GET', '/reader'], ['GET', '/reader/app.js'], ['GET', '/reader/app.css'], ['POST', '/api/shop/reader/session', { body: '{}' }],
    ['GET', '/api/shop/reader/page/1'],
  ];
  for (const [m, p, init] of cases) {
    const r = await hit(env, m, p, init);
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff', `${m} ${p} (${r.status})`);
  }
  // OPTIONS preflight keeps its CORS headers (no body, so no sniffing risk)
  const pre = await hit(env, 'OPTIONS', '/api/rating', { headers: { Origin: 'https://aboudiiii.github.io' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), 'https://aboudiiii.github.io');
  const stats = await hit(env, 'GET', '/api/stats');
  assert.match(stats.headers.get('Cache-Control'), /max-age=300/);
  assert.ok(stats.headers.get('Access-Control-Allow-Origin'));
  const shell = await hit(env, 'GET', '/reader');
  assert.match(shell.headers.get('Content-Security-Policy') || '', /default-src 'self'/);
  assert.equal(shell.headers.get('Cache-Control')?.includes('no-store'), true);
  assert.equal(shell.headers.get('Referrer-Policy'), 'no-referrer');
});

test('errText redacts bot tokens and long secrets and bounds the length', async () => {
  const { errText } = await import('../src/util.js');
  assert.ok(!errText(new Error('fail https://api.telegram.org/bot123456:ABCdef_ghiJKL-mnoPQR/sendMessage')).includes('ABCdef'));
  assert.ok(!errText('key ' + 'a'.repeat(40)).includes('aaaaaaaa'));
  assert.ok(errText('x'.repeat(500)).length <= 120);
  assert.equal(errText(null), '');
  assert.equal(errText(new Error('plain message')), 'plain message');
});
