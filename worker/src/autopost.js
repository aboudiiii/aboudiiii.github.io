// Scheduled product announcements with persistent D1 deduplication.
// First run seeds the current catalogue as baseline; only products added afterwards are posted.
import { esc } from './util.js';

const BOT_URL = 'https://t.me/SmartZaki_Bot';
const SIZE = 'A4';
const LEASE_MS = 2 * 60 * 1000;
const CATS = [
  [/coloring/, '🎨', '#كتب_تلوين #تلوين_للكبار'],
  [/novel/, '📖', '#روايات #رواية_عربية'],
  [/learn-|programming/, '💻', '#تعلم_البرمجة #برمجة'],
  [/tracker/, '🤲', '#متتبع_الصلوات #عادات_يومية'],
  [/planner/, '📅', '#تنظيم_الوقت #مخطط_دراسي'],
  [/cv-/, '📄', '#سيرة_ذاتية #قوالب_Word'],
];
const BASE_TAGS = '#مكتبة_الحيالي_الرقمية';
const site = (env) => (env.SITE_URL || 'https://aboudiiii.github.io').replace(/\/$/, '');

export function bookSlugs(sitemapXml) {
  const slugs = [...String(sitemapXml).matchAll(/<loc>[^<]*\/books\/([a-z0-9-]+)\.html<\/loc>/g)].map((m) => m[1]);
  return [...new Set(slugs)].sort();
}

export function parseProduct(slug, html, env = {}) {
  let data = null;
  for (const m of String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const o = JSON.parse(m[1]); if (o && o['@type'] === 'Product') { data = o; break; } } catch { /* next block */ }
  }
  if (!data) return null;
  const key = (/index\.html\?add=([a-z0-9]+)/.exec(html) || [])[1] || '';
  const desc = String(data.description || '').split(/(?<=[.!؟])\s+/).map((s) => s.trim())
    .filter((s) => s && !s.includes('طباعة')).join(' ');
  return { slug, name: data.name || slug, desc, image: data.image || '', url: data.url || `${site(env)}/books/${slug}.html`, key };
}

export function buildCaption(p) {
  const [, emoji, tags] = CATS.find(([re]) => re.test(p.slug)) || [null, '📚', '#كتب_عربية'];
  let desc = p.desc.trim();
  if (desc.length > 420) desc = desc.slice(0, 417).trimEnd() + '…';
  const parts = [`${emoji} <b>${esc(p.name)}</b>`];
  if (desc) parts.push(esc(desc));
  parts.push('🛒 للطلب ومعرفة طريقة الوصول إلى المنتج، أكمل طلبك عبر تيليجرام بعد تأكيد الدفع.', `${BASE_TAGS} ${tags}`);
  return parts.join('\n\n');
}

export const orderUrl = (p) => (p.key ? `${BOT_URL}?start=o_${p.key}_${SIZE}` : BOT_URL);
export const keyboard = (p) => ({ inline_keyboard: [[{ text: '🛒 اطلب الآن', url: orderUrl(p) }], [{ text: '🌐 صفحة المنتج', url: p.url }]] });

async function call(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.SHOP_TG_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await res.json().catch(() => ({}));
  return { ok: !!j.ok, id: j.result && j.result.message_id, why: j.description || `HTTP ${res.status}` };
}
async function notifyOwner(env, text) {
  if (env.SHOP_TG_TOKEN && env.SHOP_OWNER_ID) await fetch(`https://api.telegram.org/bot${env.SHOP_TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.SHOP_OWNER_ID, text }) }).catch(() => {});
}

// D1 makes catalogue discovery durable across cron invocations and Worker restarts.
// On first scan, current products become baseline: no historic catalogue blast.
async function discover(env, slugs, now) {
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM autopost_products').first();
  if (!Number(count?.n)) {
    await env.DB.batch(slugs.map((slug) => env.DB.prepare(
      "INSERT OR IGNORE INTO autopost_products(slug,status,created_at) VALUES(?,'baseline',?)"
    ).bind(slug, now)));
    return { seeded: true, added: 0 };
  }
  let added = 0;
  for (const slug of slugs) {
    const r = await env.DB.prepare(
      "INSERT OR IGNORE INTO autopost_products(slug,status,created_at) VALUES(?,'pending',?)"
    ).bind(slug, now).run();
    added += Number(r.meta?.changes || 0);
  }
  return { seeded: false, added };
}

export async function autopost(env, scheduledTime = Date.now()) {
  const chat = env.TG_CHANNEL;
  if (!chat || !env.SHOP_TG_TOKEN || !env.DB) return { ok: false, why: 'TG_CHANNEL/SHOP_TG_TOKEN/DB not set' };
  const now = Number(scheduledTime) || Date.now();
  try {
    const base = site(env);
    const map = await fetch(`${base}/sitemap.xml`);
    if (!map.ok) throw new Error(`sitemap HTTP ${map.status}`);
    const slugs = bookSlugs(await map.text());
    if (!slugs.length) return { ok: true, idle: true, why: 'no products in sitemap' };

    const discovery = await discover(env, slugs, now);
    // Recover expired claims. A timeout after Telegram accepted a post is inherently ambiguous.
    await env.DB.prepare("UPDATE autopost_products SET status='pending',lease_token=NULL,lease_until=NULL WHERE status='sending' AND lease_until < ?").bind(now).run();
    const candidate = await env.DB.prepare(
      "SELECT slug FROM autopost_products WHERE status='pending' ORDER BY created_at,slug LIMIT 1"
    ).first();
    if (!candidate) return { ok: true, idle: true, seeded: discovery.seeded, added: discovery.added };

    const token = crypto.randomUUID();
    const claim = await env.DB.prepare(
      "UPDATE autopost_products SET status='sending',lease_token=?,lease_until=? WHERE slug=? AND status='pending'"
    ).bind(token, now + LEASE_MS, candidate.slug).run();
    if (!claim.meta?.changes) return { ok: true, idle: true, why: 'another cron claimed the product' };

    try {
      const r = await fetch(`${base}/books/${candidate.slug}.html`);
      if (!r.ok) throw new Error(`product HTTP ${r.status}`);
      const p = parseProduct(candidate.slug, await r.text(), env);
      if (!p) throw new Error('product page has no Product JSON-LD');
      const caption = buildCaption(p), reply_markup = keyboard(p);
      let sent = await call(env, 'sendPhoto', { chat_id: chat, photo: p.image, caption, parse_mode: 'HTML', reply_markup });
      if (!sent.ok) sent = await call(env, 'sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup, disable_web_page_preview: false });
      if (!sent.ok) throw new Error(sent.why);
      await env.DB.prepare(
        "UPDATE autopost_products SET status='sent',telegram_message_id=?,posted_at=?,lease_token=NULL,lease_until=NULL WHERE slug=? AND lease_token=?"
      ).bind(String(sent.id || ''), now, candidate.slug, token).run();
      return { ok: true, slug: candidate.slug, message_id: sent.id, added: discovery.added, seeded: discovery.seeded };
    } catch (error) {
      await env.DB.prepare(
        "UPDATE autopost_products SET status='pending',lease_token=NULL,lease_until=NULL WHERE slug=? AND lease_token=?"
      ).bind(candidate.slug, token).run();
      throw error;
    }
  } catch (e) {
    await notifyOwner(env, '⚠️ فشل النشر التلقائي بالقناة: ' + String(e?.message || e));
    return { ok: false, why: String(e?.message || e) };
  }
}
