import { safeEqual, hit } from './util.js';

const noStore = { 'Cache-Control':'no-store, no-cache, must-revalidate', Pragma:'no-cache', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer' };
const hex = b => [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
async function hmac(keyBytes,value) {
  const key=await crypto.subtle.importKey('raw',keyBytes,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(value)));
}
const sha256 = async value => hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));
const SESSION_MS = 15 * 60 * 1000;

// The purchase entitlement is permanent while the order remains approved; only each browser token expires.
// A reader session is allowed for an approved order. It is also allowed while the owner's
// approval is still being finalised (status review/delivery_failed) but only for a product whose
// reader link was already delivered by the approval flow, so the link works the moment it arrives.
// `productKeyExpr` is the SQL expression holding the product key being checked.
const orderAllowsReader = (productKeyExpr) => `(o.status='approved' OR (o.status IN ('review','delivery_failed')
  AND EXISTS (SELECT 1 FROM shop_delivery_attempts a WHERE a.order_id=o.id AND a.product_key=(${productKeyExpr})||':reader-link' AND a.status='sent')))`;

export async function verifyInitData(initData,botToken,nowMs=Date.now()) {
  if(typeof initData!=='string'||initData.length>8192||!botToken)return null;
  const params=new URLSearchParams(initData),hash=params.get('hash');
  if(!hash||!/^[a-f0-9]{64}$/i.test(hash))return null;
  params.delete('hash');
  const authDate=Number(params.get('auth_date'));
  if(!Number.isFinite(authDate)||Math.abs(nowMs/1000-authDate)>300)return null;
  const check=[...params.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+'='+v).join('\n');
  const secret=await hmac(new TextEncoder().encode('WebAppData'),botToken);
  if(!safeEqual(hex(await hmac(secret,check)),hash.toLowerCase()))return null;
  try {
    const user=JSON.parse(params.get('user')||'null');
    return user?.id?{id:String(user.id),username:user.username?String(user.username).replace(/[^A-Za-z0-9_]/g,'').slice(0,40):''}:null;
  } catch { return null; }
}
export async function createReaderSession(req,env) {
  if(!env.SHOP_TG_TOKEN||!env.SHOP_FILES)return Response.json({ok:false,error:'reader_unavailable'},{status:503,headers:noStore});
  const body=await req.json().catch(()=>null);
  if(!body||!Number.isSafeInteger(body.orderId)||typeof body.productKey!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(body.productKey))
    return Response.json({ok:false,error:'invalid_request'},{status:400,headers:noStore});
  const tgUser=await verifyInitData(body.initData,env.SHOP_TG_TOKEN);
  if(!tgUser)return Response.json({ok:false,error:'telegram_auth_failed'},{status:401,headers:noStore});
  if(!(await hit(env,'rdr-s:'+tgUser.id,10,600)))return Response.json({ok:false,error:'rate_limited'},{status:429,headers:noStore});
  const order=await env.DB.prepare(`SELECT o.id,o.telegram_id,o.items_json FROM shop_orders o WHERE o.id=? AND o.telegram_id=? AND ${orderAllowsReader('?')}`)
    .bind(body.orderId,tgUser.id,body.productKey).first();
  if(!order)return Response.json({ok:false,error:'purchase_not_found'},{status:403,headers:noStore});
  let ids;try{ids=JSON.parse(order.items_json||'[]')}catch{ids=[]}
  if(!Array.isArray(ids)||!ids.includes(body.productKey))return Response.json({ok:false,error:'purchase_not_found'},{status:403,headers:noStore});
  const product=await env.DB.prepare("SELECT product_key,title_ar,content_type,reader_page_count,active FROM shop_products WHERE product_key=?")
    .bind(body.productKey).first();
  if(!product?.active||product.content_type!=='reader'||!Number.isInteger(product.reader_page_count)||product.reader_page_count<1)
    return Response.json({ok:false,error:'reader_not_ready'},{status:409,headers:noStore});
  const token=crypto.randomUUID()+crypto.randomUUID(),now=Date.now(),expires=now+SESSION_MS,hash=await sha256(token);
  await env.DB.prepare('INSERT INTO shop_reader_sessions(session_hash,telegram_id,order_id,product_key,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)')
    .bind(hash,tgUser.id,order.id,product.product_key,expires,now,now).run();
  await env.DB.prepare("INSERT INTO shop_reader_access_logs(telegram_id,order_id,product_key,event,created_at) VALUES(?,?,?,?,?)")
    .bind(tgUser.id,order.id,product.product_key,'session_created',now).run();
  // The licence label comes from the signed Telegram data, never from client-side "unsafe" fields.
  const label=tgUser.username?'@'+tgUser.username:'ID '+tgUser.id;
  return Response.json({ok:true,token,expiresAt:expires,pageCount:product.reader_page_count,title:product.title_ar,label},{headers:noStore});
}
export async function readerPage(req,env,pageNumber) {
  const auth=req.headers.get('Authorization')||'',token=auth.startsWith('Bearer ')?auth.slice(7):'';
  if(!/^[a-f0-9-]{60,80}$/i.test(token)||!Number.isInteger(pageNumber)||pageNumber<1)return new Response('forbidden',{status:403,headers:noStore});
  const hash=await sha256(token),now=Date.now();
  const session=await env.DB.prepare(`SELECT s.telegram_id,s.order_id,s.product_key,p.reader_page_count
    FROM shop_reader_sessions s JOIN shop_orders o ON o.id=s.order_id AND o.telegram_id=s.telegram_id JOIN shop_products p ON p.product_key=s.product_key
    WHERE s.session_hash=? AND s.expires_at>? AND ${orderAllowsReader('s.product_key')} AND p.active=1 AND p.content_type='reader'`)
    .bind(hash,now).first();
  if(!session||pageNumber>session.reader_page_count)return new Response('not found',{status:404,headers:noStore});
  // Throttle scraping: per-minute burst limit plus a total view budget for the 15-minute session.
  if(!(await hit(env,'rdr-p:'+hash,60,60))||!(await hit(env,'rdr-t:'+hash,session.reader_page_count*3,SESSION_MS/1000)))
    return new Response('too many requests',{status:429,headers:{...noStore,'Retry-After':'30'}});
  const obj=await env.SHOP_FILES.get('reader-pages/'+session.product_key+'/'+pageNumber+'.webp');
  if(!obj||obj.size===0)return new Response('page not ready',{status:404,headers:noStore}); // a missing OR zero-byte page is never served
  await env.DB.prepare('UPDATE shop_reader_sessions SET last_seen_at=? WHERE session_hash=?').bind(now,hash).run();
  await env.DB.prepare("INSERT INTO shop_reader_access_logs(telegram_id,order_id,product_key,page_number,event,created_at) VALUES(?,?,?,?,?,?)")
    .bind(session.telegram_id,session.order_id,session.product_key,pageNumber,'page_view',now).run();
  return new Response(obj.body,{headers:{...noStore,'Content-Type':'image/webp'}});
}
// Retention for reader/shop bookkeeping tables (sessions, access logs, webhook dedupe markers).
export async function purgeShopData(env,now=Date.now()) {
  await env.DB.prepare('DELETE FROM shop_reader_sessions WHERE expires_at<?').bind(now-86400000).run();
  await env.DB.prepare('DELETE FROM shop_reader_access_logs WHERE created_at<?').bind(now-90*86400000).run();
  await env.DB.prepare('DELETE FROM shop_webhook_updates WHERE processed_at<?').bind(now-7*86400000).run();
}

