import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { safeEqual, sha } from './util.js';
import { mirrorShopOrder } from './shoplink.js';
import { redeemCartSession } from './shopcart.js';
import { waylOffered, waylLink, createWaylLink, waylPaid, invalidateWaylLink } from './wayl.js';
import { confirmNewsTelegram, createAnnouncement, cancelAnnouncement, sendAnnouncement } from './subs.js';

const API = (env, method) => `https://api.telegram.org/bot${env.SHOP_TG_TOKEN}/${method}`;
const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const money = (n, multiplier = 1) => String.fromCharCode(36) + (Number(n || 0) * multiplier / 100).toFixed(2);
export const automaticBundleDiscount = (ids, subtotal) => Math.min(subtotal, (ids.includes('i') && ids.includes('k') ? 100 : 0) + (['m','a','f','s'].every(k=>ids.includes(k)) ? 125 : 0));
export async function iqdAmount(env,n,multiplier=1) {
  const row=await env.DB.prepare("SELECT setting_value FROM shop_settings WHERE setting_key='usd_iqd_rate'").first();
  const rate=Number(row?.setting_value);
  const safeRate=Number.isFinite(rate)&&rate>=100&&rate<=100000?rate:1500;
  return Math.round((Number(n||0)*multiplier/100*safeRate)/250)*250;
}
async function moneyDual(env,n,multiplier=1) {
  const iqd=await iqdAmount(env,n,multiplier);
  return `${money(n,multiplier)} · ${iqd.toLocaleString('en-US')} IQD`;
}
// Every JSON Telegram call is bounded. The limit is far below the 2-minute outbox lease, so a hung request cannot outlive its lease.
// A timeout or dropped connection is AMBIGUOUS: Telegram may already have accepted the message. See ORDER_NOTIFICATIONS.md.
export const TG_TIMEOUT_MS = 15000;
const isAmbiguousTelegramError = (e) => /_(timeout|network_error)$/.test(String(e?.message || ''));
async function tg(env, method, payload) {
  let r;
  try {
    r = await fetch(API(env, method), { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload), signal:AbortSignal.timeout(TG_TIMEOUT_MS) });
  } catch(e) {
    // Never include the URL (it contains the bot token) or the raw error text.
    throw new Error('telegram_' + method + (e?.name==='TimeoutError'||e?.name==='AbortError' ? '_timeout' : '_network_error'));
  }
  const j = await r.json().catch(()=>({}));
  if (!r.ok || !j.ok) {
  if (method === 'setWebhook') {
    const description = String(j.description || '')
      .replace(/https?:\/\/\S+/gi, '<url-redacted>')
      .replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>')
      .slice(0, 160);

    console.error('telegram_setWebhook_diagnostic', {
      http_status: r.status,
      error_code: j.error_code || null,
      description
    });
  }

  throw new Error('telegram_' + method + '_failed');
}
  return j.result;
}
const kb = rows => ({ inline_keyboard: rows });
export async function say(env, chat, text, reply_markup) {
  return tg(env, 'sendMessage', {chat_id:chat, text, parse_mode:'HTML', disable_web_page_preview:true, ...(reply_markup?{reply_markup}:{})});
}
async function user(env, from) {
  const id=String(from.id), now=Date.now();
  await env.DB.prepare(`INSERT INTO shop_users(telegram_id,username,first_name,created_at,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,updated_at=excluded.updated_at`)
    .bind(id,from.username||null,from.first_name||'',now,now).run();
  return env.DB.prepare('SELECT * FROM shop_users WHERE telegram_id=?').bind(id).first();
}
async function products(env, section) {
  const q= section ? env.DB.prepare('SELECT * FROM shop_products WHERE active=1 AND section=? ORDER BY sort_order') : env.DB.prepare('SELECT * FROM shop_products WHERE active=1 ORDER BY sort_order');
  return (section ? await q.bind(section).all() : await q.all()).results || [];
}
const sections = [
  ['novels','📖 الروايات'],['coloring','🎨 كتب التلوين'],['planners','📋 التعليم والمخططات'],['programming','💻 كتب البرمجة']
];
async function home(env, chat, lang='ar') {
  const row=await env.DB.prepare('SELECT language FROM shop_users WHERE telegram_id=?').bind(String(chat)).first();
  lang=row?.language||lang;
  const en=lang==='en';
  const names=en?['📖 Novels','🎨 Coloring Books','📋 Planners & Learning','💻 Programming']:sections.map(x=>x[1]);
  const rows=sections.map(([id],i)=>[{text:names[i],callback_data:'s:cat:'+id}]);
  rows.push([{text:en?'🛒 Cart':'🛒 السلة',callback_data:'s:cart'},{text:en?'📦 My orders':'📦 طلباتي',callback_data:'s:orders'}]);
  rows.push([{text:en?'🌍 Country':'🌍 اختيار الدولة',callback_data:'s:country'}]);
  rows.push([{text:en?'🎟 Coupon':'🎟 إدخال كوبون',callback_data:'s:coupon'}]);
  rows.push([{text:en?'🎁 Free samples':'🎁 عينات مجانية',callback_data:'s:samples'}]);
  rows.push([{text:en?'💬 Support':'💬 الدعم',callback_data:'s:support'}]);
  rows.push([{text:en?'👥 Invite a friend':'👥 دعوة صديق',callback_data:'s:referral'}]);
  rows.push([{text:en?'🌐 العربية':'🌐 English',callback_data:'s:lang'}]);
  return say(env,chat,en?'Welcome to Al-Hayali Digital Library 📚\nChoose a category:':'مرحباً بك في مكتبة الحيالي الرقمية 📚\nاختر القسم الذي تريد تصفحه:',kb(rows));
}
async function showCategory(env, chat, section) {
  const list=await products(env,section);
  const selectedUser=await env.DB.prepare('SELECT country FROM shop_users WHERE telegram_id=?').bind(String(chat)).first();
  const priceMultiplier=await countryMultiplier(env,selectedUser?.country);
  if(!list.length) return say(env,chat,'لا توجد منتجات متاحة حالياً.');
  const rows=await Promise.all(list.map(async p=>[{text:`${p.title_ar} — ${await moneyDual(env,p.price_usd_cents,priceMultiplier)}`,callback_data:'s:p:'+p.product_key}]));
  rows.push([{text:'⬅️ الأقسام',callback_data:'s:home'}]);
  return say(env,chat,'اختر المنتج لعرض التفاصيل:',kb(rows));
}
async function showProduct(env, chat, id, uid) {
  const p=await env.DB.prepare('SELECT * FROM shop_products WHERE product_key=? AND active=1').bind(id).first();
  if(!p) return say(env,chat,'المنتج غير متاح.');
  const cart=await env.DB.prepare('SELECT selected_items FROM shop_users WHERE telegram_id=?').bind(uid).first();
  const selected=JSON.parse(cart?.selected_items||'[]');
  const rows=[[{text:selected.includes(id)?'➖ إزالة من السلة':'➕ أضف إلى السلة',callback_data:'s:toggle:'+id}]];
  rows.push([{text:'🛒 عرض السلة',callback_data:'s:cart'},{text:'⬅️ رجوع',callback_data:'s:cat:'+p.section}]);
  const desc=p.description_ar||'ملف رقمي قابل للتنزيل بعد تأكيد الدفع.';
  const u=await env.DB.prepare('SELECT country FROM shop_users WHERE telegram_id=?').bind(uid).first();
  const priceMultiplier=await countryMultiplier(env,u?.country);
  return say(env,chat,`<b>${esc(p.title_ar)}</b>\n\n${esc(desc)}\n\nالسعر: <b>${await moneyDual(env,p.price_usd_cents,priceMultiplier)}</b>`,kb(rows));
}
async function cart(env, chat, uid) {
  const u=await env.DB.prepare('SELECT selected_items,country,paper_size,coupon_code FROM shop_users WHERE telegram_id=?').bind(uid).first();
  const ids=JSON.parse(u?.selected_items||'[]');
  if(!ids.length) return say(env,chat,'سلتك فارغة حالياً.',kb([[{text:'🛍 تصفح المنتجات',callback_data:'s:home'}]]));
  const marks=ids.map(()=>'?').join(',');
  const r=await env.DB.prepare(`SELECT product_key,title_ar,price_usd_cents FROM shop_products WHERE product_key IN (${marks}) AND active=1`).bind(...ids).all();
  const items=r.results||[], subtotal=items.reduce((a,p)=>a+p.price_usd_cents,0);
  const automaticDiscount=automaticBundleDiscount(ids,subtotal);
  let couponDiscount=0;
  if(u?.coupon_code) {
    const cp=await env.DB.prepare("SELECT percent FROM shop_coupons WHERE code=? AND active=1 AND (expires_at=0 OR expires_at>?) AND (max_uses<0 OR used_count<max_uses)").bind(u.coupon_code,Date.now()).first();
    if(cp) couponDiscount=Math.round((subtotal-automaticDiscount)*Number(cp.percent||0)/100);
  }
  const discount=automaticDiscount+couponDiscount,total=Math.max(0,subtotal-discount);
  const priceMultiplier=await countryMultiplier(env,u?.country);
  const rows=items.map(p=>[{text:'❌ '+p.title_ar,callback_data:'s:toggle:'+p.product_key}]);
  rows.push([{text:'إتمام الطلب',callback_data:'s:checkout'}],[{text:'إفراغ السلة',callback_data:'s:clear'},{text:'متابعة التسوق',callback_data:'s:home'}]);
  const summary=(automaticDiscount?`\nخصم الحزم: <b>-${await moneyDual(env,automaticDiscount,priceMultiplier)}</b>`:'')+(couponDiscount?`\nخصم الكوبون: <b>-${await moneyDual(env,couponDiscount,priceMultiplier)}</b>`:'');
  const sizeLine=u?.paper_size?`\nالحجم: ${esc(u.paper_size)}`:'';
  const itemLines=await Promise.all(items.map(async p=>esc(p.title_ar)+' — '+await moneyDual(env,p.price_usd_cents,priceMultiplier)));
  return say(env,chat,itemLines.join('\n')+summary+sizeLine+`\n\nالإجمالي: <b>${await moneyDual(env,total,priceMultiplier)}</b>`,kb(rows));
}
async function orders(env, chat, uid) {
  const r=await env.DB.prepare('SELECT id,total_usd_cents,status,created_at FROM shop_orders WHERE telegram_id=? ORDER BY id DESC LIMIT 10').bind(uid).all();
  if(!r.results?.length) return say(env,chat,'لا توجد طلبات سابقة.');
  const lines=await Promise.all(r.results.map(async o=>`#${o.id} · ${await moneyDual(env,o.total_usd_cents)} · ${o.status}`));
  const rows=r.results.filter(o=>['pending','review'].includes(o.status)).map(o=>[{text:`إلغاء الطلب #${o.id}`,callback_data:'s:cancelorder:'+o.id}]);
  return say(env,chat,'<b>طلباتك الأخيرة</b>\n'+lines.join('\n'),rows.length?kb(rows):undefined);
}
async function checkout(env, chat, uid) {
  const u=await env.DB.prepare('SELECT selected_items,country,coupon_code,web_cart_size FROM shop_users WHERE telegram_id=?').bind(uid).first();
  const ids=JSON.parse(u?.selected_items||'[]');
  if(!ids.length) return say(env,chat,'السلة فارغة.');
  if(['A4','Letter','both'].includes(u.web_cart_size)) return createOrder(env,chat,uid,u.web_cart_size);
  return say(env,chat,'اختر حجم الملفات:',kb([[{text:'A4',callback_data:'s:size:A4'},{text:'Letter',callback_data:'s:size:Letter'}],[{text:'النسختان',callback_data:'s:size:both'}],[{text:'إلغاء',callback_data:'s:cart'}]]));
}
async function createOrder(env, chat, uid, size) {
  if (!['A4','Letter','both'].includes(size)) return say(env,chat,'حجم الملف غير صالح. اختر A4 أو Letter أو النسختين.');
  const u=await env.DB.prepare('SELECT selected_items,country,coupon_code,referral_code FROM shop_users WHERE telegram_id=?').bind(uid).first();
  const ids=JSON.parse(u?.selected_items||'[]');
  if(!Array.isArray(ids) || !ids.length) return say(env,chat,'السلة فارغة.');
  if(ids.length>20 || ids.some(x=>typeof x!=='string') || new Set(ids).size!==ids.length) return say(env,chat,'السلة غير صالحة. أعد اختيار المنتجات من جديد.');
  const rows=await env.DB.prepare(`SELECT product_key,price_usd_cents,is_single FROM shop_products WHERE active=1 AND product_key IN (${ids.map(()=>'?').join(',')})`).bind(...ids).all();
  const items=rows.results||[];
  if(items.length!==ids.length) return say(env,chat,'بعض المنتجات لم تعد متاحة. حدّث سلتك.');
  const actualSize=items.some(x=>x.is_single)?'A4':size;
  const subtotal=items.reduce((n,p)=>n+p.price_usd_cents,0);
  const priceMultiplier=await countryMultiplier(env,u?.country);
  // Keep the website's two automatic bundle deals authoritative on the server.
  const automaticDiscount=automaticBundleDiscount(ids,subtotal);
  let couponDiscount=0, couponCode=null;
  if(u.coupon_code) {
    const cp=await env.DB.prepare("SELECT percent FROM shop_coupons WHERE code=? AND active=1 AND (expires_at=0 OR expires_at>?) AND (max_uses<0 OR used_count<max_uses)").bind(u.coupon_code,Date.now()).first();
    if(cp) { couponDiscount=Math.round((subtotal-automaticDiscount)*Number(cp.percent||0)/100); couponCode=u.coupon_code; }
  }
  const discount=automaticDiscount+couponDiscount;
  const discountedSubtotal=Math.max(0,subtotal-discount);
  const total=Math.round(discountedSubtotal*priceMultiplier);
  const now=Date.now();
  // ONE atomic D1 batch (a single transaction): order + items + coupon reservation + cart clearing either ALL happen or NOTHING does.
  // There is no intermediate state to recover from, so a crash can never strand a cart or consume a coupon without an order.
  // Every statement after the first is guarded on the order row existing, and the order insert is guarded on the cart being unchanged
  // and the coupon still being usable - so concurrent requests and double taps create exactly one order and use the coupon once.
  const cartRaw=u.selected_items;
  let oid=null;
  for(let attempt=0;attempt<3&&oid===null;attempt++) {
    const nx=await env.DB.prepare("SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name='shop_orders'),0),COALESCE((SELECT MAX(id) FROM shop_orders),0))+1 AS next").first();
    const candidate=Number(nx?.next)||1;
    const stmts=[env.DB.prepare(`INSERT INTO shop_orders(id,telegram_id,items_json,paper_size,subtotal_usd_cents,discount_usd_cents,total_usd_cents,currency_country,coupon_code,referral_code,status,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,'pending',?,? WHERE EXISTS(SELECT 1 FROM shop_users WHERE telegram_id=? AND selected_items=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM shop_coupons WHERE code=? AND active=1 AND (max_uses<0 OR used_count<max_uses) AND (expires_at=0 OR expires_at>?)))`)
      .bind(candidate,uid,JSON.stringify(ids),actualSize,subtotal,discount,total,u.country||'IQ',couponCode,u.referral_code??null,now,now,uid,cartRaw,couponCode,couponCode,now)];
    if(couponCode) stmts.push(env.DB.prepare('UPDATE shop_coupons SET used_count=used_count+1 WHERE code=? AND EXISTS(SELECT 1 FROM shop_orders WHERE id=? AND coupon_code=?)').bind(couponCode,candidate,couponCode));
    // Outbox row for the admin-channel notice: same transaction as the order, so it can never be lost. One row per order (UNIQUE order_id).
    stmts.push(env.DB.prepare("INSERT INTO shop_order_notifications(order_id,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,'pending',0,?,?,? WHERE EXISTS(SELECT 1 FROM shop_orders WHERE id=?)").bind(candidate,now,now,now,candidate));
    for(const it of items) stmts.push(env.DB.prepare('INSERT INTO shop_order_items(order_id,product_key,unit_price_usd_cents) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM shop_orders WHERE id=?)').bind(candidate,it.product_key,it.price_usd_cents,candidate));
    stmts.push(env.DB.prepare("UPDATE shop_users SET selected_items='[]',coupon_code=NULL,web_cart_size=NULL,updated_at=? WHERE telegram_id=? AND selected_items=? AND EXISTS(SELECT 1 FROM shop_orders WHERE id=?)").bind(now,uid,cartRaw,candidate));
    let res;
    try { res=await env.DB.batch(stmts); }
    catch(e) { if(/UNIQUE|constraint/i.test(String(e?.message||''))&&attempt<2) continue; throw e; } // id raced with another order: nothing was written, pick a fresh id
    if(res[0]?.meta?.changes===1) oid=candidate;
    else {
      const still=await env.DB.prepare('SELECT selected_items FROM shop_users WHERE telegram_id=?').bind(uid).first();
      if(still?.selected_items===cartRaw) return say(env,chat,'انتهت صلاحية الكوبون أو نفدت استخداماته. أعد المحاولة.');
      return say(env,chat,'تمت معالجة سلتك بالفعل. افتح طلباتي لمتابعة طلبك.');
    }
  }
  if(oid===null) throw new Error('order_id_conflict');
  // The customer sees only the order confirmation, the ZainCash destination, and a support option.
  // Admin order details and receipt controls are handled in the private receipts channel.
  try {
    const paymentText = env.STAGING === 'true'
      ? [
          'تم تسجيل طلبك بنجاح للاختبار ✅',
          `رقم الطلب: <b>#${oid}</b>`,
          `المبلغ التجريبي: <b>${await moneyDual(env,total)}</b>`,
          '',
          '<b>TEST MODE - NO REAL PAYMENT.</b>',
          'هذا طلب اختبار على النسخة التجريبية. لا تحوّل أي أموال ولا ترسل دفعة حقيقية.'
        ].join('\n')
      : [
          'تم تسجيل طلبك بنجاح ✅',
          `رقم الطلب: <b>#${oid}</b>`,
          `المبلغ المطلوب: <b>${await moneyDual(env,total)}</b>`,
          '',
          esc(env.SHOP_PAYMENT_INSTRUCTIONS || 'يرجى التواصل مع الدعم لمعرفة طريقة الدفع المتاحة.'),
          '',
          'بعد إتمام الدفع أرسل صورة الإيصال هنا. ستتم مراجعته من الإدارة.'
        ].join('\n');
    const support = [{ text: '💬 ما عندي زين كاش — أريد أتواصل', callback_data: 's:support' }];
    // Online payment is an extra on top of the manual instructions: if Wayl fails, the order and the old way still work.
    let payUrl = null;
    if (waylOffered(env, uid)) {
      try { payUrl = await createWaylLink(env, oid, await iqdAmount(env, total)); }
      catch (e) { console.error('shopbot_wayl_link_failed', String(e?.message || '').slice(0, 120)); }
    }
    if (payUrl) {
      await say(env, chat, ['تم تسجيل طلبك بنجاح ✅', `رقم الطلب: <b>#${oid}</b>`, `المبلغ: <b>${await moneyDual(env, total)}</b>`, '',
        '💳 ادفع من الزر (زين كاش، بطاقة، FIB…) ويوصلك طلبك هنا تلقائياً. الرابط صالح ٢٤ ساعة.'].join('\n'),
      kb([[{ text: '💳 ادفع الآن', url: payUrl }], [{ text: '✅ دفعت، أرسل طلبي', callback_data: 's:paycheck:' + oid }], support]));
    } else await say(env, chat, paymentText, kb([support]));
  } catch(e) { console.error('shopbot_order_notice_failed',String(e?.message||'').slice(0,120)); }
  // Admin-channel notice right away. A failure here is recorded in the outbox and retried; it never undoes or fails the order.
  await sendOrderNotification(env,oid,{force:true}).catch((e)=>console.error('shopbot_order_channel_notice_failed',notifyError(e)));
}
async function showSamples(env,chat,uid) {
  const used=await env.DB.prepare('SELECT COUNT(*) n FROM shop_samples WHERE telegram_id=?').bind(uid).first();
  if((used?.n||0)>=3) return say(env,chat,'وصلت إلى الحد المسموح: 3 عينات مجانية.');
  return say(env,chat,'اختر عينة مجانية (متاح حتى 3 عينات):',kb([
    [{text:'عينة تلوين A4',callback_data:'s:sample:Free_Sample_A4.pdf'}],
    [{text:'عينة تلوين Letter',callback_data:'s:sample:Free_Sample_Letter.pdf'}],
    [{text:'عينة مدينة الأصداء',callback_data:'s:sample:Echo_City_Free_Sample.pdf'}],
    [{text:'عينة المرايا الثلاث',callback_data:'s:sample:Three_Mirrors_Free_Sample.pdf'}]
  ]));
}
async function sendSample(env,chat,uid,name) {
  const allowed=new Set(['Free_Sample_A4.pdf','Free_Sample_Letter.pdf','Echo_City_Free_Sample.pdf','Three_Mirrors_Free_Sample.pdf']);
  if(!allowed.has(name)) return say(env,chat,'العينة غير متاحة.');
  // Reserve a slot before contacting Telegram so concurrent clicks cannot exceed the 3-sample cap.
  const reserved=await env.DB.prepare(`INSERT INTO shop_samples(telegram_id,sample_key,created_at)
    SELECT ?,?,? WHERE (SELECT COUNT(*) FROM shop_samples WHERE telegram_id=?) < 3`)
    .bind(uid,name,Date.now(),uid).run();
  if(!reserved.meta.changes) return say(env,chat,'وصلت إلى الحد المسموح: 3 عينات مجانية.');
  const reservationId=reserved.meta.last_row_id;
  try {
    const key='samples/'+name, obj=await env.SHOP_FILES.get(key);
    if(!obj) throw new Error('sample_missing');
    const form=new FormData(); form.set('chat_id',chat); form.set('caption','عينة مجانية من مكتبة الحيالي');
    const stamped=await stampedSampleFile(env,uid,name,obj);
    form.set('document',new File([stamped],name,{type:'application/pdf'}));
    const res=await fetch(API(env,'sendDocument'),{method:'POST',body:form});
    const data=await res.json().catch(()=>({}));
    if(!res.ok||!data.ok) throw new Error('sample_delivery_failed');
    await say(env,chat,'استمتع بالعينة! ❤️');
  } catch(e) {
    await env.DB.prepare('DELETE FROM shop_samples WHERE id=? AND telegram_id=?').bind(reservationId,uid).run();
    throw e;
  }
}
async function transitionOrderAndReleaseCoupon(env, orderId, telegramId, fromStatus, toStatus, reason = null) {
  const now=Date.now();
  const statements=[
    env.DB.prepare(`UPDATE shop_orders SET status=?,rejection_reason=?,coupon_release_state=CASE WHEN coupon_code IS NOT NULL AND coupon_release_state=0 THEN 1 ELSE coupon_release_state END,updated_at=? WHERE id=? AND telegram_id=? AND status=?
        AND NOT EXISTS (SELECT 1 FROM shop_delivery_locks WHERE order_id=shop_orders.id AND expires_at>?)`)
      .bind(toStatus,reason,now,orderId,telegramId,fromStatus,now),
    env.DB.prepare(`UPDATE shop_coupons SET used_count=MAX(0,used_count-1) WHERE code=(SELECT coupon_code FROM shop_orders WHERE id=? AND status=? AND coupon_release_state=1)`)
      .bind(orderId,toStatus),
    env.DB.prepare(`UPDATE shop_orders SET coupon_release_state=2 WHERE id=? AND status=? AND coupon_release_state=1`)
      .bind(orderId,toStatus)
  ];
  const result=await env.DB.batch(statements);
  return Number(result?.[0]?.meta?.changes||0)>0;
}
export async function stampPdf(bytes, label, watermark) {
  if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) throw new Error('invalid_pdf_bytes');
  const input = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (input.byteLength > 25 * 1024 * 1024) throw new Error('pdf_too_large_to_stamp');
  const pdf = await PDFDocument.load(input, { updateMetadata: true, throwOnInvalidObject: false });
  const pages = pdf.getPages();
  if (!pages.length || pages.length > 500) throw new Error('pdf_page_limit');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const footer = String(label).replace(/[^\x20-\x7E]/g, '').slice(0, 140);
  const mark = String(watermark).replace(/[^\x20-\x7E]/g, '').slice(0, 100);
  pages.forEach((page, index) => {
    const { width, height } = page.getSize();
    if (index >= 1 && footer) {
      const size = 7;
      const textWidth = font.widthOfTextAtSize(footer, size);
      page.drawText(footer, { x: Math.max(12, (width - textWidth) / 2), y: 10, size, font, color: rgb(0.42,0.42,0.42), opacity: 0.72 });
    }
    if (index >= 2 && ((index + 1) * 7) % 9 === 0 && mark) {
      const size = Math.min(22, Math.max(12, width / 24));
      const textWidth = font.widthOfTextAtSize(mark, size);
      page.drawText(mark, { x: Math.max(12, (width - textWidth) / 2), y: height * 0.48, size, font, color: rgb(0.55,0.55,0.55), opacity: 0.16, rotate: degrees(-28) });
    }
  });
  pdf.setProducer('Al-Hayali Digital Library');
  pdf.setSubject(footer || 'Personal-use digital license');
  pdf.setModificationDate(new Date());
  return await pdf.save({ useObjectStreams: true });
}
async function stampedOrderFile(env, order, product, key) {
  const obj = await env.SHOP_FILES.get(key);
  if (!obj) throw new Error('r2_missing:' + key);
  const filename = key.split('/').pop();
  const source = await obj.arrayBuffer();
  if (!filename.toLowerCase().endsWith('.pdf')) return { bytes: source, filename, contentType: obj.httpMetadata?.contentType || 'application/octet-stream' };
  const userRow = await env.DB.prepare('SELECT username FROM shop_users WHERE telegram_id=?').bind(order.telegram_id).first();
  const username = String(userRow?.username || order.telegram_id).replace(/[^A-Za-z0-9_]/g, '').slice(0,40) || String(order.telegram_id);
  const label = 'Licensed to order #' + order.id + ' - @' + username + ' - personal use only';
  const watermark = 'Order #' + order.id + ' @' + username;
  const bytes = await stampPdf(source, label, watermark);
  return { bytes, filename, contentType: 'application/pdf' };
}
async function stampedSampleFile(env, uid, name, obj) {
  const bytes = await stampPdf(await obj.arrayBuffer(), 'Free sample - user ' + uid + ' - not for resale', 'Sample user ' + uid);
  return bytes;
}
// ---- Order notification outbox (shop_order_notifications, migration 0013) ----
// States: pending -> sending (atomic claim + lease) -> sent | failed (backoff, retried) | skipped (order no longer open).
// Telegram has no exactly-once delivery: if Telegram accepts the message and the Worker dies BEFORE the result is saved, the lease expires
// and the notice is sent once more. That duplicate window is deliberate (a missing notice is worse than a repeated one).
// Ambiguous outcomes: a Telegram timeout or dropped connection (tg() reports *_timeout / *_network_error) may have happened AFTER Telegram accepted
// the message. The row is then recorded as failed and retried after the backoff, which can produce ONE duplicate notice. This design never claims
// exactly-once delivery; it guarantees at-least-once while the order is open. Documented in ORDER_NOTIFICATIONS.md.
export const NOTIFY_LEASE_MS = 2 * 60 * 1000;
const NOTIFY_MAX_ATTEMPTS = 12;
const notifyBackoff = (attempts) => Math.min(60 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, attempts - 1));
const notifyError = (e) => String(e?.message || e || 'unknown').replace(/\d{5,}:[A-Za-z0-9_-]+/g, '<redacted>').replace(/[A-Za-z0-9_-]{32,}/g, (x) => (/^[A-Za-z_]+$/.test(x) ? x : '<redacted>')).slice(0, 200); // keep our own long error codes, hide token-like strings
async function orderNoticeText(env, o) {
  const items = (await env.DB.prepare('SELECT p.title_ar title,i.unit_price_usd_cents price FROM shop_order_items i JOIN shop_products p ON p.product_key=i.product_key WHERE i.order_id=? ORDER BY p.sort_order,i.product_key').bind(o.id).all()).results || [];
  const u = await env.DB.prepare('SELECT username FROM shop_users WHERE telegram_id=?').bind(o.telegram_id).first();
  const lines = [
    `🆕 <b>طلب جديد #${o.id}</b> — الحالة: ${o.status === 'review' ? 'review (وصل الإيصال، قيد المراجعة)' : 'pending (بانتظار إيصال الدفع)'}`,
    ...(env.STAGING === 'true' ? ['', '⚠️ <b>TEST MODE - NO REAL PAYMENT</b>'] : []),
    '',
    `العميل: ${esc(o.telegram_id)}${u?.username ? ' (@' + esc(u.username) + ')' : ''}`,
    `الدولة: ${esc(o.currency_country || 'IQ')}`,
    `حجم الورق: ${esc(o.paper_size)}`,
    '',
    '<b>المنتجات:</b>',
    ...items.map((it, n) => `${n + 1}. ${esc(it.title)} ×1 — ${money(it.price)}`),
    '',
    `المجموع قبل الخصم: ${money(o.subtotal_usd_cents)}`,
    ...(o.discount_usd_cents > 0 ? [`الخصم: -${money(o.discount_usd_cents)}${o.coupon_code ? ' (كوبون ' + esc(o.coupon_code) + ')' : ''}`] : []),
    `الإجمالي: <b>${await moneyDual(env, o.total_usd_cents)}</b>`,
    '',
    o.status === 'review' ? 'الإيصال مرسل بنفس رقم الطلب.' : 'سيصل الإيصال لاحقاً كرد على هذه الرسالة وبنفس رقم الطلب.'
  ];
  return lines.join('\n');
}
// Claim atomically, send once, record the result. Returns 'sent' | 'skipped' | 'busy' | 'failed'.
export async function sendOrderNotification(env, orderId, { force = false } = {}) {
  const now = Date.now(), lease = crypto.randomUUID();
  const claim = await env.DB.prepare(`UPDATE shop_order_notifications SET status='sending',lease_token=?,lease_expires_at=?,attempts=attempts+1,last_attempt_at=?,updated_at=?
    WHERE order_id=? AND attempts<? AND ((status IN ('pending','failed') AND (?=1 OR next_attempt_at<=?)) OR (status='sending' AND lease_expires_at<=?))`)
    .bind(lease, now + NOTIFY_LEASE_MS, now, now, orderId, NOTIFY_MAX_ATTEMPTS, force ? 1 : 0, now, now).run();
  if (claim.meta.changes !== 1) return 'busy';
  const finish = (sql, ...a) => env.DB.prepare(sql).bind(...a).run();
  const o = await env.DB.prepare("SELECT * FROM shop_orders WHERE id=? AND status IN ('pending','review')").bind(orderId).first();
  if (!o) { await finish("UPDATE shop_order_notifications SET status='skipped',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE order_id=? AND lease_token=? AND status='sending'", Date.now(), orderId, lease); return 'skipped'; }
  let messageId;
  try {
    const channel = String(env.SHOP_RECEIPTS_CHANNEL_ID || '');
    if (!channel) throw new Error('receipts_channel_missing');
    const sent = await say(env, channel, await orderNoticeText(env, o));
    messageId = String(sent?.message_id ?? '');
    if (!messageId) throw new Error('telegram_no_message_id');
  } catch (e) {
    const row = await env.DB.prepare('SELECT attempts FROM shop_order_notifications WHERE order_id=?').bind(orderId).first();
    await finish("UPDATE shop_order_notifications SET status='failed',last_error=?,next_attempt_at=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE order_id=? AND lease_token=? AND status='sending'",
      notifyError(e), Date.now() + notifyBackoff(Number(row?.attempts || 1)), Date.now(), orderId, lease);
    return 'failed';
  }
  const save = () => finish("UPDATE shop_order_notifications SET status='sent',telegram_message_id=?,sent_at=?,last_error=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE order_id=? AND lease_token=? AND status='sending'", messageId, Date.now(), Date.now(), orderId, lease);
  try { await save(); } catch { try { await save(); } catch (e2) { console.error('shopbot_order_notice_unsaved', orderId, notifyError(e2)); } } // after this the lease expires and one resend is possible
  return 'sent';
}
// Recovery sweep: due pending/failed rows and rows whose lease expired (the Worker stopped mid-send). Bounded, safe to run concurrently.
export async function processOrderNotifications(env, limit = 5) {
  const now = Date.now();
  let due;
  try {
    due = (await env.DB.prepare(`SELECT order_id FROM shop_order_notifications WHERE attempts<? AND ((status IN ('pending','failed') AND next_attempt_at<=?) OR (status='sending' AND lease_expires_at<=?))
      ORDER BY next_attempt_at LIMIT ?`).bind(NOTIFY_MAX_ATTEMPTS, now, now, limit).all()).results || [];
  } catch (e) { if (/no such table/i.test(String(e?.message || ''))) return 0; throw e; }
  let n = 0;
  for (const r of due) { try { if ((await sendOrderNotification(env, r.order_id)) === 'sent') n++; } catch (e) { console.error('shopbot_order_notice_sweep_failed', notifyError(e)); } }
  return n;
}
// Owner-only: put a FAILED notice (e.g. after the 12-attempt cap) back into the outbox. It does not send anything itself; the outbox does.
export async function retryOrderNotice(env, orderId) {
  const o = await env.DB.prepare('SELECT status FROM shop_orders WHERE id=?').bind(orderId).first();
  if (!o) return `الطلب #${orderId} غير موجود.`;
  const n = await env.DB.prepare('SELECT status,attempts FROM shop_order_notifications WHERE order_id=?').bind(orderId).first();
  if (!n) return `لا يوجد سجل إشعار للطلب #${orderId} (طلب أُنشئ قبل تفعيل الإشعارات).`;
  if (n.status === 'sent') return `إشعار الطلب #${orderId} أُرسل بالفعل ولا يُعاد.`;
  if (n.status === 'skipped') return `إشعار الطلب #${orderId} تم تخطيه لأن الطلب لم يعد مفتوحاً ولا يُعاد.`;
  if (n.status !== 'failed') return `إشعار الطلب #${orderId} في حالة ${esc(n.status)} وسيُرسل تلقائياً، لا حاجة لإعادة المحاولة.`;
  if (!['pending', 'review'].includes(o.status)) return `الطلب #${orderId} حالته ${esc(o.status)} ولن يُرسل له إشعار.`;
  const now = Date.now();
  const r = await env.DB.prepare("UPDATE shop_order_notifications SET status='pending',attempts=0,next_attempt_at=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE order_id=? AND status='failed'").bind(now, now, orderId).run();
  if (r.meta.changes !== 1) return `تغيّرت حالة إشعار الطلب #${orderId} للتو، أعد الأمر إن لزم.`;
  return `✅ أُعيد إشعار الطلب #${orderId} إلى قائمة الإرسال (كانت ${n.attempts} محاولة). سيُرسل خلال لحظات عبر الـ Outbox.`;
}
async function receiveReceipt(env, m) {
  const uid=String(m.from.id), photo=m.photo?.at(-1);
  if(!photo) return false;
  const o=await env.DB.prepare("SELECT id,total_usd_cents FROM shop_orders WHERE telegram_id=? AND status='pending' ORDER BY id DESC LIMIT 1").bind(uid).first();
  if(!o) { await say(env,m.chat.id,'لا يوجد طلب بانتظار إيصال الدفع.'); return true; }
  const saved=await env.DB.prepare("UPDATE shop_orders SET status='review',receipt_file_id=?,receipt_file_unique_id=?,receipt_caption=?,updated_at=? WHERE id=? AND telegram_id=? AND status='pending'")
    .bind(photo.file_id,photo.file_unique_id||null,String(m.caption||'').slice(0,500),Date.now(),o.id,uid).run();
  if(!saved.meta.changes) { await say(env,m.chat.id,'وصل إيصال آخر لهذا الطلب أو تغيّرت حالته. إذا تحتاج مساعدة تواصل مع الدعم.'); return true; }
  // Send the receipt to the private admin channel only. Never copy it to the owner's bot DM.
  const notified=await notifyOwnerReceipt(env,o.id,photo.file_id,o.total_usd_cents,uid);
  if(notified) {
    // Remove the customer's uploaded photo from the bot chat; keep only the confirmation message.
    await tg(env,'deleteMessage',{chat_id:m.chat.id,message_id:m.message_id}).catch((e) => {
      console.error('shopbot_customer_receipt_delete_failed',String(e?.message||'').slice(0,120));
    });
    await say(env,m.chat.id,'وصل إيصالك بنجاح ✅ طلبك الآن قيد مراجعة الإدارة.').catch(()=>{});
  } else {
    await say(env,m.chat.id,'تم استلام الإيصال، لكن تعذّر إرساله إلى قناة المراجعة حالياً. احتفظ بهذه الرسالة وسنتابع الطلب.').catch(()=>{});
  }
  return true;
}
async function notifyOwnerReceipt(env,orderId,fileId,totalCents,uid) {
  const channel=String(env.SHOP_RECEIPTS_CHANNEL_ID||'');
  if(!channel) {
    console.error('shopbot_receipts_channel_missing');
    return false;
  }
  const caption=`إيصال الطلب #${orderId} — ${await moneyDual(env,totalCents)} — العميل ${uid}`;
  // Make sure the order notice exists first, then attach the receipt to it as a reply (same order number is always in the caption).
  await sendOrderNotification(env,orderId,{force:true}).catch(()=>{});
  const notice=await env.DB.prepare("SELECT telegram_message_id FROM shop_order_notifications WHERE order_id=? AND status='sent'").bind(orderId).first().catch(()=>null);
  const replyTo=Number(notice?.telegram_message_id);
  try {
    // The only receipt destination. Approval/rejection controls live on this channel post.
    const base={chat_id:channel,photo:fileId,caption,reply_markup:kb([[{text:'✅ موافقة وتسليم',callback_data:'s:approve:'+orderId},{text:'❌ رفض',callback_data:'s:reject:'+orderId}]])};
    try {
      await tg(env,'sendPhoto',Number.isSafeInteger(replyTo)&&replyTo>0?{...base,reply_to_message_id:replyTo,allow_sending_without_reply:true}:base);
    } catch(e) {
      // The reply target can be rejected (e.g. the notice was deleted). Retry ONCE without the reply fields, same order number, photo and buttons.
      // Not after a timeout/network error: the first photo may already be in the channel and a second copy would duplicate it.
      if(!(Number.isSafeInteger(replyTo)&&replyTo>0)||isAmbiguousTelegramError(e)) throw e;
      await tg(env,'sendPhoto',base);
    }
    return true;
  } catch(e) {
    console.error('shopbot_receipts_channel_failed',String(e?.message||'').slice(0,120));
    return false;
  }
}
async function deliver(env, orderId, adminId) {
  const lockToken=crypto.randomUUID(), now=Date.now();
  const lease=await env.DB.prepare(`INSERT INTO shop_delivery_locks(order_id,lock_token,expires_at,created_at)
    SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM shop_orders WHERE id=? AND status IN ('review','delivery_failed'))
    ON CONFLICT(order_id) DO UPDATE SET lock_token=excluded.lock_token,
    expires_at=excluded.expires_at,created_at=excluded.created_at
    WHERE shop_delivery_locks.expires_at < ?`)
    .bind(orderId,lockToken,now+60*60*1000,now,orderId,now).run();
  if(!lease.meta.changes) return 'هناك عملية تسليم أخرى قيد التنفيذ لهذا الطلب.';
  const o=await env.DB.prepare("SELECT * FROM shop_orders WHERE id=? AND status IN ('review','delivery_failed')").bind(orderId).first();
  if(!o) {
    await env.DB.prepare('DELETE FROM shop_delivery_locks WHERE order_id=? AND lock_token=?').bind(orderId,lockToken).run();
    return 'الطلب غير موجود أو تمت معالجته.';
  }
  const ids=JSON.parse(o.items_json||'[]');
  try {
    for(const id of ids) {
      const p=await env.DB.prepare('SELECT * FROM shop_products WHERE product_key=? AND active=1').bind(id).first();
      if(!p) throw new Error('missing_product:'+id);
      if(p.content_type==='reader') {
        if(!/^https:\/\//.test(String(env.SHOP_READER_URL||'')) || !Number.isInteger(p.reader_page_count) || p.reader_page_count<1) throw new Error('reader_not_ready:'+id);
        // Never send a reader link that would open an empty book: first and last page must exist in private R2.
        for(const n of new Set([1,p.reader_page_count])) {
          const page=await env.SHOP_FILES.head('reader-pages/'+id+'/'+n+'.webp');
          if(!page||page.size===0) throw new Error('reader_pages_missing:'+id);
        }
        const deliveryKey=id+':reader-link';
        const prior=await env.DB.prepare("SELECT status FROM shop_delivery_attempts WHERE order_id=? AND product_key=? ORDER BY attempt_no DESC LIMIT 1").bind(orderId,deliveryKey).first();
        if(prior?.status!=='sent') {
          const count=await env.DB.prepare("SELECT COUNT(*) n FROM shop_delivery_attempts WHERE order_id=? AND product_key=?").bind(orderId,deliveryKey).first();
          if(count.n>=5) throw new Error('delivery_limit:'+deliveryKey);
          const attemptNo=count.n+1;
          await env.DB.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(?,?,?,'started',?)").bind(orderId,deliveryKey,attemptNo,Date.now()).run();
          const base=String(env.SHOP_READER_URL).replace(/\/$/,'');
          const readerUrl=base+'/reader?order='+encodeURIComponent(orderId)+'&product='+encodeURIComponent(id);
          const rr=await fetch(API(env,'sendMessage'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
            chat_id:o.telegram_id,
            text:'تم تأكيد شراء «'+(p.title_ar||id)+'». افتح الكتاب من القارئ الآمن داخل مكتبة الحيالي. رابط القراءة مرتبط بحساب Telegram وطلبك المؤكد.',
            reply_markup:{inline_keyboard:[[{text:'📖 اقرأ الكتاب الآن',web_app:{url:readerUrl}}]]}
          })});
          const jj=await rr.json().catch(()=>({}));
          if(!rr.ok||!jj.ok) throw new Error('telegram_reader_link_failed:'+id);
          await env.DB.prepare("UPDATE shop_delivery_attempts SET status='sent',telegram_message_id=? WHERE order_id=? AND product_key=? AND attempt_no=?").bind(String(jj.result.message_id),orderId,deliveryKey,attemptNo).run();
        }
        continue;
      }
      const keys=p.is_single?[p.file_single_key]:o.paper_size==='both'?[p.file_a4_key,p.file_letter_key]:[o.paper_size==='Letter'?p.file_letter_key:p.file_a4_key];
      const required=keys.filter(Boolean);
      if(!required.length) throw new Error('missing_file_key:'+id);
      for(const key of required) {
        const deliveryKey=id+':'+key.split('/').pop();
        const prior=await env.DB.prepare("SELECT status FROM shop_delivery_attempts WHERE order_id=? AND product_key=? ORDER BY attempt_no DESC LIMIT 1").bind(orderId,deliveryKey).first();
        if(prior?.status==='sent') continue;
        const count=await env.DB.prepare("SELECT COUNT(*) n FROM shop_delivery_attempts WHERE order_id=? AND product_key=?").bind(orderId,deliveryKey).first();
        if(count.n>=5) throw new Error('delivery_limit:'+deliveryKey);
        const attemptNo=count.n+1;
        await env.DB.prepare("INSERT INTO shop_delivery_attempts(order_id,product_key,attempt_no,status,created_at) VALUES(?,?,?,'started',?)").bind(orderId,deliveryKey,attemptNo,Date.now()).run();
        const stamped=await stampedOrderFile(env,o,p,key);
        const form=new FormData();
        form.set('chat_id',o.telegram_id);
        form.set('caption',p.title_ar||id);
        form.set('document',new File([stamped.bytes],stamped.filename,{type:stamped.contentType}));
        const rr=await fetch(API(env,'sendDocument'),{method:'POST',body:form});
        const jj=await rr.json().catch(()=>({}));
        if(!rr.ok||!jj.ok) throw new Error('telegram_delivery_failed:'+deliveryKey);
        await env.DB.prepare("UPDATE shop_delivery_attempts SET status='sent',telegram_message_id=? WHERE order_id=? AND product_key=? AND attempt_no=?").bind(String(jj.result.message_id),orderId,deliveryKey,attemptNo).run();
      }
    }
    const done=await env.DB.prepare("UPDATE shop_orders SET status='approved',approved_at=COALESCE(approved_at,?),approved_by=?,delivery_error=NULL,updated_at=? WHERE id=? AND status IN ('review','delivery_failed')").bind(Date.now(),adminId,Date.now(),orderId).run();
    if(!done.meta.changes) return 'تعذر تثبيت حالة الطلب؛ تحقق من سجل التسليم.';
    // Show the purchase on the website (account page, stats, admin, reports). Best effort: the daily sync repairs any miss.
    await mirrorShopOrder(env,orderId).catch(e=>console.error('shop_mirror_failed',String(e?.message||'').slice(0,120)));
    // The order is final now: confirmation messages are best-effort and must not turn a success into a failure.
    try {
      await say(env,o.telegram_id,`تم تأكيد طلبك #${orderId} وتسليم ملفاتك بنجاح. شكراً لثقتك بمكتبة الحيالي ❤️`);
      await say(env,o.telegram_id,'قيّم تجربتك معنا:',kb([[{text:'⭐ 1',callback_data:'s:rate:'+orderId+':1'},{text:'⭐ 2',callback_data:'s:rate:'+orderId+':2'},{text:'⭐ 3',callback_data:'s:rate:'+orderId+':3'},{text:'⭐ 4',callback_data:'s:rate:'+orderId+':4'},{text:'⭐ 5',callback_data:'s:rate:'+orderId+':5'}]]));
    } catch(e) { console.error('shopbot_confirm_message_failed',String(e?.message||'').slice(0,120)); }
    return 'تمت الموافقة والتسليم.';
  } catch(e) {
    await env.DB.prepare("UPDATE shop_delivery_attempts SET status='failed',error=? WHERE order_id=? AND status='started'").bind(String(e.message).slice(0,200),orderId).run();
    await env.DB.prepare("UPDATE shop_orders SET status='delivery_failed',delivery_error=?,updated_at=? WHERE id=? AND status IN ('review','delivery_failed')").bind(String(e.message).slice(0,300),Date.now(),orderId).run();
    if(env.SHOP_RECEIPTS_CHANNEL_ID) await say(env,env.SHOP_RECEIPTS_CHANNEL_ID,`⚠️ تعذّر إكمال تسليم الطلب #${orderId}: ${esc(e.message)}\nيمكن إعادة المحاولة من رسالة الإيصال في هذه القناة.`).catch(()=>{});
    return 'فشل التسليم. سُجلت المحاولة ويمكن للإدارة إعادة المحاولة بعد التحقق.';
  } finally {
    await env.DB.prepare('DELETE FROM shop_delivery_locks WHERE order_id=? AND lock_token=?').bind(orderId,lockToken).run();
  }
}
// Checks one order with Wayl and, if it was really paid, delivers it. Safe to call any number of times:
// deliver() holds a per-order lock and never re-sends a file already sent.
export async function confirmWaylPayment(env, orderId) {
  const link = env.WAYL_API_KEY ? await waylLink(env, orderId) : null;
  if (!link) return 'none';
  const read = () => env.DB.prepare('SELECT telegram_id,status FROM shop_orders WHERE id=?').bind(orderId).first();
  let o = await read();
  if (o.status === 'approved') return 'done';
  if (!(await waylPaid(env, link).catch((e) => { console.error('wayl_check_failed', String(e?.message || '').slice(0, 120)); return false; }))) return 'unpaid';
  const owner = (text, markup) => (env.SHOP_RECEIPTS_CHANNEL_ID ? say(env, env.SHOP_RECEIPTS_CHANNEL_ID, text, markup).catch(() => {}) : null);
  const mark = async (state) => (await env.DB.prepare("UPDATE shop_wayl_links SET state=? WHERE order_id=? AND state='open'").bind(state, orderId).run()).meta.changes === 1;
  const claimed = (await env.DB.prepare("UPDATE shop_orders SET status='review',payment_method='wayl',updated_at=? WHERE id=? AND status='pending'").bind(Date.now(), orderId).run()).meta.changes === 1;
  o = await read();
  if (o.status === 'cancelled' || o.status === 'rejected') {
    if (await mark('orphan')) await owner(`⚠️ وصلت دفعة على طلب ملغى #${orderId} (وايل). راجعها: سلّم يدوياً أو أرجع المبلغ.`);
    return 'paid';
  }
  if (claimed) {
    await owner(`💳 الطلب #${orderId} مدفوع عبر وايل — التسليم تلقائي.`);
    await say(env, o.telegram_id, 'وصل دفعك ✅ جاري إرسال طلبك.').catch(() => {});
  }
  if (o.status === 'review') await deliver(env, orderId, 'wayl');
  const after = await read();
  if (after.status === 'approved') await mark('done');
  else if (after.status === 'delivery_failed' && (await mark('failed'))) await owner(`الطلب #${orderId} مدفوع وما تسلّم.`, kb([[{ text: '🔁 إعادة التسليم', callback_data: 's:approve:' + orderId }]]));
  return 'paid';
}
export async function confirmWaylReference(env, referenceId) {
  const row = await env.DB.prepare('SELECT order_id FROM shop_wayl_links WHERE reference_id=?').bind(String(referenceId || '').slice(0, 255)).first();
  if (row) await confirmWaylPayment(env, row.order_id);
}
// The safety net for buyers who close the browser: runs from the 5-minute cron.
export async function sweepWaylPayments(env, limit = 10, now = Date.now()) {
  if (!env.WAYL_API_KEY) return;
  const open = await env.DB.prepare(`SELECT l.order_id FROM shop_wayl_links l JOIN shop_orders o ON o.id=l.order_id
    WHERE l.state='open' AND l.created_at>? AND o.status IN ('pending','review','cancelled','rejected') ORDER BY l.checked_at LIMIT ?`).bind(now - 48 * 3600 * 1000, limit).all();
  for (const r of open.results || []) await confirmWaylPayment(env, r.order_id).catch((e) => console.error('wayl_sweep_failed', r.order_id, String(e?.message || '').slice(0, 120)));
}
async function callback(env, cb) {
  const data=String(cb.data||'').split(':'), action=data[1], uid=String(cb.from.id), chat=cb.message?.chat?.id;
  const admin=uid===String(env.SHOP_OWNER_ID||'');
  const receiptsChannel=String(chat)===String(env.SHOP_RECEIPTS_CHANNEL_ID||'');
  if(action==='approve'||action==='reject') {
    if(!admin || !receiptsChannel) return tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:'غير مصرّح أو أن الزر ليس من قناة الإيصالات'});
    const id=Number(data[2]);
    if(action==='approve') { const result=await deliver(env,id,uid); await tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:result.slice(0,180)}); }
    else {
      const order=await env.DB.prepare('SELECT telegram_id FROM shop_orders WHERE id=?').bind(id).first();
      const changed=order ? await transitionOrderAndReleaseCoupon(env,id,order.telegram_id,'review','rejected','owner_rejected') : false;
      if(changed && order) await say(env,order.telegram_id,`تم رفض طلبك #${id} بعد مراجعة الإيصال. إذا تعتقد أن هناك خطأ، تواصل مع الدعم.`);
      await tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:changed?'تم رفض الطلب':'الطلب قيد التسليم أو تمت معالجته مسبقاً'});
    }
    return;
  }
  if (action==='news_send' || action==='news_cancel') {
    if(!admin) return tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:'غير مصرّح'});
    if(action==='news_cancel') {
      await cancelAnnouncement(env,data[2]);
      return tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:'تم إلغاء الإعلان'});
    }
    const result=await sendAnnouncement(env,data[2],env.SITE_URL||'https://aboudiiii.github.io','');
    await tg(env,'answerCallbackQuery',{callback_query_id:cb.id,text:result.error?'الإعلان غير متاح':(result.rest?'أُرسلت دفعة، اضغط إرسال الباقي':'اكتمل الإرسال')});
    if(result.rest) await say(env,chat,`تبقّى ${result.rest} مشترك. اضغط إرسال الباقي من معاينة الإعلان مرة أخرى.`);
    return;
  }
  await user(env,cb.from);
  if(action==='home') await home(env,chat);
  else if(action==='cat') await showCategory(env,chat,data[2]);
  else if(action==='p') await showProduct(env,chat,data[2],uid);
  else if(action==='cart') await cart(env,chat,uid);
  else if(action==='orders') await orders(env,chat,uid);
  else if(action==='cancelorder') {
    const id=Number(data[2]);
    const changed=await transitionOrderAndReleaseCoupon(env,id,uid,'pending','cancelled');
    if(changed) await invalidateWaylLink(env,id).catch((e)=>console.error('wayl_invalidate_failed',String(e?.message||'').slice(0,120)));
    await say(env,chat,changed?'تم إلغاء الطلب وإرجاع استخدام الكوبون إن وُجد.':'لا يمكن إلغاء هذا الطلب؛ قد يكون قيد المراجعة أو تمت معالجته.');
    await orders(env,chat,uid);
  }
  else if(action==='paycheck') {
    const id=Number(data[2]);
    const mine=await env.DB.prepare('SELECT 1 FROM shop_orders WHERE id=? AND telegram_id=?').bind(id,uid).first();
    const result=mine?await confirmWaylPayment(env,id):'none';
    if(result==='unpaid') await say(env,chat,'ما وصلنا تأكيد الدفع بعد. إذا دفعت، انتظر دقيقة واضغط الزر مرة ثانية. ويوصلك طلبك تلقائياً خلال دقائق.');
  }
  else if(action==='checkout') await checkout(env,chat,uid);
  else if(action==='coupon') { await env.DB.prepare("UPDATE shop_users SET active_mode='coupon' WHERE telegram_id=?").bind(uid).run(); await say(env,chat,'أرسل رمز الكوبون الآن، أو /cancel للإلغاء.'); }
  else if(action==='country') {
    const countries=await env.DB.prepare('SELECT code,name_ar,flag FROM shop_countries WHERE active=1 ORDER BY code').all();
    const rows=(countries.results||[]).map(x=>[{text:x.flag+' '+x.name_ar,callback_data:'s:setcountry:'+x.code}]);
    rows.push([{text:'⬅️ رجوع',callback_data:'s:home'}]);
    await say(env,chat,'اختر بلدك حتى تظهر الأسعار المناسبة:',kb(rows));
  }
  else if(action==='setcountry') {
    const code=data[2];
    const valid=await env.DB.prepare('SELECT code FROM shop_countries WHERE code=? AND active=1').bind(code).first();
    if(valid) {
      await env.DB.prepare('UPDATE shop_users SET country=?,updated_at=? WHERE telegram_id=?').bind(code,Date.now(),uid).run();
      await say(env,chat,'تم تحديث بلدك بنجاح. الأسعار ستُحسب وفق بلدك المختار.');
      await home(env,chat);
    }
  }
  else if(action==='clear') { await env.DB.prepare("UPDATE shop_users SET selected_items='[]',web_cart_size=NULL WHERE telegram_id=?").bind(uid).run(); await cart(env,chat,uid); }
  else if(action==='toggle') {
    const p=data[2], row=await env.DB.prepare('SELECT selected_items FROM shop_users WHERE telegram_id=?').bind(uid).first(), a=JSON.parse(row?.selected_items||'[]');
    const next=a.includes(p)?a.filter(x=>x!==p):[...a,p].slice(0,20);
    await env.DB.prepare('UPDATE shop_users SET selected_items=?,web_cart_size=NULL,updated_at=? WHERE telegram_id=?').bind(JSON.stringify(next),Date.now(),uid).run();
    await showProduct(env,chat,p,uid);
  } else if(action==='size') await createOrder(env,chat,uid,data[2]);
  else if(action==='lang') {
    const current=await env.DB.prepare('SELECT language FROM shop_users WHERE telegram_id=?').bind(uid).first();
    const next=current?.language==='en'?'ar':'en';
    await env.DB.prepare('UPDATE shop_users SET language=?,updated_at=? WHERE telegram_id=?').bind(next,Date.now(),uid).run();
    await home(env,chat,next);
  }
  else if(action==='rate') { const id=Number(data[2]), rating=Number(data[3]); if(!Number.isInteger(rating)||rating<1||rating>5) return; const saved=await env.DB.prepare("UPDATE shop_orders SET rating=?,review_requested_at=COALESCE(review_requested_at,?),updated_at=? WHERE id=? AND telegram_id=? AND status='approved' AND rating IS NULL").bind(rating,Date.now(),Date.now(),id,uid).run(); await say(env,chat,saved.meta.changes?'شكراً لتقييمك! نقدر رأيك ❤️':'تم تسجيل تقييمك مسبقاً أو الطلب غير مؤهل.'); }
  else if(action==='samples') await showSamples(env,chat,uid);
  else if(action==='sample') await sendSample(env,chat,uid,data.slice(2).join(':'));
  else if(action==='support') { await env.DB.prepare("UPDATE shop_users SET active_mode='support' WHERE telegram_id=?").bind(uid).run(); await say(env,chat,'أرسل رسالتك الآن. للإلغاء أرسل /cancel.\nملاحظة: الصور في وضع الدعم تذهب للدعم وليست إيصال دفع. لإرسال إيصال طلبك أرسل /cancel أولاً ثم أرسل صورة الإيصال.'); }
  else if(action==='referral') { const bot=String(env.SHOP_BOT_USERNAME||'').replace(/^@/,''); if(!bot) return say(env,chat,'رابط الدعوة غير مهيأ حالياً.'); await say(env,chat,'شارك رابطك مع أصدقائك وساهم في نشر مكتبة الحيالي: https://t.me/'+bot+'?start=ref_'+uid); }
  await tg(env,'answerCallbackQuery',{callback_query_id:cb.id}).catch(()=>{});
}
// Telegram only accepts secret tokens of 1-256 chars from [A-Za-z0-9_-]; require a reasonably long one.
const validSecret = s => typeof s==='string' && /^[A-Za-z0-9_-]{16,256}$/.test(s);
// Pending orders that never receive a receipt are cancelled and their coupon use is released.
export async function expireStaleOrders(env, olderThanMs = 48*3600*1000, now = Date.now()) {
  const stale=await env.DB.prepare("SELECT id,telegram_id FROM shop_orders WHERE status='pending' AND created_at<? ORDER BY id LIMIT 50").bind(now-olderThanMs).all();
  let n=0;
  for(const o of stale.results||[]) if(await transitionOrderAndReleaseCoupon(env,o.id,o.telegram_id,'pending','cancelled','expired_no_receipt')) n++;
  return n;
}
// Atomic per-user fixed-window limiter backed by shop_rate_limits; false means the limit is exceeded.
async function allowMessage(env, uid, limit = 30, windowMs = 60000) {
  const t=Date.now();
  const r=await env.DB.prepare(`INSERT INTO shop_rate_limits(telegram_id,bucket,event_count,window_started_at) VALUES(?,'msg',1,?)
    ON CONFLICT(telegram_id,bucket) DO UPDATE SET
      event_count=CASE WHEN window_started_at<=? THEN 1 ELSE event_count+1 END,
      window_started_at=CASE WHEN window_started_at<=? THEN excluded.window_started_at ELSE window_started_at END
    WHERE window_started_at<=? OR event_count<?
    RETURNING event_count`).bind(uid,t,t-windowMs,t-windowMs,t-windowMs,limit).first();
  return r!==null;
}
export async function setupShopWebhook(env,url) {
  if(!validSecret(env.SHOP_TG_WEBHOOK_SECRET) || !env.SHOP_TG_TOKEN) return new Response('ShopBot secrets are not configured',{status:503});
  if(!safeEqual(url.pathname,'/setup-shop/'+env.SHOP_TG_WEBHOOK_SECRET)) return new Response('forbidden',{status:403});
  const hook=`${url.origin}/shop-tg/${env.SHOP_TG_WEBHOOK_SECRET}`;
  const result=await tg(env,'setWebhook',{url:hook,secret_token:env.SHOP_TG_WEBHOOK_SECRET,allowed_updates:['message','channel_post','callback_query']});
  return new Response(result ? 'ShopBot webhook registered. You can close this page.' : 'Webhook setup failed',{status:200});
}


