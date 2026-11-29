import {receiptCopy} from './receipt-preference-copy.mjs';
import {receiptClient} from './receipt-preference-client.mjs';

const root = '/privacy/r';
const style = `
:root { color-scheme: light dark; --bg:#fff; --fg:#181a1c; --muted:#555b63; --soft:#f1f2f4; --button:#16181b; --on-button:#fff;
  font: 100%/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
@media (prefers-color-scheme:dark) { :root { --bg:#101113; --fg:#f5f5f6; --muted:#c2c5cb; --soft:#27292e; --button:#f5f5f6; --on-button:#111214; } }
* { box-sizing:border-box; } body { margin:0; } main { max-width:28rem; margin:0 auto; padding:clamp(1.5rem,7vh,4.5rem) 1.5rem; }
header { display:flex; align-items:center; justify-content:space-between; gap:1rem; font-weight:700; letter-spacing:-.045em; font-size:1.125rem; margin-bottom:clamp(2.5rem,9vh,5rem); }
h1 { margin:0 0 .75rem; font-size:clamp(2rem,8vw,2.75rem); line-height:1.08; letter-spacing:-.045em; overflow-wrap:break-word; }
p { margin:0 0 1.5rem; color:var(--muted); }
button,input { font:inherit; } button { display:block; width:100%; min-height:3.125rem; margin:.625rem 0; border:0; border-radius:2rem; padding:.7rem 1rem; background:var(--button); color:var(--on-button); font-weight:650; cursor:pointer; }
#language { width:auto; min-height:2.75rem; margin:0; padding:.5rem .85rem; font-size:.875rem; }
button.secondary { background:var(--soft); color:var(--fg); } button:disabled { opacity:.6; cursor:wait; }
:focus-visible { outline:3px solid #356de5; outline-offset:3px; }
label { display:block; margin-top:1rem; } input { display:block; width:100%; min-height:3rem; margin-top:.25rem; padding:.5rem; color:var(--fg); border:1px solid var(--muted); background:var(--bg); border-radius:.5rem; }
#status { margin:.85rem 0 0; } [hidden] { display:none!important; }`;

const document = `<!doctype html><html lang="rw"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow,noarchive"><title>${receiptCopy.rw.document} · BuriMunsi</title>
<link rel="stylesheet" href="/privacy/r/style.css"><script type="module" src="/privacy/r/client.js"></script></head>
<body><main><header>BuriMunsi<button id="language" type="button" class="secondary" lang="en">English</button></header>
<h1 id="title">${receiptCopy.rw.initial[0]}</h1><p id="detail">${receiptCopy.rw.initial[1]}</p>
<button type="button" id="change" hidden></button><button type="button" id="copy" class="secondary" hidden></button>
<label id="manual" hidden><span id="label"></span><input id="address" type="text" readonly spellcheck="false" autocomplete="off"></label>
<p id="status" role="status" aria-live="polite" aria-atomic="true"></p>
<noscript><p>${receiptCopy.rw.noScript}</p></noscript></main></body></html>`;

const resources = new Map([
  [root, ['text/html; charset=utf-8', document]],
  [root + '/client.js', ['text/javascript; charset=utf-8', receiptClient]],
  [root + '/style.css', ['text/css; charset=utf-8', style]],
]);

export function receiptPreferencePage(request) {
  const url = new URL(request.url);
  if (url.pathname !== root && !url.pathname.startsWith(root + '/')) return null;
  const entry = resources.get(url.pathname);
  const headers = {
    'Cache-Control':'private, no-store, no-transform',
    'Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY',
    'X-Robots-Tag':'noindex, nofollow, noarchive',
    'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
  };
  if (!entry || url.search) return new Response(null, {status:404,headers});
  if (!['GET','HEAD'].includes(request.method)) return new Response(null, {status:405,headers:{...headers, Allow:'GET, HEAD'}});
  return new Response(request.method === 'HEAD' ? null : entry[1], {headers:{...headers,'Content-Type':entry[0]}});
}
