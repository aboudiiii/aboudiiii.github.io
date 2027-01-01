import { hit, randomHex, visitor } from './util.js';

const noStore = { 'Cache-Control':'no-store, no-cache, must-revalidate', Pragma:'no-cache', 'X-Content-Type-Options':'nosniff' };
const sha256 = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');
const json = (body,status=200,cors={}) => Response.json(body,{status,headers:{...noStore,...cors}});
const CART_TTL_MS = 30 * 60 * 1000;

export async function createCartSession(req, env, cors={}) {
  const body = await req.json().catch(()=>null);
  const allowed=String(env.ALLOWED_ORIGINS||'https://aboudiiii.github.io').split(',').map(x=>x.trim());
  const origin=req.headers.get('Origin')||'';
  if (!origin || !allowed.includes(origin)) return json({ok:false,error:'origin_not_allowed'},403,cors);
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20 ||
      body.items.some(x=>typeof x!=='string'||!/^[a-z0-9_-]{1,12}$/.test(x)) ||
      new Set(body.items).size !== body.items.length || !['A4','Letter','both'].includes(body.size))
    return json({ok:false,error:'invalid_cart' },400,cors);
  if (!(await hit(env,'shop-cart:'+await visitor(req,env),20,600)))
    return json({ok:false,error:'rate_limited'},429,cors);
  const marks=body.items.map(()=>'?').join(',');
  const found=await env.DB.prepare(`SELECT product_key FROM shop_products WHERE active=1 AND product_key IN (${marks})`).bind(...body.items).all();
  if ((found.results||[]).length !== body.items.length)
    return json({ok:false,error:'product_unavailable'},409,cors);
  const token=randomHex(24), now=Date.now(), expires=now+CART_TTL_MS, tokenHash=await sha256(token);
  await env.DB.prepare('INSERT INTO shop_cart_sessions(token_hash,selected_items,paper_size,created_at,expires_at) VALUES(?,?,?,?,?)')
    .bind(tokenHash,JSON.stringify(body.items),body.size,now,expires).run();
  return json({ok:true,token,expiresAt:expires},200,cors);
}

export async function redeemCartSession(env, token, telegramId) {
  if (typeof token!=='string' || !/^[a-f0-9]{48}$/.test(token)) return {ok:false,reason:'invalid'};
  const now=Date.now(), hash=await sha256(token);
  const row=await env.DB.prepare('SELECT selected_items,paper_size FROM shop_cart_sessions WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?').bind(hash,now).first();
  if (!row) return {ok:false,reason:'expired_or_used'};
  let ids; try { ids=JSON.parse(row.selected_items); } catch { return {ok:false,reason:'invalid'}; }
  if (!Array.isArray(ids)||!ids.length||ids.length>20||new Set(ids).size!==ids.length||ids.some(x=>typeof x!=='string')) return {ok:false,reason:'invalid'};
  const marks=ids.map(()=>'?').join(',');
  const active=await env.DB.prepare(`SELECT product_key FROM shop_products WHERE active=1 AND product_key IN (${marks})`).bind(...ids).all();
  if ((active.results||[]).length!==ids.length) return {ok:false,reason:'product_unavailable'};
  const result=await env.DB.batch([
    env.DB.prepare('UPDATE shop_cart_sessions SET consumed_at=?,consumed_by=? WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?').bind(now,String(telegramId),hash,now),
    env.DB.prepare('UPDATE shop_users SET selected_items=?,paper_size=?,web_cart_size=?,updated_at=? WHERE telegram_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM shop_cart_sessions WHERE token_hash=? AND consumed_at=? AND consumed_by=?)')
      .bind(JSON.stringify(ids),row.paper_size,row.paper_size,now,String(telegramId),hash,now,String(telegramId))
  ]);
  if (Number(result?.[0]?.meta?.changes||0)!==1 || Number(result?.[1]?.meta?.changes||0)!==1) return {ok:false,reason:'expired_or_used'};
  return {ok:true,items:ids,size:row.paper_size};
}

export async function shopPublicConfig(env,cors={},extra={}) {
  const row=await env.DB.prepare("SELECT setting_value FROM shop_settings WHERE setting_key='usd_iqd_rate'").first();
  const rate=Number(row?.setting_value);
  if (!Number.isFinite(rate)||rate<100||rate>100000) return json({ok:false,error:'currency_unavailable'},503,cors);
  return json({ok:true,usdIqdRate:rate,currencyMode:'dual',...(extra.webPay?{webPay:true}:{})},200,cors);
}
