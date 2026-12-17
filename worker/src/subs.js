import { clean, esc, normEmail, now, randomHex, hit, visitor, botCheck, html, sha, safeEqual } from './util.js';
import { sendMail, sendMany, layout } from './mail.js';
import { tg } from './tgapi.js';

const TG_BATCH = 30;
async function newsBotTelegram(env, method, payload) {
  const response = await fetch('https://api.telegram.org/bot' + env.SHOP_TG_TOKEN + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok && data.ok === true, status: response.status, description: data.description || '' };
}

/* ---------- email subscribers (double opt-in) ---------- */
export async function subscribeEmail(req, env) {
  let b;
  try { b = await req.json(); } catch { return [{ ok: false, error: 'bad_json' }, 400]; }
  const early = botCheck(b);
  if (early) return early;
  const email = normEmail(b.email);
  if (!email) return [{ ok: false, error: 'bad_email' }, 400];
  const who = await visitor(req, env), hour = new Date().toISOString().slice(0, 13);
  if (!(await hit(env, `s:${who}:${hour}`, 5, 3700))) return [{ ok: false, error: 'rate_limited' }, 429];
  const old = await env.DB.prepare("SELECT confirmed, token FROM subscribers WHERE channel = 'email' AND address = ?").bind(email).first();
  if (old && old.confirmed) return [{ ok: true }, 200]; // already subscribed; reveal nothing
  const token = old ? old.token : randomHex(16);
  if (!old) await env.DB.prepare("INSERT INTO subscribers (channel, address, confirmed, token, created_at) VALUES ('email', ?, 0, ?, ?)").bind(email, token, now()).run();
  const link = `${new URL(req.url).origin}/api/confirm?t=${token}`;
  const sent = await sendMail(env, {
    to: email, subject: 'أكّد اشتراكك · Confirm your subscription',
    html: layout(`<p>اضغط الزر لتأكيد اشتراكك في أخبار مكتبة الحيالي الرقمية (كتب جديدة فقط):</p><p><a href="${link}" style="background:#e3b95c;color:#1b2b2b;padding:10px 22px;border-radius:10px;text-decoration:none;font-weight:700">تأكيد الاشتراك</a></p><p dir="ltr" style="color:#667">Tap the button to confirm. If you did not ask for this, ignore this email.</p>`),
  });
  return sent ? [{ ok: true }, 200] : [{ ok: false, error: 'mail_failed' }, 502];
}
export async function confirmEmail(env, token) {
  const r = await env.DB.prepare('UPDATE subscribers SET confirmed = 1 WHERE token = ?').bind(clean(token, 40)).run();
  return html(r.meta && r.meta.changes ? '<h2>تم تأكيد اشتراكك ✅</h2><p>سنخبرك عند صدور كتاب جديد.</p><p dir="ltr">Subscription confirmed.</p>' : '<h2>الرابط غير صالح</h2><p dir="ltr">Invalid link.</p>', r.meta && r.meta.changes ? 200 : 404);
}
export async function unsubscribe(env, token) {
  const r = await env.DB.prepare('DELETE FROM subscribers WHERE token = ?').bind(clean(token, 40)).run();
  return html(r.meta && r.meta.changes ? '<h2>أُلغي اشتراكك</h2><p dir="ltr">You have been unsubscribed.</p>' : '<h2>الرابط غير صالح</h2><p dir="ltr">Invalid link.</p>', r.meta && r.meta.changes ? 200 : 404);
}

/* ---------- telegram subscribers (public bot: /start, /stop) ---------- */
export async function addTelegram(env, chatId) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO subscribers (channel, address, confirmed, token, created_at) VALUES ('telegram', ?, 1, ?, ?)").bind(String(chatId), randomHex(16), now()).run();
  return !!(r.meta && r.meta.changes);
}
export async function removeTelegram(env, chatId) {
  await env.DB.prepare("DELETE FROM subscribers WHERE channel = 'telegram' AND address = ?").bind(String(chatId)).run();
}

