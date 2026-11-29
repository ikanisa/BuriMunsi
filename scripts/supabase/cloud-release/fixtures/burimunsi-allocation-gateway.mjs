import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import pg from '../../node_modules/pg/lib/index.js';

const run = promisify(execFile);
const root = new URL('../../../../', import.meta.url);
const migration = name => readFile(new URL('supabase/migrations/'+name, root), 'utf8');
const appId = 'app_10000000-0000-4000-8000-000000000003';
const appToken = 'synthetic-only-'.repeat(3);
const device = name => 'install-fixture-'+name;
const token = name => 'test-allocation-sender-'+name;
const sha = value => createHash('sha256').update(value).digest('hex');

export async function installAllocationGatewayFixture(client) {
  const {rows:[identity]} = await client.query("SELECT inet_server_addr() IS NULL AS socket,current_setting('cluster_name') AS cluster");
  assert.deepEqual(identity, {socket:true, cluster:'collect_synthetic_fixture'});
  // The earlier parser-only tests use a minimal gateway stand-in. Keep those
  // historical observations, then install the full gateway including event triggers.
  await client.query(`CREATE SCHEMA IF NOT EXISTS auth;
    ALTER TABLE app.assisted_sms_authorizations ADD COLUMN IF NOT EXISTS updated_at text;
    CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY,phone text,phone_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz);
    ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text,ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz;
    CREATE TABLE IF NOT EXISTS private.managed_phone_verifications(challenge_id text PRIMARY KEY,auth_user_id uuid,session_id uuid,user_id text,phone text,verified_at bigint);
    CREATE TABLE IF NOT EXISTS private.auth_principal_links(auth_user_id uuid PRIMARY KEY,user_id text);
    CREATE TABLE IF NOT EXISTS private.supabase_otp_challenges(id text PRIMARY KEY,identity_type text,surface text,identity_value text,delivery_status text,consumed_at bigint,created_at bigint,expires_at bigint);
    CREATE TABLE IF NOT EXISTS app.auth_sessions(id text,user_id text,surface text,revoked_at bigint,expires_at bigint);
    DO $helpers$ BEGIN
      IF to_regprocedure('private.request_claims()') IS NULL THEN
        EXECUTE 'CREATE FUNCTION private.request_claims() RETURNS jsonb LANGUAGE sql AS $$SELECT NULL::jsonb$$'; END IF;
      IF to_regprocedure('private.is_managed_session(uuid,uuid)') IS NULL THEN
        EXECUTE 'CREATE FUNCTION private.is_managed_session(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT false$$'; END IF;
    END $helpers$;`);
  await client.query('ALTER SCHEMA collect_sms RENAME TO fixture_old_sms');
  await client.query(await migration('20261101012503_collect_sms_gateway.sql'));
  await client.query(await migration('20261122043731_collect_sms_helper_paths.sql'));
  await client.query(`CREATE FUNCTION collect_sms.work_assert_write(uuid,bigint,text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
    BEGIN
      IF current_setting('role',true) IS DISTINCT FROM 'collect_sms_runtime' OR current_setting('collect.sms_verified',true) IS DISTINCT FROM 'true'
        OR $1 IS NULL OR $2 IS DISTINCT FROM 1 OR $3 IS DISTINCT FROM repeat('a',64) THEN RAISE insufficient_privilege; END IF;
      RETURN jsonb_build_object('contractVersion',1,'epoch',1,'mode','open');
    END $$;
    GRANT EXECUTE ON FUNCTION collect_sms.work_assert_write(uuid,bigint,text) TO collect_sms_runtime;
    CREATE ROLE fixture_sms_edge LOGIN NOINHERIT;
    GRANT collect_sms_runtime TO fixture_sms_edge;
    INSERT INTO collect_sms.applications(application_id,name,token_hash,allowed_kinds,scopes,created_at)
      SELECT DISTINCT application_id,'Earlier fixture application',md5(application_id),'["receipt"]','["messages:read","messages:write"]',now()::text
      FROM fixture_old_sms.messages WHERE application_id IS NOT NULL;
    -- Supply missing columns only for the existing synthetic provider's terse
    -- historical inserts. Real HTTP submissions set all these gateway fields.
    ALTER TABLE collect_sms.messages ALTER to_number SET DEFAULT '+250788000000',ALTER text SET DEFAULT 'synthetic retained receipt',
      ALTER payload_digest SET DEFAULT 'fixture',ALTER request_digest SET DEFAULT 'fixture',ALTER priority SET DEFAULT 80,
      ALTER not_after SET DEFAULT '2000-01-01T00:00:00.000Z',ALTER available_at SET DEFAULT '2000-01-01T00:00:00.000Z',
      ALTER created_at SET DEFAULT '2000-01-01T00:00:00.000Z',ALTER updated_at SET DEFAULT '2000-01-01T00:00:00.000Z',
      ALTER segments_estimate SET DEFAULT 1;
    INSERT INTO collect_sms.messages(message_id,application_id,kind,idempotency_key,state,text)
      SELECT message_id,application_id,kind,idempotency_key,state,text FROM fixture_old_sms.messages;`);
  await client.query(`INSERT INTO collect_sms.applications(application_id,name,token_hash,allowed_kinds,scopes,created_at)
    VALUES($1,'BuriMunsi fixture',$2,'["receipt"]','["messages:read","messages:write"]',now()::text)
    ON CONFLICT(application_id) DO UPDATE SET token_hash=excluded.token_hash`,[appId,sha(appToken)]);
  await client.query(`INSERT INTO collect_sms.devices(installation_id,name,token_hash,allowed_kinds,ready,created_at)
    VALUES($1,'BuriMunsi fixture sender',$2,'["receipt"]',1,now()::text)`,[device('primary'),sha(token('primary'))]);
}

