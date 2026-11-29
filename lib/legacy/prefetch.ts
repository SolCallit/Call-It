/**
 * Runs inline in <head>, before any app code downloads.
 * 1. Starts the Home feed request right away (the engine used to start it only after ~3s of download + parse).
 *    The engine picks it up in loadPosts() through window.__pfPosts, so nothing is fetched twice.
 * 2. Returning users (saved session + profile) on Home: if the feed lands before the engine has drawn,
 *    show a light read-only preview of real posts instead of the boot splash. The engine removes it (#pvw)
 *    the moment it renders. New visitors never see it (they get the landing page).
 * Plain ES5, no dependencies, every value escaped.
 */
export const PREFETCH_JS = `(function(){try{
var h=location.hash||'';if(h&&h!=='#'&&h!=='#/'&&h!=='#/home')return;
var p=fetch('/api/posts?limit=60',{cache:'no-store'}).then(function(r){return r.ok?r.json():null}).catch(function(){return null});
window.__pfPosts={at:Date.now(),p:p};
var ses=false,prof=null;try{ses=Object.keys(localStorage).some(function(k){return /^privy:.*token/.test(k)});prof=JSON.parse(localStorage.getItem('callit.lastProfile')||'null')}catch(e){}
if(!ses||!prof)return;
var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
var ago=function(t){var m=(Date.now()-Date.parse(t))/6e4;return !(m>=0)?'':m<1?'now':m<60?Math.round(m)+'m':m<1440?Math.round(m/60)+'h':Math.round(m/1440)+'d'};
var mc=function(v){v=+v;if(!(v>0))return '';return '$'+(v>=1e9?(v/1e9).toFixed(1)+'B':v>=1e6?(v/1e6).toFixed(1)+'M':v>=1e3?(v/1e3).toFixed(1)+'K':v.toFixed(0))};
var show=function(j){
 if(window.__callitBooted||!j||!j.posts||!j.posts.length||document.getElementById('pvw'))return;
 var L=j.posts.filter(function(x){return x&&x.handle&&(x.body||x.kind==='meme')}).slice(0,8);if(!L.length)return;
 var cards=L.map(function(x){var n=x.display_name||x.handle,ini=esc(String(n).replace(/[^A-Za-z0-9]/g,'').slice(0,2).toUpperCase()||'?');
  var av=x.avatar_url&&/^https:/.test(x.avatar_url)?'<img src="'+esc(x.avatar_url)+'" alt="">':ini;
  var tok=x.kind==='meme'&&x.token_sym?'<span class="pvw-t">$'+esc(String(x.token_sym).slice(0,12))+(x.entry_mc?' · entry '+mc(x.entry_mc):'')+'</span>':'';
  return '<div class="pvw-c"><span class="pvw-a">'+av+'</span><div class="pvw-b"><div class="pvw-n"><b>'+esc(n)+'</b> <span>@'+esc(x.handle)+' · '+ago(x.created_at)+'</span></div>'+tok+(x.body?'<p>'+esc(String(x.body).slice(0,220))+'</p>':'')+'</div></div>'}).join('');
 var d=document.createElement('div');d.id='pvw';d.className='pvw';d.setAttribute('aria-hidden','true');
 d.innerHTML='<div class="pvw-h"><span class="mark"></span><b>Home</b><i></i></div><div class="pvw-l">'+cards+'</div>';
 document.body.appendChild(d);var b=document.getElementById('boot');if(b)b.classList.add('out');
};
p.then(function(j){if(document.body)show(j);else document.addEventListener('DOMContentLoaded',function(){show(j)})});
}catch(e){}})();`;
