// Wayl payment links (https://api.thewayl.com/reference) for orders placed on the web.
// Payment is only ever believed from OUR OWN authenticated GET of the link: the webhook and the redirect back
// are just "go and check" signals, so neither needs to be trusted and it does not matter if the plan sends no webhooks.
import { randomHex } from './util.js';

const API = 'https://api.thewayl.com/api/v1/links';
const PAID = ['Complete', 'Delivered'];
const MIN_IQD = 1000;

async function call(env, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'content-type': 'application/json', 'X-WAYL-AUTHENTICATION': env.WAYL_API_KEY }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('wayl_http_' + r.status);
  return (await r.json())?.data;
}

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
// true only when Wayl itself says this exact web order was paid in full.
export async function waylPaid(env, order) {
  const d = await call(env, API + '/' + encodeURIComponent(order.reference_id));
  await env.DB.prepare('UPDATE shop_web_orders SET checked_at=? WHERE id=?').bind(Date.now(), order.id).run();
  return d?.referenceId === order.reference_id && PAID.includes(d.status) && Number(d.total) === order.total_iqd;
}
