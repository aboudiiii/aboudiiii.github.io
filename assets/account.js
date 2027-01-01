/* Order stats badges. Active only when assets/config.js sets window.HAYALI_API. */
(function(){
/* Sign-in was removed from the site: drop any session token left on this device. */
var KEY="hayali_session";
try{localStorage.removeItem(KEY);sessionStorage.removeItem(KEY)}catch(e){}
var API=(window.HAYALI_API||"").replace(/\/$/,"");if(!API)return;
function $(id){return document.getElementById(id)}
function sp(a,e){return '<span data-l="ar">'+a+'</span><span data-l="en">'+e+'</span>'}
function api(path){return fetch(API+path).then(function(r){return r.json()}).catch(function(){return {ok:false}})}

/* ----- order stats ----- */
var ORD={},MIN=3;
function badge(k){var n=ORD[k]|0;return n>=MIN?n:0}
function decorate(){
 [].forEach.call(document.querySelectorAll("#slist .srow[data-k]"),function(b){var k=b.getAttribute("data-k");
  if(b.querySelector(".hot"))return;var n=badge(k);if(n&&topK()===k){var s=document.createElement("span");s.className="hot";s.innerHTML="🔥 "+sp("الأكثر طلبًا","Most ordered");b.querySelector(".nm").appendChild(s)}});
 var add=document.querySelector("#sdetail [data-add]");
 if(add&&!document.querySelector("#sdetail .ordn")){var k=add.getAttribute("data-add"),n=badge(k),h=document.querySelector("#sdetail h3");
  if(n&&h){var p=document.createElement("p");p.className="ordn";p.innerHTML=(topK()===k?"🔥 "+sp("الأكثر طلبًا","Most ordered")+" · ":"")+sp("طُلب "+n+" مرة","Ordered "+n+" times");h.insertAdjacentElement("afterend",p)}}}
function topK(){var b=null,m=0;for(var k in ORD){if(ORD[k]>m){m=ORD[k];b=k}}return m>=MIN?b:null}
var mo;function watch(){["slist","sdetail"].forEach(function(id){var n=$(id);if(n)mo.observe(n,{childList:true})})}
mo=new MutationObserver(function(){mo.disconnect();decorate();watch()});
api("/api/stats").then(function(d){if(d&&d.ok&&d.orders){ORD=d.orders;decorate();watch()}});

})();
