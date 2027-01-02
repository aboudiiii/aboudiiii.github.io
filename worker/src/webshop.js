// Buying without Telegram: server-rendered pages (no JavaScript), Wayl payment, then a private link
// (/my/<token>) with file downloads and a page-by-page reader for the novels (no PDF).
import { esc, hit, randomHex, visitor, normEmail, salt } from './util.js';
import { sendMail, layout } from './mail.js';
import { stampPdf, say, iqdAmount, automaticBundleDiscount } from './shopbot.js';
import { createWaylCheckout, waylPaid } from './wayl.js';

const DOWNLOAD_MS = 7 * 86400000, DOWNLOADS_PER_FILE = 5;
const live = (env) => !!env.WAYL_API_KEY && env.WAYL_ENV === 'live';
export const webCheckoutOpen = (env) => live(env) && ['preview', 'on'].includes(env.WAYL_WEB);
export const webPayLinked = (env) => live(env) && env.WAYL_WEB === 'on';
const SUPPORT = '<p>الدعم: انستغرام <a href="https://instagram.com/alhayalilibrary" rel="noopener"><bdi dir="ltr">@alhayalilibrary</bdi></a> أو واتساب باسم المستخدم <b><bdi dir="ltr">@UQ4U</bdi></b></p>';
const SECTIONS = { novels: 'الروايات', coloring: 'دفاتر التلوين', programming: 'كتب البرمجة', planners: 'التعليم والمخططات' };
const mailOn = (env) => !!(env.BREVO_API_KEY && env.MAIL_FROM);