/* ---------- announcements (owner sends /announce text to the bot) ---------- */
export async function createAnnouncement(env, text) {
  const id = now().toString(36) + Math.random().toString(36).slice(2, 5);
  await env.DB.prepare("INSERT INTO announcements (id, body, status, created_at) VALUES (?, ?, 'draft', ?)").bind(id, text.slice(0, 1500), now()).run();
  const c = await counts(env);
  return { id, ...c };
}
export async function counts(env) {
  const e = { n: 0 }; // News subscriptions are Telegram-only; legacy email rows are intentionally ignored.
  const t = await env.DB.prepare('SELECT COUNT(*) AS n FROM smartzaki_news_subscribers').first();
  return { email: 0, telegram: t.n };
}
export async function cancelAnnouncement(env, id) {
  await env.DB.prepare("UPDATE announcements SET status = 'cancelled' WHERE id = ? AND status = 'draft'").bind(id).run();
}
// Sends in limited batches because a Worker invocation can only make a few dozen outgoing requests.
export async function sendAnnouncement(env, id, siteUrl, origin) {
  const a = await env.DB.prepare('SELECT id, body, status, emailed, tg_offset FROM announcements WHERE id = ?').bind(id).first();
  if (!a || a.status === 'cancelled' || a.status === 'done') return { error: 'unavailable' };
  await env.DB.prepare("UPDATE announcements SET status = 'sending' WHERE id = ?").bind(id).run();
  // News delivery is Telegram-only. Legacy email subscribers are not contacted.
  const emailSent = 0;
  let tgSent = 0;
  const tgSubs = (await env.DB.prepare('SELECT id, chat_id AS address FROM smartzaki_news_subscribers WHERE id > ? ORDER BY id LIMIT ?').bind(a.tg_offset, TG_BATCH).all()).results;
  let last = a.tg_offset;
  for (const s of tgSubs) {
    const r = await newsBotTelegram(env, 'sendMessage', { chat_id: s.address, text: a.body });
    if (r.ok) tgSent++;
    else if (r.status === 403) await env.DB.prepare('DELETE FROM smartzaki_news_subscribers WHERE chat_id=?').bind(s.address).run(); // user blocked Smart Zaki
    last = s.id;
  }
  const rest = (await env.DB.prepare('SELECT COUNT(*) AS n FROM smartzaki_news_subscribers WHERE id > ?').bind(last).first()).n;
  await env.DB.prepare('UPDATE announcements SET tg_offset = ?, status = ? WHERE id = ?').bind(last, rest ? 'sending' : 'done', id).run();
  return { emailSent, tgSent, rest };
}

/* ---------- Telegram news opt-in codes ---------- */
export async function startNewsTelegram(req, env) {
  let b;
  try { b = await req.json(); } catch { return [{ ok: false, error: 'bad_json' }, 400]; }
  const early = botCheck(b);
  if (early) return early;
  const who = await visitor(req, env), hour = new Date().toISOString().slice(0, 13);
  if (!(await hit(env, `news:tg:${who}:${hour}`, 5, 3700))) return [{ ok: false, error: 'rate_limited' }, 429];
  const nonce = randomHex(16);
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const expires = now() + 5 * 60 * 1000;
  await env.DB.prepare('INSERT INTO news_telegram_codes(nonce,code_hash,expires_at,created_at) VALUES(?,?,?,?)')
    .bind(nonce, await sha(`${code}|${nonce}`, 64), expires, now()).run();
  const bot = String(env.SHOP_BOT_USERNAME || 'SmartZaki_Bot').replace(/^@/, '');
  return [{ ok: true, code, nonce, expires_at: expires, url: `https://t.me/${bot}?start=news_${nonce}` }, 200];
}
export async function pollNewsTelegram(req, env) {
  let b;
  try { b = await req.json(); } catch { return [{ ok: false, error: 'bad_json' }, 400]; }
  const nonce = clean(b.nonce, 32);
  if (!/^[a-f0-9]{32}$/.test(nonce)) return [{ ok: false, error: 'invalid_code' }, 400];
  const row = await env.DB.prepare('SELECT confirmed_at,expires_at FROM news_telegram_codes WHERE nonce=?').bind(nonce).first();
  if (!row || row.expires_at < now()) return [{ ok: false, error: 'expired' }, 400];
  return [{ ok: true, confirmed: !!row.confirmed_at, channel_url: row.confirmed_at ? (env.CHANNEL_URL || '') : '' }, 200];
}
export async function confirmNewsTelegram(env, chatId, nonce, code) {
  const row = await env.DB.prepare('SELECT code_hash,chat_id,attempts,expires_at FROM news_telegram_codes WHERE nonce=?').bind(nonce).first();
  if (!row || row.expires_at < now() || row.attempts >= 5) return { ok: false, error: 'expired' };
  if (row.chat_id && row.chat_id !== String(chatId)) return { ok: false, error: 'wrong_chat' };
  // Reserve one try before comparing, so parallel guesses can't get past the 5-try limit.
  const slot = await env.DB.prepare('UPDATE news_telegram_codes SET attempts=attempts+1 WHERE nonce=? AND attempts<5 AND confirmed_at IS NULL AND expires_at>? RETURNING attempts').bind(nonce, now()).first();
  if (!slot) return { ok: false, error: 'expired' };
  if (!safeEqual(row.code_hash, await sha(`${code}|${nonce}`, 64))) return { ok: false, error: 'invalid_code' };
  const confirmed = await env.DB.prepare('UPDATE news_telegram_codes SET confirmed_at=? WHERE nonce=? AND confirmed_at IS NULL AND expires_at>?').bind(now(), nonce, now()).run();
  if (!confirmed.meta?.changes) return { ok: false, error: 'already_used' };
  await env.DB.prepare('INSERT OR IGNORE INTO smartzaki_news_subscribers(chat_id,created_at) VALUES(?,?)').bind(String(chatId),now()).run();
  return { ok: true };
}
