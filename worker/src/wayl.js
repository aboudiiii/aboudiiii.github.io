// Wayl payment links (https://api.thewayl.com/reference). Talks to Wayl and stores one link per shop order.
// Payment is only ever believed from OUR OWN authenticated GET of the link: the webhook and the redirect back
// are just "go and check" signals, so neither needs to be trusted and it does not matter if the plan sends no webhooks.
import { randomHex } from './util.js';

const API = 'https://api.thewayl.com/api/v1/links';
const PAID = ['Complete', 'Delivered'];
const MIN_IQD = 1000;

// Off without the secret. Until WAYL_ENV="live" only the owner sees it, so test money can never buy real files.
export const waylOffered = (env, uid) => !!env.WAYL_API_KEY && (env.WAYL_ENV === 'live' || String(uid) === String(env.SHOP_OWNER_ID || ''));

async function call(env, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'content-type': 'application/json', 'X-WAYL-AUTHENTICATION': env.WAYL_API_KEY }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('wayl_http_' + r.status);
  return (await r.json())?.data;
}

export const waylLink = (env, orderId) => env.DB.prepare('SELECT * FROM shop_wayl_links WHERE order_id=?').bind(orderId).first();

// Creates a checkout page at Wayl and returns its URL (null below Wayl's minimum amount).
export async function createWaylCheckout(env, { referenceId, totalIqd, label, redirectionUrl }) {
  if (totalIqd < MIN_IQD) return null;
  const data = await call(env, API, { method: 'POST', body: JSON.stringify({
    env: env.WAYL_ENV === 'live' ? 'live' : 'test', referenceId, total: totalIqd, currency: 'IQD',
    lineItem: [{ label, amount: totalIqd, type: 'increase' }],
    webhookUrl: String(env.SHOP_READER_URL).replace(/\/$/, '') + '/api/shop/wayl/webhook', webhookSecret: randomHex(24),
    redirectionUrl, linkExpiresIn: '24h', apiAddressOptional: true,
  }) });
  if (!/^https:\/\//.test(String(data?.url || ''))) throw new Error('wayl_no_url');
  return data.url;
}
export async function createWaylLink(env, orderId, totalIqd) {
  const referenceId = `hy-${orderId}-${randomHex(8)}`;
  const url = await createWaylCheckout(env, { referenceId, totalIqd, label: `طلب #${orderId} - مكتبة الحيالي`, redirectionUrl: String(env.SHOP_READER_URL).replace(/\/$/, '') + '/pay/return' });
  if (url) await env.DB.prepare('INSERT INTO shop_wayl_links(order_id,reference_id,url,total_iqd,created_at) VALUES(?,?,?,?,?)').bind(orderId, referenceId, url, totalIqd, Date.now()).run();
  return url;
}

// true only when Wayl itself says this exact link was paid in full. table/idColumn are constants from our code.
export async function waylPaid(env, link, table = 'shop_wayl_links', idColumn = 'order_id') {
  const d = await call(env, API + '/' + encodeURIComponent(link.reference_id));
  await env.DB.prepare(`UPDATE ${table} SET checked_at=? WHERE ${idColumn}=?`).bind(Date.now(), link[idColumn]).run();
  return d?.referenceId === link.reference_id && PAID.includes(d.status) && Number(d.total) === link.total_iqd;
}

export async function invalidateWaylLink(env, orderId) {
  const link = env.WAYL_API_KEY ? await waylLink(env, orderId) : null;
  if (link) await call(env, API + '/' + encodeURIComponent(link.reference_id) + '/invalidate-if-pending', { method: 'POST' });
}