const head = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' };
const page = (title, body, status = 200) => new Response(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — مكتبة الحيالي</title><style>body{margin:0 auto;max-width:640px;padding:24px 16px 48px;background:#0b2b28;color:#f3ead6;font-family:system-ui,sans-serif;line-height:1.7}
a{color:#e3b95c}.btn{display:block;width:100%;box-sizing:border-box;text-align:center;background:#e3b95c;color:#0b2b28;font:inherit;font-weight:700;border:0;border-radius:30px;padding:14px;margin:12px 0;text-decoration:none;cursor:pointer}
label{display:block;padding:8px 0;border-bottom:1px solid #ffffff22}.sz label{display:inline-block;border:0;padding:4px 0 4px 18px}h2{color:#e3b95c;font-size:1.1rem;margin:20px 0 4px}input[type=email]{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #e3b95c;font:inherit}
.book{position:relative}.book img{display:block;width:100%;border-radius:8px;background:#fff}.book span{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;transform:rotate(-25deg);font-weight:700;color:#64748b;opacity:.35;font-size:22px;user-select:none;-webkit-touch-callout:none}
nav{display:flex;justify-content:space-between;padding:12px 0}</style><body><h1>${esc(title)}</h1>${body}${SUPPORT}</body></html>`,
{ status, headers: { ...head, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'" } });
const plain = (status, text) => page('مكتبة الحيالي', `<p>${esc(text)}</p>`, status);

const activeProducts = async (env) => (await env.DB.prepare('SELECT * FROM shop_products WHERE active=1 ORDER BY section, sort_order').all()).results || [];
// The token is derived, not stored: it can be rebuilt for the email once payment arrives.
async function hex(bytes) { return [...new Uint8Array(bytes)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
async function tokenFor(env, referenceId) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(salt(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return (await hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('web-order:' + referenceId)))).slice(0, 48);
}
const tokenHash = async (token) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
const base = (env) => String(env.SHOP_READER_URL).replace(/\/$/, '');

async function buyForm(env, url) {
  const chosen = String(url.searchParams.get('items') || '').split(','), size = ['Letter', 'both'].includes(url.searchParams.get('size')) ? url.searchParams.get('size') : 'A4';
  let last = '';
  const list = await Promise.all((await activeProducts(env)).map(async (p) => { const h = p.section === last ? '' : `<h2>${esc(SECTIONS[p.section] || '')}</h2>`; last = p.section; return h + `<label><input type="checkbox" name="item" value="${esc(p.product_key)}"${chosen.includes(p.product_key) ? ' checked' : ''}> ${esc(p.title_ar)} — ${(await iqdAmount(env, p.price_usd_cents)).toLocaleString('en-US')} د.ع${p.content_type === 'reader' ? ' (قراءة أونلاين)' : ''}</label>`; }));
  return page('الشراء من الموقع', `<form method="post" action="/buy">${list.join('')}
<p class="sz">حجم الورق (لدفاتر التلوين): ${[['A4', 'A4'], ['Letter', 'Letter'], ['both', 'الاثنين']].map(([v, t]) => `<label><input type="radio" name="size" value="${v}"${v === size ? ' checked' : ''}> ${t}</label>`).join('')}</p>
${mailOn(env) ? '<p>إيميلك (اختياري، نرسل عليه رابط طلبك):<input type="email" name="email" maxlength="120"></p>' : ''}
<button class="btn">متابعة للدفع</button></form>`);
}

async function createOrder(req, env, url) {
  if ((req.headers.get('Origin') || url.origin) !== url.origin) return plain(403, 'طلب غير مسموح.');
  if (!(await hit(env, 'web-buy:' + await visitor(req, env), 10, 600))) return plain(429, 'محاولات كثيرة، أعد المحاولة بعد قليل.');
  const form = await req.formData().catch(() => null);
  const ids = [...new Set(form?.getAll('item').map(String) || [])];
  const size = ['A4', 'Letter', 'both'].includes(form?.get('size')) ? form.get('size') : 'A4';
  const items = (await activeProducts(env)).filter((p) => ids.includes(p.product_key));
  if (!ids.length || ids.length > 20 || items.length !== ids.length) return plain(400, 'اختر منتجاً متاحاً واحداً على الأقل.');
  for (const p of items.filter((x) => x.content_type === 'reader')) {
    for (const n of [1, p.reader_page_count]) if (!(await env.SHOP_FILES.head(`reader-pages/${p.product_key}/${n}.webp`))?.size) return plain(409, 'إحدى الروايات غير جاهزة حالياً.');
  }
  const subtotal = items.reduce((n, p) => n + p.price_usd_cents, 0);
  const cents = subtotal - automaticBundleDiscount(ids, subtotal);
  const totalIqd = await iqdAmount(env, cents);
  const referenceId = 'hyw-' + randomHex(12), token = await tokenFor(env, referenceId), mine = base(env) + '/my/' + token;
  let payUrl;
  try { payUrl = await createWaylCheckout(env, { referenceId, totalIqd, label: 'طلب من موقع مكتبة الحيالي', redirectionUrl: mine }); }
  catch (e) { console.error('web_wayl_link_failed', String(e?.message || '').slice(0, 120)); }
  if (!payUrl) return plain(502, 'تعذّر فتح صفحة الدفع الآن. أعد المحاولة بعد قليل.');
  await env.DB.prepare('INSERT INTO shop_web_orders(reference_id,token_hash,items_json,paper_size,total_usd_cents,total_iqd,email,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(referenceId, await tokenHash(token), JSON.stringify(ids), size, cents, totalIqd, mailOn(env) ? normEmail(form.get('email')) || null : null, Date.now()).run();
  return page('خطوة أخيرة', `<p>المبلغ: <b>${totalIqd.toLocaleString('en-US')} د.ع</b></p>
<p><b>احفظ هذا الرابط قبل الدفع</b>، فمنه تستلم طلبك. لا تشاركه مع أحد:<br><a href="${esc(mine)}">${esc(mine)}</a></p>
<a class="btn" href="${esc(payUrl)}">💳 ادفع الآن</a>`);
}

export async function confirmWebOrder(env, order) {
  if (order.status === 'paid') return order;
  if (!(await waylPaid(env, order).catch((e) => { console.error('wayl_check_failed', String(e?.message || '').slice(0, 120)); return false; }))) return order;
  const paidAt = Date.now();
  const claim = await env.DB.prepare("UPDATE shop_web_orders SET status='paid',paid_at=? WHERE id=? AND status='pending'").bind(paidAt, order.id).run();
  if (claim.meta.changes === 1) {
    // Show the sale in the website tables (stats, account page by email, reports).
    const code = 'web-' + order.id;
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO orders (code,email,telegram_id,total_usd,paid_at,created_at) VALUES(?,?,NULL,?,?,?)').bind(code, order.email, order.total_usd_cents / 100, paidAt, order.created_at),
      ...JSON.parse(order.items_json).map((id) => env.DB.prepare('INSERT OR IGNORE INTO order_items (code,product) VALUES(?,?)').bind(code, id)),
    ]).catch((e) => console.error('web_mirror_failed', String(e?.message || '').slice(0, 120)));
    if (env.SHOP_RECEIPTS_CHANNEL_ID) await say(env, env.SHOP_RECEIPTS_CHANNEL_ID, `💳 طلب موقع #${order.id} مدفوع عبر وايل: ${order.total_iqd.toLocaleString('en-US')} د.ع`).catch(() => {});
    if (order.email) {
      const link = base(env) + '/my/' + await tokenFor(env, order.reference_id);
      await sendMail(env, { to: order.email, subject: 'طلبك من مكتبة الحيالي', html: layout(`<p>وصل دفعك. طلبك هنا:</p><p><a href="${esc(link)}">${esc(link)}</a></p><p>لا تشارك الرابط.</p>`) }).catch(() => {});
    }
  }
  return { ...order, status: 'paid', paid_at: paidAt };
}

const filesOf = (p, size) => (p.is_single ? [['A4', p.file_single_key]] : [['A4', p.file_a4_key], ['Letter', p.file_letter_key]].filter(([s]) => size === 'both' || size === s)).filter(([, k]) => k);

async function orderPage(env, order, token) {
  if (order.status !== 'paid') return page('بانتظار الدفع', `<meta http-equiv="refresh" content="15"><p>ما وصلنا تأكيد الدفع بعد. هذه الصفحة تتحدث تلقائياً.</p><a class="btn" href="/my/${token}">تحقّق الآن</a>`);
  const ids = JSON.parse(order.items_json), byKey = new Map((await activeProducts(env)).map((p) => [p.product_key, p]));
  const open = Date.now() - order.paid_at < DOWNLOAD_MS;
  const links = ids.map((id) => byKey.get(id)).filter(Boolean).map((p) => p.content_type === 'reader'
    ? `<a class="btn" href="/my/${token}/read/${p.product_key}">📖 اقرأ «${esc(p.title_ar)}»</a>`
    : open ? filesOf(p, order.paper_size).map(([s]) => `<a class="btn" href="/my/${token}/file/${p.product_key}/${s}">⬇️ ${esc(p.title_ar)}${p.is_single ? '' : ' · ' + s}</a>`).join('') : `<p>انتهت مدة تحميل «${esc(p.title_ar)}». تواصل مع الدعم.</p>`);
  return page('طلبك جاهز', `<p>طلب #${order.id}. التحميل متاح ٧ أيام، ${DOWNLOADS_PER_FILE} مرات لكل ملف. احفظ رابط هذه الصفحة ولا تشاركه.</p>${links.join('')}`);
}

async function download(env, order, product, size) {
  const entry = product.content_type === 'download' && filesOf(product, order.paper_size).find(([s]) => s === size);
  if (!entry) return plain(403, 'هذا الملف ليس ضمن طلبك.');
  if (Date.now() - order.paid_at >= DOWNLOAD_MS) return plain(410, 'انتهت مدة التحميل. تواصل مع الدعم.');
  if (!(await hit(env, `web-dl:${order.id}:${product.product_key}:${size}`, DOWNLOADS_PER_FILE, DOWNLOAD_MS / 1000))) return plain(429, 'وصلت الحد الأعلى لتحميل هذا الملف. تواصل مع الدعم.');
  const key = entry[1], obj = await env.SHOP_FILES.get(key);
  if (!obj) return plain(404, 'الملف غير متاح حالياً. تواصل مع الدعم.');
  const name = key.split('/').pop(), pdf = name.toLowerCase().endsWith('.pdf');
  const bytes = pdf ? await stampPdf(await obj.arrayBuffer(), `Licensed to web order #${order.id} - personal use only`, `Web order #${order.id}`) : await obj.arrayBuffer();
  await env.DB.prepare('UPDATE shop_web_orders SET downloads=downloads+1 WHERE id=?').bind(order.id).run();
  return new Response(bytes, { headers: { ...head, 'Content-Type': pdf ? 'application/pdf' : obj.httpMetadata?.contentType || 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"` } });
}

async function reader(env, order, product, token, url, n, image) {
  const total = product.reader_page_count;
  if (product.content_type !== 'reader' || !Number.isInteger(total)) return plain(403, 'هذا الكتاب ليس ضمن طلبك.');
  if (image) {
    if (n < 1 || n > total) return plain(404, 'صفحة غير موجودة.');
    // Same scraping budget idea as the Telegram reader: a burst limit and a daily total per order.
    if (!(await hit(env, `web-pm:${order.id}`, 60, 60)) || !(await hit(env, `web-pd:${order.id}:${product.product_key}`, total * 3, 86400))) return plain(429, 'تصفح سريع جداً، حاول لاحقاً.');
    const obj = await env.SHOP_FILES.get(`reader-pages/${product.product_key}/${n}.webp`);
    return obj?.size ? new Response(obj.body, { headers: { ...head, 'Cache-Control': 'no-store, private', 'Content-Type': 'image/webp' } }) : plain(404, 'الصفحة غير متاحة.');
  }
  const p = Math.min(total, Math.max(1, Math.trunc(Number(url.searchParams.get('p'))) || 1)), here = `/my/${token}/read/${product.product_key}`;
  return page(product.title_ar, `<div class="book"><img src="/my/${token}/page/${product.product_key}/${p}" alt="صفحة ${p}"><span>نسخة مرخصة · طلب #${order.id}${order.email ? ' · ' + esc(order.email) : ''}</span></div>
<nav>${p > 1 ? `<a href="${here}?p=${p - 1}">→ السابق</a>` : '<i></i>'}<b>${p} / ${total}</b>${p < total ? `<a href="${here}?p=${p + 1}">التالي ←</a>` : '<i></i>'}</nav><a href="/my/${token}">رجوع إلى طلبك</a>`);
}

export async function webShop(req, env, url) {
  const p = url.pathname, m = req.method;
  if (p === '/buy') {
    if (!webCheckoutOpen(env)) return plain(404, 'الصفحة غير متاحة.');
    return m === 'POST' ? createOrder(req, env, url) : buyForm(env, url);
  }
  // Paid buyers keep their link even if new web sales are switched off later.
  const match = m === 'GET' && p.match(/^\/my\/([a-f0-9]{48})(?:\/(file|read|page)\/([a-z0-9_-]{1,12})(?:\/([A-Za-z0-9]{1,6}))?)?$/);
  let order = match && await env.DB.prepare('SELECT * FROM shop_web_orders WHERE token_hash=?').bind(await tokenHash(match[1])).first();
  if (!order) return plain(404, 'الرابط غير صحيح.');
  const [, token, kind, key, extra] = match;
  if (order.status !== 'paid' && (await hit(env, 'web-chk:' + order.id, 20, 60))) order = await confirmWebOrder(env, order);
  if (!kind) return orderPage(env, order, token);
  const product = order.status === 'paid' && JSON.parse(order.items_json).includes(key)
    ? await env.DB.prepare('SELECT * FROM shop_products WHERE product_key=? AND active=1').bind(key).first() : null;
  if (!product) return plain(403, 'هذا المنتج ليس ضمن طلب مدفوع.');
  if (kind === 'file') return download(env, order, product, extra);
  return reader(env, order, product, token, url, Number(extra), kind === 'page');
}

export async function confirmWebReference(env, referenceId) {
  const order = await env.DB.prepare('SELECT * FROM shop_web_orders WHERE reference_id=?').bind(String(referenceId || '').slice(0, 255)).first();
  if (order) await confirmWebOrder(env, order);
}
export async function sweepWebPayments(env, limit = 10, now = Date.now()) {
  if (!env.WAYL_API_KEY) return;
  const open = await env.DB.prepare("SELECT * FROM shop_web_orders WHERE status='pending' AND created_at>? ORDER BY checked_at LIMIT ?").bind(now - 48 * 3600000, limit).all();
  for (const o of open.results || []) await confirmWebOrder(env, o).catch((e) => console.error('web_sweep_failed', o.id, String(e?.message || '').slice(0, 120)));
}