const READER_CSS=`*{box-sizing:border-box}body{margin:0;background:#111827;color:#f9fafb;font-family:system-ui,sans-serif}
.top{position:sticky;top:0;background:#172033;padding:12px 16px;display:flex;justify-content:space-between;z-index:2}
.muted{color:#cbd5e1;font-size:13px}.page{padding:12px;max-width:900px;margin:auto;position:relative}
.page img{display:block;width:100%;height:auto;border-radius:8px;background:white;user-select:none;-webkit-user-drag:none}
.page img[hidden]{display:none}
.watermark{position:absolute;inset:12px;overflow:hidden;pointer-events:none}
.watermark span{position:absolute;left:0;right:0;text-align:center;transform:rotate(-25deg);font-size:clamp(15px,3vw,30px);font-weight:700;color:#64748b;opacity:.3;white-space:nowrap}
.watermark .d{top:45%}
.controls{display:flex;gap:12px;justify-content:center;padding:16px}
.controls button{padding:10px 20px;border:0;border-radius:8px;background:#2563eb;color:white;font-size:16px}
.controls button:disabled{opacity:.35}#status{text-align:center;padding:24px;color:#cbd5e1}`;

const READER_JS=`(function(){
var tg=window.Telegram&&window.Telegram.WebApp;if(tg){tg.ready();tg.expand();}
var q=new URLSearchParams(location.search),orderId=Number(q.get('order')),productKey=q.get('product');
var token='',page=1,total=0;
var $=function(id){return document.getElementById(id)};
var status=$('status'),img=$('page'),count=$('count'),mark=$('mark');
function setMark(label){mark.textContent='';[8,30,52,74].forEach(function(top){var s=document.createElement('span');s.style.top=top+'%';s.textContent='نسخة مرخصة · '+label;mark.appendChild(s);});}
async function openSession(){
  var r=await fetch('/api/shop/reader/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:tg.initData,orderId:orderId,productKey:productKey})});
  var j=await r.json().catch(function(){return {}});
  if(!r.ok||!j.ok){status.textContent=j.error==='reader_not_ready'?'الكتاب قيد التجهيز حالياً.':j.error==='rate_limited'?'محاولات كثيرة، أعد المحاولة بعد قليل.':'لا يوجد شراء مؤكد لهذا الكتاب على حسابك.';return false;}
  token=j.token;total=j.pageCount;$('title').textContent=j.title||'قارئ مكتبة الحيالي';setMark(j.label||'');return true;
}
function showPageProblem(msg,keepNav){
  img.hidden=true;count.textContent=page+' / '+total;status.textContent=msg;
  $('prev').disabled=!keepNav||page<=1;$('next').disabled=!keepNav||page>=total;
}
async function loadPage(again){
  var r=await fetch('/api/shop/reader/page/'+page,{headers:{Authorization:'Bearer '+token},cache:'no-store'});
  if(!r.ok){
    var why=await r.text().catch(function(){return ''});
    if(r.status===404&&why==='page not ready'){showPageProblem('هذه الصفحة غير متاحة حالياً. تصفّح الصفحات الأخرى أو تواصل مع الدعم.',true);return;}
    if(r.status===429){showPageProblem('تصفح سريع جداً، انتظر لحظات ثم أعد المحاولة.',true);return;}
    if(!again&&(r.status===403||r.status===404)){if(await openSession())return loadPage(true);return;}
    showPageProblem('انتهت الجلسة. أعد فتح الكتاب من زر القراءة في Telegram.',false);return;
  }
  var blob=await r.blob();if(img.dataset.url)URL.revokeObjectURL(img.dataset.url);
  img.dataset.url=URL.createObjectURL(blob);img.src=img.dataset.url;img.hidden=false;count.textContent=page+' / '+total;status.textContent='';
  $('prev').disabled=page<=1;$('next').disabled=page>=total;
}
async function start(){
  if(!tg||!tg.initData){status.textContent='افتح الكتاب من زر القراءة داخل Telegram.';return}
  if(!Number.isSafeInteger(orderId)||!productKey){status.textContent='رابط القراءة غير صالح.';return}
  if(await openSession())await loadPage(false);
}
$('prev').onclick=function(){if(page>1){page--;loadPage(false)}};
$('next').onclick=function(){if(page<total){page++;loadPage(false)}};
document.addEventListener('contextmenu',function(e){e.preventDefault()});
start().catch(function(){status.textContent='حدث خطأ أثناء فتح الكتاب.'});
})();`;

