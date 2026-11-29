import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {createAdminWorker} from '../src/index.js';
import {receiptPreference} from '../../../supabase/functions/_shared/domain/burimunsi/receipt-preference.mjs';
import {BURIMUNSI_ADMIN_ORIGIN as origin, standaloneHttpRoute} from '../../../supabase/functions/_shared/burimunsi-standalone.js';

const config = JSON.parse(await readFile(new URL('../wrangler.burimunsi.jsonc', import.meta.url), 'utf8'));
const env = {...config.vars,ASSETS:{fetch:() => assert.fail('The Admin shell cannot render private links')}};
const token = 'ab'.repeat(32);
const revocation = 'cd'.repeat(32);
const hash = input => createHash('sha256').update(input).digest('hex');
const api = '/api/admin/receipt-preference';
const headers = {Origin:origin,'Content-Type':'application/json','X-Collect-Requested-With':'collect-admin','Sec-Fetch-Site':'same-origin'};
const post = (data, options={}) => new Request(origin + api, {
  method:'POST',...options,headers:{...headers,...options.headers}, body:JSON.stringify(data),
});

function db(answer) {
  const calls = [];
  return {calls,prepare(sql) {
    assert.equal(sql,'SELECT private.burimunsi_redeem_receipt_preference(?,?) AS result');
    return {bind:(digest,action) => ({digest,action})};
  }, async batch([bound]) { calls.push(bound); return [{results:[{result:answer(bound)}]}]; }};
}

test('receipt documents bypass the Admin shell and previews cannot redeem a link', async () => {
  const host = createAdminWorker({fetchImpl:() => assert.fail('Static document must never call the backend')});
  for (const path of ['/privacy/r','/privacy/r/client.js','/privacy/r/style.css']) {
    const response = await host.fetch(new Request(origin + path),env);
    assert.equal(response.status,200);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    assert.equal(response.headers.get('Referrer-Policy'),'no-referrer');
    assert.match(response.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
    assert.match(response.headers.get('X-Robots-Tag'),/noindex/);
    assert.equal(await (await host.fetch(new Request(origin+path,{method:'HEAD'}),env)).text(),'');
  }
  const html = await (await host.fetch(new Request(origin + '/privacy/r'),env)).text();
  assert.match(html,/<html lang="rw">/);
  assert.match(html,/href="\/privacy\/r\/style.css"/);
  assert.doesNotMatch(html,/<form|analytics|preload|<iframe/i);
  assert.equal((await host.fetch(new Request(origin + '/privacy/r?token=bad'),env)).status,404);
  assert.equal((await host.fetch(new Request(origin + '/privacy/r',{method:'POST'}),env)).status,405);
  assert.equal((await host.fetch(new Request(origin + api),env)).status,404);
});

test('the normal same-origin Worker forwards a possession proof; SQL sees only its digest and requested action',async () => {
  const database = db(({digest,action}) => {
    if (digest===hash(token) && action==='enable') return {status:'enabled',revoke_token:revocation,internal_scope:'group'};
    if (digest===hash(revocation) && action==='disable') return {status:'disabled',internal_scope:'group'};
    return {status:'unavailable',internal_scope:'group'};
  });
  const host = createAdminWorker({fetchImpl:async outgoing => {
    assert.equal(outgoing.url,env.SUPABASE_URL+'/functions/v1/admin-api'+api);
    assert.equal(outgoing.headers.get('cookie'),null);
    assert.equal(outgoing.headers.get('authorization'),null);
    const logical=new Request(env.SUPABASE_URL+api,outgoing);
    assert.ok(standaloneHttpRoute('admin-api',logical));
    return receiptPreference(logical,{BURIMUNSI_PRODUCT_MODE:'standalone',DB:database});
  }});
  const send = data => host.fetch(post(data),env);
  assert.deepEqual(await (await send({token,action:'enable'})).json(),{status:'enabled',revoke_token:revocation});
  const denied = await send({token,action:'disable'});
  assert.equal(denied.status,410);
  assert.deepEqual(await denied.json(),{status:'unavailable'});
  assert.equal(denied.headers.get('Referrer-Policy'),'no-referrer');
  assert.match(denied.headers.get('Cache-Control'),/no-store/);
  assert.deepEqual(await (await send({token:revocation,action:'disable'})).json(),{status:'disabled'});
  assert.deepEqual(database.calls,[
    {digest:hash(token),action:'enable'},{digest:hash(token),action:'disable'},{digest:hash(revocation),action:'disable'},
  ]);
});

test('a receipt preference cannot use another origin, caller-supplied identity, or any other product surface',async () => {
  const scoped = {BURIMUNSI_PRODUCT_MODE:'standalone',DB:{prepare:()=>assert.fail('Unexpected SQL')}};
  const good = {token,action:'enable'};
  for(const [request,status] of [
    [new Request(origin+api),405],[post(good,{headers:{Origin:'https://other.example'}}),403],
    [post(good,{headers:{'Sec-Fetch-Site':'cross-site'}}),403],[post(good,{headers:{'X-Collect-Requested-With':'other'}}),403],
    [post({token:'a'.repeat(63),action:'enable'}),400],[post({...good,memberId:'another-member'}),400],
    [post({token,action:'inspect'}),400],[new Request(origin+api+'?group=another',post(good)),404],
  ]) {
    assert.equal((await receiptPreference(request,scoped)).status,status);
  }
  assert.equal((await receiptPreference(post(good),{})).status,404);
  assert.equal(await receiptPreference(new Request(origin+'/api/admin/team'), scoped),null);
  assert.equal(standaloneHttpRoute('admin-api',new Request(origin+api)),false);
  assert.equal(standaloneHttpRoute('collect-api',post(good)),false);
});

test('an unrecognised or incomplete SQL acknowledgement cannot claim consent',async () => {
  for (const result of [null,{status:'enabled'},{status:'enabled',revoke_token:token},{status:'disabled'}]) {
    const env={BURIMUNSI_PRODUCT_MODE:'standalone',DB:db(()=>result)};
    await assert.rejects(receiptPreference(post({token,action:'enable'}),env), {status:503});
  }
});
