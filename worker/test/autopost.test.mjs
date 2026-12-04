import test from 'node:test';
import assert from 'node:assert/strict';
import { bookSlugs, parseProduct, buildCaption, orderUrl, autopost } from '../src/autopost.js';
import { fakeD1 } from './helpers.mjs';

const SITEMAP = (slugs) => '<urlset>' + slugs.map((s) => `<url><loc>https://aboudiiii.github.io/books/${s}.html</loc></url>`).join('') + '</urlset>';
const page = (slug, name, key) => `<a href="../index.html?add=${key}">x</a><script type="application/ld+json">${JSON.stringify({ '@type':'Product', name, description:'وصف أول. نسخة للقراءة أو الطباعة. جملة ثالثة.', image:'https://aboudiiii.github.io/assets/c.jpg', url:`https://aboudiiii.github.io/books/${slug}.html` })}</script>`;

test('sitemap parsing keeps only sorted unique book slugs', () => {
  assert.deepEqual(bookSlugs(SITEMAP(['b-book','a-novel','b-book'])), ['a-novel','b-book']);
});
test('product parsing drops printing sentences and builds Smart Zaki order link', () => {
  const p = parseProduct('a-novel', page('a-novel','رواية','o'));
  assert.equal(p.desc,'وصف أول. جملة ثالثة.');
  assert.equal(orderUrl(p),'https://t.me/SmartZaki_Bot?start=o_o_A4');
  assert.ok(buildCaption(p).startsWith('📖 <b>رواية</b>'));
});
test('first catalogue scan seeds baseline and does not blast old products', async () => {
  const DB=fakeD1(), sent=[];
  globalThis.fetch=async (url,init)=>{
    const u=String(url);
    if(u.endsWith('/sitemap.xml')) return new Response(SITEMAP(['old-a','old-b']));
    if(u.includes('/books/')) return new Response(page(u.includes('old-a')?'old-a':'old-b','قديم','k'));
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ok:true,result:{message_id:1}}));
  };
  const env={DB,SHOP_TG_TOKEN:'ST',TG_CHANNEL:'@news',SHOP_OWNER_ID:'1',SITE_URL:'https://aboudiiii.github.io'};
  const r=await autopost(env,1000);
  assert.equal(r.ok,true); assert.equal(r.idle,true); assert.equal(r.seeded,true);
  assert.equal(sent.length,0);
  assert.equal(DB.db.prepare("SELECT COUNT(*) n FROM autopost_products WHERE status='baseline'").get().n,2);
});
test('new product is posted once; subsequent cron runs stay idle until another product arrives', async () => {
  const DB=fakeD1(), sent=[];
  let slugs=['old-a','old-b'];
  globalThis.fetch=async (url,init)=>{
    const u=String(url);
    if(u.endsWith('/sitemap.xml')) return new Response(SITEMAP(slugs));
    if(u.includes('/books/')) {const slug=u.split('/').pop().replace('.html','');return new Response(page(slug,'كتاب '+slug,'k'))}
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ok:true,result:{message_id:sent.length}}));
  };
  const env={DB,SHOP_TG_TOKEN:'ST',TG_CHANNEL:'@news',SHOP_OWNER_ID:'1',SITE_URL:'https://aboudiiii.github.io'};
  await autopost(env,1000); // seed baseline
  slugs=['old-a','old-b','new-c'];
  const first=await autopost(env,2000);
  assert.equal(first.slug,'new-c'); assert.equal(first.ok,true);
  const second=await autopost(env,3000);
  assert.equal(second.idle,true);
  assert.equal(sent.length,1);
  slugs.push('new-d');
  const third=await autopost(env,4000);
  assert.equal(third.slug,'new-d'); assert.equal(sent.length,2);
  assert.equal(DB.db.prepare("SELECT COUNT(*) n FROM autopost_products WHERE status='sent'").get().n,2);
});
test('Telegram send failure releases claim for a later retry', async () => {
  const DB=fakeD1(); let fail=true, sent=0, slugs=['old'];
  globalThis.fetch=async (url,init)=>{
    const u=String(url);
    if(u.endsWith('/sitemap.xml')) return new Response(SITEMAP(slugs));
    if(u.includes('/books/')) return new Response(page(u.split('/').pop().replace('.html',''),'جديد','k'));
    const body=JSON.parse(init.body);
    if(body.chat_id==='@news'){sent++;return new Response(JSON.stringify(fail?{ok:false,description:'failed'}:{ok:true,result:{message_id:8}}))}
    return new Response('{"ok":true}');
  };
  const env={DB,SHOP_TG_TOKEN:'ST',TG_CHANNEL:'@news',SHOP_OWNER_ID:'1',SITE_URL:'https://aboudiiii.github.io'};
  await autopost(env,1000); // seed existing product as baseline
  slugs.push('fresh');
  const failed=await autopost(env,2000);
  assert.equal(failed.ok,false);
  assert.equal(DB.db.prepare("SELECT status FROM autopost_products WHERE slug='fresh'").get().status,'pending');
  fail=false;
  const retried=await autopost(env,3000);
  assert.equal(retried.ok,true); assert.equal(retried.slug,'fresh'); assert.equal(sent,3);
});