export async function shopWebhook(req,env,url,ctx) {
  if(!validSecret(env.SHOP_TG_WEBHOOK_SECRET)) return new Response('not configured',{status:503});
  if(!safeEqual(url.pathname,'/shop-tg/'+env.SHOP_TG_WEBHOOK_SECRET)) return new Response('forbidden',{status:403});
  if(!safeEqual(req.headers.get('X-Telegram-Bot-Api-Secret-Token')||'',env.SHOP_TG_WEBHOOK_SECRET)) return new Response('forbidden',{status:403});
  const update=await req.json().catch(()=>null);
  if(!update?.update_id) return new Response('bad update',{status:400});
  const claim=await env.DB.prepare('INSERT OR IGNORE INTO shop_webhook_updates(update_id,processed_at) VALUES(?,?)').bind(update.update_id,Date.now()).run();
  if(!claim.meta.changes) return new Response('ok');
  try {
    // Flood protection and blocked users (the owner is exempt). Dropped silently with 200 so Telegram does not retry.
    const sender=(update.message||update.callback_query)?.from;
    if(sender?.id && String(sender.id)!==String(env.SHOP_OWNER_ID||'')) {
      const blocked=await env.DB.prepare('SELECT blocked FROM shop_users WHERE telegram_id=?').bind(String(sender.id)).first();
      if(blocked?.blocked) return new Response('ok');
      if(!(await allowMessage(env,String(sender.id)))) return new Response('ok');
    }
    if(update.message) {
      const m=update.message;
      if(m.from?.id) await user(env,m.from);
      const loginStart = /^\/start(?:@\w+)?\s+login_([a-f0-9]{32})\s*$/.exec(String(m.text||'').trim());
      if (loginStart) {
        // Match the website account-login challenge handled by /api/auth/tg/poll.
        // The deep link only binds the Telegram chat; the user must still type the
        // one-time code displayed on the website to complete authentication.
        const key = 'tgq:' + await sha(loginStart[1], 40);
        const bound = await env.DB.prepare("UPDATE login_codes SET code_hash='p:' || ? || ':' || substr(code_hash,3) WHERE email=? AND expires_at>? AND code_hash LIKE 'c:%'")
          .bind(String(m.chat.id), key, Date.now()).run();
        await say(env, m.chat.id, bound?.meta?.changes
          ? 'لتأكيد الدخول إلى الموقع أرسل هنا الرمز المكوّن من 6 أرقام الظاهر على الموقع. لا تشارك الرمز مع أي شخص.'
          : 'انتهت صلاحية رابط الدخول. ارجع للموقع واضغط زر الدخول من جديد.');
      }
      else if (/^\d{6}$/.test(String(m.text||'').trim()) && await env.DB.prepare("SELECT 1 AS pending FROM login_codes WHERE email LIKE 'tgq:%' AND code_hash LIKE ? AND expires_at>? LIMIT 1").bind('p:' + String(m.chat.id) + ':%', Date.now()).first()) {
        const login = await env.DB.prepare("SELECT email,code_hash,attempts FROM login_codes WHERE email LIKE 'tgq:%' AND code_hash LIKE ? AND expires_at>? ORDER BY sent_at DESC LIMIT 1")
          .bind('p:' + String(m.chat.id) + ':%', Date.now()).first();
        if (login) {
          const code = String(m.text).trim();
          if (login.attempts >= 5) {
            await say(env, m.chat.id, 'تجاوزت عدد المحاولات. ابدأ طلب دخول جديد من الموقع.');
          } else if (!safeEqual(login.code_hash.split(':')[2] || '', await sha(`${code}|${login.email}`, 16))) {
            await env.DB.prepare('UPDATE login_codes SET attempts=attempts+1 WHERE email=?').bind(login.email).run();
            await say(env, m.chat.id, 'الرمز غير صحيح. حاول مرة أخرى أو ابدأ طلب دخول جديد من الموقع.');
          } else {
            await env.DB.prepare('UPDATE login_codes SET code_hash=? WHERE email=? AND code_hash=?').bind('ok:' + String(m.chat.id), login.email, login.code_hash).run();
            await say(env, m.chat.id, 'تم تأكيد الدخول بنجاح ✅ ارجع إلى موقع المكتبة، وسيُفتح حسابك وتظهر مشترياتك المرتبطة بهذا الحساب.');
          }
        }
        else if (m.photo && (await env.DB.prepare('SELECT active_mode FROM shop_users WHERE telegram_id=?').bind(String(m.from.id)).first())?.active_mode!=='support') await receiveReceipt(env,m);
      }
      else if(m.photo && (await env.DB.prepare('SELECT active_mode FROM shop_users WHERE telegram_id=?').bind(String(m.from.id)).first())?.active_mode!=='support') await receiveReceipt(env,m);
      else if(m.photo && String(m.chat.id)===String(env.SHOP_OWNER_ID||'')) {
        // Owner account is still in support mode: say so instead of ignoring the photo silently. Nothing is forwarded or stored.
        await say(env,m.chat.id,'أنت في وضع الدعم، لذلك لم تُعالَج الصورة ولم تُرسل لأي جهة ولم تُربط بأي طلب.\nأرسل /cancel للخروج من وضع الدعم ثم أعد إرسال الصورة.');
      }
      else if (/^\d{6}$/.test(String(m.text||'').trim()) && await env.DB.prepare("SELECT nonce FROM news_telegram_codes WHERE chat_id=? AND confirmed_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1").bind(String(m.chat.id),Date.now()).first()) {
        const pending = await env.DB.prepare("SELECT nonce FROM news_telegram_codes WHERE chat_id=? AND confirmed_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1").bind(String(m.chat.id),Date.now()).first();
        if (pending) {
          const result = await confirmNewsTelegram(env,m.chat.id,pending.nonce,String(m.text).trim());
          if (result.ok) await say(env,m.chat.id,'تم اشتراكك بأخبار المكتبة بنجاح ✅\nتابع قناة أخبار المكتبة من الزر أدناه.',kb([[{text:'📢 قناة أخبار المكتبة',url:env.CHANNEL_URL||'https://t.me/AlHayaliLibrary'}]]));
          else await say(env,m.chat.id,'الرمز غير صحيح أو منتهي. أعد طلب رمز جديد من الموقع.');
        } else await say(env,m.chat.id,'لا يوجد طلب اشتراك مفتوح. ارجع إلى موقع المكتبة واطلب رمزاً جديداً.');
      }
      else if(/^\/start/.test(m.text||'')) {
        const payload=(m.text||'').trim().split(/\s+/,2)[1]||'';
        const newsMatch=payload.match(/^news_([a-f0-9]{32})$/);
        if (newsMatch) {
          const bound=await env.DB.prepare("UPDATE news_telegram_codes SET chat_id=? WHERE nonce=? AND expires_at>? AND confirmed_at IS NULL AND (chat_id IS NULL OR chat_id=?)").bind(String(m.chat.id),newsMatch[1],Date.now(),String(m.chat.id)).run();
          if (bound.meta?.changes) await say(env,m.chat.id,'لتأكيد اشتراك أخبار المكتبة، أرسل رمز التحقق المكوّن من 6 أرقام الظاهر على الموقع. لا تشارك الرمز مع أي شخص.');
          else await say(env,m.chat.id,'رابط الاشتراك منتهي أو مستخدم. ارجع للموقع واطلب رمزاً جديداً.');
          return new Response('ok');
        }
        const match=payload.match(/^ref_(\d{5,20})$/);
        const cartMatch=payload.match(/^cart_([a-f0-9]{48})$/);
        const productMatch=payload.match(/^o_([a-z0-9_-]{1,12})_(A4|Letter|both)$/i);
        if(match && match[1]!==String(m.from.id)) await env.DB.prepare('UPDATE shop_users SET referral_code=COALESCE(referral_code,?),updated_at=? WHERE telegram_id=? AND referral_code IS NULL').bind(match[1],Date.now(),String(m.from.id)).run();
        if(cartMatch) {
          const redeemed=await redeemCartSession(env,cartMatch[1],String(m.from.id));
          if(redeemed.ok) {
            await say(env,m.chat.id,'تم نقل سلة موقع مكتبة الحيالي إلى حسابك بنجاح 🛒');
            await cart(env,m.chat.id,String(m.from.id));
          } else {
            await say(env,m.chat.id,'تعذّر استلام السلة؛ ربما انتهت صلاحيتها أو استُخدمت مسبقاً. يمكنك اختيار المنتجات من هنا.');
            await home(env,m.chat.id);
          }
        } else if(productMatch) {
          const key=productMatch[1].toLowerCase(), size=productMatch[2];
          const active=await env.DB.prepare('SELECT product_key FROM shop_products WHERE product_key=? AND active=1').bind(key).first();
          if(active) {
            await env.DB.prepare('UPDATE shop_users SET selected_items=?,paper_size=?,web_cart_size=?,updated_at=? WHERE telegram_id=?').bind(JSON.stringify([key]),size,size,Date.now(),String(m.from.id)).run();
            await say(env,m.chat.id,'تم تجهيز المنتج من رابط المكتبة 🛒');
            await cart(env,m.chat.id,String(m.from.id));
          } else await home(env,m.chat.id);
        } else await home(env,m.chat.id);
      }
      
      else if (String(m.chat.id)===String(env.SHOP_OWNER_ID||'') && /^\/announce\b/.test(m.text||'')) {
        const body=String(m.text).replace(/^\/announce(@\w+)?\s*/,'').trim();
        if(body.length<5) await say(env,m.chat.id,'اكتب نص الإعلان بعد الأمر. مثال: /announce صدر كتاب جديد');
        else {
          const a=await createAnnouncement(env,body);
          await say(env,m.chat.id,`📣 معاينة الإعلان\n\n${esc(body)}\n\nسيصل إلى ${a.telegram} مشترك تيليجرام.`,kb([[{text:'📣 إرسال للمشتركين',callback_data:'s:news_send:'+a.id},{text:'❌ إلغاء',callback_data:'s:news_cancel:'+a.id}]]));
        }
      }
      else if(m.text==='/cancel') {
        await env.DB.prepare("UPDATE shop_users SET active_mode='' WHERE telegram_id=?").bind(String(m.from.id)).run();
        await say(env,m.chat.id,'تم الإلغاء.');
      }
      else if(m.text && String(m.chat.id)!==String(env.SHOP_OWNER_ID||'') && (await env.DB.prepare('SELECT active_mode FROM shop_users WHERE telegram_id=?').bind(String(m.from.id)).first())?.active_mode==='coupon') {
        const code=m.text.trim().toUpperCase().slice(0,20);
        const cp=await env.DB.prepare("SELECT code FROM shop_coupons WHERE code=? AND active=1 AND (expires_at=0 OR expires_at>?) AND (max_uses<0 OR used_count<max_uses)").bind(code,Date.now()).first();
        await env.DB.prepare("UPDATE shop_users SET active_mode='',coupon_code=? WHERE telegram_id=?").bind(cp?code:null,String(m.from.id)).run();
        await say(env,m.chat.id,cp?'تم تفعيل الكوبون. سيظهر الخصم عند إنشاء الطلب.':'الكوبون غير صالح أو منتهي.');
      }
      else if(String(m.chat.id)!==String(env.SHOP_OWNER_ID||'')) {
        const support=await env.DB.prepare("SELECT active_mode FROM shop_users WHERE telegram_id=?").bind(String(m.from.id)).first();
        if(support?.active_mode==='support') {
          const channel=String(env.SHOP_RECEIPTS_CHANNEL_ID||'');
          if(!channel) throw new Error('support_channel_missing');
          let channelMessageId;
          if(m.text) {
            const sent=await say(env,channel,'💬 رسالة دعم من '+esc(m.from.first_name||'عميل')+' (@'+esc(m.from.username||'بدون')+') — ID: '+esc(m.from.id)+'\n'+esc(m.text));
            channelMessageId=sent.message_id;
          } else {
            const copied=await tg(env,'copyMessage',{chat_id:channel,from_chat_id:m.chat.id,message_id:m.message_id});
            channelMessageId=copied.message_id;
            const info=await say(env,channel,'💬 مرفق دعم من '+esc(m.from.first_name||'عميل')+' (@'+esc(m.from.username||'بدون')+') — ID: '+esc(m.from.id)+'\nللرد على الزبون: اضغط رد على المرفق أو على هذا التعريف.');
            await env.DB.prepare('INSERT OR REPLACE INTO shop_support_links(owner_message_id,telegram_id,customer_message_id,created_at) VALUES(?,?,?,?)').bind(String(info.message_id),String(m.from.id),String(m.message_id),Date.now()).run();
          }
          await env.DB.prepare('INSERT OR REPLACE INTO shop_support_links(owner_message_id,telegram_id,customer_message_id,created_at) VALUES(?,?,?,?)').bind(String(channelMessageId),String(m.from.id),String(m.message_id),Date.now()).run();
          await env.DB.prepare("UPDATE shop_users SET active_mode='' WHERE telegram_id=?").bind(String(m.from.id)).run();
          await say(env,m.chat.id,m.text?'وصلت رسالتك للدعم. سنرد عليك هنا.':'وصل مرفقك للدعم. سنرد عليك هنا.\nتنبيه: هذه الصورة لم تُعدّ إيصال دفع ولم تُربط بطلبك. لإرسال إيصال طلبك أرسل صورة الإيصال الآن (انتهى وضع الدعم).');
        } else if(m.text && !m.text.startsWith('/')) {
          const channel=String(env.SHOP_RECEIPTS_CHANNEL_ID||'');
          if(!channel) throw new Error('support_channel_missing');
          const sent=await say(env,channel,'💬 رسالة من '+esc(m.from.first_name||'عميل')+' (@'+esc(m.from.username||'بدون')+') — ID: '+esc(m.from.id)+'\n'+esc(m.text));
          await env.DB.prepare('INSERT OR REPLACE INTO shop_support_links(owner_message_id,telegram_id,customer_message_id,created_at) VALUES(?,?,?,?)').bind(String(sent.message_id),String(m.from.id),String(m.message_id),Date.now()).run();
          await say(env,m.chat.id,'وصلت رسالتك للإدارة.');
        }
      }
      else if(m.text?.startsWith('/')) {
        if(String(m.from?.id)!==String(env.SHOP_OWNER_ID||'')) await say(env,m.chat.id,'الأمر غير متاح.');
        else {
          const [command,...args]=(m.text||'').trim().split(/\s+/);
          if(command==='/help') await say(env,m.chat.id,'<b>أوامر الإدارة</b>\n/pending — الطلبات قيد المراجعة\n/stats — إحصائيات المتجر\n/coupon CODE PERCENT MAX — إنشاء كوبون\n/receipt ID — إعادة إرسال إيصال طلب قيد المراجعة\n/retry_notice ID — إعادة محاولة إشعار طلب فشل إرساله إلى القناة');
          else if(command==='/receipt') {
            const id=Number(args[0]);
            const r=Number.isSafeInteger(id)?await env.DB.prepare("SELECT id,telegram_id,total_usd_cents,receipt_file_id FROM shop_orders WHERE id=? AND status IN ('review','delivery_failed') AND receipt_file_id IS NOT NULL").bind(id).first():null;
            if(!r) await say(env,m.chat.id,'لا يوجد إيصال لهذا الطلب أو أنه ليس قيد المراجعة.');
            else if(!(await notifyOwnerReceipt(env,r.id,r.receipt_file_id,r.total_usd_cents,r.telegram_id))) await say(env,m.chat.id,'تعذّر إرسال الإيصال، أعد المحاولة.');
          } else if(command==='/retry_notice') {
            const id=Number(args[0]);
            await say(env,m.chat.id,Number.isSafeInteger(id)&&id>0?await retryOrderNotice(env,id):'الصيغة: /retry_notice ORDER_ID\nمثال: /retry_notice 123');
          } else if(command==='/pending') {
            const q=await env.DB.prepare("SELECT id,telegram_id,total_usd_cents,status FROM shop_orders WHERE status IN ('pending','review','delivery_failed') ORDER BY created_at LIMIT 20").all();
            const pendingLines=await Promise.all((q.results||[]).map(async o=>`#${o.id} · ${o.status} · ${await moneyDual(env,o.total_usd_cents)} · ${o.telegram_id}`));
            await say(env,m.chat.id,pendingLines.length?pendingLines.join('\n'):'لا توجد طلبات معلقة.');
          } else if(command==='/stats') {
            const q=await env.DB.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) approved, SUM(CASE WHEN status IN ('pending','review','delivery_failed') THEN 1 ELSE 0 END) open, SUM(CASE WHEN status='approved' THEN total_usd_cents ELSE 0 END) revenue FROM shop_orders").first();
            await say(env,m.chat.id,`<b>إحصائيات المتجر</b>\nكل الطلبات: ${q.total||0}\nالمكتملة: ${q.approved||0}\nالمعلقة: ${q.open||0}\nالإيراد المسجل: ${await moneyDual(env,q.revenue||0)}`);
          } else if(command==='/coupon') {
            const [code,percentRaw,maxRaw]=args, percent=Number(percentRaw), max=Number(maxRaw??-1);
            if(!/^[A-Z0-9_-]{3,20}$/.test(code||'')||!Number.isInteger(percent)||percent<1||percent>90||!Number.isInteger(max)||max===0||max< -1) await say(env,m.chat.id,'الصيغة: /coupon CODE PERCENT MAX\nمثال: /coupon SAVE10 10 100\nاستخدم -1 لعدد غير محدود.');
            else {
              await env.DB.prepare("INSERT INTO shop_coupons(code,percent,max_uses,used_count,expires_at,active,created_at,created_by) VALUES(?,?,?,0,0,1,?,?) ON CONFLICT(code) DO UPDATE SET percent=excluded.percent,max_uses=excluded.max_uses,active=1").bind(code.toUpperCase(),percent,max,Date.now(),String(m.from.id)).run();
              await say(env,m.chat.id,`تم إنشاء/تحديث الكوبون ${esc(code.toUpperCase())} بخصم ${percent}%.`);
            }
          } else await say(env,m.chat.id,'أمر غير معروف. أرسل /help.');
        }
      }
    }
    if(update.channel_post) {
      const m=update.channel_post;
      // Only replies to mapped support messages in the configured private channel are forwarded.
      if(String(m.chat?.id)===String(env.SHOP_RECEIPTS_CHANNEL_ID||'') && m.reply_to_message) {
        const link=await env.DB.prepare('SELECT telegram_id FROM shop_support_links WHERE owner_message_id=?').bind(String(m.reply_to_message.message_id)).first();
        if(link) {
          const hasMedia = Boolean(m.photo || m.document || m.video || m.audio || m.voice || m.video_note || m.animation || m.sticker);
          if(hasMedia) await tg(env,'copyMessage',{chat_id:link.telegram_id,from_chat_id:m.chat.id,message_id:m.message_id});
          else if(m.text) await say(env,link.telegram_id,'💬 رد الدعم:\n'+esc(m.text));
        }
      }
    }
    if(update.callback_query) await callback(env,update.callback_query);
    // Recovery: retry any admin notices that failed earlier (at most 3 per update). It runs AFTER the response via ctx.waitUntil, so a slow or
    // failing Telegram never delays the reply to the webhook. The task handles its own errors (no unhandled rejection). Without an
    // ExecutionContext (tests, internal calls) it is awaited inline, which keeps the previous behaviour.
    const sweep=()=>processOrderNotifications(env,3).catch((e)=>console.error('shopbot_order_notice_sweep_failed',notifyError(e)));
    if(typeof ctx?.waitUntil==='function') { try { ctx.waitUntil(sweep()); } catch(e) { console.error('shopbot_order_notice_sweep_failed',notifyError(e)); } }
    else await sweep();
  } catch(e) {
    // Remove the dedupe marker so Telegram can retry transient failures.
    await env.DB.prepare('DELETE FROM shop_webhook_updates WHERE update_id=?').bind(update.update_id).run();
    console.error('shopbot_update_failed',String(e?.message||'unknown').slice(0,120));
    return new Response('retry',{status:500});
  }
  return new Response('ok');
}
async function countryMultiplier(env, code) {
  const row = await env.DB.prepare('SELECT price_multiplier FROM shop_countries WHERE code=? AND active=1').bind(code || 'IQ').first();
  return Number(row?.price_multiplier || 1);
}
