// One isolated database owns the stable Android receipt, canonical transaction,
// credit, payment notice and scoped Admin outcome. No payer or carrier is called.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import test from 'node:test';
import {startPayerFixture} from './fixtures/burimunsi-payer-postgres.mjs';
import {exerciseReceiptSourceProof} from './fixtures/burimunsi-receipt-source-proof.mjs';
import {exerciseEvidenceRelease} from './fixtures/payment-evidence-release.mjs';
import {installAllocationGatewayFixture,openAllocationGatewayFixture} from './fixtures/burimunsi-allocation-gateway.mjs';
import {openFixturePayerWorker} from './fixtures/burimunsi-payer-delivery.mjs';
import pg from '../node_modules/pg/lib/index.js';
import {installNativeChain,installHandsetInventory,nativeRuntime,nativeActor,uuid,sha,testProfile} from './fixtures/burimunsi-native-chain.mjs';
import {PostgresCanonicalStore} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-canonical-store.js';
import {PaymentAllocationService} from '../../../supabase/functions/_shared/domain/burimunsi/payment-allocation.js';
import {paymentListingRevision} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-payment-listing.js';
import {assignPayment,readMemberPaymentStatement,readPaymentsHome} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-payments.js';
import {readPaymentAnalysis} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-payment-analysis.js';
import {lockCollectMutation} from '../../../supabase/functions/_shared/postgres-mutation-lock.js';
import {body as stripFraming} from './migrations.mjs';
import {adminBuriMunsiPayments} from '../../../supabase/functions/_shared/domain/admin_burimunsi_payments.js';
import {receiptPreference} from '../../../supabase/functions/_shared/domain/burimunsi/receipt-preference.mjs';
import {adminAccountSession} from '../../../supabase/functions/_shared/domain/admin_session.js';
import {readPaymentSmsEvidence} from '../../../supabase/functions/_shared/domain/admin_burimunsi_observations.js';
import {compileSql} from '../../../supabase/functions/_shared/postgres-compatibility-sql.js';
import {validateProviderProfile,MOMO_SCHEMA_VERSION} from '../../../supabase/functions/_shared/domain/momo_pipeline.js';
import {decrypt} from '../../../supabase/functions/_shared/domain/encryption.js';
import {canonicalJson} from '../../../supabase/functions/_shared/domain/burimunsi/values.js';
import {createPhonePinRequestGate,PIN_CONTEXT_SQL} from '../../../supabase/functions/_shared/domain/burimunsi/phone-pin-request.js';
import {createNativeHandler} from '../../../supabase/functions/_shared/domain/burimunsi/http.js';
import {validateObservationInput} from '../../../supabase/functions/_shared/domain/burimunsi/observation-evidence.js';
import {PostgresNativeObservations} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-observations.js';
import {PostgresNativeAutoWorker} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-native-auto-worker.js';
import {NATIVE_AUTO_SCHEMA_VERSION} from '../../../supabase/functions/_shared/domain/burimunsi/native-auto-parser.js';
import {PostgresNativeSmsLedger} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-native-sms-ledger.js';
import {PostgresPostingCustody} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-posting-custody.js';
import {PostgresStorageWitnesses} from '../../../supabase/functions/_shared/domain/burimunsi/postgres-storage-witnesses.js';

const group=uuid(15),member=uuid(16),phone='+250780000001',origin='https://fixture.invalid';
const masked={requestId:'a6d27d6d-62a7-4573-bae9-cd8c6fd5982f',rawSender:'+15555219877',
 rawBody:'You have received 1000 RWF from EXAMPLE (*****001) at 2026-11-22 15:00:00. Balance: 2000 RWF. FT Id: 987654321.',
 sourceMode:'catch_up',complete:false,capturedAt:'2026-11-22T15:08:13.317Z',serviceCentreAt:'2026-11-22T15:07:22Z',
 inboxReceivedAt:'2026-11-22T15:07:22.825Z',subscriptionId:1,sourceKey:'b8f86207e8aa135a0171f8a1e0bc69a7d7cd2ad3c74fda971223dbdaaf25d4a2'};
