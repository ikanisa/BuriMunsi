import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import pg from '../node_modules/pg/lib/index.js';
import {startOwnedPg17} from '../current-pg-transfer/test-support/owned-pg17.mjs';
import {canonicalPaymentChainSql} from './verify-burimunsi-sms-chain.mjs';

test('allocation receipt Admin projections scope both recipients and count verified all-part carrier evidence once per message',async t=>{
  const cluster=await startOwnedPg17({prefix:'collect-pg-transfer-',initialUser:'collect_fixture'});
  const db=new pg.Client({host:cluster.socket,port:cluster.port,database:'postgres',user:cluster.initialUser});
  t.after(async()=>{try{await db.end();}finally{await cluster.close();}});
  await db.connect();
  await db.query(`
    CREATE ROLE postgres SUPERUSER; SET SESSION AUTHORIZATION postgres;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE collect_importer;
    CREATE ROLE collect_runtime; CREATE ROLE collect_sms_runtime;
    CREATE SCHEMA private; CREATE SCHEMA burimunsi; CREATE SCHEMA collect_sms;
    CREATE TABLE private.collect_fence_control(singleton boolean,mode text,project_ref text,epoch int);
    INSERT INTO private.collect_fence_control VALUES(true,'fenced','fixture',1);
    CREATE FUNCTION private._collect_fence_require_operator() RETURNS void LANGUAGE sql AS $$SELECT$$;
    CREATE FUNCTION private.burimunsi_observation_admin_scope(text,boolean) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN
      IF $1 IS DISTINCT FROM 'group-test' OR $2 IS DISTINCT FROM false OR current_setting('fixture.sms',true) IS DISTINCT FROM '1'
        THEN RAISE EXCEPTION 'SMS denied' USING ERRCODE='42501'; END IF;
      RETURN '{"principalId":"operator"}'; END$$;
    CREATE FUNCTION private._burimunsi_assert_browser_sms_payments_read(text) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN IF $1 IS DISTINCT FROM 'group-test' OR current_setting('fixture.payments',true) IS DISTINCT FROM '1'
      THEN RAISE EXCEPTION 'Payments denied' USING ERRCODE='42501'; END IF; END$$;
    CREATE FUNCTION private.assert_actor(text,text,text,bigint,bigint) RETURNS text LANGUAGE plpgsql AS $$
    BEGIN IF $1 IS DISTINCT FROM 'system_health.read' OR current_setting('fixture.health',true) IS DISTINCT FROM '1'
      THEN RAISE EXCEPTION 'Health denied' USING ERRCODE='42501'; END IF; RETURN 'operator'; END$$;
    CREATE TABLE private.burimunsi_scopes(collection_id text); INSERT INTO private.burimunsi_scopes VALUES('group-test');
    CREATE TABLE private.burimunsi_allocation_receipts(payment_id text,collection_id text,recipient_kind text,balance_member_id text,
      status text,reason text,allocated_at timestamptz,application_id text,attempt_id uuid DEFAULT gen_random_uuid(),
      provider_state text,evidence_sha256 text,destination_sha256 text,body_sha256 text,PRIMARY KEY(payment_id,recipient_kind));
    CREATE TABLE burimunsi.payments(id text,collection_id text,direction text DEFAULT 'incoming',member_id text DEFAULT 'synthetic',
      provider_reference text,provider text,receiving_account_id text,allocation_state text DEFAULT 'allocated');
    CREATE TABLE burimunsi.raw_sms(collection_id text);
    CREATE TABLE private.burimunsi_held_observation_sources(source_id text);
    CREATE TABLE private.burimunsi_unresolved_observations(collection_id text,source_id text);
    CREATE TABLE collect_sms.messages(message_id text,application_id text,idempotency_key text,kind text,to_number text,text text,state text);
    CREATE TABLE collect_sms.attempt_evidence(message_id text,parts_total int,delivered_count int);
    INSERT INTO burimunsi.payments(id,collection_id)
      SELECT id,'group-test' FROM unnest(ARRAY['split','combined','partial','late','queued','historical']) t(id)
      UNION ALL SELECT 'foreign','other-group';
    INSERT INTO private.burimunsi_allocation_receipts(payment_id,collection_id,recipient_kind,balance_member_id,status,reason,allocated_at,
      application_id,provider_state,evidence_sha256,destination_sha256,body_sha256)
      SELECT r.payment_id,p.collection_id,r.role,
        CASE WHEN r.role='member' OR p.id='combined' THEN 'synthetic' END,r.status,r.reason,now()-r.age,
        'app',CASE WHEN r.status IN ('delivered','failed') THEN r.status WHEN r.status='sent' THEN 'delivery_unconfirmed' END,
        CASE WHEN r.status IN ('delivered','failed','sent') THEN repeat('b',64) END,
        encode(sha256(convert_to(r.role,'UTF8')),'hex'),encode(sha256(convert_to('synthetic message','UTF8')),'hex')
      FROM (VALUES ('split','payer','delivered',NULL,interval '1 hour'),('split','member','failed','gateway_failed',interval '1 hour'),
        ('combined','payer','delivered',NULL,interval '1 hour'),
        ('partial','payer','delivered',NULL,interval '2 hours'),('partial','member','delivered',NULL,interval '2 hours'),
        ('late','payer','unknown','gateway_unconfirmed',interval '2 hours'),('late','member','sent','carrier_report_overdue',interval '1 hour'),
        ('queued','payer','pending',NULL,interval '20 minutes'),('queued','member','suppressed','member_authority_changed',interval '20 minutes'),
        ('foreign','payer','pending',NULL,interval '3 days')) r(payment_id,role,status,reason,age) JOIN burimunsi.payments p ON p.id=r.payment_id;
    INSERT INTO collect_sms.messages SELECT 'app:allocation:'||attempt_id,'app','allocation:'||attempt_id,'receipt',recipient_kind,
      'synthetic message',status FROM private.burimunsi_allocation_receipts WHERE status='delivered';
    INSERT INTO collect_sms.attempt_evidence SELECT 'app:allocation:'||attempt_id,2,
      CASE WHEN payment_id='partial' AND recipient_kind='payer' THEN 1 ELSE 2 END
      FROM private.burimunsi_allocation_receipts WHERE status='delivered';
    GRANT USAGE ON SCHEMA private TO collect_runtime,anon;`);
  const migration=await readFile(new URL('../../../supabase/migrations/20261129183000_burimunsi_receipt_admin.sql',import.meta.url),'utf8');
  await db.query(migration);
  await db.query("SET ROLE collect_runtime; SET fixture.sms='1'; SET fixture.payments='1'; SET fixture.health='1'");
  const receipts=async(id,group='group-test')=>(await db.query('SELECT private.burimunsi_admin_allocation_receipts($1,$2) AS result',[group,id])).rows[0].result;
  const health=async()=>(await db.query("SELECT private.burimunsi_admin_allocation_sms_health('group-test') AS result")).rows[0].result;
  assert.deepEqual(await receipts('split'),[{recipient:'payer',status:'delivered',reason:null},{recipient:'member',status:'failed',reason:'gateway_failed'}]);
  assert.deepEqual(await receipts('combined'),[{recipient:'payer_and_member',status:'delivered',reason:null}]);
  assert.deepEqual(await receipts('historical'),[]);assert.equal(await receipts('foreign'),null);
  await assert.rejects(()=>receipts('foreign','other-group'),{code:'42501'});
  const lanes=await health();
  assert.deepEqual(lanes.payer.counts,{pending:1,gateway_accepted:0,sent:0,delivered:3,failed:0,unknown:1,suppressed:0,expired:0});
  assert.deepEqual(lanes.member.counts,{pending:0,gateway_accepted:0,sent:1,delivered:2,failed:1,unknown:0,suppressed:1,expired:0});
  assert.deepEqual(lanes.member.reasons,{carrier_report_overdue:1,gateway_failed:1,member_authority_changed:1});
  assert.equal(lanes.payer.unobserved,2);assert.equal(lanes.member.unobserved,0);assert.equal(lanes.member.oldest_pending_seconds,null);
  for(const [age,min] of [[lanes.payer.oldest_pending_seconds,1200],[lanes.payer.oldest_outstanding_seconds,7200],[lanes.member.oldest_outstanding_seconds,3600]])
    assert.ok(age>=min&&age<min+60);
  await db.query("SET fixture.payments='0'");await assert.rejects(()=>receipts('split'),{code:'42501'});
  await db.query("SET fixture.health='0'");await assert.rejects(health,{code:'42501'});
  await db.query("SET fixture.health='1'; SET fixture.payments='1'; SET fixture.sms='0'");
  await assert.rejects(health,{code:'42501'});await assert.rejects(()=>receipts('split'),{code:'42501'});
  await db.query('RESET ROLE; SET ROLE anon');await assert.rejects(()=>receipts('split'),{code:'42501'});await db.query('RESET ROLE');
  const readback=async()=>(await db.query(canonicalPaymentChainSql(true))).rows[0].payments;
  const report=await readback();
  assert.deepEqual([report.carrierConfirmedPayments,report.carrierConfirmedPayerPayments,report.carrierConfirmedMemberPayments,
    report.carrierConfirmedMessages,report.paymentsWithAllReceiptsCarrierConfirmed],[2,2,2,3,1]);
  await db.query("UPDATE collect_sms.messages SET text='other payload' WHERE to_number='member'");
  const mismatch=await readback();assert.equal(mismatch.carrierConfirmedMemberPayments,1);assert.equal(mismatch.carrierConfirmedMessages,2);
  await db.query("DELETE FROM private.burimunsi_allocation_receipts WHERE recipient_kind='member'; ALTER TABLE private.burimunsi_allocation_receipts DROP recipient_kind,DROP balance_member_id");
  const old=await readback();assert.equal(old.carrierConfirmedMemberPayments,0);assert.equal(old.carrierConfirmedPayerPayments,2);
});
