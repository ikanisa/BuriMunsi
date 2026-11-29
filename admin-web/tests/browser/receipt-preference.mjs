import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {createAdminWorker} from '../../../deploy/platform-admin/src/index.js';
import {BURIMUNSI_ADMIN_ORIGIN as origin} from '../../../supabase/functions/_shared/burimunsi-standalone.js';
import {receiptPreference} from '../../../supabase/functions/_shared/domain/burimunsi/receipt-preference.mjs';

const env=JSON.parse(await readFile(new URL('../../../deploy/platform-admin/wrangler.burimunsi.jsonc',import.meta.url),'utf8')).vars;
const path='/privacy/r', api='/api/admin/receipt-preference';
const invite='ab'.repeat(32), revoke='ef'.repeat(32);
const digest=value=>createHash('sha256').update(value).digest('hex');
const executablePath=process.env.ADMIN_PWA_CHROME || chromium.executablePath();
const browser=await chromium.launch({
  ...(existsSync(executablePath) ? {executablePath} : {channel:'chrome'}),
  args:['--disable-background-networking','--host-resolver-rules=MAP * 127.0.0.1'],
});
try {
  for (const width of [320,390,1280]) {
    const context=await browser.newContext({viewport:{width,height:800},colorScheme:width===390?'dark':'light',serviceWorkers:'block'});
    try {
      const page=await context.newPage();
      const errors=[], sends=[], leaked=[];
      page.on('pageerror',error=>errors.push(error.message));
      await context.addCookies([{name:'test_admin_cookie',value:'synthetic',url:origin,secure:true}]);
      await context.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('test clipboard disabled');}}}));
      const db={prepare:() => ({bind:(proof,action)=>({proof,action})}),async batch([{proof,action}]) {
        const result=proof===digest(invite) && action==='enable' ? {status:'enabled',revoke_token:revoke}
          : proof===digest(revoke) && action==='disable' ? {status:'disabled'} : {status:'unavailable'};
        return [{results:[{result}]}];
      }};
      const host=createAdminWorker({fetchImpl:async request => {
        assert.equal(new URL(request.url).pathname,'/functions/v1/admin-api'+api);
        return receiptPreference(new Request(env.SUPABASE_URL+api,request),{BURIMUNSI_PRODUCT_MODE:'standalone',DB:db});
      }});
      await context.route('**/*',async route=>{
        const req=route.request(), url=new URL(req.url());
        if(url.origin!==origin || url.search || url.hash || req.url().includes(invite) || req.url().includes(revoke) ||
            ![path,path+'/client.js',path+'/style.css',api].includes(url.pathname)) {
          leaked.push(url.pathname); return route.abort();
        }
        const headers=await req.allHeaders();
        if(headers.referer) leaked.push('referrer');
        if(req.method()==='POST') {
          assert.equal(url.pathname,api); assert.equal(headers.cookie,undefined); assert.equal(headers.authorization,undefined);
          sends.push(req.postDataJSON().action);
        }
        const result=await host.fetch(new Request(req.url(),{method:req.method(),headers,body:req.postDataBuffer()}),env);
        await route.fulfill({status:result.status,headers:Object.fromEntries(result.headers),body:Buffer.from(await result.arrayBuffer())});
      });
      await page.goto(origin+path+'#'+invite);
      await page.getByRole('heading',{name:'Wifuza kubona igiteranyo cyawe muri SMS?'}).waitFor();
      assert.deepEqual(sends,[]);
      assert.equal(page.url(),origin+path);
      assert.equal(await page.locator('html').getAttribute('lang'),'rw');
      assert.match(await page.locator('#detail').innerText(),/igiteranyo cyawe gishya cyanditswe muri iri tsinda/);
      await page.getByRole('button',{name:'English'}).click();
      assert.equal(await page.locator('html').getAttribute('lang'),'en');
      assert.match(await page.locator('#detail').innerText(),/balance recorded for you in this group/);
      assert.deepEqual(sends,[]);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert(await page.locator('#change').evaluate(b=>b.getBoundingClientRect().height>=44));
      await page.getByRole('button',{name:'Turn on balance texts'}).click();
      await page.getByRole('heading',{name:'Balance texts are on'}).waitFor();
      await page.getByRole('button',{name:'Copy turn-off link'}).click();
      assert.equal(await page.getByRole('textbox',{name:'Private turn-off link'}).inputValue(),origin+path+'#-'+revoke);
      await page.getByRole('button',{name:'Turn off balance texts'}).click();
      await page.getByRole('heading',{name:'Balance texts are off'}).waitFor();
      assert(await page.locator('#address').isHidden());
      assert.equal(await page.locator('#address').inputValue(),'');
      assert.deepEqual(sends,['enable','disable']);
      await page.getByRole('button',{name:'Kinyarwanda'}).click();
      await page.goto(origin+path+'#-'+revoke);
      await page.getByRole('heading',{name:'Guhagarika SMS zerekana igiteranyo cyawe?'}).waitFor();
      assert.equal(page.url(),origin+path);
      assert.deepEqual(sends,['enable','disable']);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.getByRole('button',{name:'Hagarika izi SMS'}).click();
      await page.getByRole('heading',{name:'SMS zerekana igiteranyo cyawe zahagaritswe'}).waitFor();
      await page.goto(origin+path+'#'+'11'.repeat(32));
      await page.getByRole('button',{name:'Emera izi SMS'}).click();
      await page.getByRole('heading',{name:'Iri huza ntirigikoreshwa'}).waitFor();
      assert.equal(await page.locator('#change').isVisible(),false);
      assert.deepEqual(leaked,[]);
      assert.deepEqual(errors,[]);
      console.log('Receipt preference browser flow passed at '+width+'px.');
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
