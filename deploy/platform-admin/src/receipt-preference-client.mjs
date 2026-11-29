import {receiptCopy} from './receipt-preference-copy.mjs';

// This standalone page never starts an Admin session or its analytics.
export const receiptClient = 'const words = ' + JSON.stringify(receiptCopy) + ';\n' + String.raw`
const get = id => document.getElementById(id);
const language = get('language');
const change = get('change');
const copy = get('copy');
const manual = get('manual');
const address = get('address');
const valid = /^[0-9a-f]{64}$/;
let locale = 'rw';
let action = 'enable';
let token = '';
let view = 'invalid';
let notice = '';
let generation = 0;

function render() {
  const text = words[locale];
  const [title, detail] = text[view];
  document.documentElement.lang = locale;
  document.title = text.document + ' · BuriMunsi';
  language.textContent = locale === 'rw' ? 'English' : 'Kinyarwanda';
  language.lang = locale === 'rw' ? 'en' : 'rw';
  get('title').textContent = title;
  get('detail').textContent = detail;
  change.hidden = !['enable','enabled','disable'].includes(view);
  change.textContent = action === 'enable' ? text.turnOn : text.turnOff;
  copy.hidden = view !== 'enabled';
  copy.textContent = text.copy;
  get('label').textContent = text.privateLink;
  get('status').textContent = notice === 'changed' ? title : (text[notice] || '');
}

function finish(next) {
  view = next;
  token = '';
  manual.hidden = true;
  address.value = '';
}

function readLink() {
  const fragment = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  generation++;
  finish('invalid');
  action = fragment.startsWith('-') ? 'disable' : 'enable';
  token = action === 'disable' ? fragment.slice(1) : fragment;
  view = valid.test(token) ? action : 'invalid';
  notice = '';
  change.disabled = false;
  render();
}
window.addEventListener('hashchange', readLink);
window.addEventListener('pagehide', () => {
  generation++;
  finish('invalid');
  notice = '';
  render();
});

language.addEventListener('click', () => {
  locale = locale === 'rw' ? 'en' : 'rw';
  render();
});

change.addEventListener('click', async () => {
  if (!valid.test(token) || change.disabled) return;
  const current = generation;
  change.disabled = true;
  notice = 'saving';
  render();
  try {
    const response = await fetch('/api/admin/receipt-preference', {
      method:'POST', mode:'same-origin', credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
      headers:{'Content-Type':'application/json','X-Collect-Requested-With':'collect-admin'},
      body:JSON.stringify({token,action}),
    });
    const result = await response.json();
    if (generation !== current) return;
    if (response.status === 410 && result?.status === 'unavailable') {
      finish('unavailable');
    } else if (response.ok && action === 'enable' && result?.status === 'enabled' && typeof result.revoke_token === 'string' &&
        valid.test(result.revoke_token) && result.revoke_token !== token) {
      action = 'disable';
      token = result.revoke_token;
      view = 'enabled';
    } else if (response.ok && action === 'disable' && result?.status === 'disabled') {
      finish('disabled');
    } else {
      throw new Error();
    }
    notice = 'changed';
  } catch {
    if (generation === current) notice = 'network';
  } finally {
    if (generation === current) {
      change.disabled = false;
      render();
    }
  }
});

copy.addEventListener('click', async () => {
  if (view !== 'enabled' || !valid.test(token)) return;
  const original = token;
  const link = location.origin + location.pathname + '#-' + token;
  try {
    await navigator.clipboard.writeText(link);
    if (token !== original) return;
    notice = 'copied';
  } catch {
    if (token !== original) return;
    manual.hidden = false;
    address.value = link;
    address.focus();
    address.select();
    notice = 'select';
  }
  render();
});
readLink();
`;
