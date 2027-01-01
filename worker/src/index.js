// Cloudflare Worker for aboudiiii.github.io: feedback, orders/stats, subscribers, customer accounts.
// Storage: D1 (binding DB). No dependencies.
import { json, corsHeaders, errText } from './util.js';
import { feed, submit } from './feedback.js';
import { ingest, stats } from './orders.js';
import { requestCode, verifyCode, tgStart, tgPoll, me, logout } from './auth.js';
import { subscribeEmail, confirmEmail, unsubscribe, startNewsTelegram, pollNewsTelegram } from './subs.js';
import { webhook, setup } from './tg.js';
import { adminSummary, adminCoupons } from './admin.js';
import { sendScheduledReports } from './reports.js';
import { autopost } from './autopost.js';
import { trackAnalytics, adminAnalytics } from './analytics.js';
import { shopWebhook, setupShopWebhook, expireStaleOrders, processOrderNotifications, confirmWaylReference, sweepWaylPayments } from './shopbot.js';
import { syncShopOrders } from './shoplink.js';
import { createReaderSession, readerPage, readerShell, readerAsset, purgeShopData } from './reader.js';
import { createCartSession, shopPublicConfig } from './shopcart.js';
import { webShop, confirmWebReference, sweepWebPayments, webPayLinked } from './webshop.js';