const assetHeaders=type=>({'Content-Type':type,...noStore});
export function readerAsset(name) {
  if(name==='js')return new Response(READER_JS,{headers:assetHeaders('application/javascript; charset=utf-8')});
  if(name==='css')return new Response(READER_CSS,{headers:assetHeaders('text/css; charset=utf-8')});
  return new Response('not found',{status:404,headers:noStore});
}
export function readerShell() {
 const html=`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><meta name="referrer" content="no-referrer"><title>قارئ مكتبة الحيالي</title><script src="https://telegram.org/js/telegram-web-app.js"></script><link rel="stylesheet" href="/reader/app.css"></head><body><header class="top"><strong id="title">مكتبة الحيالي</strong><span class="muted" id="count"></span></header><main class="page"><img id="page" alt="صفحة الكتاب" draggable="false"><div class="watermark" id="mark"><span class="d">نسخة مرخصة</span></div></main><div class="controls"><button id="prev" disabled>السابق</button><button id="next" disabled>التالي</button></div><div id="status">يتم التحقق من عملية الشراء…</div><script src="/reader/app.js"></script></body></html>`;
 return new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8',...noStore,'Content-Security-Policy':"default-src 'self'; script-src 'self' https://telegram.org; img-src 'self' blob:; style-src 'self'; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org"}});
}
