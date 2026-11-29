// One real HTTP route per invocation, restricted by the caller to its disposable PG socket.
import assert from 'node:assert/strict';
import postgres from 'npm:postgres@3.4.7';
import { app, maintenance } from '../src/index.ts';
import { GatewayDatabase } from '../src/postgres.ts';
import { openApplicationWork } from '../../../supabase/functions/_shared/application-fence.js';

const [socket,portString,serialized]=Deno.args;
const port=Number(portString);
assert.match(socket,/^\/(?:private\/)?tmp\/collect-pg-transfer-[A-Za-z0-9]+\/s$/);
assert(Number.isInteger(port)&&port>=51000&&port<61000);
const cfg=JSON.parse(serialized);
const sql=postgres({host:socket,port,username:'fixture_sms_edge',database:'postgres',ssl:false,max:2,prepare:false,
  types:{bigint:{to:20,from:[20],serialize:String,parse:Number}},onnotice(){}});
try {
  const [identity]=await sql`SELECT inet_server_addr() IS NULL AS socket,current_setting('cluster_name') AS cluster`;
  assert.deepEqual({...identity},{socket:true,cluster:'collect_synthetic_fixture'});
  // The request executes the production adapter and its SQL under the restricted
  // SMS role. Only release admission is synthetic in this product-flow fixture.
  const id=crypto.randomUUID(),sourceSha256='a'.repeat(64);
  const kind=cfg.path==='/fixture/maintenance'?'jobs':'http_collect';
  const witness={contractVersion:1,admissionId:id,epoch:1,sourceSha256,kind,state:'active',mode:'open'};
  const work=await Reflect.apply(openApplicationWork,undefined,[{id,sourceSha256,kind,backend:{
    register:async()=>witness,lease:async()=>({row:witness,assert:async()=>witness,release:async()=>{}}),
    status:async()=>({...witness,found:true}),
    close:async(_id: string,_epoch: number,_source: string,state: string,reason: string,externalDispatches: number,uncertainDispatches: number)=>
      ({...witness,state,reason,externalDispatches,uncertainDispatches}),
  }}]);
  try {
    const request=new Request('https://fixture.invalid'+cfg.path,{method:cfg.method,headers:cfg.headers,
      ...(cfg.body===undefined?{}:{body:JSON.stringify(cfg.body)})});
    const env={DB:new GatewayDatabase(sql).withApplicationWork(work),
      ROOT_ADMIN_TOKEN:'fixture-root-'.repeat(4),OTP_HMAC_KEY:'fixture-otp-'.repeat(4),DISPATCH_PAUSED:'false',REQUIRE_ACTUAL_PARTS:'true',
      FCM_ENABLED:'false',...(cfg.productMode?{BURIMUNSI_PRODUCT_MODE:cfg.productMode}:{}),BURIMUNSI_PAYMENT_SMS_ENABLED:'false',BURIMUNSI_ALLOCATION_SMS_ENABLED:'true',
      BURIMUNSI_PAYMENT_SMS_COLLECTION_ID:cfg.group,BURIMUNSI_COLLECTION_ID:cfg.group,OPENSMS_RECEIPT_APPLICATION_ID:cfg.appId};
    const response=cfg.path==='/fixture/maintenance' ? (await maintenance(env),Response.json({complete:true})) : await app.fetch(request,env);
    console.log(JSON.stringify({status:response.status,reply:await response.json()}));
  } finally {await work.finish();}
} finally {await sql.end({timeout:2});}
