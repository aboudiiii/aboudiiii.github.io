// Test harness for ShopBot + Protected Reader: a real SQLite database with ALL migrations applied in order
// (so schema/constraints are the real ones), a fake private R2 bucket and a recording Telegram API.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';

export const TOKEN = '123456:TEST_SHOP_TOKEN';
export const SECRET = 'test_secret_0123456789abcdef';
export const OWNER = '900';
export const RECEIPTS_CHANNEL = '-1003943704540';

export function shopD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const prepare = (sql) => {
    let args = [];
    const st = {
      bind: (...a) => { args = a; return st; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      _run: () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
    };
    return st;
  };
  const d1 = {
    db, prepare,
    batch: async (stmts) => {
      db.exec('BEGIN');
      try { const out = stmts.map((s) => s._run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
  return d1;
}

export function fakeR2() {
  const files = new Map();
  const wrap = (key) => {
    const bytes = files.get(key);
    if (!bytes) return null;
    return { body: bytes, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), httpMetadata: { contentType: key.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream' } };
  };
  return { files, put: (k, v) => files.set(k, v instanceof Uint8Array ? v : new TextEncoder().encode(String(v))), get: async (k) => wrap(k), head: async (k) => (files.has(k) ? { key: k, size: files.get(k).byteLength } : null), delete: (k) => files.delete(k) };
}

// Records every Telegram API call. `fail(method, payload)` can force a failure for a method.
export function installTelegram({ fail } = {}) {
  const calls = [];
  let mid = 1000;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = u.split('/').pop();
    let body = null;
    if (init.body instanceof FormData) { body = {}; for (const [k, v] of init.body.entries()) body[k] = v instanceof File ? { file: v.name, size: v.size, type: v.type } : v; }
    else if (init.body) body = JSON.parse(init.body);
    calls.push({ url: u, method, body });
    if (fail && fail(method, body)) return new Response('{"ok":false}', { status: 400 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++mid } }), { status: 200 });
  };
  return { calls, of: (m) => calls.filter((c) => c.method === m), texts: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text) };
}

export function shopEnv(over = {}) {
  const DB = shopD1();
  const SHOP_FILES = fakeR2();
  return { DB, SHOP_FILES, SHOP_TG_TOKEN: TOKEN, SHOP_TG_WEBHOOK_SECRET: SECRET, SHOP_OWNER_ID: OWNER, SHOP_RECEIPTS_CHANNEL_ID: RECEIPTS_CHANNEL, STAGING: 'true', SHOP_READER_URL: 'https://reader.test', SHOP_PAYMENT_INSTRUCTIONS: 'pay-instructions', SHOP_BOT_USERNAME: 'TestShopBot', RATE_SALT: 's', ALLOWED_ORIGINS: 'https://aboudiiii.github.io', ...over };
}

let updateId = 1;
export function webhook(env, update, { secret = SECRET, header = SECRET, path } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (header !== null) headers['X-Telegram-Bot-Api-Secret-Token'] = header;
  return worker.fetch(new Request('https://w.test' + (path ?? '/shop-tg/' + secret), { method: 'POST', headers, body: JSON.stringify({ update_id: updateId++, ...update }) }), env);
}
export const sendText = (env, from, text, extra = {}) => webhook(env, { message: { message_id: 5, text, from: { id: from, first_name: 'U' + from, username: 'user' + from }, chat: { id: from }, ...extra } });
export const sendPhoto = (env, from) => webhook(env, { message: { message_id: 6, from: { id: from, first_name: 'U' }, chat: { id: from }, photo: [{ file_id: 'small', file_unique_id: 'us' }, { file_id: 'RECEIPT_' + from, file_unique_id: 'u' + from }] } });
export const press = (env, from, data, chatId = (/^s:(approve|reject):/.test(data) && String(from) === OWNER ? (env.SHOP_RECEIPTS_CHANNEL_ID || RECEIPTS_CHANNEL) : from)) => webhook(env, { callback_query: { id: 'cb' + updateId, from: { id: from, first_name: 'U' + from, username: 'user' + from }, data, message: { chat: { id: chatId }, message_id: 7 } } });

export function signInitData(user, { token = TOKEN, authDate = Math.floor(Date.now() / 1000) } = {}) {
  const p = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAA', user: JSON.stringify(user) });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => k + '=' + v).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

export async function seedUser(env, id, extra = {}) {
  const now = Date.now();
  await env.DB.prepare('INSERT OR IGNORE INTO shop_users(telegram_id,username,first_name,created_at,updated_at) VALUES(?,?,?,?,?)').bind(String(id), extra.username ?? 'user' + id, 'U', now, now).run();
}
export async function seedOrder(env, { id, user, items = ['y'], status = 'approved', total = 333 } = {}) {
  await seedUser(env, user);
  const now = Date.now();
  const r = await env.DB.prepare(`INSERT INTO shop_orders(id,telegram_id,items_json,paper_size,subtotal_usd_cents,discount_usd_cents,total_usd_cents,status,created_at,updated_at,receipt_file_id)
    VALUES(?,?,?,'A4',?,0,?,?,?,?,?)`).bind(id ?? null, String(user), JSON.stringify(items), total, total, status, now, now, status === 'review' ? 'RECEIPT_' + user : null).run();
  return r.meta.last_row_id;
}
export function putReaderPages(env, key, n) { for (let i = 1; i <= n; i++) env.SHOP_FILES.put(`reader-pages/${key}/${i}.webp`, `${key}-page-${i}`); }

export const readerCall = (env, path, { method = 'GET', body, token } = {}) =>
  worker.fetch(new Request('https://w.test' + path, { method, headers: { 'content-type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env);
export async function openSession(env, user, orderId, productKey, over = {}) {
  const res = await readerCall(env, '/api/shop/reader/session', { method: 'POST', body: { initData: signInitData({ id: Number(user), username: 'user' + user }), orderId, productKey, ...over } });
  return { res, json: await res.clone().json() };
}
export const rows = (env, sql, ...a) => env.DB.db.prepare(sql).all(...a);
export const one = (env, sql, ...a) => env.DB.db.prepare(sql).get(...a);