async function phoneWire(path,fallback){
 if(!path)return [fallback,fallback];
 const {uploads,handset}=JSON.parse(await readFile(path,'utf8'));
 assert.equal(uploads.length,2);assert.deepEqual(uploads[0],uploads[1]);
 assert.equal(uploads[0].rawBody,handset.body);assert.equal(uploads[0].rawSender,handset.address);
 assert.equal(uploads[0].inboxReceivedAt,new Date(handset.date).toISOString());return uploads;
}
function fullWire(){
 // Run at the current test clock so future runs exercise the configured
 // recent-receipt window. A saved emulator capture can be replayed unchanged.
 const at=new Date(Date.now()-15_000),stamp=new Date(at.getTime()+7200000).toISOString().slice(0,19).replace('T',' ');
 return {...masked,receivingSimScope:'single',requestId:uuid(12),sourceKey:sha('fresh full payer '+at),
  capturedAt:at.toISOString(),inboxReceivedAt:at.toISOString(),serviceCentreAt:at.toISOString(),
  rawBody:`You have received 1000 RWF from EXAMPLE (${phone}) at ${stamp}. Balance: 2000 RWF. FT Id: 987654322.`};
}
function providerOutput(body){
 const match=/^You have received ([\d,]+) RWF from (.+?) \(([^)]+)\) at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\. Balance: ([\d,]+) RWF\. FT Id: ([0-9]+)\.$/.exec(body);
 assert.ok(match,'the fixture provider only recognizes its two synthetic receipts');
 const [,amount,name,identifier,time,balance,reference]=match;
 return {schema_version:MOMO_SCHEMA_VERSION,event_kind:'incoming_receipt',payment_outcome:'successful',transaction_id_raw:reference,
  original_transaction_id_raw:null,transaction_datetime_raw:time,principal_amount_raw:amount,currency_raw:'RWF',payer_name_raw:name,payer_identifier_raw:identifier,
  payment_reference_raw:null,fee_amount_raw:null,wallet_balance_after_raw:balance+' RWF',issues:[],
  evidence:{incoming_success:'You have received',principal:'You have received '+amount+' RWF',transaction_id:'FT Id: '+reference,
    transaction_datetime:'at '+time,payer:'from '+name+' ('+identifier+')',fee:null,wallet_balance_after:'Balance: '+balance+' RWF'}};
}
function receiptFixture(f,a=nativeActor(group),{standalone=false,runtime=nativeRuntime(f.client,group)}={}){
 const {run,journal,objects}=runtime,env={...runtime.env},work={assert:async()=>{}};
 const actor={id:a.accountId,sessionId:a.sessionId,principalUserId:a.principalUserId,installationId:a.installationId,
  groupId:group,role:'admin',installationProfile:'internal_receiver',capabilities:['records.read','sms.read','gateway.manage'],
  active:true,revoked:false,expiresAt:Date.now()+1800000};
 const pinRow={collection_id:group,principal_user_id:a.principalUserId,native_session_id:a.sessionId,account_id:a.accountId,installation_id:a.installationId,
  profile:actor.installationProfile,role:actor.role,capabilities:actor.capabilities,created_at:Date.now()-1000,expires_at:actor.expiresAt};
 const db={applicationWork:work,setClaims(){},context:async()=>{},readContext:async()=>{},transaction:fn=>fn({unsafe:async(sql)=>{
  if(sql===PIN_CONTEXT_SQL)return [pinRow];assert.ok(sql.startsWith('SET TRANSACTION'));return [];
 }})};
 env.DB=db;env.BURIMUNSI_PAYMENT_SMS_ENABLED="true";env.BURIMUNSI_PAYMENT_SMS_COLLECTION_ID=group;
 if(standalone)env.BURIMUNSI_PRODUCT_MODE='standalone';
 const routeTest={lock:false,revoked:false,sqlState:null};
 const authority={db,groupId:group,read:run('http_collect',{readOnly:true}),
  write:fn=>run('http_collect')(async tx=>{
   if(routeTest.lock){
    await tx.unsafe("SET LOCAL lock_timeout='250ms'");
    try{await lockCollectMutation(tx);}catch(error){routeTest.sqlState=error.code;throw error;}
   }
   return fn(tx);
  }),session:async()=>({...actor,revoked:routeTest.revoked}),assertOwned:work.assert};
 const custody={namespace:env.PRIVATE_MEDIA.namespace,journal,sameJournal:(x,y)=>canonicalJson(x)===canonicalJson(y),decrypt:(sealed,aad)=>decrypt(env,sealed,aad)};
 const pageCustody=new PostgresPostingCustody({db,groupId:group,namespace:custody.namespace,decrypt:custody.decrypt,
  storageWitnesses:new PostgresStorageWitnesses({db,groupId:group,namespace:custody.namespace,media:env.PRIVATE_MEDIA,
   applicationWorkTuple:()=>[uuid(888),1,'a'.repeat(64)]})});
 custody.keyedObservationJournal=pageCustody.keyedObservationJournal.bind(pageCustody);
 custody.keyedObservationJournals=pageCustody.keyedObservationJournals.bind(pageCustody);
 let externalFetches=0,providerCalls=0;
 const witnesses={stage:async(_binding,targets)=>targets,prefetch:async targets=>{externalFetches++;for(const target of targets)assert.ok(objects.has(target.key));},
  sealed:async(_binding,key)=>{assert.ok(objects.has(key));return objects.get(key).sealed;},forget(){}};
 const authGate=createPhonePinRequestGate({origin,secrets:{pinPepper:new Uint8Array(32),pinPepperId:'fixture'},networkBucket:async()=>sha('network')});
 const unused=()=>assert.fail('unexpected command');
 const route=async(path,payload,expected=200)=>{
  const request=new Request(origin+'/v1/burimunsi/sms/observations'+path,{method:payload===undefined?'GET':'POST',headers:{'x-burimunsi-installation':a.installationId,
   'x-burimunsi-auth':'phone_pin','x-burimunsi-device':'d'.repeat(64),'x-burimunsi-profile':'internal_receiver','x-burimunsi-group':group,
   'x-burimunsi-contract':'burimunsi.native.v1','x-burimunsi-generation':'1','x-burimunsi-request':randomUUID(),authorization:'Bearer '+'a'.repeat(64),
   'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})});
  return authGate({request,env},async()=>{
   const observations=new PostgresNativeObservations({authority,env,validateProviderProfile,custody,storageWitnesses:witnesses});
   const handler=createNativeHandler({auth:{authenticate:async()=>actor,login:unused,logout:unused,changePasscode:unused,manageStaff:unused},
    records:{home:unused,page:unused,detail:unused,exportLedger:unused,commandStatus:unused},contributions:{allocate:unused},
    members:{enroll:unused,setActive:unused},gateway:{status:unused,replace:unused},observations,origin,groupId:group,strictContract:true,
    verifiedObservationStatusEnabled:true,networkBucket:unused});
   const response=await handler(request),reply=await response.json();assert.equal(response.status,expected,JSON.stringify(reply));return expected===200?reply.data:reply;
  });
 };
 const jobAuthority={write:run('jobs')};
 let output;
 const parser=Object.assign(Object.create(PostgresNativeAutoWorker.prototype),{
  env:{...env,MOMO_AI_ENABLED:'true',MOMO_AI_MODEL:'synthetic-provider',AI:{run:async()=>{providerCalls++;return {response:output};}}},
  authority:jobAuthority,custody,witnesses,
  // Production plan checks the journal digest calculated on encrypted admission.
  groupId:group
 });
 const ledger=Object.assign(Object.create(PostgresNativeSmsLedger.prototype),{worker:parser,authority:jobAuthority,env,groupId:group,
  db:{prepare:sql=>({bind:(...values)=>({sql,values})}),statement:async(tx,statement)=>{
   const {text,values}=compileSql(statement.sql,statement.values);return tx.unsafe(text,values);
  }}});
 return {route,routeTest,parser,ledger,pageCustody,provider:(body)=>{output=typeof body==='string'?providerOutput(body):body;},
  counts:()=>({providerCalls,externalFetches})};
}

test('standalone capture commits encrypted SMS and records incoming and outgoing once without financial side effects',async t=>{
 const f=await startPayerFixture(t,{groupId:group,memberId:member,phoneNumber:phone,
  beforeNoticeMigration:client=>installNativeChain(client,group)});
 const load=name=>readFile(new URL('../../../supabase/migrations/'+name,import.meta.url),'utf8');
 const [oldJobs,wakes,idle,central,record,allocation,live,review]=await Promise.all([
  '20261112200100_burimunsi_native_auto_transactions.sql','20261122191300_burimunsi_event_driven_jobs.sql',
  '20261124091329_burimunsi_idle_native_jobs.sql','20261124114500_burimunsi_payments.sql',
  '20261124114501_burimunsi_record_payments.sql','20261124114502_burimunsi_allocation_receipts.sql',
  '20261122191400_burimunsi_admin_realtime.sql'].map(load)
  .concat(readFile(new URL('./native-parser-review-preimage.sql',import.meta.url),'utf8')));
 const stateCheck=oldJobs.slice(oldJobs.indexOf(" CHECK((state='processing'"),oldJobs.indexOf('\n);\nALTER TABLE private.burimunsi_auto_sms_jobs')).trim();
 const wakeBody=wakes.slice(wakes.indexOf('CREATE FUNCTION private._burimunsi_wake_sms_worker'),wakes.indexOf('CREATE OR REPLACE FUNCTION collect_ops.tick_jobs()'));
 const idleBody=idle.slice(idle.indexOf('CREATE FUNCTION private.burimunsi_native_job_candidates'),idle.indexOf('COMMIT;'));
 await f.client.query(`
  SET SESSION AUTHORIZATION postgres;
  CREATE ROLE collect_sms_runtime;
  ALTER TABLE app.memberships ADD UNIQUE(collection_id,user_id);
  UPDATE collect_ops.jobs_config SET enabled=false; UPDATE cron.job SET active=false;
  CREATE TABLE private.burimunsi_sms_wakes(event_xid xid8,wake_class smallint DEFAULT 0,
    due_at timestamptz DEFAULT clock_timestamp(),PRIMARY KEY(event_xid,wake_class));
  CREATE TABLE private.collect_fence_admissions(admission_id uuid,kind text,epoch bigint,source_sha256 text);
  CREATE OR REPLACE FUNCTION private._collect_fence_require_runtime() RETURNS void LANGUAGE plpgsql AS $$
    BEGIN IF current_setting('role',true) IS DISTINCT FROM 'collect_runtime' OR current_setting('collect.edge_verified',true) IS DISTINCT FROM 'true'
      THEN RAISE insufficient_privilege; END IF; END $$;
  CREATE FUNCTION private._collect_fence_admission(uuid,bigint,text) RETURNS private.collect_fence_admissions LANGUAGE sql AS $$
    SELECT $1,current_setting('test.work_kind',true),$2,$3 WHERE $1 IS NOT NULL AND $2=1 AND $3=repeat('a',64) $$;
  CREATE FUNCTION private.collect_fence_assert_write(uuid,bigint,text) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN IF $1 IS NULL OR $2 IS DISTINCT FROM 1 OR $3 IS DISTINCT FROM repeat('a',64) THEN RAISE insufficient_privilege; END IF;
    RETURN '{}'::jsonb; END $$;
  ALTER TABLE private.burimunsi_auto_sms_jobs ADD CONSTRAINT burimunsi_auto_sms_jobs_state_check
    CHECK (state IN ('processing','retry','failed','completed','security_message'));
  ALTER TABLE private.burimunsi_auto_sms_jobs ADD CONSTRAINT fixture_auto_job_shape ${stateCheck};
  CREATE FUNCTION private.burimunsi_native_sms_post_defer(text,integer) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
  CREATE FUNCTION private.burimunsi_native_sms_post_retry(text,text) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;
  REVOKE EXECUTE ON FUNCTION private.burimunsi_native_sms_post_defer(text,integer),
    private.burimunsi_native_sms_post_retry(text,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION private.burimunsi_native_sms_post_defer(text,integer),
    private.burimunsi_native_sms_post_retry(text,text) TO collect_runtime;
 `);
 await f.client.query(wakeBody);
 await f.client.query(idleBody);
 await f.client.query(review.slice(review.indexOf('CREATE OR REPLACE FUNCTION collect_ops.reconcile_jobs()')));
 const runtime=nativeRuntime(f.client,group);
 const archivedFlow=receiptFixture(f,undefined,{runtime});
 const archivedInput={...masked,requestId:uuid(799),sourceKey:sha('archived original receipt'),
  rawBody:masked.rawBody.replace('987654321','987654320')};
 const archived=await archivedFlow.route('',archivedInput);
 archivedFlow.provider(archivedInput.rawBody);
 assert.deepEqual(await archivedFlow.parser.process(archived.sourceId),{state:'completed',relation:'accepted'});
 const [{transaction_id:archivedPayment}]=(await f.client.query('SELECT transaction_id FROM private.burimunsi_auto_sms_jobs WHERE source_id=$1',
  [archived.sourceId])).rows;
 await f.client.query("UPDATE private.burimunsi_auto_sms_jobs SET posting_last_error='legacy posting issue' WHERE source_id=$1",[archived.sourceId]);
 const versionOne='20261124114500',versionTwo='20261124114501';
 await f.client.query('CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations(version text PRIMARY KEY,name text,statements text[])');
 const journal=async(version,name,sql)=>f.client.query('INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES($1,$2,$3)',[version,name,[sql]]);
 const state=async (client)=>(await client.query(`SELECT
   to_regclass('burimunsi.payments') IS NOT NULL AS payments,
   EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='app.ledger_entries'::regclass AND tgname='burimunsi_payments_only') AS legacy_block,
   EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='private.burimunsi_auto_sms_jobs'::regclass AND attname='payment_id' AND NOT attisdropped) AS new_writer,
   (SELECT count(*)::int FROM supabase_migrations.schema_migrations) AS journal_rows,
   (SELECT count(*)::int FROM app.ledger_entries) AS credits,
   (SELECT count(*)::int FROM private.burimunsi_auto_sms_jobs) AS work`)).rows[0];
 const legacyProbe=client=>client.query('INSERT INTO app.ledger_entries(id,collection_id) VALUES($1,$2)',[uuid(990),group]);
 const pre=await state(f.client);
 assert.deepEqual(pre,{payments:false,legacy_block:false,new_writer:false,journal_rows:0,credits:pre.credits,work:pre.work});
 await f.client.query('BEGIN');
 try{
  await legacyProbe(f.client);
  await f.client.query('ROLLBACK');
 }catch(e){await f.client.query('ROLLBACK');throw e;}
 await f.client.query('BEGIN');
 try{
  await f.client.query(central);
  await journal(versionOne,'burimunsi_payments',central);
  await f.client.query('UPDATE collect_ops.jobs_config SET singleton=true, enabled=true');
  await assert.rejects(f.client.query(stripFraming(record)),{code:'55000',message:'burimunsi_payment_record_requires_fence'});
 }finally{await f.client.query('ROLLBACK');}
 assert.deepEqual(await state(f.client),pre);
 const cutoverPeer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await cutoverPeer.connect();await cutoverPeer.query('SET ROLE postgres');
 try{
  if(process.env.BURI_F03_SPLIT_FIXTURE==='1'){
   await f.client.query('BEGIN');await f.client.query(central);await journal(versionOne,'burimunsi_payments',central);await f.client.query('COMMIT');
   const split={...pre,payments:true,legacy_block:true,journal_rows:1};
   assert.deepEqual(await state(cutoverPeer),split);
   await assert.rejects(legacyProbe(cutoverPeer),{code:'55000',message:'burimunsi_payments_only'});
   await f.client.query('UPDATE collect_ops.jobs_config SET singleton=true,enabled=true');
   await assert.rejects(f.client.query(record),{code:'55000',message:'burimunsi_payment_record_requires_fence'});
   await f.client.query('ROLLBACK');
   assert.deepEqual(await state(cutoverPeer),split);
   await f.client.query('UPDATE collect_ops.jobs_config SET enabled=false');
  }
  await f.client.query('BEGIN');
  if(process.env.BURI_F03_SPLIT_FIXTURE!=='1'){
   await f.client.query(central);await journal(versionOne,'burimunsi_payments',central);
  }
  await f.client.query(stripFraming(record));await journal(versionTwo,'burimunsi_record_payments',record);
  assert.equal((await cutoverPeer.query(
   "SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='private.burimunsi_auto_sms_jobs'::regclass AND attname='payment_id' AND NOT attisdropped) AS visible")).rows[0].visible,false);
  await f.client.query('COMMIT');
  assert.deepEqual(await state(cutoverPeer),{...pre,payments:true,legacy_block:true,new_writer:true,journal_rows:2});
  await assert.rejects(legacyProbe(cutoverPeer),{code:'55000',message:'burimunsi_payments_only'});
  const entries=(await f.client.query('SELECT version,cardinality(statements) n,statements[1] AS original FROM supabase_migrations.schema_migrations ORDER BY version')).rows;
  assert.deepEqual(entries,[{version:versionOne,n:1,original:central},{version:versionTwo,n:1,original:record}]);
 }finally{await f.client.query('ROLLBACK');await cutoverPeer.end();}
 t.diagnostic(process.env.BURI_F03_SPLIT_FIXTURE==='1'?'F03: committed half-cutover blocked an older ledger writer while replacement recovery remained gated.':'F03: failed cohort rolled back history/DDL; successful cohort published both together.');
 // Use the production change trigger. The external Realtime transport is inert in this database.
 await f.client.query("CREATE FUNCTION private._burimunsi_admin_live_publish(text) RETURNS void LANGUAGE sql AS 'SELECT'");
 await f.client.query(live.slice(live.indexOf('CREATE FUNCTION private._burimunsi_admin_live_change()'),
   live.indexOf('REVOKE ALL ON FUNCTION private._burimunsi_admin_live_publish')));
 const flow=receiptFixture(f,undefined,{standalone:true,runtime});
 const outgoingClause='Your payment of RWF 250 to Example Shop has been completed';
 const outgoingBody=outgoingClause+'. FT Id: 12345007.';
 const outgoing={...providerOutput(masked.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'debit',
  event_kind:'outgoing',transaction_id_raw:'12345007',transaction_datetime_raw:null,principal_amount_raw:'250',
  payer_name_raw:'Example Shop',payer_identifier_raw:null,wallet_balance_after_raw:null,
  evidence:{incoming_success:outgoingClause,principal:'Your payment of RWF 250',transaction_id:'FT Id: 12345007',
   transaction_datetime:null,payer:'to Example Shop',fee:null,wallet_balance_after:null}};
 const amountFirstClause=outgoingClause.replace('RWF 250','250 RWF');
 const amountFirstBody=outgoingBody.replace(outgoingClause,amountFirstClause);
 const amountFirst={...outgoing,fee_amount_raw:'7',evidence:{...outgoing.evidence,
  incoming_success:amountFirstClause,principal:'Your payment of 250 RWF',fee:'Fee 7 RWF'}};
 const samples=[
  [masked.rawBody,{...providerOutput(masked.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'},{state:'completed',relation:'accepted'}],
  [outgoingBody+' Fee 7 RWF.',{...outgoing,fee_amount_raw:'7',evidence:{...outgoing.evidence,fee:'Fee 7 RWF'}},{state:'completed',relation:'accepted'}],
  [amountFirstBody+' Fee 7 RWF. Thank you.',amountFirst,{state:'completed',relation:'duplicate'}],
 ];
 const saved=[],captured=[archivedInput];
 for(const [index,[body,output,result]] of samples.entries()){
  const input={...masked,requestId:uuid(800+index),sourceKey:sha('receipt:'+index),rawBody:body};
  captured.push(input);
  const source=await flow.route('',input);saved.push(source.sourceId);
  assert.deepEqual(await flow.route('',input),source);
  const [row]=(await f.client.query(`SELECT r.object_sha256,encode(sha256(r.ciphertext),'hex') AS encrypted_sha256,
     o.sha256 AS storage_sha256,convert_from(r.ciphertext,'UTF8') AS envelope
    FROM burimunsi.raw_sms r JOIN private.storage_objects o ON o.object_key='sms/'||r.id WHERE r.id=$1`,[source.sourceId])).rows;
  assert.ok(row);assert.equal(row.encrypted_sha256,row.storage_sha256);
  assert.equal(row.envelope.includes(body),false);
  const plaintext=await decrypt({DATA_KEY_ID:'fixture-key',DATA_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64')},
   row.envelope,`sms:${source.sourceId}:${row.object_sha256}`);
  assert.equal(JSON.parse(Buffer.from(plaintext)).raw_body,body);
  flow.provider(output);
  assert.deepEqual(await flow.parser.process(source.sourceId),result);
  assert.deepEqual(await flow.parser.process(source.sourceId),result);
 }
 const custodyCounts=async()=>(await f.client.query(`SELECT
   (SELECT count(*)::int FROM private.burimunsi_unresolved_observations) AS observations,
   (SELECT count(*)::int FROM burimunsi.raw_sms) AS sms,
   (SELECT count(*)::int FROM private.storage_objects) AS storage,
   (SELECT count(*)::int FROM private.burimunsi_auto_sms_jobs) AS jobs`)).rows[0];
 const admittedBeforeRejections=await custodyCounts();
 for(const [rawBody,code] of [
   ['Our services are available today.','unsupported_receipt'],
   ['Entry ZETA Q7 has settled.','unsupported_receipt'],
   ['Your OTP is 123456.','security_message_not_retained'],
   [outgoingBody+' Verification code 123456.','security_message_not_retained'],
   ['Your payment of RWF 250 to Example Shop is pending. FT Id: 12345099.','unsupported_receipt']]){
  const response=await flow.route('',{...masked,requestId:randomUUID(),sourceKey:sha(randomUUID()),rawBody},422);
  assert.deepEqual(response,{contractVersion:'burimunsi.native.v1',ok:false,error:{code}});
  assert.deepEqual(await custodyCounts(),admittedBeforeRejections);
 }
 assert.deepEqual(flow.counts(),{providerCalls:3,externalFetches:0});
 const [fee]=(await f.client.query(`SELECT a.output_json::jsonb->>'fee_amount_raw' AS fee,
   p.amount_rwf::text AS recorded_principal
   FROM private.burimunsi_auto_sms_jobs j JOIN burimunsi.payments p
   ON p.sms_source_id=j.source_id AND p.collection_id=j.collection_id
   JOIN app.momo_parse_attempts a ON a.id=j.attempt_id::text AND a.raw_sms_id=j.source_id
   WHERE j.source_id=$1 AND j.collection_id=$2`,[saved[1],group])).rows;
 assert.deepEqual(fee,{fee:'7',recorded_principal:'250'});
 t.diagnostic('W02: RWF 7 fee retained separately as evidence; recorded outgoing principal remains exactly RWF 250.');
 const {rows:payments}=await f.client.query(`SELECT id,direction,amount_rwf::int,provider_reference,allocation_state
  FROM burimunsi.payments ORDER BY direction,provider_reference`);
 assert.deepEqual(payments,[
  {id:archivedPayment,direction:'incoming',amount_rwf:1000,provider_reference:'987654320',allocation_state:'unallocated'},
  {id:saved[0],direction:'incoming',amount_rwf:1000,provider_reference:'987654321',allocation_state:'unallocated'},
  {id:saved[1],direction:'outgoing',amount_rwf:250,provider_reference:'12345007',allocation_state:'unallocated'},
 ]);
 const {rows:jobs}=await f.client.query(`SELECT state,payment_id,transaction_id FROM private.burimunsi_auto_sms_jobs
  WHERE source_id=ANY($1::text[]) ORDER BY array_position($1::text[],source_id)`,[saved]);
 assert.deepEqual(jobs,[
  {state:'completed',payment_id:saved[0],transaction_id:null},{state:'completed',payment_id:saved[1],transaction_id:null},
  {state:'completed',payment_id:saved[1],transaction_id:null},
 ]);
 assert.deepEqual((await f.client.query(`SELECT (SELECT count(*) FROM app.ledger_entries)::int ledger,
  (SELECT count(*) FROM app.payments)::int legacy,(SELECT count(*) FROM app.momo_transactions)::int canon,
  (SELECT count(*) FROM private.burimunsi_payment_sms_obligations)::int notices`)).rows,
  [{ledger:0,legacy:0,canon:1,notices:0}]);
 const ids=[archived.sourceId,...saved],statuses=['parsed','parsed','parsed','duplicate'];
 const statusesResponse=await flow.route('/processing-status',{sourceIds:ids});
 assert.deepEqual(statusesResponse.statuses,ids.map((sourceId,i)=>({sourceId,status:statuses[i],canRetry:false})));
 await f.client.query("INSERT INTO private.burimunsi_operator_approvals VALUES($1,'principal','admin',true,ARRAY['records.read','sms.read'],NULL,'admin')",[group]);
 const admin=async (collection=group)=>f.rpc('burimunsi_admin_payment_observation_outcomes',[collection,ids],['text','text[]'],'http_admin');
 assert.deepEqual(await admin(),ids.map((sourceId,i)=>({sourceId,processing:statuses[i],
  paymentReference:null,payerStatus:null,payerReason:null})));
 await assert.rejects(admin('another-group'),/scope denied/);
 const proof=captured.map(input=>({sourceKey:input.sourceKey,bodySha256:sha(input.rawBody),rawSender:input.rawSender,
  serviceCentreAt:input.serviceCentreAt,inboxReceivedAt:input.inboxReceivedAt,subscriptionId:input.subscriptionId}));
 const runId=randomUUID(),check={runId,expectedConsentGeneration:1,state:'checking',candidateCount:0,missingCount:0,pendingCount:0,
  phoneLatestKey:null,parsedLatestKey:null,collectionRevision:null};
 await flow.route('/inbox-check',check);
 const reconcile={runId,items:proof,includeProcessing:true};
 const totals=async()=>(await f.client.query(`SELECT
  (SELECT count(*)::int FROM private.burimunsi_inbox_check_items) AS page_rows,
  (SELECT coalesce(sum(page_items),0)::int FROM private.burimunsi_inbox_checks) AS page_counter,
  (SELECT count(*)::int FROM burimunsi.payments) AS payments,
  (SELECT count(*)::int FROM app.ledger_entries) AS credits`)).rows[0];
 const original=await totals();
 assert.equal(original.page_rows,0);
 assert.equal(original.page_counter,0);
 const blocker=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await blocker.connect();
 flow.routeTest.lock=true;
 try{
  await blocker.query('BEGIN');
  await lockCollectMutation({unsafe:sql=>blocker.query(sql)});
  const rejected=await flow.route('/reconcile-batch',reconcile,503);
  assert.equal(flow.routeTest.sqlState,'55P03');
  assert.equal(rejected.ok,false);
  assert.equal(rejected.data,undefined);
  assert.deepEqual(await totals(),original);
 }finally{await blocker.query('ROLLBACK');await blocker.end();}
 flow.routeTest.revoked=true;
 await flow.route('/reconcile-batch',reconcile,403);
 flow.routeTest.revoked=false;
 await flow.route('/reconcile-batch',{...reconcile,runId:randomUUID()},409);
 const changed={...reconcile,items:[{...proof[0],bodySha256:'0'.repeat(64)},...proof.slice(1)]};
 await flow.route('/reconcile-batch',changed,409);
 assert.deepEqual(await totals(),original);
 const verified=await flow.route('/reconcile-batch',reconcile);
 assert.deepEqual(await totals(),{...original,page_rows:proof.length,page_counter:proof.length});
 assert.deepEqual(await flow.route('/reconcile-batch',reconcile),verified);
 assert.deepEqual(await totals(),{...original,page_rows:proof.length,page_counter:proof.length});
 flow.routeTest.lock=false;
 t.diagnostic('F02: exact run/page retried after real 55P03; no page/credit on timeout or denied proof; exactly one page after replay.');
 assert.deepEqual(verified.items,proof.map(({sourceKey},i)=>({sourceKey,state:'matched',sourceId:ids[i],processingStatus:statuses[i]})));
 const census=await flow.route('/reconcile-verified-status');
 assert.equal(census.recordedCount,ids.length);
 const latest=proof.at(-1).sourceKey;
 await flow.route('/inbox-check',{...check,state:'verified',candidateCount:ids.length,phoneLatestKey:latest,
  parsedLatestKey:latest,collectionRevision:census.revision});
 assert.equal((await f.rpc('burimunsi_observation_admin_inbox_check',[group],['text'],'http_admin')).state,'verified');
 for(const invalidate of [
  "UPDATE burimunsi.raw_sms SET ciphertext=convert_to('invalid envelope','UTF8') WHERE id=$1",
  "UPDATE app.momo_parse_attempts SET source_body_sha256=repeat('0',64) WHERE raw_sms_id=$1",
 ]){
  await f.client.query('BEGIN');
  try{
   await f.client.query(invalidate,[saved[0]]);
   await f.client.query("SET LOCAL ROLE collect_runtime; SET LOCAL collect.edge_verified='true'; SET LOCAL test.work_kind='http_admin'");
   const [{result}]=(await f.client.query('SELECT private.burimunsi_admin_payment_observation_outcomes($1,$2::text[]) AS result',
    [group,[saved[0]]])).rows;
   assert.equal(result[0].processing,'blocked');
   const [{health}]=(await f.client.query('SELECT private.burimunsi_observation_admin_inbox_check($1) AS health',[group])).rows;
   assert.equal(health.state,'incomplete');
  }finally{await f.client.query('ROLLBACK');}
 }
 // An unrelated member receives the allocation. Only the full payer number in the original SMS may receive the confirmation.
 const differentMember=uuid(940);
 await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','direct','+250780000099')",[differentMember]);
 await f.client.query('INSERT INTO app.memberships VALUES($1,$2,1)',[group,differentMember]);
 const incoming=fullWire();const source=await flow.route('',incoming);
 flow.provider({...providerOutput(incoming.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
 assert.deepEqual(await flow.parser.process(source.sourceId),{state:'completed',relation:'accepted'});
 const count=async()=>Number((await f.client.query('SELECT count(*) FROM private.burimunsi_allocation_receipts')).rows[0].count);
 const allocate=(sql,paymentId)=>assignPayment(sql,{groupId:group,paymentId,memberId:differentMember,expectedVersion:1});
 const owner=runtime.run('http_collect');
 await owner(sql=>allocate(sql,archivedPayment)); // already assigned before the allocation notification feature
 await f.client.query(allocation);
 const peopleSql=await load('20261119114500_burimunsi_members_keyset.sql');
 await f.client.query(peopleSql.slice(peopleSql.indexOf('CREATE FUNCTION private.burimunsi_member_phone'),peopleSql.indexOf('-- Membership and ledger')));
 const evidenceMigration=await load('20261127222536_burimunsi_payment_evidence_and_listing.sql');
 await f.client.query('BEGIN');
 try{
  await f.client.query('UPDATE app.momo_transactions SET has_conflict=1 WHERE id=$1',[archivedPayment]);
  await f.client.query(stripFraming(evidenceMigration));
  assert.deepEqual((await f.client.query('SELECT payment_id FROM burimunsi.payment_evidence_holds')).rows,[{payment_id:archivedPayment}]);
 }finally{await f.client.query('ROLLBACK');}
 await t.test('managed ledger, custody, grants and independent readback qualify the fenced forward migration',
  async()=>exerciseEvidenceRelease(f));
 assert.equal(await count(),0);
 const paymentSnapshot=async()=>(await f.client.query(`SELECT id,direction,provider_reference,amount_rwf::text AS amount,
  sms_source_id,member_id,allocation_state,version::text FROM burimunsi.payments WHERE collection_id=$1 ORDER BY id`,[group])).rows;
 const beforeAllocation=await paymentSnapshot();
 const separate=beforeAllocation.filter(row=>row.amount==='1000'&&row.direction==='incoming');
 assert.equal(separate.length,3);
 assert.equal(new Set(separate.map(row=>row.provider_reference)).size,3);
 assert.equal(new Set(separate.map(row=>row.sms_source_id)).size,3);
 assert.ok(separate.some(row=>row.id===source.sourceId&&row.member_id===null&&row.version==='1'));
 await assert.rejects(owner(async sql=>{await allocate(sql,source.sourceId);throw Error('rolled back allocation');}),/rolled back allocation/);
 assert.equal(await count(),0);
 await owner(sql=>allocate(sql,saved[1])); // outgoing
 assert.equal(await count(),0);
 const worker=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true,lostReply:true,lostClaimReply:true});
 assert.deepEqual(await worker.drain(),{status:'complete',processed:0});
 await owner(sql=>allocate(sql,saved[0])); // masked
 assert.deepEqual(await worker.drain(),{status:'complete',processed:0});
 const receiptStatus=async(id)=>(await f.client.query('SELECT status,reason FROM private.burimunsi_allocation_receipts WHERE payment_id=$1',[id])).rows[0];
 assert.deepEqual(await receiptStatus(saved[0]),{status:'suppressed',reason:'unverified_destination'});
 const peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await peer.connect();
 try {
  await peer.query('SET ROLE postgres');
  const other=nativeRuntime(peer,group).run('http_admin');
  const allocations=await Promise.allSettled([owner(sql=>allocate(sql,source.sourceId)), other(sql=>allocate(sql,source.sourceId))]);
  assert.equal(allocations.filter(a=>a.status==='fulfilled').length,1);
  assert.deepEqual(allocations.filter(a=>a.status==='rejected').map(a=>a.reason.code),['payment_changed']);
 } finally {await peer.end();}
 await assert.rejects(owner(sql=>allocate(sql,source.sourceId)),error=>error.code==='payment_changed');
 assert.equal(await count(),2);
 const fixed=await paymentSnapshot();
 const outgoingBefore=beforeAllocation.find(row=>row.id===saved[1]);
 assert.deepEqual(fixed.find(row=>row.id===saved[1]),{...outgoingBefore,member_id:differentMember,allocation_state:'allocated',version:'2'});
 const incomingBefore=beforeAllocation.find(row=>row.id===source.sourceId);
 assert.deepEqual(fixed.find(row=>row.id===source.sourceId),{...incomingBefore,member_id:differentMember,allocation_state:'allocated',version:'2'});
 assert.deepEqual(await worker.drain(),{status:'complete',processed:1,outcome:'unknown'});
 assert.deepEqual(worker.requests,['POST']);
 assert.equal(worker.submitted.to,phone);
 assert.ok(worker.submitted.text.includes('1,000 RWF'));
 assert.ok(!worker.submitted.text.includes('2,000'));
 assert.deepEqual(await receiptStatus(source.sourceId),{status:'unknown',reason:'gateway_unconfirmed'});
 assert.deepEqual(await paymentSnapshot(),fixed);
 assert.equal(await count(),2);
 await worker.carrierDelivered();
 assert.deepEqual(await worker.drain(),{status:'complete',processed:1,outcome:'accepted',gateway_state:'delivered'});
 assert.deepEqual(await worker.drain(),{status:'complete',processed:0});
 assert.deepEqual(worker.requests,['POST','GET']);
 assert.deepEqual(await receiptStatus(source.sourceId),{status:'delivered',reason:null});
 assert.deepEqual(await paymentSnapshot(),fixed);
 assert.equal(await count(),2);
 t.diagnostic('W06: three equal amounts with distinct references remain distinct. Lost delivery acknowledgement and carrier-status inquiry leave payment rows and notice count unchanged.');
 await worker.complete();
 await t.test('an owned PostgreSQL restore preserves standalone SMS custody and allocation delivery without replay', async t=>{
  // Both databases are test-owned, under the same fixture PostgreSQL process
  // with no TCP listener. This is a synthetic DB/object round trip; it does
  // not qualify hosted capture, recovery keys, or live provider replay.
  const c=f.cluster, target='burimunsi_restore_fixture', archive=join(c.root,'burimunsi-synthetic.dump');
  const identity=(client)=>client.query(`SELECT current_database() AS db,current_setting('data_directory') AS data,
    current_setting('cluster_name') AS cluster,INET_SERVER_ADDR() IS NULL AS socket_only`).then(x=>x.rows[0]);
  assert.deepEqual(await identity(f.client),{db:'postgres',data:c.data,cluster:c.clusterName,socket_only:true});
  const cli=(name,args)=>execFileSync(join(c.bin,name),['-h',c.socket,'-p',String(c.port),'-U',c.initialUser,...args],{
   env:{...c.env,PGCONNECT_TIMEOUT:'3'},timeout:15000,maxBuffer:1048576,stdio:['ignore','pipe','pipe']});
  const snapshot=async client=>{
   const {rows:[manifest]}=await client.query(`SELECT
    (SELECT count(*)::int FROM burimunsi.raw_sms) AS raw_count,
    (SELECT count(*)::int FROM burimunsi.payments) AS payment_count,
    (SELECT count(*)::int FROM private.burimunsi_allocation_receipts) AS delivery_count,
    (SELECT count(*)::int FROM app.ledger_entries) AS ledger_count,
    (SELECT count(*)::int FROM collect_sms.messages) AS gateway_count,
    (SELECT count(*)::int FROM private.storage_objects) AS storage_count,
    (SELECT count(*)::int FROM private.burimunsi_auto_sms_jobs) AS parse_count`);
   const {rows:[entry]}=await client.query(`SELECT r.object_sha256 AS object_plaintext_sha256,
     encode(sha256(r.ciphertext),'hex') AS ciphertext_sha256,o.sha256 AS storage_sha256,
     o.object_key,i.state AS object_put_state,j.source_fingerprint,p.allocation_state,p.version,a.status,a.attempt_id,a.body_sha256 AS notice_sha256,
     a.destination_sha256 AS destination_sha256,a.provider_state,a.evidence_sha256
    FROM burimunsi.payments p
    JOIN burimunsi.raw_sms r ON r.id=p.sms_source_id AND r.collection_id=p.collection_id
    JOIN private.burimunsi_unresolved_observations u ON u.source_id=r.id AND u.collection_id=r.collection_id
    JOIN private.storage_objects o ON o.object_key=u.object_key AND u.object_sha256=r.object_sha256
    JOIN private.storage_put_intents i ON i.object_key=o.object_key AND i.sha256=o.sha256
    JOIN private.storage_payload_reservations j ON j.object_key=o.object_key AND j.plaintext_sha256=r.object_sha256
    JOIN private.burimunsi_allocation_receipts a ON a.payment_id=p.id AND a.collection_id=p.collection_id
    WHERE p.collection_id=$1 AND p.id=$2`,[group,source.sourceId]);
   // Totals must come from the persisted integer records, not from receipt text
   // or JS rounding. Compare exact row identity in addition to aggregate totals.
   const {rows:totals}=await client.query(`SELECT direction,allocation_state,count(*)::text AS count,
      sum(amount_rwf)::text AS amount FROM burimunsi.payments WHERE collection_id=$1
      GROUP BY direction,allocation_state ORDER BY 1,2`,[group]);
   const {rows:payments}=await client.query(`SELECT id,provider_reference,direction,amount_rwf::text AS amount,
     member_id,allocation_state,version::text,sms_source_id FROM burimunsi.payments WHERE collection_id=$1 ORDER BY id`,[group]);
   const {rows:[ledger]}=await client.query(`SELECT count(*)::text AS entries,coalesce(sum(amount_minor),0)::text AS amount
      FROM app.ledger_entries WHERE collection_id=$1`,[group]);
   return {manifest,entry,totals,payments,ledger};
  };
  const before=await snapshot(f.client);
  assert.ok(before.payments.some(row=>row.direction==='outgoing'));
  assert.ok(before.payments.some(row=>row.direction==='incoming'));
  assert.deepEqual(before.ledger,{entries:'0',amount:'0'});
  assert.equal(before.manifest.delivery_count,2);
  assert.equal(before.manifest.ledger_count,0);
  assert.ok(before.manifest.raw_count>0&&before.manifest.parse_count>0);
  assert.equal(before.entry.status,'delivered');
  assert.equal(before.entry.allocation_state,'allocated');
  assert.match(before.entry.notice_sha256,/^[a-f0-9]{64}$/);
  assert.match(before.entry.destination_sha256,/^[a-f0-9]{64}$/);
  const key=before.entry.object_key;
  const {sealed,sourceHash}=runtime.objects.get(key);
  assert.equal(before.entry.object_put_state,'committed');
  assert.equal(before.entry.source_fingerprint,sourceHash);
  // The fixture object store is separately held from the DB dump.
  const objectBackup=new Map([[key,Buffer.from(sealed)]]);
  const checkObject=(manifest,objects)=>{
   const bytes=objects.get(manifest.entry.object_key);
   return !!bytes&&sha(bytes)===manifest.entry.storage_sha256&&manifest.entry.storage_sha256===manifest.entry.ciphertext_sha256;
  };
  assert.equal(checkObject(before,objectBackup),true);
  cli('pg_dump',['-Fc','-f',archive,'-d','postgres']);
  const archiveSha=sha(await readFile(archive));
  await f.client.query('CREATE DATABASE '+target+' TEMPLATE template0');
  const restored=new pg.Client({host:c.socket,port:c.port,database:target,user:c.initialUser});
  try {
   cli('pg_restore',['--exit-on-error','--single-transaction','-d',target,archive]);
   await restored.connect();
   await restored.query("SET ROLE postgres; SET default_transaction_read_only = 'on'");
   assert.deepEqual(await identity(restored),{db:target,data:c.data,cluster:c.clusterName,socket_only:true});
   const after=await snapshot(restored);
   assert.deepEqual(after,before);
   for(const total of after.totals){
    const matching=after.payments.filter(row=>row.direction===total.direction&&row.allocation_state===total.allocation_state);
    assert.equal(total.count,String(matching.length));
    assert.equal(total.amount,matching.reduce((sum,row)=>sum+BigInt(row.amount),0n).toString());
   }
   await assert.rejects(restored.query('UPDATE burimunsi.payments SET amount_rwf=amount_rwf WHERE collection_id=$1',[group]),
    error=>error?.code==='25006');
   t.diagnostic('Restored standalone payment totals: '+JSON.stringify(after.totals)+'; legacy ledger entries and net amount remain zero');
   assert.equal(sha(await readFile(archive)),archiveSha);
   assert.equal(checkObject(after,objectBackup),true);
   const restoredBody=await decrypt(runtime.env,objectBackup.get(key).toString('utf8'),
    `sms:${source.sourceId}:${after.entry.object_plaintext_sha256}`);
   assert.equal(sha(Buffer.from(restoredBody)),after.entry.object_plaintext_sha256);
   assert.equal(JSON.parse(Buffer.from(restoredBody)).raw_body,incoming.rawBody);
   assert.equal(checkObject(after,new Map()),false);
   const altered=Buffer.from(objectBackup.get(key));altered[0]^=1;
   assert.equal(checkObject(after,new Map([[key,altered]])),false);
   assert.deepEqual(worker.requests,['POST','GET']);
   t.diagnostic('Restored counts: '+JSON.stringify(after.manifest)+'; synthetic archive SHA-256 '+archiveSha);
  } finally {
   await restored.end();
   await f.client.query('DROP DATABASE '+target);
  }
 });
 const adminStatus=withPayer=>f.rpc('burimunsi_admin_payment_observation_outcomes',[group,[source.sourceId],withPayer],['text','text[]','boolean'],'http_admin');
 assert.equal((await adminStatus(false))[0].payerStatus,null);
 await f.client.query("DELETE FROM app.admin_grants WHERE permission='payments.read'");
 await assert.rejects(adminStatus(true),/permission denied/);
 await f.client.query("INSERT INTO app.admin_grants VALUES('principal','payments.read')");
 assert.equal((await adminStatus(true))[0].payerStatus,'delivered');
 await t.test('one indexed payment/source metadata lookup keeps custody and RLS without writes',async()=>{
  const lookup=await load('20261124151857_burimunsi_payment_sms_evidence.sql');
  // The production browser identity resolver is qualified separately. The
  // owned native-chain fixture provides only this live-grant seam for SQL.
  await f.client.query(`CREATE FUNCTION private.burimunsi_browser_pin_assert_actor(text,text,text,bigint,bigint)
    RETURNS text LANGUAGE plpgsql AS $$BEGIN
     IF $1<>'payments.read' OR $2 IS DISTINCT FROM current_setting('burimunsi.collection_id',true)
      OR $3<>'admin' OR $4<>1 OR $5 IS NOT NULL THEN RAISE insufficient_privilege;END IF;
     RETURN private.assert_actor($1,NULL,NULL,$4,$5);
    END$$`);
  const version='20261124151857';
  const expected={installed:true,recorded:true,digest:sha(lookup)};
  const absent={installed:false,recorded:false,digest:null};
  const lookupState=async client=>(await client.query(`SELECT
   to_regprocedure('private.burimunsi_payment_sms_evidence_rows(text,text,text)') IS NOT NULL AS installed,
   EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version=$1) AS recorded,
   (SELECT encode(sha256(convert_to(statements[1],'UTF8')),'hex')
    FROM supabase_migrations.schema_migrations WHERE version=$1) AS digest`,[version])).rows[0];
  const priorClient=await adminStatus(true);
  assert.deepEqual(await lookupState(f.client),absent);
  // Broken preflight must not install or journal the routine.
  await f.client.query('BEGIN');
  try {
   await f.client.query("UPDATE private.collect_fence_control SET mode='open' WHERE singleton");
   await assert.rejects(f.client.query(stripFraming(lookup)),{code:'55000'});
  } finally {await f.client.query('ROLLBACK');}
  assert.deepEqual(await lookupState(f.client),absent);
  const peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await peer.connect();
  try {
   await peer.query('SET ROLE postgres');
   // Failure after DDL but before the exact journal commit leaves neither.
   await f.client.query('BEGIN');
   try {
    await f.client.query(stripFraming(lookup));
    await journal(version,'burimunsi_payment_sms_evidence',lookup);
    assert.deepEqual(await lookupState(peer),absent);
   } finally {await f.client.query('ROLLBACK');}
   assert.deepEqual(await lookupState(peer),absent);
   await f.client.query('BEGIN');
   try{
    await f.client.query(stripFraming(lookup));
    await journal(version,'burimunsi_payment_sms_evidence',lookup);
    assert.deepEqual(await lookupState(f.client),expected);
    assert.deepEqual(await lookupState(peer),absent);
    await f.client.query('COMMIT');
   } catch(error){await f.client.query('ROLLBACK');throw error;}
   assert.deepEqual(await lookupState(peer),expected);
   const {rows:[attributes]}=await peer.query(`SELECT p.prosecdef AS definer, p.proconfig AS settings,
     owner.rolname AS owner, has_function_privilege('collect_runtime',p.oid,'EXECUTE') AS runtime
     FROM pg_proc p JOIN pg_roles owner ON owner.oid=p.proowner
     WHERE p.oid='private.burimunsi_payment_sms_evidence_rows(text,text,text)'::regprocedure`);
   assert.deepEqual(attributes,{definer:true,settings:['search_path=pg_catalog, pg_temp'],owner:'postgres',runtime:true});
   assert.deepEqual(await adminStatus(true),priorClient);
  } finally {await peer.end();}
  const old=await load('20261111121100_burimunsi_admin_observations.sql');
  const oldStart=old.indexOf('CREATE FUNCTION private.burimunsi_observation_admin_rows(p_collection text)');
  const oldEnd=old.indexOf('CREATE FUNCTION private.burimunsi_observation_admin_page(',oldStart);
  assert.ok(oldStart>=0&&oldEnd>oldStart);
  await f.client.query(old.slice(oldStart,oldEnd));
  await f.client.query('GRANT EXECUTE ON FUNCTION private.burimunsi_observation_admin_rows(text) TO collect_runtime');

  const inspect=sql=>f.client.query(sql).then(r=>r.rows[0]);
  const counters=()=>inspect(`SELECT
   (SELECT count(*)::int FROM burimunsi.payments) AS payments,
   (SELECT count(*)::int FROM app.ledger_entries) AS credits,
   (SELECT count(*)::int FROM private.burimunsi_observation_requests) AS sources,
   (SELECT count(*)::int FROM private.burimunsi_allocation_receipts) AS delivery`);
  const original=await counters(), run=runtime.run('http_admin');
  let statement,bindings,reads=0;
  const fetch=(id=source.sourceId,scope=group)=>run(tx=>readPaymentSmsEvidence({unsafe:(sql,args)=>{
   reads++;statement=sql;bindings=args;return tx.unsafe(sql,args);
  }},scope,id));
  // The media double keeps reservation bytes after committing metadata;
  // model the maintained Storage worker's separate reservation purge.
  const oldProof=async()=>(await run(tx=>tx.unsafe(`SELECT retention_state,body_sha256
   FROM private.burimunsi_observation_admin_rows($1) WHERE source_id=$2`,[group,source.sourceId])))[0];
  assert.deepEqual(await oldProof(),{retention_state:'unresolved',body_sha256:null});
  const uncleared=await fetch();assert.equal(uncleared.retentionState,'unresolved');assert.equal(uncleared.bodySha256,null);
  reads=0;
  const evidenceKey='sms/'+source.sourceId;
  const {sealed_body:fixtureSealed}=(await f.client.query(
   'SELECT sealed_body FROM private.storage_payload_reservations WHERE object_key=$1',[evidenceKey])).rows[0];
  await f.client.query("UPDATE private.storage_payload_reservations SET sealed_body=NULL,cleared_at='fixture verified' WHERE object_key=$1",[evidenceKey]);
  const detail=await fetch();
  assert.equal(reads,1);
  assert.equal(detail.sourceId,source.sourceId);assert.equal(detail.retentionState,'retained');
  assert.equal(detail.payerStatus,'delivered');assert.match(detail.bodySha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(await oldProof(),{retention_state:detail.retentionState,body_sha256:detail.bodySha256});
  assert.doesNotMatch(JSON.stringify(detail),/rawBody|ciphertext|objectKey|sourceFingerprint/);
  // Verify the ordinary planner at a scope where the key is selective.
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
   SELECT 'f06-index-plan-'||n,$1,'wallet','mtn_momo','incoming',1 FROM generate_series(1,1024) n`,[group]);
  await f.client.query('ANALYZE burimunsi.payments');
  const explain=await run(tx=>tx.unsafe('EXPLAIN (FORMAT JSON) '+statement,bindings));
  assert.match(JSON.stringify(explain),/payments_pkey/);
  await f.client.query("DELETE FROM burimunsi.payments WHERE collection_id=$1 AND id LIKE 'f06-index-plan-%'",[group]);
  assert.equal(await fetch('absent-payment'),null);
  assert.equal(await fetch(source.sourceId,'another-group'),null);
  // The owned fixture's SMS scope seam models current operator approval.
  const revoked=await f.client.query("UPDATE private.burimunsi_operator_approvals SET active=false WHERE collection_id=$1 AND active",[group]);
  assert.equal(revoked.rowCount,1);
  await assert.rejects(fetch(),{code:'42501'});
  await f.client.query("UPDATE private.burimunsi_operator_approvals SET active=true WHERE collection_id=$1",[group]);
  assert.deepEqual(await fetch(),detail);
  assert.deepEqual(await run(tx=>tx.unsafe('SELECT * FROM private.burimunsi_payment_sms_evidence_rows($1,$2,$3)',
   [group,source.sourceId,saved[1]])),[]);
  await f.client.query("DELETE FROM app.admin_grants WHERE permission='payments.read'");
  await assert.rejects(fetch(),{code:'42501'});
  await f.client.query("INSERT INTO app.admin_grants VALUES('principal','payments.read')");
  for(const role of ['anon','authenticated','service_role','collect_importer']){
   assert.equal((await f.client.query("SELECT has_function_privilege($1,'private.burimunsi_payment_sms_evidence_rows(text,text,text)','EXECUTE') AS allowed",[role])).rows[0].allowed,false);
  }
  await f.client.query("INSERT INTO private.storage_delete_intents(object_key) VALUES($1)",['sms/'+source.sourceId]);
  const deleted=await fetch();
  assert.equal(deleted.retentionState,'unresolved');assert.equal(deleted.bodySha256,null);
  await f.client.query('DELETE FROM private.storage_delete_intents WHERE object_key=$1',['sms/'+source.sourceId]);
  await f.client.query('UPDATE private.storage_payload_reservations SET sealed_body=$2,cleared_at=NULL WHERE object_key=$1',[evidenceKey,fixtureSealed]);
  assert.deepEqual(await counters(),original);
 });

 await f.client.query("BEGIN; SET LOCAL ROLE collect_runtime; SET LOCAL burimunsi.collection_id='another-group'");
 assert.equal((await f.client.query('SELECT count(*)::int n FROM burimunsi.raw_sms')).rows[0].n,0);
 await f.client.query('ROLLBACK');
 await t.test('Home opt-in keeps exact outgoing and uses the scoped savings projection in the same snapshot',async()=>{
  // The effective ledger and wallet-evidence rules are covered by the SQL
  // savings contract. This fixture exercises the caller transaction and RLS.
  await f.client.query(`CREATE FUNCTION private.burimunsi_home_savings(p_collection text)
   RETURNS TABLE(lifetime_contributions_rwf numeric,latest_wallet_balance_rwf numeric,reconciliation_status text)
   LANGUAGE plpgsql STABLE AS $fixture$
   BEGIN
    IF p_collection IS DISTINCT FROM current_setting('burimunsi.collection_id',true) THEN RAISE insufficient_privilege; END IF;
    RETURN QUERY SELECT 325::numeric,75::numeric,'unavailable'::text;
   END;
   $fixture$;
   REVOKE ALL ON FUNCTION private.burimunsi_home_savings(text) FROM PUBLIC;
   GRANT EXECUTE ON FUNCTION private.burimunsi_home_savings(text) TO collect_runtime;`);
  const run=runtime.run('http_collect',{readOnly:true}),asOf=new Date().toISOString();
  const lookup=(tx,id=group)=>readPaymentsHome(tx,id,asOf,{showSms:false},{includeSavings:true});
  const warm=await run(tx=>lookup(tx)); // Own outgoing plus its duplicate source count once.
  assert.deepEqual(warm.savings,{lifetimeContributionsRwf:325,outgoingPaymentsRwf:250,
   latestWalletBalanceRwf:75,reconciliationStatus:'unavailable'});
  assert.ok(warm.recentPayments.every(row=>row.sourceId===null));
  const plain=await run(tx=>readPaymentsHome(tx,group,asOf,{showSms:false}));
  const {savings,...same}=warm;
  assert.deepEqual(same,plain);
  const before=(await f.client.query('SELECT count(*) AS n FROM app.ledger_entries')).rows[0];
  const insert=(db,id,groupId,amount)=>db.query(
   `INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
     VALUES($1,$2,'wallet','mtn_momo','outgoing',$3::bigint)`,[id,groupId,amount]);
  const peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await peer.connect();
  try{
   await peer.query('SET ROLE postgres');
   const other='home-savings-foreign';
   await peer.query("INSERT INTO private.burimunsi_scopes VALUES($1,'wallet',NULL)",[other]);
   await insert(peer,'home-savings-foreign-payment',other,'75');
   await assert.rejects(run(tx=>lookup(tx,other)),{code:'42501'});
   await run(async tx=>{
    const old=await lookup(tx);
    await insert(peer,'home-savings-overflow',group,'9007199254740991');
    assert.deepEqual(await lookup(tx),old); // Same snapshot as Home counts and recent.
   });
   const overflow=await run(tx=>lookup(tx));
   assert.equal(overflow.paymentCount,warm.paymentCount+1);
   assert.deepEqual(overflow.savings,{...savings,outgoingPaymentsRwf:null});
   await peer.query("DELETE FROM burimunsi.payments WHERE id IN ('home-savings-overflow','home-savings-foreign-payment')");
   await peer.query('DELETE FROM private.burimunsi_scopes WHERE collection_id=$1',[other]);
  } finally {await peer.end();}
  assert.deepEqual((await f.client.query('SELECT count(*) AS n FROM app.ledger_entries')).rows[0],before);
 });
 await t.test('scoped analysis SQL masks SMS and pages exact financial totals across collection sizes',async()=>{
  const foreign='analysis-other-group';
  await f.client.query("INSERT INTO private.burimunsi_scopes VALUES($1,'wallet',NULL)",[foreign]);
  const seed=async(groupId,id,amount)=>{
   await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf,counterparty_name)
     VALUES($1,$2,'wallet','mtn_momo','incoming',$3::bigint,'Analysis fixture')`,[id,groupId,amount]);
  };
  await seed(group,'analysis-large-one','9007199254740991');
  await seed(group,'analysis-large-two','9007199254740991');
  await seed(foreign,'analysis-foreign','9007199254740991');
  const rune=runtime.run('http_collect',{readOnly:true});
  const defaults={q:'',offset:0,limit:25,filters:[],sort:{key:'amount',direction:'desc'}};
  const scoped=({showSms=false,...options}={},id=group)=>rune(tx=>readPaymentAnalysis(tx,id,{...defaults,...options},{showSms}));
  const maskedRead=await scoped();
  assert.ok(maskedRead.items.every(row=>row.sourceId===null));
  assert.ok((await scoped({showSms:true})).items.some(row=>row.sourceId!==null));
  const matches=await scoped({q:'Analysis fixture'});
  assert.equal(matches.items.length,2);
  assert.equal(matches.directionTotalsRwf.incoming,'18014398509481982');
  assert.deepEqual((await scoped({q:'Analysis fixture'},foreign)).items,[]);

  // The standalone Payments schema records only incoming/outgoing; a
  // genuine reversal notice is not silently projected as a signed payment.
  const reversalClause='Transaction reversed for RWF 5';
  const reversalBody=reversalClause+'. FT Id: 1234567891.';
  const reversalSource=await flow.route('',{...masked,requestId:uuid(997),sourceKey:sha('analysis-reversal'),rawBody:reversalBody});
  flow.provider({...outgoing,event_kind:'reversal',wallet_effect:'credit',transaction_id_raw:'1234567891',
    principal_amount_raw:'5',payer_name_raw:null,evidence:{...outgoing.evidence,incoming_success:reversalClause,principal:reversalClause,
      transaction_id:'FT Id: 1234567891',payer:null}});
  const identity=(await f.client.query(`SELECT pg_backend_pid() AS pid,current_setting('fixture.native_actor',true) AS actor,
   current_setting('fixture.native_context',true) AS context,current_setting('fixture.native_profile',true) AS profile`)).rows[0];
  const pgId=identity.pid;
  const writer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await writer.connect();
  const reversalWorker=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await reversalWorker.connect();
  await reversalWorker.query('SET ROLE postgres');
  await reversalWorker.query(`SELECT set_config('fixture.native_actor',$1,false),
    set_config('fixture.native_context',$2,false),set_config('fixture.native_profile',$3,false)`,[identity.actor,identity.context,identity.profile]);
  const parallelParser=Object.assign(Object.create(Object.getPrototypeOf(flow.parser)),flow.parser,
    {authority:{write:nativeRuntime(reversalWorker,group).run('jobs')}});
  let frozen;
  try{
   await writer.query('SET ROLE postgres; BEGIN; SELECT pg_advisory_xact_lock(552711::bigint)');
   // Test-only barrier after the reader's repeatable snapshot is established.
   frozen=rune(tx=>readPaymentAnalysis({unsafe:(sql,args)=>tx.unsafe(
     sql.replace('WITH searched AS','WITH wait_barrier AS MATERIALIZED (SELECT pg_advisory_xact_lock_shared(552711::bigint)),searched AS')
       .replace('FROM totals LEFT JOIN page','FROM totals CROSS JOIN wait_barrier LEFT JOIN page'),args)},group,{...defaults,q:'Analysis fixture'},{showSms:false}));
   const deadline=performance.now()+3000;
   while(!(await writer.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked',[pgId])).rows[0].blocked){
    assert.ok(performance.now()<deadline);await new Promise(resolve=>setTimeout(resolve,10));
   }
   assert.deepEqual(await parallelParser.process(reversalSource.sourceId),{state:'non_payment'});
   assert.equal((await reversalWorker.query('SELECT count(*)::int n FROM burimunsi.payments WHERE id=$1',[reversalSource.sourceId])).rows[0].n,0);
   await writer.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf,counterparty_name)
    VALUES ('analysis-in-addition',$1,'wallet','mtn_momo','incoming',13,'Analysis fixture'),
     ('analysis-recorded-return',$1,'wallet','mtn_momo','outgoing',5,'Analysis fixture')`,[group]);
   await writer.query('COMMIT');
   const whileWriting=await frozen;
   assert.equal(whileWriting.items.length,2);
   assert.deepEqual(whileWriting.directionTotalsRwf,{incoming:'18014398509481982',outgoing:'0'});
   const next=await scoped({q:'Analysis fixture'});
   assert.equal(next.items.length,4);
   const independently=(await f.client.query(`SELECT
    coalesce(sum(amount_rwf) FILTER (WHERE direction='incoming'),0)::text AS incoming,
    coalesce(sum(amount_rwf) FILTER (WHERE direction='outgoing'),0)::text AS outgoing
    FROM burimunsi.payments WHERE collection_id=$1 AND counterparty_name='Analysis fixture'`,[group])).rows[0];
   assert.deepEqual(next.directionTotalsRwf,independently);
   assert.deepEqual(independently,{incoming:'18014398509481995',outgoing:'5'});
  }finally{await reversalWorker.end();await writer.query('ROLLBACK');await writer.end();if(frozen)await frozen;}
  const before=(await f.client.query('SELECT count(*)::int AS n FROM burimunsi.payments WHERE collection_id=$1',[group])).rows[0].n;
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
    SELECT 'analysis-benchmark-'||n,$1,'wallet','mtn_momo','incoming',1 FROM generate_series(1,$2::int) n`,
    [group,5000-before]);
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
    SELECT 'analysis-outside-benchmark-'||n,$1,'wallet','mtn_momo','incoming',1 FROM generate_series(1,15000) n`,[foreign]);
  await f.client.query('ANALYZE burimunsi.payments');
  let statement,bindings;
  const start=performance.now();
  const cap=await rune(tx=>readPaymentAnalysis({unsafe:(sql,args)=>{
    statement=sql;bindings=args;return tx.unsafe(sql,args);
  }},group,defaults,{showSms:false}));
  const plan=await rune(tx=>tx.unsafe('EXPLAIN (FORMAT JSON) '+statement,bindings));
  const indexes=[...JSON.stringify(plan).matchAll(/"Index Name":"(burimunsi_payments_(?:recent|member))"/g)].map(x=>x[1]);
  assert.ok(indexes.length,'analysis scan did not use an indexed collection prefix in the reviewed fixture');
  assert.equal(cap.matchingCount,5000);assert.equal(cap.items.length,25);
  const independent=(await f.client.query(`SELECT coalesce(sum(amount_rwf) FILTER(WHERE direction='incoming'),0)::text AS incoming,
    coalesce(sum(amount_rwf) FILTER(WHERE direction='outgoing'),0)::text AS outgoing FROM burimunsi.payments WHERE collection_id=$1`,[group])).rows[0];
  assert.deepEqual(cap.directionTotalsRwf,independent);
  assert.ok(BigInt(independent.incoming)>BigInt(Number.MAX_SAFE_INTEGER));
  await seed(group,'analysis-over-limit','1');
  assert.equal((await scoped({q:'No existing match'})).matchingCount,0);
  const exact=await scoped({q:'987654322'});
  assert.equal(exact.matchingCount,1);assert.equal(exact.items[0].ftId,'987654322');
  await assert.rejects(scoped({offset:4975,revision:cap.revision}),{status:409,code:'payment_analysis_changed'});
  const updatedFirst=await scoped();
  const last=await scoped({offset:5000,revision:updatedFirst.revision});
  assert.equal(last.revision,updatedFirst.revision);
  assert.equal(last.matchingCount,5001);assert.equal(last.items.length,1);
  assert.deepEqual(last.directionTotalsRwf,{incoming:(BigInt(independent.incoming)+1n).toString(),outgoing:independent.outgoing});
  t.diagnostic('Exact page and totals at 5,000 and 5,001 group rows, with 15,001 other-group rows. Indexed read '+Math.round(performance.now()-start)+'ms including repeated reads.');

  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf,
    source_time,occurred_at,created_at,counterparty_name) VALUES
    ('date-may-first',$1,'wallet','mtn','incoming',3,'04/05/2026 00:00','2026-05-03 22:00Z','2026-05-06 14:00Z','Dáte fixture'),
    ('date-may-last',$1,'wallet','mtn','outgoing',5,'04/05/2026 23:59','2026-05-04 21:59:59.999Z','2026-05-07 14:00Z','Dáte fixture'),
    ('date-tomorrow',$1,'wallet','mtn','incoming',7,'05/05/2026 00:00','2026-05-04 22:00Z','2026-05-07 14:00Z','Dáte fixture'),
    ('date-unknown',$1,'wallet','mtn','incoming',11,'',NULL,'2026-05-04 08:20Z','Dáte fixture')`,[group]);
  const filter={key:'time',presence:'any',min:'2026-05-04',max:'2026-05-04',text:'',choices:[]};
  const name={key:'memberName',presence:'any',text:'date fixt',min:'',max:'',choices:[]};
  const may=await scoped({filters:[name,filter],sort:{key:'time',direction:'asc'}});
  assert.deepEqual(may.items.map(row=>row.id),['date-may-first','date-may-last']);
  assert.equal(may.items[0].occurredAt,'2026-05-03T22:00:00.000Z');
  assert.equal(may.items[0].atRaw,'04/05/2026 00:00');
  assert.deepEqual(may.directionTotalsRwf,{incoming:'3',outgoing:'5'});
  const undated=await scoped({filters:[name,{...filter,min:'',max:'',presence:'blank'}]});
  assert.deepEqual(undated.items.map(row=>[row.id,row.atRaw,row.occurredAt]),[['date-unknown',null,null]]);
  assert.deepEqual(undated.directionTotalsRwf,{incoming:'11',outgoing:'0'});
 });


 await t.test('a verified original inbox page adopts an exact earlier payment and parses a new held receipt once', async () => {
  await f.client.query(await load('20261124114504_burimunsi_verified_inbox_recovery.sql'));
  const duplicate = {...archivedInput,requestId:randomUUID(),sourceKey:sha('held archive row')};
  const fresh = {...masked,requestId:randomUUID(),sourceKey:sha('held fresh row'),
    rawBody:masked.rawBody.replace('987654321','987654345')};
  const ambiguous = {...masked,requestId:randomUUID(),sourceKey:sha('held different original time'),
    inboxReceivedAt:'2026-11-22T18:07:22Z'};
  const deliveredCopy={...incoming,sourceMode:'catch_up',complete:false,requestId:randomUUID(),sourceKey:sha('verified copy of delivered receipt')};
  const items=[duplicate,fresh,ambiguous,deliveredCopy],sources=[];
  for(const input of items) {
   const saved=await flow.route('/recover-held',{...input,expectedConsentGeneration:1});
   assert.equal(saved.autoProcessing,'held');
   sources.push(saved.sourceId);
  }
  const summary=async()=> (await f.client.query(`SELECT
    (SELECT count(*)::int FROM burimunsi.payments) AS payments,
    (SELECT count(*)::int FROM private.burimunsi_verified_inbox_recoveries) AS recovered,
    (SELECT count(*)::int FROM private.burimunsi_allocation_receipts) AS notices,
    (SELECT count(*)::int FROM app.ledger_entries) AS credits`)).rows[0];
  const before=await summary();
  const pageRun={...check,runId:randomUUID()};
  await flow.route('/inbox-check',pageRun);
  const page={runId:pageRun.runId,includeProcessing:true,items:items.map(input=>({
    sourceKey:input.sourceKey,bodySha256:sha(input.rawBody),rawSender:input.rawSender,
    inboxReceivedAt:input.inboxReceivedAt,serviceCentreAt:input.serviceCentreAt,subscriptionId:input.subscriptionId
  }))};
  const reconciled=await flow.route('/reconcile-batch',page);
  assert.deepEqual(reconciled.items.map(row=>row.processingStatus),['duplicate','pending','needs_review','duplicate']);
  assert.deepEqual((await flow.route('/reconcile-batch',page)).items,reconciled.items);
  assert.deepEqual(await summary(),{...before,recovered:3});
  const [withPayer]=await f.rpc('burimunsi_admin_payment_observation_outcomes',[group,[sources[3]],true],['text','text[]','boolean'],'http_admin');
  assert.equal(withPayer.processing,'duplicate');
  assert.equal(withPayer.payerStatus,'delivered');
  const recovered=new Map((await f.client.query('SELECT source_id,prior_source_id FROM private.burimunsi_verified_inbox_recoveries')).rows
    .map(row=>[row.source_id,row.prior_source_id]));
  assert.deepEqual(recovered,new Map([[sources[1],null],[sources[0],archived.sourceId],[sources[3],source.sourceId]]));
  await f.client.query("SELECT set_config('collect.fence_admission_id',$1,false),set_config('collect.fence_source_sha256',repeat('a',64),false),set_config('collect.fence_epoch','1',false)",[uuid(888)]);
  await f.client.query('UPDATE private.burimunsi_observation_consents SET enabled=false');
  await assert.rejects(flow.parser.process(sources[1]));
  await f.client.query('UPDATE private.burimunsi_observation_consents SET enabled=true');
  const priorCalls=flow.counts().providerCalls;
  await assert.rejects(flow.parser.process(sources[0]));
  await assert.rejects(flow.parser.process(sources[2]));
  assert.equal(flow.counts().providerCalls,priorCalls);
  flow.provider({...providerOutput(fresh.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
  const result={state:'completed',relation:'accepted'};
  assert.deepEqual(await flow.parser.process(sources[1]),result);
  assert.deepEqual(await flow.parser.process(sources[1]),result);
  assert.equal(flow.counts().providerCalls,priorCalls+1);
  assert.deepEqual(await summary(),{...before,payments:before.payments+1,recovered:3});
  assert.deepEqual((await flow.route('/reconcile-batch',page)).items.map(row=>row.processingStatus),['duplicate','parsed','needs_review','duplicate']);
  assert.deepEqual((await f.client.query('SELECT direction,allocation_state,member_id FROM burimunsi.payments WHERE sms_source_id=$1',[sources[1]])).rows,
    [{direction:'incoming',allocation_state:'unallocated',member_id:null}]);
  await f.client.query('BEGIN');
  try {
   await f.client.query("UPDATE app.momo_parse_attempts SET source_body_sha256=repeat('0',64) WHERE raw_sms_id=$1",[archived.sourceId]);
   await f.client.query("SET LOCAL ROLE collect_runtime; SET LOCAL collect.edge_verified='true'; SET LOCAL test.work_kind='http_admin'");
   const [{result}]=(await f.client.query('SELECT private.burimunsi_admin_payment_observation_outcomes($1,$2::text[],true) AS result',[group,[sources[0]]])).rows;
   assert.notEqual(result[0].processing,'duplicate');
  } finally {await f.client.query('ROLLBACK');}
  const publicAccess=(await f.client.query("SELECT has_function_privilege('collect_runtime','private._burimunsi_reconcile_held_payment_page(uuid,jsonb,jsonb)','EXECUTE') AS allowed")).rows[0];
  assert.equal(publicAccess.allowed,false);
 });

 await t.test('standalone Admin SMS payment metadata uses the signed-in collection without a shared membership',async()=>{
  const scopedMigration=await load('20261126150200_burimunsi_admin_sms_payment_scope.sql');
  await f.client.query('BEGIN');
  try {
   // Keep the existing live-grant seam. Model the deployed scope's current
   // Admin check and the separate browser assertion's shared membership rule.
   await f.client.query(`
    ALTER TABLE app.memberships ADD COLUMN role text;
    INSERT INTO app.admin_grants VALUES ('principal','sms.read');
    CREATE FUNCTION private.burimunsi_browser_pin_context() RETURNS jsonb LANGUAGE sql
       AS $$SELECT nullif(current_setting('fixture.browser_actor',true),'')::jsonb$$;
    CREATE OR REPLACE FUNCTION private.burimunsi_browser_pin_assert_actor(text,text,text,bigint,bigint)
    RETURNS text LANGUAGE plpgsql AS $$DECLARE actor jsonb:=private.burimunsi_browser_pin_context(); BEGIN
     IF actor->>'principalId' IS NULL THEN RAISE EXCEPTION 'session_changed' USING ERRCODE='42501';END IF;
     IF $2 IS NOT NULL AND ($2 IS DISTINCT FROM actor->>'collectionId' OR NOT EXISTS(
       SELECT FROM app.memberships WHERE collection_id=$2 AND user_id=actor->>'principalId' AND active=1
        AND ($3 IS NULL OR role=$3 OR ($3='admin' AND role='owner')))) THEN
        RAISE EXCEPTION 'group_access_denied' USING ERRCODE='42501';END IF;
     RETURN private.assert_actor($1,NULL,NULL,$4,$5);
    END$$;
    CREATE OR REPLACE FUNCTION private.burimunsi_observation_admin_scope(p_collection text,p_sensitive boolean)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE actor jsonb:=private.burimunsi_browser_pin_context();
    BEGIN
     IF actor->>'collectionId' IS DISTINCT FROM p_collection OR actor->>'operatorRole' IS DISTINCT FROM 'admin'
       OR NOT EXISTS(SELECT FROM private.burimunsi_operator_approvals
          WHERE collection_id=p_collection AND principal_user_id=actor->>'principalId' AND active) THEN
        RAISE insufficient_privilege;
     END IF;
     PERFORM private.burimunsi_browser_pin_assert_actor('sms.read',NULL,NULL,1,NULL);
     RETURN actor;
    END;$fn$;`);
   const actor={collectionId:group,operatorRole:'admin',principalId:'principal'};
   const browser=async(scope,read)=>{
    await f.client.query('SAVEPOINT browser_sms_check');
    try {
     await f.client.query("SET LOCAL ROLE collect_runtime; SET LOCAL collect.edge_verified='true'; SET LOCAL test.work_kind='http_admin'; SET LOCAL burimunsi.browser_pin_cookie='fixture'");
     await f.client.query("SELECT set_config('fixture.browser_actor',$1,true),set_config('burimunsi.collection_id',$2,true)",[JSON.stringify(scope),group]);
     return await read();
    } finally {
     await f.client.query('ROLLBACK TO SAVEPOINT browser_sms_check');
     await f.client.query('RELEASE SAVEPOINT browser_sms_check');
    }
   };
   const outcomes=(payer=true)=>f.client.query(
    'SELECT private.burimunsi_admin_payment_observation_outcomes($1,$2::text[],$3) AS result',[group,[source.sourceId],payer])
    .then(r=>r.rows[0].result);
   const paymentEvidence=(payment=source.sourceId)=>f.client.query(
    'SELECT count(*)::int AS n FROM private.burimunsi_payment_sms_evidence_rows($1,$2,$3)',[group,payment,source.sourceId])
    .then(r=>r.rows[0].n);
   assert.equal((await browser(actor,()=>outcomes(false)))[0].payerStatus,null);
   const previousError={code:'42501',message:'group_access_denied'};
   await assert.rejects(browser(actor,outcomes),previousError);
   await assert.rejects(browser(actor,paymentEvidence),previousError);

   await f.client.query(stripFraming(scopedMigration));
   assert.equal((await browser(actor,outcomes))[0].payerStatus,'delivered');
   assert.equal(await browser(actor,paymentEvidence),1);
   assert.equal(await browser(actor,()=>paymentEvidence('unlinked-payment')),0);
   for(const denied of [{...actor,collectionId:'other-group'},{...actor,operatorRole:'staff'},null]){
    await assert.rejects(browser(denied,outcomes),{code:'42501'});
    await assert.rejects(browser(denied,paymentEvidence),{code:'42501'});
   }
   await f.client.query("DELETE FROM app.admin_grants WHERE user_id='principal' AND permission='payments.read'");
   await assert.rejects(browser(actor,outcomes),{code:'42501'});
   await assert.rejects(browser(actor,paymentEvidence),{code:'42501'});
   const {rows:[access]}=await f.client.query(`SELECT has_function_privilege(
    'collect_runtime','private._burimunsi_assert_browser_sms_payments_read(text)','EXECUTE') AS allowed`);
   assert.equal(access.allowed,false);
  } finally {
   await f.client.query('ROLLBACK');
  }
 });

 await t.test('payer opt-out before claim or after claim but before prepare never submits or replays', async () => {
  const prefs=async enabled=>{
   await f.client.query('DELETE FROM app.notification_preferences WHERE user_id=$1',[member]);
   if(enabled!==null)await f.client.query('INSERT INTO app.notification_preferences VALUES($1,$2)',[member,enabled]);
  };
  const allocateProven=async reference=>{
   const input={...fullWire(),requestId:randomUUID(),sourceKey:sha('receipt-consent:'+reference)};
   input.rawBody=input.rawBody.replace('987654322',reference);
   const seen=await flow.route('',input);
   flow.provider({...providerOutput(input.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
   assert.deepEqual(await flow.parser.process(seen.sourceId),{state:'completed',relation:'accepted'});
   const payment=async()=> (await f.client.query(`SELECT id,amount_rwf::int,provider_reference,member_id,version,sms_source_id
      FROM burimunsi.payments WHERE id=$1`,[seen.sourceId])).rows[0];
   const recorded=await payment();
   assert.deepEqual(recorded,{id:seen.sourceId,amount_rwf:1000,provider_reference:reference,member_id:null,version:'1',sms_source_id:seen.sourceId});
   const money=async()=> (await f.client.query(`SELECT count(*) AS payments,sum(amount_rwf)::text AS amount,
      (SELECT count(*) FROM app.ledger_entries) AS ledger FROM burimunsi.payments WHERE collection_id=$1`,[group])).rows[0];
   const baseline=await count(),before=await money();
   await owner(sql=>allocate(sql, seen.sourceId));
   assert.deepEqual(await payment(),{...recorded,member_id:differentMember,version:'2'});
   assert.deepEqual(await money(),before);
   assert.equal(await count(),baseline+1);
   return {id:seen.sourceId,payment};
  };
  const assertDenied=async(row,worker)=>{
   assert.deepEqual(worker.requests,[]);
   assert.deepEqual(await receiptStatus(row.id),{status:'suppressed',reason:'preferences_disabled'});
   const {rows:[delivery]}=await f.client.query('SELECT body_sha256,claim_token FROM private.burimunsi_allocation_receipts WHERE payment_id=$1',[row.id]);
   assert.deepEqual(delivery,{body_sha256:null,claim_token:null});
   assert.equal((await row.payment()).member_id,differentMember);
  };
  const one=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true});
  let two;
  try {
   await prefs(0);
   const first=await allocateProven('987654329');
   assert.deepEqual(await one.drain(),{status:'complete',processed:0});
   await assertDenied(first,one);
   await prefs(1);
   const second=await allocateProven('987654330');
   let observedClaim=0;
   two=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true,afterClaim:async()=>{
    observedClaim++;
    // A real, committed claim has pinned the contact but not yet authorized submission.
    const {rows:[claim]}=await f.client.query(`SELECT status,claim_token IS NOT NULL AS claimed,
      body_sha256 IS NULL AS unprepared FROM private.burimunsi_allocation_receipts WHERE payment_id=$1`,[second.id]);
    assert.deepEqual(claim,{status:'pending',claimed:true,unprepared:true});
    await prefs(0);
   }});
   assert.deepEqual(await two.drain(),{status:'complete',processed:1,outcome:'suppressed'});
   assert.equal(observedClaim,1);
   await assertDenied(second,two);
   await prefs(1);
   assert.deepEqual(await two.drain(),{status:'complete',processed:0});
   await assertDenied(first,one);
   await assertDenied(second,two);
  } finally {
   await prefs(null);
   if(two)await two.complete();
   await one.complete();
  }
 });
 await t.test('disputed originals hold allocation and unarmed confirmations, including concurrent assignment',async()=>{
  const sourceFor=async(reference)=>{
   const wire=fullWire(),input={...wire,requestId:randomUUID(),sourceKey:sha(randomUUID()),rawBody:wire.rawBody.replace('987654322',reference)};
   const seen=await flow.route('',input);
   flow.provider({...providerOutput(input.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
   assert.deepEqual(await flow.parser.process(seen.sourceId),{state:'completed',relation:'accepted'});
   return {input,id:seen.sourceId};
  };
  const second=async({input},conflict=true)=>{
   const receipt={...input,requestId:randomUUID(),sourceKey:sha(randomUUID()),
    rawBody:conflict?input.rawBody.replace('1000 RWF','1100 RWF'):input.rawBody};
   const seen=await flow.route('',receipt);
   flow.provider({...providerOutput(receipt.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
   return seen.sourceId;
  };
  const money=async id=>(await f.client.query('SELECT amount_rwf::int,member_id,version::int,sms_source_id FROM burimunsi.payments WHERE id=$1',[id])).rows[0];
  const hold=async id=>(await f.client.query('SELECT payment_id FROM burimunsi.payment_evidence_holds WHERE payment_id=$1',[id])).rowCount;
  await f.client.query(`CREATE TABLE IF NOT EXISTS private.burimunsi_command_receipts (
   collection_id text NOT NULL,actor_id uuid NOT NULL,request_id uuid NOT NULL,session_id uuid NOT NULL,
   operation text NOT NULL,fingerprint text NOT NULL,response jsonb NOT NULL,created_at bigint NOT NULL,
   PRIMARY KEY(collection_id,actor_id,request_id));
   GRANT SELECT,INSERT,UPDATE ON private.burimunsi_command_receipts TO collect_runtime`);
  // Match the signed-in scope required by the production canonical command store.
  await f.client.query(`ALTER TABLE private.burimunsi_scopes ADD COLUMN IF NOT EXISTS enabled boolean DEFAULT true;
   ALTER TABLE private.burimunsi_scopes ADD COLUMN IF NOT EXISTS version bigint DEFAULT 1;
   GRANT SELECT,UPDATE ON private.burimunsi_scopes TO collect_runtime`);
  const before=await sourceFor('987654351'),conflict=await second(before);
  const nativeRevision=()=>runtime.run('http_collect',{readOnly:true})(tx=>paymentListingRevision(tx,group,null,false));
  const beforeRevision=await nativeRevision();
  const peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await peer.connect();
  let finish,locked,processing,assignment;
  try{
   await peer.query('SET ROLE postgres');
   const pid=(await peer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const recorded=new Promise(resolve=>{locked=resolve;}),release=new Promise(resolve=>{finish=resolve;});
   const concurrent=Object.assign(Object.create(Object.getPrototypeOf(flow.parser)),flow.parser,{
    authority:{write:fn=>runtime.run('jobs')(tx=>fn({unsafe:async(query,args)=>{
     const result=await tx.unsafe(query,args);
     if(query.includes('private.burimunsi_auto_finish(')){locked();await release;}
     return result;
    }}))}});
   processing=concurrent.process(conflict);
   await Promise.race([recorded,processing.then(()=>{throw Error('parser skipped conflict transaction');})]);
   assignment=nativeRuntime(peer,group).run('http_admin')(async tx=>{await lockCollectMutation(tx);return allocate(tx,before.id);});
   const blocked=assert.rejects(assignment,{code:'payment_evidence_conflict',status:409}),deadline=performance.now()+3000;
   while(!(await f.client.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',[pid])).rows[0].waiting){
    assert.ok(performance.now()<deadline);await new Promise(resolve=>setTimeout(resolve,5));
   }
   finish();assert.deepEqual(await processing,{state:'completed',relation:'conflict'});await blocked;
  }finally{finish?.();await Promise.allSettled([processing,assignment]);await peer.end();}
  assert.equal(await hold(before.id),1);
  assert.deepEqual(await money(before.id),{amount_rwf:1000,member_id:null,version:1,sms_source_id:before.id});
  assert.equal(await receiptStatus(before.id),undefined);
  assert.notEqual(await nativeRevision(),beforeRevision);
  const native=nativeActor(group),requestId=randomUUID(),unused=()=>assert.fail('unexpected side effect');
  const actor={id:native.accountId,sessionId:native.sessionId,groupId:group,role:'admin',capabilities:['payments.allocate'],
   active:true,revoked:false,expiresAt:Date.now()+60000};
  const authority={groupId:group,write:fn=>runtime.run('http_collect')(async tx=>{await lockCollectMutation(tx);return fn(tx);}),
   session:async(_sql,selector)=>selector.id===actor.sessionId?actor:null};
  const store=new PostgresCanonicalStore({authority,paymentsOnly:true,commands:{postContribution:unused,createDirectMember:unused,
   setMembershipActive:unused,enqueueEligibleRematch:unused},identities:{policy:unused,members:unused,verified:unused},jobs:{assertPostingLease:unused}});
  const handler=createNativeHandler({auth:{authenticate:async()=>actor,login:unused,logout:unused,changePasscode:unused,manageStaff:unused},
   contributions:new PaymentAllocationService({groupId:group,store}),records:{home:unused,page:unused,detail:unused,exportLedger:unused,commandStatus:unused},
   members:{enroll:unused,setActive:unused},gateway:{status:unused,replace:unused},paymentsOnly:true,strictContract:true,groupId:group,origin,networkBucket:unused});
  for(const legacyNote of [false,true]){
   const response=await handler(new Request(origin+'/v1/burimunsi/payments/'+before.id+'/allocate',{method:'POST',headers:{
    'x-burimunsi-installation':native.installationId,'x-burimunsi-contract':'burimunsi.native.v1','x-burimunsi-generation':'1',
    'x-burimunsi-request':randomUUID(),authorization:'Bearer '+'a'.repeat(64),'content-type':'application/json'
   },body:JSON.stringify({memberId:differentMember,expectedVersion:1,requestId,...(legacyNote&&{note:'Fixture allocation request'})})}));
   const reply=await response.json();assert.equal(response.status,409,JSON.stringify(reply));
   assert.deepEqual(reply,{contractVersion:'burimunsi.native.v1',ok:false,error:{code:'payment_evidence_conflict'}});
  }
  assert.equal((await f.client.query('SELECT request_id FROM private.burimunsi_command_receipts WHERE request_id=$1',[requestId])).rowCount,0);
  assert.equal(await receiptStatus(before.id),undefined);
  assert.deepEqual(await money(before.id),{amount_rwf:1000,member_id:null,version:1,sms_source_id:before.id});
  assert.deepEqual(await flow.parser.process(conflict),{state:'completed',relation:'conflict'});
  await assert.rejects(owner(tx=>allocate(tx,before.id)),{code:'payment_evidence_conflict',status:409});
  assert.equal((await f.client.query('SELECT id FROM burimunsi.raw_sms WHERE id=ANY($1::text[])',[[before.id,conflict]])).rowCount,2);
  assert.equal(await nativeRuntime(f.client,'foreign').run('http_admin',{readOnly:true})(async tx=>(await tx.unsafe(
   'SELECT payment_id FROM burimunsi.payment_evidence_holds WHERE payment_id=$1',[before.id])).length),0);

  const claimed=await sourceFor('987654352'),revised=await second(claimed);
  await owner(tx=>allocate(tx,claimed.id));
  const pending=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true,
   afterClaim:async()=>{assert.deepEqual(await flow.parser.process(revised),{state:'completed',relation:'conflict'});}});
  try{
   assert.deepEqual(await pending.drain(),{status:'complete',processed:1,outcome:'suppressed'});
   assert.deepEqual(pending.requests,[]);
   assert.deepEqual(await receiptStatus(claimed.id),{status:'suppressed',reason:'payment_evidence_conflict'});
   assert.equal((await money(claimed.id)).member_id,differentMember);
  }finally{await pending.complete();}

  const armed=await sourceFor('987654353'),identical=await second(armed,false);
  assert.deepEqual(await flow.parser.process(identical),{state:'completed',relation:'duplicate'});
  assert.equal(await hold(armed.id),0);await owner(tx=>allocate(tx,armed.id));
  const worker=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true,lostReply:true});
  try{
   assert.deepEqual(await worker.drain(),{status:'complete',processed:1,outcome:'unknown'});
   assert.deepEqual(await flow.parser.process(await second(armed)),{state:'completed',relation:'conflict'});
   await worker.carrierDelivered();
   assert.deepEqual(await worker.drain(),{status:'complete',processed:1,outcome:'accepted',gateway_state:'delivered'});
   assert.deepEqual(worker.requests,['POST','GET']);assert.equal(await hold(armed.id),1);
  }finally{await worker.complete();}
 });
 const fixtureOrigin='https://burimunsi-admin.ikanisa.com',token='a'.repeat(64),tokenHash=sha(token);
 function browserRequest(id,action,key=randomUUID(),body,csrf){
  return new Request(fixtureOrigin+'/api/admin/burimunsi/payments/'+id+action,{
   method:body?'POST':'GET',headers:{Origin:fixtureOrigin,Cookie:'__Host-collect_admin='+token,'Idempotency-Key':key,
    ...(body?{'Content-Type':'application/json','X-Collect-CSRF':csrf,'X-Collect-Requested-With':'collect-admin'}:{})},
   ...(body?{body:JSON.stringify(body)}:{})});
 }
 function paymentBrowser(client,session,{canAllocate=()=>true,onWrite=()=>{},afterWrite,lost=false,canReadSms=true}={}){
  const a=nativeActor(group),rr=nativeRuntime(client,group);
  const live=()=>({adminId:'synthetic-owner',principalId:'principal',accountId:a.accountId,authVersion:1,
   collectionId:group,sessionId:session,publicId:session,proofId:session,verifiedAt:Math.floor(Date.now()/1000),expiresAt:Math.floor(Date.now()/1000)+3600,
   name:'Fixture operator',permissions:['payments.read',...(canReadSms?['sms.read']:[])],phone,operatorRole:'admin',storageRole:'owner',
   accountVersion:1,credentialVersion:1});
  const wrap=fn=>async tx=>{
   await tx.unsafe("SELECT set_config('fixture.browser_actor',$1,true)",[JSON.stringify(live())]);
   return fn({unsafe:(sql,args)=>{
    if(sql.includes('FROM private.burimunsi_browser_pin_session')){
     assert.equal(args[1],tokenHash);assert.equal(args[3],a.accountId);assert.equal(args[5],session);
     return Promise.resolve([{role:'admin',can_allocate:canAllocate(),can_read_sms:canReadSms}]);
    }
    return tx.unsafe(sql,args);
   }});
  };
  const db={applicationWork:{assert:async()=>{}},setBrowserPasscodeAccount(){},context:async()=>{},readContext:async()=>{},
   prepare:sql=>({bind:(...args)=>({first:async()=>{
    assert.match(sql,/burimunsi_browser_pin_session/);assert.deepEqual(args,[group,tokenHash,fixtureOrigin]);return {result:live()};
   }})}),
   withLockedReadSnapshot:fn=>rr.run('http_admin',{readOnly:true})(wrap(fn)),
   transaction:async fn=>{
    onWrite();
    const result=await rr.run('http_admin')(wrap(async tx=>{const value=await fn(tx);if(afterWrite)await afterWrite();return value;}));
    if(lost)throw Error('synthetic lost response after confirmed database commit');
    return result;
   }};
  return {DB:db,BURIMUNSI_PRODUCT_MODE:'standalone',BURIMUNSI_COLLECTION_ID:group,ADMIN_ORIGINS:fixtureOrigin};
 }
 await t.test('two tabs recover one committed browser allocation after a lost response',async()=>{
  const requestId=randomUUID(),browserSession=randomUUID(),secondSession=randomUUID();
  const peer=new pg.Client({
   host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  const original=fullWire(),ref='987654338';
  const input={...original,requestId:randomUUID(),sourceKey:sha(ref),rawBody:original.rawBody.replace('987654322',ref)};
  const held=await flow.route('',input);
  flow.provider({...providerOutput(input.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
  assert.deepEqual(await flow.parser.process(held.sourceId),{state:'completed',relation:'accepted'});
  const paymentId=held.sourceId;
  // The owned fixture substitutes only the browser identity resolver and
  // minimal journal schema. The production route, mutation and read-back SQL run.

  const gate=()=>{let release;const wait=new Promise(resolve=>{release=resolve});return {release,wait};};
  const beforeCommit=gate(),commitPermission=gate();
  let permitted=true,posts=0;
  const envFor=(client,session,lost=false)=>paymentBrowser(client,session,{
   canAllocate:()=>permitted,onWrite:()=>posts++,afterWrite:lost?async()=>{beforeCommit.release();await commitPermission.wait;}:undefined,lost});
  const request=(kind,key=requestId,body,csrf)=>browserRequest(paymentId,kind,key,body,csrf);
  const lookup=async(env,key=requestId)=>await (await adminBuriMunsiPayments(request('/allocation-receipt',key),env)).json();
  await peer.connect();
  let sent;
  try{
   await peer.query('SET ROLE postgres');
   const tab1=envFor(f.client,browserSession,true),tab2=envFor(peer,browserSession);
   const who=await adminAccountSession(request('/allocation-receipt'),tab1);
   sent=assert.rejects(adminBuriMunsiPayments(request('/allocate',requestId,{memberId:differentMember,expectedVersion:1},who.csrfToken),tab1),
    error=>error.status===503);
   await Promise.race([beforeCommit.wait,sent.then(()=>{throw Error('allocation ended before commit barrier');})]);
   assert.deepEqual(await lookup(tab2),{state:'unconfirmed',requestId});
   commitPermission.release();await sent;
   const refreshed=envFor(peer,browserSession);
   assert.deepEqual(await lookup(refreshed),{state:'committed',requestId,receipt:{paymentId,memberId:differentMember,version:2}});
   assert.deepEqual(await lookup(envFor(peer,secondSession)),{state:'unconfirmed',requestId});
   permitted=false;
   await assert.rejects(lookup(refreshed),error=>error.status===403);
   permitted=true;
   await assert.rejects(adminBuriMunsiPayments(request('/allocate',requestId,{memberId:member,expectedVersion:1},who.csrfToken),refreshed),
    error=>error.status===409);
   const {rows:[state]}=await peer.query(`SELECT
    (SELECT count(*)::int FROM private.burimunsi_command_receipts WHERE request_id=$1) AS commands,
    (SELECT count(*)::int FROM private.burimunsi_allocation_receipts WHERE payment_id=$2) AS notices,
    (SELECT version::int FROM burimunsi.payments WHERE id=$2) AS version,
    (SELECT count(*)::int FROM app.ledger_entries WHERE collection_id=$3) AS legacy_credits`,[requestId,paymentId,group]);
   assert.deepEqual(state,{commands:1,notices:1,version:2,legacy_credits:0});
   assert.equal(posts,2); // First write and deliberate conflicting request; GETs never retry.
  } finally {commitPermission.release();if(sent)await sent.catch(()=>{});await peer.end();}
 });
 await t.test('OpenSMS sends one as-of member statement per allocated receipt to the currently verified subscriber',async()=>{
  await f.client.query(`ALTER TABLE app.users ADD COLUMN IF NOT EXISTS phone text;
    CREATE SCHEMA IF NOT EXISTS extensions;
    CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
    CREATE TABLE IF NOT EXISTS private.burimunsi_audit(id uuid PRIMARY KEY,collection_id text,actor_id uuid,action text,entity_id text,request_id uuid,at_ms bigint);
    ALTER TABLE app.memberships ADD COLUMN IF NOT EXISTS id text DEFAULT gen_random_uuid()::text;
    CREATE TABLE private.fixture_receipt_bindings(user_id text,challenge text,phone text);
    CREATE OR REPLACE FUNCTION private.managed_phone_binding(text,text,text) RETURNS boolean LANGUAGE sql AS $$
      SELECT EXISTS(SELECT FROM private.fixture_receipt_bindings b WHERE (b.user_id,b.challenge,b.phone)=($1,$2,$3)) $$;`);
  const notices=async id=>(await f.client.query(`SELECT attempt_id,recipient_kind,balance_member_id,
    member_balance_rwf::text AS balance,allocated_at,status,reason FROM private.burimunsi_allocation_receipts
    WHERE payment_id=$1 ORDER BY recipient_kind`,[id])).rows;
  const legacyCount=await count();
  await f.client.query(`CREATE FUNCTION private.burimunsi_browser_pin_context() RETURNS jsonb LANGUAGE sql
      AS $$SELECT nullif(current_setting('fixture.browser_actor',true),'')::jsonb$$;
    CREATE OR REPLACE FUNCTION private.burimunsi_browser_pin_assert_actor(text,text,text,bigint,bigint)
      RETURNS text LANGUAGE sql AS $$SELECT private.assert_actor($1,$2,$3,$4,$5)$$;`);
  await f.client.query(await load('20261126150200_burimunsi_admin_sms_payment_scope.sql'));
  const migration=await load('20261129170000_burimunsi_member_allocation_receipts.sql');
  await f.client.query(migration);
  assert.equal(await count(),legacyCount);
  const legacy=(await notices(source.sourceId))[0];
  assert.equal(legacy.status,'delivered');assert.equal(legacy.balance,null);
  // Close out unrelated synthetic work before exercising the two recipients.
  await f.client.query(`UPDATE private.burimunsi_allocation_receipts d SET next_check_at='infinity',
    gateway_hint=coalesce((SELECT state FROM collect_sms.messages m
      WHERE m.message_id=d.application_id||':allocation:'||d.attempt_id),gateway_hint)`);
  const beneficiary=uuid(88901),beneficiaryPhone='+250780000077';
  const enable=async(id,number)=>{
   await f.client.query("UPDATE app.users SET member_type='app',phone=$2 WHERE id=$1",[id,number]);
   await f.client.query("INSERT INTO private.fixture_receipt_bindings VALUES($1,'phone-challenge',$2)",[id,number]);
   await f.client.query(`INSERT INTO app.assisted_sms_authorizations
     (collection_id,recipient_user_id,destination_sha256,consent_revision,enabled,phone_verification_challenge_id)
     VALUES($1,$2,$3,1,1,'phone-challenge')`,[group,id,sha(number)]);
  };
  await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','app',$2)",[beneficiary,beneficiaryPhone]);
  await f.client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,beneficiary]);
  await enable(beneficiary,beneficiaryPhone);
  const makePayment=async(reference,number)=>{
   const input={...fullWire(),requestId:randomUUID(),sourceKey:sha('member-notice:'+reference)};
   input.rawBody=input.rawBody.replace('987654322',reference).replace(phone,number);
   const seen=await flow.route('',input);
   flow.provider({...providerOutput(input.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit'});
   assert.deepEqual(await flow.parser.process(seen.sourceId),{state:'completed',relation:'accepted'});
   return seen.sourceId;
  };
  const assign=(id,target=beneficiary,run=owner)=>run(sql=>assignPayment(sql,{groupId:group,paymentId:id,memberId:target,expectedVersion:1}));
  const makeWorker=async(extra={})=>openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,allocation:true,...extra});
  const closeDelivery=async(worker)=>{
   await worker.carrierDelivered();
   const reply=await worker.drain();
   assert.equal(reply.gateway_state,'delivered',JSON.stringify({reply,requests:worker.requests,receipt:worker.submitted.message_id}));
   assert.deepEqual(worker.requests,['POST','GET']);await worker.complete();
  };
  // This seeded movement is a different transaction in this member's own statement.
  // Use the real assignment writer, including for the outgoing leg.
  const outgoingId=randomUUID();
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
    VALUES($1,$2,'wallet','mtn','outgoing',2500)`,[outgoingId,group]);
  await assign(outgoingId);assert.deepEqual(await notices(outgoingId),[]);
  // A balance body already armed by the prior worker must remain inspectable.
  const archiveMember=uuid(88905),archivePhone='+250780000069';
  await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','app',$2)",[archiveMember,archivePhone]);
  await f.client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,archiveMember]);
  await enable(archiveMember,archivePhone);
  const archivedBalance=await makePayment('985549999',archivePhone);await assign(archivedBalance,archiveMember);
  const oldWorker=await makeWorker();assert.equal((await oldWorker.drain()).outcome,'unknown');
  assert.match(oldWorker.submitted.text,/Igiteranyo cyawe.*1,000 RWF/);
  await installAllocationGatewayFixture(f.client);
  for(const migration of ['20261129173000_burimunsi_receipt_template.sql','20261129180000_burimunsi_receipt_consent.sql',
      '20261129181000_burimunsi_receipt_source_proof.sql','20261129181500_burimunsi_receipt_delivery_reports.sql',
      '20261129183000_burimunsi_receipt_admin.sql','20261129184000_burimunsi_receipt_retention_inventory.sql'])await f.client.query(await load(migration));
  const {rows:inventory}=await f.client.query("SELECT c->>'name' AS name FROM jsonb_array_elements(private._retention_manifest_catalog_v2()->'private_classes') c WHERE c->'blocked'='true'::jsonb");
  for(const relation of ['allocation_receipts','receipt_phone_ownership','direct_receipt_preferences','receipt_preference_offers','receipt_link_key'])
   assert.equal(inventory.filter(row=>row.name==='private:burimunsi_'+relation).length,1);
  await closeDelivery(oldWorker);
  const gateway=await openAllocationGatewayFixture(f,group);
  const browser=paymentBrowser(f.client,randomUUID());
  const adminCall=async(request,env=browser)=>{
   const response=await adminBuriMunsiPayments(request,env);
   assert.equal(response.status,200);return response.json();
  };
  const deliveryStatus=async id=>{
   const response=await adminCall(browserRequest(id,'/receipt-status'));
   assert.equal(response.paymentId,id);assert.equal(response.groupId,group);
   return response.receipts.map(({recipient,status,reason})=>[recipient,status,reason]);
  };
  const allocateInAdmin=async(id,target)=>{
   const key=randomUUID(),session=await adminAccountSession(browserRequest(id,'/receipt-status'),browser);
   const command=()=>adminCall(browserRequest(id,'/allocate',key,{memberId:target,expectedVersion:1},session.csrfToken));
   const result=await command();assert.deepEqual(result,await command());
   assert.equal(result.state,'allocated');assert.equal(result.version,2);
  };
  assert.deepEqual(await deliveryStatus(outgoingId),[]);
  const own=await makePayment('985550001',beneficiaryPhone);
  await assign(own);
  let rows=await notices(own);
  assert.equal(rows.length,1);assert.equal(rows[0].balance,'-1500');
  const ownAttempt=rows[0].attempt_id;
  await assert.rejects(assign(own),e=>e.code==='payment_changed');
  assert.equal((await notices(own))[0].attempt_id,ownAttempt);
  const worker=await makeWorker({lostClaimReply:true,afterClaim:async()=>{
   const captured=(await f.client.query('SELECT attempt_id,claim_token,claim_admission FROM private.burimunsi_allocation_receipts WHERE payment_id=$1',[own])).rows[0];
   await runtime.run('jobs')(async sql=>{
    await sql.unsafe("SELECT set_config('collect.fence_admission_id',$1,true),set_config('collect.fence_epoch','1',true),set_config('collect.fence_source_sha256',$2,true)",[captured.claim_admission,'a'.repeat(64)]);
    const [oldWorker]=await sql.unsafe('SELECT private.burimunsi_prepare_allocation_sms($1,$2,$3,$4) AS result',[group,captured.attempt_id,captured.claim_token,sha('amount-only template')]);
    assert.equal(oldWorker.result,'held');
   });
  }});
  assert.equal((await worker.drain()).outcome,'unknown');
  assert.equal(worker.submitted.to,beneficiaryPhone);
  assert.equal(worker.submitted.text,'BuriMunsi: Twakiriye ubwizigame bwawe bwa 1,000. Balance: -1,500.');
  assert.doesNotMatch(worker.submitted.text,/2,000/);
  await closeDelivery(worker);
  const paidByOther=await makePayment('985550002',phone);
  await allocateInAdmin(paidByOther,beneficiary);
  assert.deepEqual(await deliveryStatus(paidByOther),[['payer','pending',null],['member','pending',null]]);
  await assert.rejects(adminCall(browserRequest(paidByOther,'/receipt-status'),paymentBrowser(f.client,randomUUID(),{canReadSms:false})),e=>e.status===403);
  rows=await notices(paidByOther);
  assert.deepEqual(rows.map(r=>[r.recipient_kind,r.balance]),[['member','-500'],['payer',null]]);
  const splitWorkers=new Map();
  for(let i=0;i<2;i++){
   const worker=await makeWorker({lostReply:false,gatewayFetch:gateway.fetch});
   const result=await worker.drain();
   assert.equal(result.gateway_state,'accepted',JSON.stringify({result,error:worker.gatewayFailure,methods:worker.requests}));
   splitWorkers.set(worker.submitted.to,worker);
  }
  const payerWorker=splitWorkers.get(phone),memberWorker=splitWorkers.get(beneficiaryPhone);
  assert.equal(payerWorker.submitted.text,'BuriMunsi: Twakiriye ubwishyu bwa 1,000 RWF. Ref: 985550002.');
  assert.equal(memberWorker.submitted.text,'BuriMunsi: Twakiriye ubwizigame bwawe bwa 1,000. Balance: -500.');
  assert.deepEqual(await deliveryStatus(paidByOther),[['payer','gateway_accepted',null],['member','gateway_accepted',null]]);
  const reconcile=async(worker,id,role,status)=>{
   for(let i=0;i<6;i++){
    if((await deliveryStatus(id)).some(([who,state])=>who===role&&state===status))return;
    const result=await worker.drain();assert.equal(result.outcome,'accepted',JSON.stringify({result,error:worker.gatewayFailure}));
   }
   assert.fail('original carrier outcome missing in Admin');
  };
  await gateway.verifyGuards(payerWorker.submitted.message_id,memberWorker.submitted.message_id);
  await gateway.delivery(payerWorker.submitted.message_id);
  await reconcile(payerWorker,paidByOther,'payer','delivered');
  assert.deepEqual(await deliveryStatus(paidByOther),[['payer','delivered',null],['member','gateway_accepted',null]]);
  await gateway.delivery(memberWorker.submitted.message_id);
  await reconcile(memberWorker,paidByOther,'member','delivered');
  assert.deepEqual(await deliveryStatus(paidByOther),[['payer','delivered',null],['member','delivered',null]]);
  for(const worker of splitWorkers.values()){
   assert.equal(worker.requests.filter(method=>method==='POST').length,1);await worker.complete();
  }
  assert.deepEqual(await deliveryStatus(own),[['payer_and_member','delivered',null]]);
  const first=await makePayment('985550003',beneficiaryPhone),second=await makePayment('985550004',beneficiaryPhone);
  const peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await peer.connect();
  try {
   await peer.query('SET ROLE postgres');
   await Promise.all([assign(first),assign(second,beneficiary,nativeRuntime(peer,group).run('http_admin'))]);
  } finally {await peer.end();}
  const simultaneous=[...(await notices(first)),...(await notices(second))].sort((a,b)=>Number(a.balance)-Number(b.balance));
  assert.deepEqual(simultaneous.map(r=>r.balance),['500','1500']);
  const statement=await owner(sql=>readMemberPaymentStatement(sql,group,beneficiary,{offset:0}));
  assert.equal(statement.closingRwf,simultaneous[1].balance);
  assert.equal(statement.totalCount,5);
  // A revised consent, even if later re-enabled on the same phone, cannot submit the old body.
  const revoked=await makeWorker({afterClaim:()=>f.client.query(
    'UPDATE app.assisted_sms_authorizations SET consent_revision=2 WHERE recipient_user_id=$1',[beneficiary])});
  const downgraded=[revoked,await makeWorker()];
  for(const fallback of downgraded){
   assert.equal((await fallback.drain()).outcome,'unknown');
   assert.match(fallback.submitted.text,/^BuriMunsi: Twakiriye ubwishyu bwa 1,000 RWF\. Ref: 98555000[34]\.$/);
  }
  for(const fallback of downgraded)await closeDelivery(fallback);
  for(const id of [first,second])assert.deepEqual(await deliveryStatus(id),[['payer','delivered',null]]);
  // A third party, duplicate contact, held statement or stale assignment never discloses a balance.
  const stale=await makePayment('985550005',beneficiaryPhone);await assign(stale);
  await f.client.query("UPDATE private.burimunsi_allocation_receipts SET allocated_at=now()-interval '25 hours' WHERE payment_id=$1",[stale]);
  const staleWorker=await makeWorker();assert.equal((await staleWorker.drain()).processed,0);
  assert.deepEqual(staleWorker.requests,[]);assert.equal((await notices(stale))[0].status,'suppressed');await staleWorker.complete();
  await f.client.query('INSERT INTO burimunsi.payment_evidence_holds(payment_id,collection_id) VALUES($1,$2)',[own,group]);
  const held=await makePayment('985550006',phone);await assign(held);
  assert.deepEqual((await notices(held)).map(r=>r.balance),[null]);
  await f.client.query('DELETE FROM burimunsi.payment_evidence_holds WHERE payment_id=$1',[own]);
  await f.client.query('UPDATE app.users SET phone=$1 WHERE id=$2',[beneficiaryPhone,differentMember]);
  const ambiguous=await makePayment('985550007',beneficiaryPhone);await assign(ambiguous);
  assert.deepEqual((await notices(ambiguous)).map(r=>r.balance),[null]);
  await f.client.query('UPDATE app.users SET phone=NULL WHERE id=$1',[differentMember]);
  const withoutSource=randomUUID();
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf)
    VALUES($1,$2,'wallet','mtn','incoming',100)`,[withoutSource,group]);
  await assign(withoutSource);assert.deepEqual((await notices(withoutSource)).map(r=>r.balance),[null]);
  await f.client.query('DELETE FROM private.fixture_receipt_bindings WHERE user_id=$1',[beneficiary]);
  const unverified=await makePayment('985550008',phone);await assign(unverified);
  assert.deepEqual((await notices(unverified)).map(r=>r.balance),[null]);
  await f.client.query("UPDATE private.burimunsi_allocation_receipts SET next_check_at='infinity' WHERE status='pending'");
  const direct=uuid(88902),directPhone='+250780000066',account=randomUUID(),session=randomUUID();
  await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','direct',$2)",[direct,directPhone]);
  await f.client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,direct]);
  const currentOffer=async(id)=>(await f.client.query(`SELECT o.purpose,o.revision,o.consumed_at,o.digest
    FROM private.burimunsi_receipt_preference_offers o JOIN private.burimunsi_allocation_receipts r USING(attempt_id)
    WHERE r.payment_id=$1`,[id])).rows[0];
  const redeem=async(token,action,kind='http_admin',db=f.client)=>{
   const DB={prepare:query=>({bind:(...values)=>compileSql(query,values)}),
    batch:batch=>nativeRuntime(db,group).run(kind)(async sql=>{
     await sql.unsafe(`SELECT set_config('burimunsi.collection_id','',true),set_config('collect.fence_admission_id',$1,true),
       set_config('collect.fence_epoch','1',true),set_config('collect.fence_source_sha256',$2,true)`,[randomUUID(),'a'.repeat(64)]);
     assert.equal(batch.length,1);return [{results:await sql.unsafe(batch[0].text,batch[0].values)}];
    })};
   const request=new Request('https://example.invalid/api/admin/receipt-preference',{method:'POST',
    headers:{Origin:'https://burimunsi-admin.ikanisa.com','Content-Type':'application/json','X-Collect-Requested-With':'collect-admin'},
    body:JSON.stringify({token,action})});
   const response=await receiptPreference(request,{BURIMUNSI_PRODUCT_MODE:'standalone',DB});
   const reply=await response.json();assert.equal(response.status,reply.status==='unavailable'?410:200);return reply;
  };
  const directPayment=async(ref,number=directPhone)=>{
   const id=await makePayment(ref,number);await assign(id,direct);return id;
  };
  // Exercise the audit event written by Android's reviewed-import command. A
  // plain roster write and unrelated audit events cannot establish a phone.
  await f.client.query('GRANT INSERT ON private.burimunsi_audit TO collect_runtime');
  const nativeMember=uuid(88903),nativePhone='+250780000067';
  await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','direct',$2)",[nativeMember,nativePhone]);
  await f.client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,nativeMember]);
  const observedOwnership=async()=> (await f.client.query('SELECT ownership_id,destination_sha256 FROM private.burimunsi_receipt_phone_ownership WHERE member_id=$1',[nativeMember])).rows;
  const nativeAudit=async(action)=>{const id=randomUUID();await runtime.run('http_collect')(sql=>sql.unsafe(
    'INSERT INTO private.burimunsi_audit(id,collection_id,actor_id,action,entity_id,request_id,at_ms) VALUES($1,$2,$3,$4,$5,$6,1001)',
    [id,group,account,action,nativeMember,randomUUID()]));return id;};
  await nativeAudit('burimunsi.members.imported');assert.deepEqual(await observedOwnership(),[]);
  const nativeProof=await nativeAudit('burimunsi.members_import.attested');
  assert.deepEqual(await observedOwnership(),[{ownership_id:nativeProof,destination_sha256:sha(nativePhone)}]);
  await nativeAudit('burimunsi.members_import.attested');assert.equal((await observedOwnership())[0].ownership_id,nativeProof);
  const nativeIncoming=await makePayment('985560000',nativePhone);await assign(nativeIncoming,nativeMember);
  assert.equal((await currentOffer(nativeIncoming)).purpose,'enable');
  const nativeNotice=await makeWorker();await nativeNotice.drain();assert.doesNotMatch(nativeNotice.submitted.text,/Igiteranyo cyawe|Balance:/);await closeDelivery(nativeNotice);
  const beforeAttestation=await directPayment('985560001');
  assert.equal(await currentOffer(beforeAttestation),undefined);
  const unapproved=await makeWorker();await unapproved.drain();assert.doesNotMatch(unapproved.submitted.text,/https|Igiteranyo|Balance:/);await closeDelivery(unapproved);
  // A reviewed existing member on the standalone browser enrollment path retains
  // the exact group, member, phone and operator request alongside the ownership attestation.
  const request=randomUUID();
  await f.client.query(`INSERT INTO private.burimunsi_command_receipts VALUES($1,$2,$3,$4,'burimunsi.browser_member_enrollment',$5,$6,1000)`,
    [group,account,request,session,sha(request),{groupId:group,id:direct,phone:directPhone,active:true}]);
  await f.client.query('INSERT INTO private.burimunsi_audit(id,collection_id,actor_id,action,entity_id,request_id,at_ms) VALUES($1,$2,$3,$4,$5,$6,1000)',
    [randomUUID(),group,account,'burimunsi.members_import.attested',direct,request]);
  const thirdParty=await directPayment('985560002',phone);
  assert.equal(await currentOffer(thirdParty),undefined);
  const thirdWorker=await makeWorker();await thirdWorker.drain();assert.doesNotMatch(thirdWorker.submitted.text,/https|Igiteranyo|Balance:/);await closeDelivery(thirdWorker);
  const invitation=await directPayment('985560003');
  assert.equal((await notices(invitation))[0].balance,null);
  const before=await currentOffer(invitation);
  assert.equal(before.purpose,'enable');assert.equal(before.consumed_at,null);
  const inviteWorker=await makeWorker();await inviteWorker.drain();
  const capability=inviteWorker.submitted.text.match(/https:\/\/burimunsi-admin\.ikanisa\.com\/privacy\/r#([a-f0-9]{64})$/)[1];
  assert.equal(sha(capability),before.digest);assert.doesNotMatch(inviteWorker.submitted.text,/Igiteranyo cyawe/);
  await closeDelivery(inviteWorker);
  const unavailable={status:'unavailable'};
  assert.deepEqual(await redeem(capability,'disable'),unavailable);
  await assert.rejects(redeem(capability,'enable','jobs'),{code:'42501'});
  assert.deepEqual(await redeem('b'.repeat(64),'enable'),unavailable);
  const peer2=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
  await peer2.connect();
  let enabled;
  try {
   await peer2.query('SET ROLE postgres');
   const choices=await Promise.all([redeem(capability,'enable'),redeem(capability,'enable','http_admin',peer2)]);
   assert.equal(choices[0].status,'enabled');assert.deepEqual(choices[0],choices[1]);
   enabled=choices[0];
   assert.deepEqual(await redeem(capability,'enable'),enabled); // Lost original HTTP acknowledgment.
   const state=(await f.client.query('SELECT revision::int FROM private.burimunsi_direct_receipt_preferences WHERE collection_id=$1 AND member_id=$2',[group,direct])).rows;
   assert.deepEqual(state,[{revision:1}]);
  } finally {await peer2.end();}
  assert.match(enabled.revoke_token,/^[a-f0-9]{64}$/);assert.notEqual(enabled.revoke_token,capability);
  assert.deepEqual(await redeem(enabled.revoke_token,'enable'),unavailable);
  const next=await directPayment('985560004');
  assert.equal((await notices(next))[0].balance,'4000');
  const directWorker=await makeWorker();await directWorker.drain();
  assert.equal(directWorker.submitted.text,'BuriMunsi: Twakiriye ubwizigame bwawe bwa 1,000. Balance: 4,000.');
  await closeDelivery(directWorker);
  await f.client.query("UPDATE private.burimunsi_receipt_preference_offers SET expires_at=now()-interval '1 second' WHERE digest=ANY($1::text[])",[[sha(capability),sha(enabled.revoke_token)]]);
  const renewed=await redeem(capability,'enable');
  assert.equal(renewed.status,'enabled');assert.notEqual(renewed.revoke_token,enabled.revoke_token);
  assert.deepEqual(await redeem(capability,'enable'),renewed);
  // The handset cached this job. Opting out before the final online permit must stop the original balance.
  const queued=await directPayment('985560014');
  const queuedWorker=await makeWorker({gatewayFetch:gateway.fetch,lostReply:false});await queuedWorker.drain();
  const queuedId=queuedWorker.submitted.message_id;
  const {jobs}=await gateway.jobs();const queuedJob=jobs.find(job=>job.message_id===queuedId);
  assert.ok(queuedJob);await gateway.accept(queuedJob);assert.equal((await queuedWorker.drain()).outcome,'accepted');
  const parked=await directPayment('985560015',phone),parkedWorkers=new Map();
  for(let i=0;i<2;i++){
   const unassigned=await makeWorker({gatewayFetch:gateway.fetch,lostReply:false});
   assert.equal((await unassigned.drain()).gateway_state,'accepted');
   parkedWorkers.set(unassigned.submitted.to,unassigned);
  }
  const parkedMember=parkedWorkers.get(directPhone),parkedPayer=parkedWorkers.get(phone);
  const awaiting=await directPayment('985560005');
  const revokingWorker=await makeWorker({afterClaim:async()=>assert.deepEqual(await redeem(renewed.revoke_token,'disable'),{status:'disabled'})});
  assert.equal((await revokingWorker.drain()).outcome,'unknown');
  assert.match(revokingWorker.submitted.text,/^BuriMunsi: Twakiriye ubwishyu bwa 1,000 RWF\. Ref: 985560005\.$/);
  await closeDelivery(revokingWorker);assert.equal((await notices(awaiting))[0].balance,null);
  const permit=await gateway.permit(queuedId);assert.equal(permit.allowed,false);
  assert.equal((await gateway.jobs()).jobs.some(job=>job.message_id===queuedId),false);
  assert.deepEqual((await f.client.query('SELECT count(*)::int AS n FROM collect_sms.message_parts WHERE message_id=$1 AND sent_at IS NOT NULL',[queuedId])).rows,[{n:0}]);
  await gateway.event(queuedJob,'cancelled');
  await reconcile(queuedWorker,queued,'payer_and_member','failed');
  assert.deepEqual(await deliveryStatus(queued),[['payer_and_member','failed','gateway_cancelled']]);
  assert.equal(queuedWorker.requests.filter(method=>method==='POST').length,1);await queuedWorker.complete();
  await reconcile(parkedMember,parked,'member','failed');
  const [{state,owner_installation_id,sent}]=(await f.client.query(`SELECT m.state,m.owner_installation_id,
    (SELECT count(*)::int FROM collect_sms.message_parts p WHERE p.message_id=m.message_id AND p.sent_at IS NOT NULL) AS sent
    FROM collect_sms.messages m WHERE m.message_id=$1`,[parkedMember.submitted.message_id])).rows;
  assert.deepEqual({state,owner_installation_id,sent},{state:'cancelled',owner_installation_id:null,sent:0});
  await gateway.delivery(parkedPayer.submitted.message_id);await reconcile(parkedPayer,parked,'payer','delivered');
  assert.deepEqual(await deliveryStatus(parked),[['payer','delivered',null],['member','failed','gateway_cancelled']]);
  for(const notice of parkedWorkers.values()){
   assert.equal(notice.requests.filter(method=>method==='POST').length,1);await notice.complete();
  }
  assert.deepEqual(await redeem(enabled.revoke_token,'disable'),unavailable);
  assert.deepEqual(await redeem(capability,'enable'),unavailable);
  const after=await directPayment('985560006');assert.equal((await notices(after))[0].balance,null);
  const afterWorker=await makeWorker();await afterWorker.drain();await closeDelivery(afterWorker);
  const renew=afterWorker.submitted.text.match(/#([a-f0-9]{64})$/)[1];
  await f.client.query('UPDATE app.users SET momo_number=$2 WHERE id=$1',[direct,'+250780000062']);
  assert.deepEqual(await redeem(renew,'enable'),unavailable);
  await f.client.query('UPDATE app.users SET momo_number=$2 WHERE id=$1',[direct,directPhone]);
  await f.client.query("UPDATE private.burimunsi_receipt_preference_offers SET expires_at=now()-interval '1 second' WHERE digest=$1",[sha(renew)]);
  assert.deepEqual(await redeem(renew,'enable'),unavailable);
  const queuedLate=await directPayment('985560007');
  await f.client.query("UPDATE private.burimunsi_receipt_preference_offers SET expires_at=now()-interval '1 second' WHERE digest=$1",[(await currentOffer(queuedLate)).digest]);
  const delayed=await makeWorker();await delayed.drain();
  assert.doesNotMatch(delayed.submitted.text,/https|Igiteranyo|Balance:/);await closeDelivery(delayed);
  // A handset sent every segment, but the carrier missed its reporting window.
  // Only the clock is advanced in this fixture. The maintenance update and late
  // carrier event use OpenSMS and the worker reads back its original message.
  const late=await makePayment('985569980',archivePhone);await allocateInAdmin(late,archiveMember);
  const timed=await makeWorker({gatewayFetch:gateway.fetch,lostReply:false});
  assert.equal((await timed.drain()).gateway_state,'accepted');
  const id=timed.submitted.message_id,attempt_id=randomUUID(),parts_total=1;
  const job=(await gateway.jobs()).jobs.find(item=>item.message_id===id);assert.ok(job);
  await gateway.accept(job);assert.equal((await gateway.permit(id)).allowed,true);
  await gateway.event(job,'handoff_started',{attempt_id,parts_total});
  const yesterday=new Date(Date.now()-25*3600000).toISOString();
  await gateway.event(job,'part_sent',{attempt_id,parts_total,part_index:0,at:yesterday});
  await reconcile(timed,late,'payer_and_member','sent');
  await f.client.query("UPDATE collect_sms.messages SET updated_at=$1 WHERE message_id=$2 AND state='sent'",[yesterday,id]);
  assert.deepEqual(await gateway.maintenance(),{complete:true});
  const overdue=await timed.drain();
  assert.equal(overdue.gateway_state,'delivery_unconfirmed',JSON.stringify({overdue,error:timed.gatewayFailure}));
  assert.deepEqual(await deliveryStatus(late),[['payer_and_member','sent','carrier_report_overdue']]);
  await gateway.event(job,'part_delivered',{attempt_id,parts_total,part_index:0});
  await reconcile(timed,late,'payer_and_member','delivered');
  assert.equal(timed.requests.filter(method=>method==='POST').length,1);await timed.complete();
  const interrupted=await makePayment('985569981',archivePhone);await allocateInAdmin(interrupted,archiveMember);
  const absent=await makeWorker({lostReply:false,gatewayFetch:async(url,options)=>{
   if(options.method==='POST')throw Error('fixture crash before reaching OpenSMS');
   return gateway.fetch(url,options);
  }});
  assert.equal((await absent.drain()).outcome,'unknown');
  assert.deepEqual(await deliveryStatus(interrupted),[['payer_and_member','unknown','gateway_unconfirmed']]);
  await f.client.query('UPDATE private.burimunsi_allocation_receipts SET next_check_at=now() WHERE payment_id=$1',[interrupted]);
  assert.equal((await absent.drain()).outcome,'unknown');assert.deepEqual(absent.requests,['POST','GET']);
  assert.equal((await f.client.query('SELECT count(*)::int AS n FROM collect_sms.messages WHERE message_id=$1',[absent.submitted.message_id])).rows[0].n,0);
  await absent.complete();
  await f.client.query("UPDATE private.burimunsi_allocation_receipts SET next_check_at='infinity' WHERE payment_id=$1",[interrupted]);
  await exerciseReceiptSourceProof({client:f.client,group,flow,fullWire,providerOutput,enable,assign,notices,makeWorker,closeDelivery});
  // The public statement cannot attest a closing amount above its page limit.
  const large=uuid(88904),largePhone='+250780000068';
  await f.client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','app',$2)",[large,largePhone]);
  await f.client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,large]);
  await enable(large,largePhone);
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf,member_id)
    SELECT 'receipt-limit-'||n,$1,'wallet','mtn','incoming',1,$2 FROM generate_series(1,100100) n`,[group,large]);
  const tooLarge=await makePayment('985560008',largePhone);await assign(tooLarge,large);
  assert.deepEqual((await notices(tooLarge)).map(r=>r.balance),[null]);
  await assert.rejects(owner(sql=>readMemberPaymentStatement(sql,group,large,{offset:0})),e=>e.code==='member_statement_scope_too_large');
 });
 await t.test('standalone native paging uses the pinned driver beyond 100,000 group payments',async()=>{
  const fixtureGroup='native-large-fixture';
  await f.client.query("INSERT INTO private.burimunsi_scopes VALUES($1,'wallet',NULL)",[fixtureGroup]);
  await f.client.query('INSERT INTO app.memberships VALUES($1,$2,1)',[fixtureGroup,differentMember]);
  await f.client.query(`INSERT INTO burimunsi.payments(id,collection_id,receiving_account_id,provider,direction,amount_rwf,
    provider_reference,occurred_at,member_id)
    SELECT 'native-'||n,$1,'wallet','mtn',CASE WHEN n%2=0 THEN 'outgoing' ELSE 'incoming' END,n%11+1,
      'N'||n,'2026-05-04T18:00Z'::timestamptz+n*interval '1 second',CASE WHEN n<=2 THEN $2 END
      FROM generate_series(1,100001) n`,[fixtureGroup,differentMember]);
  const socket=f.cluster.socket,port=String(f.cluster.port),endpoint=socket+'/.s.PGSQL.'+port;
  const root=new URL('../../../',import.meta.url);
  const lock=fileURLToPath(new URL('supabase/functions/deno.lock',root));
  const entry=fileURLToPath(new URL('supabase/tests/burimunsi/canonical-payment-pages.mjs',root));
  const result=execFileSync(process.env.DENO_BIN??'deno',['run','--no-prompt','--node-modules-dir=none','--lock='+lock,
    '--frozen','--cached-only','--allow-read='+f.cluster.root,'--allow-env','--allow-net=unix:'+endpoint,'--allow-write='+endpoint,
    entry,socket,port,differentMember],{encoding:'utf8',timeout:90000});
  assert.match(result,/PASS postgres.js 3.4.7/);t.diagnostic(result.trim());
 });
});

test('keyed inbox custody returns the original journal under both advisory and all three row locks',async t=>{
 let peer;t.after(async()=>{if(peer)await peer.end();});
 const f=await startPayerFixture(t,{groupId:group,memberId:member,phoneNumber:phone,beforeNoticeMigration:client=>installNativeChain(client,group)});
 const flow=receiptFixture(f),saved=await flow.route('',fullWire()),custody=flow.pageCustody;
 const {object_key:key,object_sha256:hash,principal_user_id:ownerId}=(await f.client.query(
  'SELECT object_key,object_sha256,principal_user_id FROM private.burimunsi_unresolved_observations WHERE source_id=$1',[saved.sourceId])).rows[0];
 const expect={ownerId,purpose:'sms_receipt',entityId:saved.sourceId,plaintextSha256:hash,aad:'sms:'+saved.sourceId+':'+hash};
 const run=nativeRuntime(f.client,group).run('http_collect');
 peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await peer.connect();await peer.query('SET ROLE postgres');
 const tables=['storage_put_intents','storage_objects','storage_payload_reservations'];
 let assertions=0;custody.work.assert=async()=>{assertions++;};
 async function measured(method){
  let queries=0;assertions=0;
  const proof=await run(async tx=>{
   const result=await custody[method]({unsafe:(sql,args)=>{queries++;return tx.unsafe(sql,args);}},key,expect);
   for(const table of tables)await assert.rejects(peer.query('SELECT object_key FROM private.'+table+' WHERE object_key=$1 FOR UPDATE NOWAIT',[key]),{code:'55P03'});
   const locks=(await peer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,7346369)) AS key, pg_try_advisory_xact_lock(hashtextextended($2,7346370)) AS owner',[key,ownerId])).rows;
   assert.deepEqual(locks,[{key:false,owner:false}]);
   return result;
  });
  return {proof,queries,assertions};
 }
 const prior=await measured('journal'),page=await measured('keyedObservationJournal');
 assert.deepEqual(page.proof,prior.proof);
 assert.deepEqual([prior.queries,prior.assertions,page.queries,page.assertions],[7,15,2,5]);
 const endpoint=f.cluster.socket+'/.s.PGSQL.'+f.cluster.port;
 const driver=fileURLToPath(new URL('./fixtures/burimunsi-keyed-journal-driver.mjs',import.meta.url));
 const lock=fileURLToPath(new URL('../deno.lock',import.meta.url));
 assert.equal(execFileSync('deno',['run','--frozen','--cached-only','--node-modules-dir=none','--lock='+lock,
  '--allow-read','--allow-env','--allow-net=unix:'+endpoint,'--allow-write='+endpoint,driver,f.cluster.socket,String(f.cluster.port)],
  {timeout:15000,encoding:'utf8',input:JSON.stringify({group,key,expect})}).trim(),'verified');
 await f.client.query('UPDATE private.storage_payload_reservations SET sealed_body=NULL WHERE object_key=$1',[key]);
 assert.deepEqual((await measured('keyedObservationJournal')).proof,(await measured('journal')).proof);
 for(const [change,params] of [
  ['INSERT INTO app.privacy_retention_barriers(subject_id) VALUES($1)',[ownerId]],
  ['UPDATE private.storage_objects SET sha256=$2 WHERE object_key=$1',[key,'0'.repeat(64)]],
  ['UPDATE private.storage_put_intents SET upload_unresolved=true WHERE object_key=$1',[key]],
  ['DELETE FROM private.storage_payload_reservations WHERE object_key=$1',[key]],
 ]){
  await f.client.query('BEGIN');
  try{
   await f.client.query(change,params);await f.client.query('SET LOCAL ROLE collect_runtime');
   const tx={unsafe:async(sql,args)=>(await f.client.query(sql,args)).rows};
   await assert.rejects(custody.keyedObservationJournal(tx,key,expect),{code:'posting_evidence_unavailable'});
  }finally{await f.client.query('ROLLBACK');}
 }
 const pid=(await f.client.query('SELECT pg_backend_pid() pid')).rows[0].pid;
 await peer.query('BEGIN');
 let pending;
 try{
  await peer.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7346369))',[key]);
  await peer.query('INSERT INTO private.storage_delete_intents(object_key) VALUES($1)',[key]);
  pending=assert.rejects(run(tx=>custody.keyedObservationJournal(tx,key,expect)),{code:'posting_evidence_unavailable'});
  const deadline=performance.now()+5000;
  while(!(await peer.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',[pid])).rows[0].waiting){
   assert.ok(performance.now()<deadline,'the page must wait for the original object lock');
   await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.equal((await peer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,7346370)) AS acquired',[ownerId])).rows[0].acquired,true);
  await peer.query('COMMIT');
 }finally{await peer.query('ROLLBACK');if(pending)await pending;}
});

test('the page custody barrier verifies all ten journals in two statements after ordered advisory acquisition',async t=>{
 let peer;t.after(async()=>{if(peer)await peer.end();});
 const f=await startPayerFixture(t,{groupId:group,memberId:member,phoneNumber:phone,beforeNoticeMigration:client=>installNativeChain(client,group)});
 const flow=receiptFixture(f),targets=[],inputs=[];
 for(let i=0;i<10;i++){
  const input={...fullWire(),rawBody:`You have received 1,000 RWF from Example Payer. FT Id: 1234510${i}.`,requestId:randomUUID(),sourceKey:sha('page-key '+i)};
  inputs.push(input);
  const {sourceId}=await flow.route('',input);
  const {object_key:key,object_sha256:hash,principal_user_id:ownerId}=(await f.client.query(
   'SELECT object_key,object_sha256,principal_user_id FROM private.burimunsi_unresolved_observations WHERE source_id=$1',[sourceId])).rows[0];
  targets.push({key,expect:{ownerId,purpose:'sms_receipt',entityId:sourceId,plaintextSha256:hash,aad:'sms:'+sourceId+':'+hash}});
 }
 const run=nativeRuntime(f.client,group).run('http_collect'),custody=flow.pageCustody;
 peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await peer.connect();await peer.query('SET ROLE postgres');
 const prior=await run(async tx=>{
  const saved=[];for(const {key,expect} of targets)saved.push(await custody.keyedObservationJournal(tx,key,expect));
  return saved;
 });
 let assertions=0,queries=0;custody.work.assert=async()=>{assertions++;};
 await run(async tx=>{
  const actual=await custody.keyedObservationJournals({unsafe:(sql,params)=>{queries++;return tx.unsafe(sql,params);}},targets);
  assert.deepEqual(actual,prior);
  for(const table of ['storage_put_intents','storage_objects','storage_payload_reservations']){
   for(const {key} of targets)await assert.rejects(peer.query('SELECT object_key FROM private.'+table+' WHERE object_key=$1 FOR UPDATE NOWAIT',[key]),{code:'55P03'});
  }
  for(const {key,expect} of targets){
   const [lock]=(await peer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,7346369)) AS key,pg_try_advisory_xact_lock(hashtextextended($2,7346370)) AS owner',[key,expect.ownerId])).rows;
   assert.deepEqual(lock,{key:false,owner:false});
  }
 });
 assert.deepEqual({queries,assertions},{queries:2,assertions:14});
 const endpoint=f.cluster.socket+'/.s.PGSQL.'+f.cluster.port;
 const driver=fileURLToPath(new URL('./fixtures/burimunsi-keyed-journal-driver.mjs',import.meta.url));
 const lock=fileURLToPath(new URL('../deno.lock',import.meta.url));
 assert.equal(execFileSync('deno',['run','--frozen','--cached-only','--node-modules-dir=none','--lock='+lock,
  '--allow-read','--allow-env','--allow-net=unix:'+endpoint,'--allow-write='+endpoint,driver,f.cluster.socket,String(f.cluster.port)],
  {timeout:15000,encoding:'utf8',input:JSON.stringify({group,...targets[0],targets})}).trim(),'verified');
 const page=inputs.map(i=>({sourceKey:i.sourceKey,bodySha256:sha(i.rawBody),rawSender:i.rawSender,
  serviceCentreAt:i.serviceCentreAt,inboxReceivedAt:i.inboxReceivedAt,subscriptionId:i.subscriptionId}));
 const replay=()=>flow.route('/reconcile-batch',{items:page,includeProcessing:true});
 assert.deepEqual((await replay()).items.map(x=>x.sourceId),targets.map(t=>t.expect.entityId));
 assert.deepEqual(await replay(),await replay());
 const [{pid}]=(await f.client.query('SELECT pg_backend_pid() AS pid')).rows;
 await peer.query('BEGIN');let blocked;
 try{
  const last=targets.at(-1).key;
  await peer.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7346369))',[last]);
  await peer.query('INSERT INTO private.storage_delete_intents(object_key) VALUES($1)',[last]);
  blocked=assert.rejects(run(tx=>custody.keyedObservationJournals(tx,targets)),{code:'posting_evidence_unavailable'});
  const until=performance.now()+5000;
  while(!(await peer.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',[pid])).rows[0].waiting){
   assert.ok(performance.now()<until);await new Promise(r=>setTimeout(r,5));
  }
  assert.equal((await peer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,7346369)) AS acquired',[targets[0].key])).rows[0].acquired,false);
  await peer.query('COMMIT');
 }finally{await peer.query('ROLLBACK');if(blocked)await blocked;}
 assert.equal((await f.client.query('SELECT count(*)::int AS n FROM app.payments')).rows[0].n,0);
 t.diagnostic(JSON.stringify({items:inputs.length,oldFinalStatements:20,newFinalStatements:queries,oldFinalWorkChecks:50,newFinalWorkChecks:14}));
});

test('ordinary Android replay posts once, explicitly suppresses the masked payer and delivers the fully proven payer obligation to scoped Admin',async t=>{
 const maskedUploads=await phoneWire(process.env.BURIMUNSI_MASKED_WIRE,masked);
 const fullUploads=await phoneWire(process.env.BURIMUNSI_FULL_WIRE,fullWire());
 const f=await startPayerFixture(t,{groupId:group,memberId:member,phoneNumber:phone,enabledAgo:86400000,
  beforeNoticeMigration:client=>installNativeChain(client,group)});
 await f.client.query('UPDATE app.users SET full_name=$1 WHERE id=$2',['EXAMPLE',member]);
 await f.client.query("INSERT INTO app.admin_grants VALUES('principal','sms.read'),('principal','payments.read')");
 await f.client.query("INSERT INTO private.burimunsi_operator_approvals VALUES($1,'principal','admin',true,ARRAY['records.read','sms.read'],NULL,'admin')",[group]);
 const flow=receiptFixture(f),sources=[],proofs=[],timeline=[],start=performance.now();
 const mark=(receipt,stage)=>timeline.push({receipt,stage,elapsedMs:Number((performance.now()-start).toFixed(3))});
 const startedAt=new Date().toISOString();
 for(const [uploads,ref] of [[fullUploads,'987654322'],[maskedUploads,'987654321']]){
  const [input,replay]=uploads;
  mark(ref,'receive');assert.deepEqual(validateObservationInput(input),input);mark(ref,'normalize');
  const retained=await flow.route('',input),resent=await flow.route('',replay);
  assert.equal(retained.status,'source_unresolved');assert.equal(retained.financialEffects,0);assert.deepEqual(resent,retained);mark(ref,'retain_and_replay');
  const proof={sourceKey:input.sourceKey,bodySha256:sha(input.rawBody),rawSender:input.rawSender,serviceCentreAt:input.serviceCentreAt,
   inboxReceivedAt:input.inboxReceivedAt,subscriptionId:input.subscriptionId};
  proofs.push(proof);
  const page=await flow.route('/reconcile-batch',{items:[proof]});
  assert.deepEqual(page.items,[{sourceKey:input.sourceKey,state:'matched',sourceId:retained.sourceId}]);
  const pending=await flow.route('/reconcile-batch',{items:[proof],includeProcessing:true});
  assert.equal(pending.items[0].processingStatus,'pending');
  flow.provider(input.rawBody);
  assert.deepEqual(await flow.parser.process(retained.sourceId),{state:'completed',relation:'accepted'});
  assert.deepEqual(await flow.parser.process(retained.sourceId),{state:'completed'});mark(ref,'parsed');
  assert.equal((await flow.route('/processing-status',{sourceIds:[retained.sourceId]})).statuses[0].status,'parsed');
  assert.deepEqual(await flow.ledger.process(retained.sourceId),{state:'posted'});
  mark(ref,'posted');assert.deepEqual(await flow.ledger.process(retained.sourceId),{state:'already_posted'});
  const rows=(await f.client.query(`SELECT p.id AS payment_id,l.id AS ledger_id,s.member_balance_after_minor AS balance
   FROM private.burimunsi_auto_sms_jobs j JOIN app.momo_transactions t ON t.id=j.transaction_id
   JOIN app.momo_financial_links f ON f.transaction_id=t.id JOIN app.payments p ON p.id=f.payment_id
   JOIN app.ledger_entries l ON l.payment_id=p.id AND l.kind='contribution'
   JOIN app.contribution_posting_snapshots s ON s.ledger_entry_id=l.id
   WHERE j.source_id=$1 AND t.provider_transaction_id=$2 AND p.member_id=$3 AND p.amount_minor=1000`,[retained.sourceId,ref,member])).rows;
  assert.equal(rows.length,1);sources.push({...rows[0],source:retained.sourceId,ref});
  const obligations=(await f.client.query('SELECT disposition FROM private.burimunsi_payment_sms_obligations WHERE payment_id=$1 AND ledger_entry_id=$2',[rows[0].payment_id,rows[0].ledger_id])).rows;
  assert.equal(obligations.length,1);if(ref==='987654322')assert.equal(obligations[0].disposition,'eligible');mark(ref,'notice_'+obligations[0].disposition);
 }
 const byPhone=proofs.toSorted((a,b)=>Date.parse(a.inboxReceivedAt)-Date.parse(b.inboxReceivedAt)),latest=byPhone.at(-1).sourceKey;
 const check={runId:randomUUID(),expectedConsentGeneration:1,state:'checking',candidateCount:0,missingCount:0,pendingCount:0,
  phoneLatestKey:null,parsedLatestKey:null,collectionRevision:null};
 await flow.route('/inbox-check',check);
 const verifiedPage=await flow.route('/reconcile-batch',{runId:check.runId,items:byPhone,includeProcessing:true});
 assert.deepEqual(verifiedPage.items,byPhone.map(item=>({sourceKey:item.sourceKey,state:'matched',
  sourceId:sources[proofs.indexOf(item)].source,processingStatus:'parsed'})));
 const census=await flow.route('/reconcile-verified-status');
 assert.equal(census.recordedCount,2);
 await flow.route('/inbox-check',{...check,state:'verified',candidateCount:2,phoneLatestKey:latest,parsedLatestKey:latest,collectionRevision:census.revision});
 const adminInbox=await f.rpc('burimunsi_observation_admin_inbox_check',[group],['text'],'http_admin');
 assert.equal(adminInbox.state,'verified');assert.equal(adminInbox.headsMatch,true);mark('both','verified_phone_and_parsed_heads');
 const worker=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,applicationId:f.app});
 t.after(()=>worker.complete());
 const first=await worker.drain();assert.equal(first.processed,1);
 assert.equal(worker.submitted.to,phone);assert.match(worker.submitted.text,/1[ ,.\u00a0]?000/);
 assert.equal(Number(sources[0].balance),1000);assert.equal(Number(sources[1].balance),2000);
 assert.doesNotMatch(worker.submitted.text,/2[ ,.\u00a0]?000/);
 assert.deepEqual(worker.requests,['POST']);
 const attempt=(await f.client.query('SELECT attempt_id,message_id,payment_id,ledger_entry_id FROM private.burimunsi_payment_sms_deliveries')).rows;
 assert.equal(attempt.length,1);assert.equal(attempt[0].payment_id,sources[0].payment_id);assert.equal(attempt[0].ledger_entry_id,sources[0].ledger_id);
 assert.equal(attempt[0].message_id,worker.submitted.message_id);
 mark('987654322','submit_lost_response');await worker.carrierDelivered();mark('987654322','simulated_carrier_callback');
 const settled=await worker.drain();assert.equal(settled.gateway_state,'delivered');mark('987654322','provider_confirmed');assert.deepEqual(worker.requests,['POST','GET']);
 assert.equal((await worker.drain()).processed,0);
 const admin=g=>f.rpc('burimunsi_admin_observation_outcomes',[g,sources.map(s=>s.source),true],['text','text[]','boolean'],'http_admin');
 const detail=await admin(group);
 assert.equal(detail.length,2);
 for(const [i,source] of sources.entries()){
  const row=detail.find(item=>item.sourceId===source.source);assert.ok(row,source.source);assert.equal(row.processing,'posted');
  const {rows:[payment]}=await f.client.query('SELECT payment_reference::text FROM app.payments WHERE id=$1',[source.payment_id]);
  assert.equal(row.paymentReference,payment.payment_reference);
  assert.equal(row.payerStatus,i===0?'delivered':'suppressed');
 }
 await assert.rejects(()=>admin('unowned-collection'),{code:'42501'});mark('both','scoped_admin_outcomes');
 if(process.env.BURIMUNSI_CHAIN_PROOF){
  const proof={startedAt,environment:'Isolated PG17 with synthetic member and object storage, deterministic provider extraction, simulated SMS gateway and carrier multipart callback.',
   handsetInputs:process.env.BURIMUNSI_MASKED_WIRE&&process.env.BURIMUNSI_FULL_WIRE?'Two saved Android emulator inbox captures, uploaded twice each.':'Clocked synthetic regression inputs.',
   timeBasis:'Monotonic milliseconds since these saved inputs entered the isolated test. Handset acquisition and physical-network time are outside this clock.',
   receipts:sources.map(({ref,source,payment_id,ledger_id,balance},i)=>({syntheticProviderReference:ref,creditedOnce:true,
    sourceSha256:sha(source),paymentSha256:sha(payment_id),ledgerSha256:sha(ledger_id),postBalanceRwf:Number(balance),
    notice:detail.find(d=>d.sourceId===source).payerStatus})),gatewayRequests:worker.requests,adminScopeCheck:'denied other group',
   inbox:{state:adminInbox.state,headsMatch:adminInbox.headsMatch,candidateCount:adminInbox.candidateCount,missingCount:adminInbox.missingCount,pendingCount:adminInbox.pendingCount},
   stages:timeline};
  await writeFile(process.env.BURIMUNSI_CHAIN_PROOF,JSON.stringify(proof,null,2)+'\n',{mode:0o600});
 }
});

test('two Admin receipt sources concurrently reporting the same network transfer post one ledger credit and create one payer SMS',async t=>{
 let peer;t.after(async()=>{if(peer)await peer.end();});
 const f=await startPayerFixture(t,{groupId:group,memberId:member,phoneNumber:phone,enabledAgo:86400000,
  beforeNoticeMigration:client=>installNativeChain(client,group)});
 await installHandsetInventory(f.client);
 peer=new pg.Client({host:f.cluster.socket,port:f.cluster.port,database:'postgres',user:f.cluster.initialUser});
 await peer.connect();await peer.query('SET ROLE postgres');
 const first=nativeActor(group),second={...first,accountId:uuid(71),installationId:uuid(72),grantId:uuid(73),sessionId:uuid(74),principalUserId:'fixture-peer'};
 await f.client.query('UPDATE app.users SET full_name=$1 WHERE id=$2',['EXAMPLE',member]);
 await f.client.query("INSERT INTO private.burimunsi_accounts(id,collection_id,active,removed,role,principal_user_id) VALUES($1,$2,true,false,'admin',$3)",[second.accountId,group,second.principalUserId]);
 await f.client.query("INSERT INTO private.burimunsi_device_grants VALUES($1,$2,1,$3,true,'internal_receiver')",[second.grantId,group,second.installationId]);
 await f.client.query('INSERT INTO private.burimunsi_device_accounts VALUES($1,$2,$3)',[second.accountId,second.grantId,group]);
 await f.client.query('INSERT INTO private.burimunsi_observation_consents VALUES($1,$2,$3,$4,1,1,true)',[group,second.accountId,second.installationId,second.grantId]);
 // Full phone/PIN authentication is exercised by the managed-schema fixture.
 // The ledger fixture carries these two authenticated origins through posting.
 for(const actor of [first,second]){
  await f.client.query("INSERT INTO private.burimunsi_sessions VALUES($1,$2,$3,$4,1,$5,$6,1,'phone_pin',false)",
   [actor.sessionId,group,actor.installationId,actor.grantId,actor.accountId,actor.principalUserId]);
  await f.client.query('INSERT INTO private.burimunsi_pin_session_links(native_session_id,collection_id,account_id,principal_user_id,account_version,created_at) VALUES($1,$2,$3,$4,1,1)',
   [actor.sessionId,group,actor.accountId,actor.principalUserId]);
 }
 const ctx=(await f.client.query("SELECT current_setting('fixture.native_context')::jsonb ctx")).rows[0].ctx;
 await peer.query("SELECT set_config('fixture.native_actor',$1,false),set_config('fixture.native_context',$2,false),set_config('fixture.native_profile',$3,false),set_config('burimunsi.collection_id',$4,false)",
  [JSON.stringify(second),JSON.stringify({...ctx,...second}),JSON.stringify(testProfile),group]);
 const one=receiptFixture(f,first),two=receiptFixture({client:peer},second);
 const input=fullWire(),copy={...input,requestId:randomUUID(),sourceKey:sha(second.installationId+input.sourceKey)};
 const [a,b]=await Promise.all([one.route('',input),two.route('',copy)]);
 assert.notEqual(a.sourceId,b.sourceId);
 assert.deepEqual(await Promise.all([one.route('',input),two.route('',copy)]),[a,b]);
 one.provider(input.rawBody);two.provider(copy.rawBody);
 const parsed=await Promise.all([one.parser.process(a.sourceId),two.parser.process(b.sourceId)]);
 assert.deepEqual(parsed.map(x=>x.relation).sort(),['accepted','duplicate']);
 const credited=parsed[0].relation==='accepted'?[one,a]:[two,b],duplicate=parsed[0].relation==='accepted'?[two,b]:[one,a];
 assert.equal((await credited[0].ledger.process(credited[1].sourceId)).state,'posted');
 assert.equal((await credited[0].ledger.process(credited[1].sourceId)).state,'already_posted');
 assert.equal((await duplicate[0].route('/processing-status',{sourceIds:[duplicate[1].sourceId]})).statuses[0].status,'duplicate');
 const amounts=(await f.client.query(`SELECT (SELECT count(*)::int FROM app.momo_transactions) transfers,
  (SELECT count(*)::int FROM app.momo_transaction_sources) sources,(SELECT count(*)::int FROM app.payments) payments,
  (SELECT count(*)::int FROM app.ledger_entries WHERE kind='contribution') credits,
  (SELECT sum(amount_minor)::int FROM app.ledger_entries WHERE kind='contribution') credited,
  (SELECT count(*)::int FROM private.burimunsi_payment_sms_obligations WHERE disposition='eligible') notices`)).rows[0];
 assert.deepEqual(amounts,{transfers:1,sources:2,payments:1,credits:1,credited:1000,notices:1});
 const sms=await openFixturePayerWorker({client:f.client,collectionId:group,enabledAt:f.enabledAt,applicationId:f.app});
 try{
  const submitted=await sms.drain();assert.equal(submitted.processed,1);assert.deepEqual(sms.requests,['POST']);assert.equal(sms.submitted.to,phone);
  const admin=()=>f.rpc('burimunsi_admin_observation_outcomes',[group,[a.sourceId,b.sourceId],true],['text','text[]','boolean'],'http_admin');
  const checkNotice=async expected=>{
   const entry=(await admin()).find(row=>row.sourceId===credited[1].sourceId);assert.equal(entry.payerStatus,expected);
  };
  await f.client.query("INSERT INTO app.admin_grants VALUES('principal','sms.read'),('principal','payments.read')");
  await f.client.query("INSERT INTO private.burimunsi_operator_approvals VALUES($1,'principal','admin',true,ARRAY['records.read','sms.read'],NULL,'admin')",[group]);
  await checkNotice('unknown');
  await sms.carrierDelivered();assert.equal((await sms.drain()).gateway_state,'delivered');assert.equal((await sms.drain()).processed,0);
  assert.deepEqual(sms.requests,['POST','GET']);await checkNotice('delivered');
  await t.test('isolated legacy ledger restore keeps the one positive credit and cannot dispatch',async t=>{
   const c=f.cluster,target='burimunsi_legacy_restore_fixture',archive=join(c.root,'burimunsi-legacy-synthetic.dump');
   const local=(name,args)=>execFileSync(join(c.bin,name),['-h',c.socket,'-p',String(c.port),'-U',c.initialUser,...args],{
    env:{...c.env,PGCONNECT_TIMEOUT:'3'},timeout:15000,maxBuffer:1048576,stdio:['ignore','pipe','pipe']});
   const custody=async client=>{
    const {rows:ledger}=await client.query(`SELECT id,payment_id,kind,amount_minor::text AS amount,
       currency,evidence_id,reverses_entry_id FROM app.ledger_entries WHERE collection_id=$1 ORDER BY id`,[group]);
    const {rows:[sum]}=await client.query(`SELECT coalesce(sum(amount_minor),0)::text AS amount
       FROM app.ledger_entries WHERE collection_id=$1 AND kind='contribution'`,[group]);
    const {rows:[jobs]}=await client.query(`SELECT count(*)::text AS count FROM collect_sms.messages`);
    return {ledger,sum,jobs};
   };
   const expected=await custody(f.client);
   assert.equal(expected.sum.amount,'1000');
   assert.equal(expected.ledger.length,1);
   assert.equal(expected.ledger[0].kind,'contribution');
   local('pg_dump',['-Fc','-f',archive,'-d','postgres']);
   await f.client.query('CREATE DATABASE '+target+' TEMPLATE template0');
   const restored=new pg.Client({host:c.socket,port:c.port,database:target,user:c.initialUser});
   try {
    local('pg_restore',['--exit-on-error','--single-transaction','-d',target,archive]);
    await restored.connect();
    const {rows:[env]}=await restored.query(`SELECT current_database() AS db,current_setting('data_directory') AS data,
     INET_SERVER_ADDR() IS NULL AS socket_only`);
    assert.deepEqual(env,{db:target,data:c.data,socket_only:true});
    await restored.query("SET ROLE postgres; SET default_transaction_read_only = 'on'");
    assert.deepEqual(await custody(restored),expected);
    assert.deepEqual(sms.requests,['POST','GET']);
    t.diagnostic('Restored historical ledger: exact original evidence and one synthetic RWF 1000 credit; no gateway replay');
   } finally {
    await restored.end();
    await f.client.query('DROP DATABASE '+target);
   }
  });
  async function verifyInbox(flow,inputs){
   const items=inputs.map(v=>({sourceKey:v.sourceKey,bodySha256:sha(v.rawBody),rawSender:v.rawSender,
    serviceCentreAt:v.serviceCentreAt,inboxReceivedAt:v.inboxReceivedAt,subscriptionId:v.subscriptionId}));
   const run={runId:randomUUID(),expectedConsentGeneration:1,state:'checking',candidateCount:0,missingCount:0,pendingCount:0,
    phoneLatestKey:null,parsedLatestKey:null,collectionRevision:null};
   await flow.route('/inbox-check',run);
   const page=await flow.route('/reconcile-batch',{items,runId:run.runId,includeProcessing:true});
   assert.ok(page.items.every(i=>i.state==='matched'&&['parsed','duplicate'].includes(i.processingStatus)));
   const status=await flow.route('/reconcile-verified-status?scope=installation');assert.equal(status.scope,'verified_installation');
   assert.equal(status.recordedCount,inputs.length);assert.equal(status.hasUnmatchedCanonical,false);
   const latest=inputs.at(-1).sourceKey;
   const checked=await flow.route('/inbox-check',{...run,state:'verified',candidateCount:inputs.length,phoneLatestKey:latest,
    parsedLatestKey:latest,collectionRevision:status.revision});assert.equal(checked.state,'verified');return status;
  }
  const firstHead=await verifyInbox(one,[input]);await verifyInbox(two,[copy]);
  const summary=()=>f.rpc('burimunsi_observation_admin_inbox_check',[group],['text'],'http_admin');
  const both=await summary();
  assert.deepEqual({...both,checkedAt:null},{state:'verified',checkedAt:null,candidateCount:2,missingCount:0,pendingCount:0,headsMatch:true});
  assert.ok(Number.isSafeInteger(both.checkedAt));
  const otherProof={sourceKey:copy.sourceKey,bodySha256:sha(copy.rawBody),rawSender:copy.rawSender,serviceCentreAt:copy.serviceCentreAt,
   inboxReceivedAt:copy.inboxReceivedAt,subscriptionId:copy.subscriptionId};
  assert.equal((await one.route('/reconcile-batch',{items:[otherProof],includeProcessing:true})).items[0].state,'missing');
  const foreignRun=randomUUID();
  await one.route('/inbox-check',{expectedConsentGeneration:1,runId:foreignRun,state:'checking',candidateCount:0,missingCount:0,pendingCount:0,
   phoneLatestKey:null,parsedLatestKey:null,collectionRevision:null});
  await assert.rejects(()=>f.rpc('burimunsi_observation_inbox_page',[foreignRun,JSON.stringify([{key:copy.sourceKey,sourceId:b.sourceId,
   bodySha256:sha(copy.rawBody),inboxReceivedAt:copy.inboxReceivedAt}])],['uuid','jsonb'],'http_collect'),/inbox_source_changed/);
  const origins=(await f.client.query('SELECT account_id,installation_id,principal_user_id FROM private.burimunsi_native_receipt_origins WHERE source_id=ANY($1::text[])',[[a.sourceId,b.sourceId]])).rows;
  for(const actor of [first,second])assert.ok(origins.some(r=>r.account_id===actor.accountId&&r.installation_id===actor.installationId&&r.principal_user_id===actor.principalUserId));
  await verifyInbox(one,[input]);
  const later=new Date(Date.parse(copy.inboxReceivedAt)+1000).toISOString();
  const extra={...copy,requestId:randomUUID(),sourceKey:sha('only second handset'),inboxReceivedAt:later,capturedAt:later,serviceCentreAt:later,
   rawBody:copy.rawBody.replace('987654322','987654329')};
  const retained=await two.route('',extra);assert.equal((await summary()).state,'incomplete');
  assert.deepEqual(await one.route('/reconcile-verified-status?scope=installation'),firstHead);two.provider(extra.rawBody);
  assert.equal((await two.parser.process(retained.sourceId)).relation,'accepted');
  const secondHead=await verifyInbox(two,[copy,extra]);assert.notEqual(secondHead.revision,firstHead.revision);
  assert.deepEqual(await verifyInbox(one,[input]),firstHead);
  const complete=await summary();assert.equal(complete.state,'verified');assert.equal(complete.candidateCount,3);assert.equal(complete.headsMatch,true);
 }finally{await sms.complete();}
});