export async function openAllocationGatewayFixture(f, group) {
  const {socket,port,root:clusterRoot} = f.cluster;
  const endpoint = socket+'/.s.PGSQL.'+port;
  const driver = fileURLToPath(new URL('deploy/collect-sms/test/allocation-gateway-request.fixture.ts',root));
  const lock = fileURLToPath(new URL('supabase/functions/deno.lock',root));
  const send = async (path, key, method='GET', body, headers={}, productMode='standalone') => {
    const input = {path, method, group, appId, productMode, headers:{...headers,authorization:'Bearer '+key,'content-type':'application/json'}, body};
    const {stdout} = await run(process.env.DENO_BIN??'deno',['run','--no-prompt','--node-modules-dir=none','--cached-only',
      '--lock='+lock,'--frozen','--allow-read='+clusterRoot,'--allow-env','--allow-net=unix:'+endpoint,'--allow-write='+endpoint,
      driver,socket,String(port),JSON.stringify(input)],{timeout:20000,encoding:'utf8'});
    const {status,reply} = JSON.parse(stdout);
    return Response.json(reply,{status});
  };
  const request = async(path,key,method,body) => {
    const response = await send(path,key,method,body);
    const reply = await response.json();
    assert.equal(response.ok,true,JSON.stringify({path,status:response.status,reply}));
    return reply;
  };
  const fetch = async(url, options={}) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin,'https://rrlduytparvsjfmegalh.supabase.co');
    assert.ok(parsed.pathname.startsWith('/functions/v1/collect-sms/'));
    const headers = Object.fromEntries(new Headers(options.headers));
    const key = headers.authorization?.replace(/^Bearer /,'');
    return send(parsed.pathname.slice('/functions/v1/collect-sms'.length)+parsed.search,key,options.method??'GET',
      options.body?JSON.parse(options.body):undefined,headers);
  };
  const jobs = (sender='primary') => request('/v1/device/jobs',token(sender));
  const permit = (id,sender='primary') => request('/v1/device/messages/'+encodeURIComponent(id)+'/permit?parts_total=1',token(sender));
  const accept = (job,sender='primary') => request('/v1/device/acceptances',token(sender),'POST',{acceptances:[{
    message_id:job.message_id,assignment_version:job.assignment_version,payload_digest:job.payload_digest,accepted_at:new Date().toISOString(),
  }]});
  const event = (job,type,options={},sender='primary') => request('/v1/device/events',token(sender),'POST',{events:[{
    message_id:job.message_id,assignment_version:job.assignment_version,type,at:new Date().toISOString(),event_id:randomUUID(),...options,
  }]});
  const deliver = async job => {
    const attempt_id = randomUUID();
    await event(job,'handoff_started',{attempt_id,parts_total:1});
    await event(job,'part_sent',{attempt_id,parts_total:1,part_index:0});
    await event(job,'part_delivered',{attempt_id,parts_total:1,part_index:0});
  };
  const delivery = async id => {
    const job = (await jobs()).jobs.find(job=>job.message_id===id);
    assert.ok(job,'assigned original message');
    assert.equal(job.requires_online_permit,true);
    await accept(job);
    assert.equal((await permit(id)).allowed,true);
    await deliver(job);
    return job;
  };
  const verifyGuards = async (payerId,memberId) => {
    const baseline = await migration('20261020134444_collect_curated_platform_baseline.sql');
    const managedBinding = baseline.slice(baseline.indexOf('CREATE FUNCTION private.managed_phone_binding('),baseline.indexOf('CREATE FUNCTION private.record_mfa_projection('));
    assert.ok(managedBinding.includes('JOIN auth.users') && managedBinding.includes('JOIN private.supabase_otp_challenges'));
    const peer = new pg.Client({host:socket,port,database:'postgres',user:f.cluster.initialUser});
    await peer.connect();
    try {
      assert.equal((await peer.query("SELECT current_setting('cluster_name') AS name")).rows[0].name,'collect_synthetic_fixture');
      const prior = (await peer.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname='postgres'")).rows[0];
      const forced = ['app.users','app.assisted_sms_authorizations','app.notification_preferences','app.privacy_retention_barriers',
        'app.memberships','app.sms_receipts','app.momo_parse_attempts','burimunsi.payments','burimunsi.payment_evidence_holds',
        'private.managed_phone_verifications','private.auth_principal_links','private.supabase_otp_challenges'];
      const policies = (await peer.query('SELECT oid::regclass::text AS name,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=ANY($1::regclass[])',[forced])).rows;
      const otherId = appId+':interoperable-fixture';
      const {rows:[bound]} = await peer.query(`SELECT r.balance_member_id AS member,a.phone_verification_challenge_id AS challenge,g.to_number AS phone
        FROM collect_sms.messages g JOIN private.burimunsi_allocation_receipts r ON g.message_id=r.application_id||':allocation:'||r.attempt_id::text
        JOIN app.assisted_sms_authorizations a ON a.collection_id=r.collection_id AND a.recipient_user_id=r.balance_member_id WHERE g.message_id=$1`,[memberId]);
      const principal=randomUUID(),session=randomUUID(),time=Math.floor(Date.now()/1000)-10;
      await peer.query('INSERT INTO auth.users(id,phone,phone_confirmed_at) VALUES($1,$2,now())',[principal,bound.phone]);
      await peer.query('INSERT INTO private.auth_principal_links(auth_user_id,user_id) VALUES($1,$2)',[principal,bound.member]);
      await peer.query(`INSERT INTO private.supabase_otp_challenges(id,identity_type,surface,identity_value,delivery_status,consumed_at,created_at,expires_at)
        VALUES($1,'phone','member',$2,'accepted',$3,$4,$5)`,[bound.challenge,bound.phone,time,time-20,time+120]);
      await peer.query('INSERT INTO private.managed_phone_verifications(challenge_id,auth_user_id,session_id,user_id,phone,verified_at) VALUES($1,$2,$3,$4,$5,$6)',[bound.challenge,principal,session,bound.member,bound.phone,time]);
      await peer.query('ALTER FUNCTION private.managed_phone_binding(text,text,text) RENAME TO fixture_simplified_phone_binding');
      await peer.query('SET ROLE postgres');
      try {await peer.query(managedBinding);} finally {await peer.query('RESET ROLE');}
      try {
        for(const row of policies) await peer.query('ALTER TABLE '+row.name+' ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY');
        await peer.query('ALTER ROLE postgres NOSUPERUSER NOBYPASSRLS');
        const denied = (await peer.query(`SELECT has_function_privilege('anon','collect_sms.burimunsi_allocation_gate(text,text,text,text,text,bigint,text)','EXECUTE') AS anon,
          has_function_privilege('collect_runtime','collect_sms.burimunsi_allocation_gate(text,text,text,text,text,bigint,text)','EXECUTE') AS worker,
          has_function_privilege('collect_sms_runtime','private._burimunsi_allocation_gateway_current(text,text,collect_sms.messages)','EXECUTE') AS raw,
          has_table_privilege('collect_sms_runtime','private.burimunsi_allocation_receipts','SELECT') AS receipts`)).rows[0];
        assert.deepEqual(denied,{anon:false,worker:false,raw:false,receipts:false});
        await peer.query('BEGIN');
        try {
          await peer.query('UPDATE app.assisted_sms_authorizations SET consent_revision=consent_revision+1 WHERE collection_id=$1 AND recipient_user_id=$2',[group,bound.member]);
          await peer.query("SET LOCAL ROLE collect_sms_runtime; SET LOCAL collect.sms_verified='true'");
          await peer.query("SELECT set_config('collect.fence_admission_id',$1,true),set_config('collect.fence_epoch','1',true),set_config('collect.fence_source_sha256',repeat('a',64),true)",[randomUUID()]);
          const refreshed = await peer.query("SELECT collect_sms.burimunsi_allocation_gate($1,$2,$3,$4,NULL,NULL,'refresh') AS result",[device('primary'),sha(token('primary')),group,appId]);
          assert.equal(refreshed.rows[0].result,'refreshed');
          const waiting = (await peer.query('SELECT state,owner_installation_id FROM collect_sms.messages WHERE message_id=$1',[memberId])).rows[0];
          assert.deepEqual(waiting,{state:'cancelled',owner_installation_id:null});
          assert.equal((await peer.query('SELECT state FROM collect_sms.messages WHERE message_id=$1',[payerId])).rows[0].state,'accepted');
        } finally {await peer.query('ROLLBACK');}
        await peer.query(`INSERT INTO collect_sms.devices(installation_id,name,token_hash,allowed_kinds,ready,created_at)
          VALUES($1,'Second test sender',$2,'["receipt"]',1,now()::text)`,[device('secondary'),sha(token('secondary'))]);
        const relevant = rows => rows.filter(job=>[memberId,payerId].includes(job.message_id));
        assert.deepEqual(relevant((await jobs('primary')).jobs),[]);
        assert.deepEqual(relevant((await jobs('secondary')).jobs),[]);
        await peer.query('UPDATE collect_sms.devices SET ready=0 WHERE installation_id=$1',[device('secondary')]);
        assert.deepEqual(relevant((await jobs('primary')).jobs),[], 'offline standby does not elect a new sender');
        await peer.query('UPDATE collect_sms.devices SET ready=1 WHERE installation_id=$1',[device('secondary')]);
        await peer.query('UPDATE collect_sms.applications SET gateway_installation_id=$1 WHERE application_id=$2',[device('primary'),appId]);
        const unrelated = await send('/v1/messages',appToken,'POST',{message_id:otherId,kind:'receipt',to:'+250788000008',
          text:'Synthetic ordinary receipt',not_after:new Date(Date.now()+600000).toISOString()},{'idempotency-key':'interoperable-fixture'});
        assert.equal(unrelated.status,202);
        const second = (await jobs('secondary')).jobs;
        assert.deepEqual(relevant(second),[]);
        assert.ok(second.some(job=>job.message_id===otherId),'a shared ordinary receipt remains eligible');
        const noModeJobs=await send('/v1/device/jobs',token('primary'),'GET',undefined,{},null);
        assert.equal(noModeJobs.status,200);
        assert.deepEqual(relevant((await noModeJobs.json()).jobs),[],'clearing mode cannot release existing BuriMunsi work');
        const assigned = relevant((await jobs('primary')).jobs);
        assert.deepEqual(assigned.map(row=>row.message_id).sort(),[payerId,memberId].sort());
        for (const job of assigned) {
          assert.equal(job.requires_online_permit,true);
          assert.equal((await permit(job.message_id)).allowed,true,'valid FORCE RLS owner permit');
          const noMode=await send('/v1/device/messages/'+encodeURIComponent(job.message_id)+'/permit?parts_total=1',token('primary'),'GET',undefined,{},null);
          assert.equal(noMode.status,200);assert.equal((await noMode.json()).allowed,false);
        }
        const attempts = (await peer.query(`SELECT r.*,g.message_id FROM private.burimunsi_allocation_receipts r JOIN collect_sms.messages g
          ON g.message_id=r.application_id||':allocation:'||r.attempt_id::text WHERE g.message_id=ANY($1::text[])`,[[payerId,memberId]])).rows;
        const memberAttempt = attempts.find(row=>row.message_id===memberId);
        const payerAttempt = attempts.find(row=>row.message_id===payerId);
        const stale = async (message, mutate, expected='withdrawn', override={}) => {
          await peer.query('BEGIN');
          try {
            if(mutate) await mutate();
            await peer.query("SET LOCAL ROLE collect_sms_runtime; SET LOCAL collect.sms_verified='true'");
            await peer.query("SELECT set_config('collect.fence_admission_id',$1,true),set_config('collect.fence_epoch','1',true),set_config('collect.fence_source_sha256',repeat('a',64),true)",[randomUUID()]);
            const values=[device('primary'),override.hash??sha(token('primary')),override.group??group,override.app??appId,message,override.version??1];
            const row=(await peer.query("SELECT collect_sms.burimunsi_allocation_gate($1,$2,$3,$4,$5,$6,'permit') AS result",values)).rows[0];
            assert.equal(row.result,expected);
            const after=(await peer.query('SELECT cancel_requested::int,state FROM collect_sms.messages WHERE message_id=$1',[message])).rows[0];
            assert.equal(after.cancel_requested,expected==='withdrawn'?1:0);
            assert.equal(after.state,'assigned','a refusal after assignment requires a handset cancellation report');
          } finally {await peer.query('ROLLBACK');}
        };
        await stale(memberId,()=>peer.query("UPDATE collect_sms.messages SET text=text||'.' WHERE message_id=$1",[memberId]));
        await stale(memberId,()=>peer.query("UPDATE collect_sms.messages SET payload_digest=repeat('b',64) WHERE message_id=$1",[memberId]));
        await stale(memberId,()=>peer.query("UPDATE collect_sms.messages SET to_number='+250788000009' WHERE message_id=$1",[memberId]));
        await stale(memberId,()=>peer.query("UPDATE private.burimunsi_allocation_receipts SET phone_ownership_key='different-owner' WHERE attempt_id=$1",[memberAttempt.attempt_id]));
        await stale(memberId,()=>peer.query("UPDATE app.assisted_sms_authorizations SET consent_revision=consent_revision+1 WHERE collection_id=$1 AND recipient_user_id=$2",[group,memberAttempt.balance_member_id]));
        await stale(memberId,()=>peer.query('UPDATE auth.users SET phone_confirmed_at=NULL WHERE id=$1',[principal]));
        await stale(memberId,()=>peer.query("UPDATE private.supabase_otp_challenges SET delivery_status='rejected' WHERE id=$1",[bound.challenge]));
        await stale(memberId,()=>peer.query('INSERT INTO app.privacy_retention_barriers(subject_id) VALUES($1)',[memberAttempt.balance_member_id]));
        await stale(payerId,()=>peer.query('UPDATE burimunsi.payments SET payer_sms_destination_sha256=NULL WHERE id=$1',[payerAttempt.payment_id]));
        await stale(memberId,null,'held',{group:randomUUID()});
        await stale(memberId,null,'held',{app:'app_'+randomUUID()});
        await stale(memberId,null,'held',{hash:'f'.repeat(64)});
        await stale(memberId,null,'held',{version:2});
        // Old queued attempts predate the explicit ownership key. Only an
        // unchanged authorization predating the allocation can recover that proof.
        const oldAuthority = async date => {
          await peer.query('UPDATE private.burimunsi_allocation_receipts SET phone_ownership_key=NULL WHERE attempt_id=$1',[memberAttempt.attempt_id]);
          await peer.query('UPDATE app.assisted_sms_authorizations SET updated_at=$3 WHERE collection_id=$1 AND recipient_user_id=$2',[group,memberAttempt.balance_member_id,date]);
        };
        await stale(memberId,()=>oldAuthority('2001-01-01T00:00:00.000Z'),'allow');
        await stale(memberId,()=>oldAuthority('2099-01-01T00:00:00.000Z'));
        await stale(memberId,()=>oldAuthority(null));
        const racing = new pg.Client({host:socket,port,database:'postgres',user:f.cluster.initialUser});
        await racing.connect();
        try {
          await peer.query('BEGIN');await peer.query('SELECT pg_advisory_xact_lock(734636924058501::bigint)');
          await peer.query('UPDATE app.assisted_sms_authorizations SET consent_revision=consent_revision+1 WHERE collection_id=$1 AND recipient_user_id=$2',[group,bound.member]);
          await racing.query("BEGIN; SET LOCAL ROLE collect_sms_runtime; SET LOCAL collect.sms_verified='true'");
          await racing.query("SELECT set_config('collect.fence_admission_id',$1,true),set_config('collect.fence_epoch','1',true),set_config('collect.fence_source_sha256',repeat('a',64),true)",[randomUUID()]);
          const pending = racing.query("SELECT collect_sms.burimunsi_allocation_gate($1,$2,$3,$4,$5,1,'permit') AS result",[device('primary'),sha(token('primary')),group,appId,memberId]);
          const deadline=Date.now()+3500;let waiting=false;
          while(Date.now()<deadline && !waiting) {
            waiting=(await peer.query(`SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND locktype='advisory'
              AND classid=(734636924058501::bigint>>32)::oid AND objid=(734636924058501::bigint&4294967295)::oid) AS waiting`)).rows[0].waiting;
          }
          await peer.query('COMMIT');assert.equal(waiting,true);
          assert.equal((await pending).rows[0].result,'withdrawn','a permit waiting behind withdrawal sees the committed revision');
        } finally {
          await peer.query('ROLLBACK');await racing.query('ROLLBACK');await racing.end();
          await peer.query('UPDATE app.assisted_sms_authorizations SET consent_revision=$3 WHERE collection_id=$1 AND recipient_user_id=$2',[group,bound.member,memberAttempt.consent_revision]);
        }
        await stale(memberId,null,'allow');
        await stale(payerId,null,'allow');
        assert.equal((await peer.query('SELECT count(*)::int AS n FROM collect_sms.attempts WHERE message_id=ANY($1::text[])',[[memberId,payerId]])).rows[0].n,0);
      } finally {
        await peer.query('ALTER ROLE postgres '+(prior.rolsuper?'SUPERUSER':'NOSUPERUSER')+' '+(prior.rolbypassrls?'BYPASSRLS':'NOBYPASSRLS'));
        for (const row of policies) {
          await peer.query('ALTER TABLE '+row.name+(row.relrowsecurity?' ENABLE':' DISABLE')+' ROW LEVEL SECURITY, '+(row.relforcerowsecurity?'FORCE':'NO FORCE')+' ROW LEVEL SECURITY');
        }
        await peer.query('UPDATE collect_sms.applications SET gateway_installation_id=NULL WHERE application_id=$1',[appId]);
        await peer.query('DELETE FROM collect_sms.messages WHERE message_id=$1',[otherId]);
        await peer.query('DELETE FROM collect_sms.devices WHERE installation_id=$1',[device('secondary')]);
        await peer.query('DROP FUNCTION private.managed_phone_binding(text,text,text,text)');
        await peer.query('ALTER FUNCTION private.fixture_simplified_phone_binding(text,text,text) RENAME TO managed_phone_binding');
      }
    } finally {await peer.end();}
  };
  const maintenance = () => request('/fixture/maintenance',token('primary'),'POST');
  return {fetch,jobs,permit,accept,event,deliver,delivery,maintenance,verifyGuards,device,token,appId};
}
