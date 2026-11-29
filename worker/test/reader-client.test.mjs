// Runs the real reader client script (served at /reader/app.js) against a minimal fake DOM and scripted server answers,
// to check what the customer sees when a page is empty/missing, rate limited, or the session expires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readerAsset } from '../src/reader.js';

const JS = await readerAsset('js').text();
const resp = (status, { json, text = '', blob = {} } = {}) => ({ ok: status < 400, status, json: async () => json ?? {}, text: async () => text, blob: async () => blob });
const SESSION = (over = {}) => resp(200, { json: { ok: true, token: 'T'.repeat(72), pageCount: 3, title: 'Book', label: '@buyer', ...over } });
const PAGE_OK = () => resp(200, { blob: { size: 10 } });
const NOT_READY = () => resp(404, { text: 'page not ready' });

async function run({ answers, initData = 'signed', search = '?order=1&product=y' }) {
  const ids = ['status', 'page', 'count', 'mark', 'title', 'prev', 'next'];
  const els = Object.fromEntries(ids.map((id) => [id, { id, textContent: '', disabled: false, hidden: false, dataset: {}, style: {}, children: [], onclick: null, src: '', appendChild(c) { this.children.push(c); } }]));
  const calls = [];
  const queue = [...answers];
  const fetch = async (url, init = {}) => { calls.push({ url, method: init.method || 'GET' }); const next = queue.shift(); assert.ok(next, 'unexpected extra fetch: ' + url); return next(url, init); };
  const document = { getElementById: (id) => els[id], createElement: () => ({ style: {}, textContent: '' }), addEventListener() {} };
  const window = { Telegram: initData === null ? undefined : { WebApp: { initData, ready() {}, expand() {} } } };
  const URLstub = { createObjectURL: () => 'blob:fake', revokeObjectURL() {} };
  new Function('window', 'document', 'location', 'fetch', 'URL', JS)(window, document, { search }, fetch, URLstub);
  const settle = () => new Promise((r) => setTimeout(r, 15));
  await settle();
  return { els, calls, settle, queue };
}

test('happy path: first page shown, counter and navigation set, licence label tiled from the server value', async () => {
  const { els, calls } = await run({ answers: [() => SESSION(), PAGE_OK] });
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url), ['POST /api/shop/reader/session', 'GET /api/shop/reader/page/1']);
  assert.equal(els.status.textContent, '');
  assert.equal(els.page.hidden, false);
  assert.equal(els.count.textContent, '1 / 3');
  assert.equal(els.title.textContent, 'Book');
  assert.deepEqual([els.prev.disabled, els.next.disabled], [true, false]);
  assert.equal(els.mark.children.length, 4);
  assert.ok(els.mark.children.every((c) => c.textContent.includes('@buyer')));
});

test('an empty/missing page shows a clear message, hides the image, keeps navigation, and does NOT reopen the session', async () => {
  const { els, calls, settle } = await run({ answers: [() => SESSION(), NOT_READY, PAGE_OK] });
  assert.equal(calls.length, 2, 'no session retry for a page problem');
  assert.match(els.status.textContent, /غير متاحة حالياً/);
  assert.doesNotMatch(els.status.textContent, /انتهت الجلسة/, 'not mislabelled as an expired session');
  assert.equal(els.page.hidden, true);
  assert.equal(els.count.textContent, '1 / 3');
  assert.equal(els.next.disabled, false, 'the reader can move on to the next page');
  els.next.onclick(); await settle();
  assert.equal(calls.at(-1).url, '/api/shop/reader/page/2');
  assert.equal(els.status.textContent, '');
  assert.equal(els.page.hidden, false);
  assert.equal(els.count.textContent, '2 / 3');
});

test('an expired session is renewed once, transparently', async () => {
  const { els, calls, settle } = await run({ answers: [() => SESSION(), PAGE_OK, () => resp(403, { text: 'forbidden' }), () => SESSION(), PAGE_OK] });
  els.next.onclick(); await settle();
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url), ['POST /api/shop/reader/session', 'GET /api/shop/reader/page/1', 'GET /api/shop/reader/page/2', 'POST /api/shop/reader/session', 'GET /api/shop/reader/page/2']);
  assert.equal(els.status.textContent, '');
  assert.equal(els.count.textContent, '2 / 3');
});

test('renewal happens only once: if the page is still refused the customer gets the expired-session message and no loop', async () => {
  const { els, calls, settle } = await run({ answers: [() => SESSION(), PAGE_OK, () => resp(403, { text: 'forbidden' }), () => SESSION(), () => resp(404, { text: 'not found' })] });
  els.next.onclick(); await settle();
  assert.equal(calls.filter((c) => c.method === 'POST').length, 2, 'exactly one renewal');
  assert.match(els.status.textContent, /انتهت الجلسة/);
  assert.deepEqual([els.prev.disabled, els.next.disabled], [true, true]);
});

test('when the renewal itself is refused (no purchase / rate limited) the specific message is kept', async () => {
  const noPurchase = await run({ answers: [() => SESSION(), PAGE_OK, () => resp(403, { text: 'forbidden' }), () => resp(403, { json: { ok: false, error: 'purchase_not_found' } })] });
  noPurchase.els.next.onclick(); await noPurchase.settle();
  assert.match(noPurchase.els.status.textContent, /لا يوجد شراء مؤكد/);
  const limited = await run({ answers: [() => SESSION(), PAGE_OK, () => resp(403, { text: 'forbidden' }), () => resp(429, { json: { ok: false, error: 'rate_limited' } })] });
  limited.els.next.onclick(); await limited.settle();
  assert.match(limited.els.status.textContent, /محاولات كثيرة/);
});

test('rate limited (429) page request: clear message, navigation kept, no session churn', async () => {
  const { els, calls } = await run({ answers: [() => SESSION(), () => resp(429, { text: 'too many requests' })] });
  assert.equal(calls.length, 2);
  assert.match(els.status.textContent, /تصفح سريع/);
  assert.equal(els.next.disabled, false);
});

test('session creation errors are explained: not ready, no purchase, outside Telegram, invalid link', async () => {
  const notReady = await run({ answers: [() => resp(409, { json: { ok: false, error: 'reader_not_ready' } })] });
  assert.match(notReady.els.status.textContent, /قيد التجهيز/);
  const noBuy = await run({ answers: [() => resp(403, { json: { ok: false, error: 'purchase_not_found' } })] });
  assert.match(noBuy.els.status.textContent, /لا يوجد شراء مؤكد/);
  const outside = await run({ answers: [], initData: '' });
  assert.match(outside.els.status.textContent, /داخل Telegram/);
  const noTg = await run({ answers: [], initData: null });
  assert.match(noTg.els.status.textContent, /داخل Telegram/);
  const badLink = await run({ answers: [], search: '?order=abc' });
  assert.match(badLink.els.status.textContent, /غير صالح/);
});