const payReturnPage = (env) => new Response(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>مكتبة الحيالي</title>
<body style="font-family:system-ui;text-align:center;padding:48px 20px;background:#0b2b28;color:#f3ead6"><h1>شكراً لك</h1><p>يوصلك طلبك داخل البوت بعد تأكيد الدفع.</p>
<p><a style="display:inline-block;background:#e3b95c;color:#0b2b28;padding:14px 28px;border-radius:30px;text-decoration:none;font-weight:700" href="https://t.me/${encodeURIComponent(env.SHOP_BOT_USERNAME || 'SmartZaki_Bot')}">ارجع إلى البوت</a></p></body></html>`,
{ headers: { 'content-type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });

export default {
  async scheduled(controller, env, ctx) {
    // Payment check only: must return before the channel post, which runs on every other cron.
    if (controller.cron === '*/5 * * * *') { ctx.waitUntil(Promise.all([sweepWaylPayments(env), sweepWebPayments(env)]).catch((e) => console.error('cron_wayl_failed', errText(e)))); return; }
    ctx.waitUntil((async () => {
      // Each job is isolated: one failing (e.g. Telegram down) must not stop the others.
      if (controller.cron === '0 5 * * *') await sendScheduledReports(env, controller.scheduledTime).catch((e) => console.error('cron_reports_failed', errText(e))); // daily owner report
      await autopost(env, controller.scheduledTime).catch((e) => console.error('cron_autopost_failed', errText(e)));   // channel post (3x/day)
      await env.DB.prepare('DELETE FROM analytics_events WHERE created_at < ?').bind(Date.now() - 90 * 86400000).run().catch((e) => console.error('cron_analytics_purge_failed', errText(e)));
      // Shop housekeeping must never break the cron (e.g. before the shop migrations are applied).
      await processOrderNotifications(env, 20).catch((e) => console.error('shop_order_notice_sweep_failed', errText(e))); // retry admin order notices on every cron
      if (controller.cron === '0 5 * * *') {
        await purgeShopData(env).catch((e) => console.error('shop_purge_failed', errText(e)));
        await expireStaleOrders(env).catch((e) => console.error('shop_expire_failed', errText(e)));
        await syncShopOrders(env).catch((e) => console.error('shop_sync_failed', errText(e)));
      }
    })());
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    const cors = corsHeaders(req, env);
    if (m === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const reply = async (fn) => { const [b, s] = await fn(); return json(b, s, cors); };
    try {
      if (p === '/reader' && m === 'GET') return readerShell();
      if (p === '/reader/app.js' && m === 'GET') return readerAsset('js');
      if (p === '/reader/app.css' && m === 'GET') return readerAsset('css');
      if (p === '/api/shop/reader/session' && m === 'POST') return createReaderSession(req, env);
      if (p === '/api/shop/cart/session' && m === 'POST') return createCartSession(req, env, cors);
      if (p === '/api/shop/config' && m === 'GET') return shopPublicConfig(env, cors, { webPay: webPayLinked(env) });
      if (p === '/buy' || p.startsWith('/my/')) return webShop(req, env, url);
      const readerPageMatch = p.match(/^\/api\/shop\/reader\/page\/(\d+)$/);
      if (readerPageMatch && m === 'GET') return readerPage(req, env, Number(readerPageMatch[1]));
      if (p === '/api/shop/wayl/webhook' && m === 'POST') {
        const body = await req.json().catch(() => null);
        await confirmWaylReference(env, body?.referenceId);
        await confirmWebReference(env, body?.referenceId);
        return json({ ok: true }, 200);
      }
      if (p === '/pay/return' && m === 'GET') {
        const job = confirmWaylReference(env, url.searchParams.get('referenceId')).catch((e) => console.error('wayl_return_failed', errText(e)));
        if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
        return payReturnPage(env);
      }
      if (p === '/api/feed' && m === 'GET') return json(await feed(env), 200, { ...cors, 'Cache-Control': 'no-store' });
      if (p === '/api/stats' && m === 'GET') return json(await stats(env), 200, { ...cors, 'Cache-Control': 'public, max-age=300' });
      if (p === '/api/admin/summary' && m === 'GET') return reply(() => adminSummary(req, env));
      if (p === '/api/admin/analytics' && m === 'GET') return reply(() => adminAnalytics(req, env));
      if (p === '/api/analytics' && m === 'POST') return reply(() => trackAnalytics(req, env));
      if (p === '/api/admin/coupons' && (m === 'GET' || m === 'POST')) return reply(() => adminCoupons(req, env));
      if (p === '/api/rating' && m === 'POST') return reply(() => submit(req, env, 'rating'));
      if (p === '/api/comment' && m === 'POST') return reply(() => submit(req, env, 'comment'));
      if (p === '/api/orders' && m === 'POST') return reply(() => ingest(req, env));
      if (p === '/api/auth/request' && m === 'POST') return reply(() => requestCode(req, env));
      if (p === '/api/auth/verify' && m === 'POST') return reply(() => verifyCode(req, env));
      if (p === '/api/auth/tg/start' && m === 'POST') return reply(() => tgStart(req, env));
      if (p === '/api/auth/tg/poll' && m === 'POST') return reply(() => tgPoll(req, env));
      if (p === '/api/auth/logout' && m === 'POST') return reply(() => logout(req, env));
      if (p === '/api/me' && m === 'GET') return reply(() => me(req, env));
      if (p === '/api/news/channel' && m === 'GET') { const channel = String(env.CHANNEL_URL || ''); const valid = /^https:\/\/t\.me\/[A-Za-z0-9_+/-]+\/?$/.test(channel); return json({ ok: true, channel_url: valid ? channel : '' }, 200, { ...cors, 'Cache-Control': 'public, max-age=3600' }); }
      if (p === '/api/news/telegram/start' && m === 'POST') return reply(() => startNewsTelegram(req, env));
      if (p === '/api/news/telegram/poll' && m === 'POST') return reply(() => pollNewsTelegram(req, env));
      if (p === '/api/subscribe' && m === 'POST') return json({ ok: false, error: 'telegram_only' }, 410, cors);
      if (p === '/api/confirm' && m === 'GET') return confirmEmail(env, url.searchParams.get('t'));
      if (p === '/api/unsubscribe' && m === 'GET') return unsubscribe(env, url.searchParams.get('t'));
      if (p.startsWith('/shop-tg/') && m === 'POST') return shopWebhook(req, env, url, ctx);
      if (p.startsWith('/setup-shop/') && m === 'GET') return setupShopWebhook(env, url);
      if (p.startsWith('/tg/') && m === 'POST') return webhook(req, env, url);
      if (p.startsWith('/setup/') && m === 'GET') return setup(env, url);
      return json({ ok: false, error: 'not_found' }, 404, cors);
    } catch (e) {
      return json({ ok: false, error: 'server_error' }, 500, cors);
    }
  },
};
