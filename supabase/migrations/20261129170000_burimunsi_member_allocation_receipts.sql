BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
  PERFORM private._collect_fence_require_operator();
  PERFORM pg_advisory_xact_lock(7346371,1);
  PERFORM pg_advisory_xact_lock(7346371,2);
  IF session_user<>'postgres' OR current_user<>'postgres'
    OR NOT EXISTS (SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE)
    OR EXISTS (SELECT FROM collect_ops.jobs_config c JOIN cron.job j ON j.jobid=c.cron_job_id
      WHERE c.singleton AND (c.enabled OR j.active))
    OR EXISTS (SELECT FROM collect_ops.jobs_dispatches WHERE state IN ('awaiting','unconfirmed')) THEN
    RAISE EXCEPTION 'member_receipts_require_drained_release' USING ERRCODE='55000';
  END IF;
END $preflight$;

-- A payment already assigned when this migration runs keeps its original attempt
-- and payload. New allocations can acknowledge two distinct, entitled people.
ALTER TABLE private.burimunsi_allocation_receipts
  DROP CONSTRAINT burimunsi_allocation_receipts_pkey,
  ADD COLUMN recipient_kind text NOT NULL DEFAULT 'payer' CHECK (recipient_kind IN ('payer','member')),
  ADD COLUMN balance_member_id text,
  ADD COLUMN member_authority text CHECK(member_authority IN ('managed','direct')),
  ADD COLUMN consent_revision bigint,
  ADD COLUMN member_balance_rwf numeric(31,0),
  ADD PRIMARY KEY(payment_id,recipient_kind),
  ADD CHECK ((balance_member_id IS NULL)=(member_balance_rwf IS NULL)
    AND (balance_member_id IS NULL)=(consent_revision IS NULL) AND (balance_member_id IS NULL)=(member_authority IS NULL)
    AND (recipient_kind='payer' OR balance_member_id IS NOT NULL)
    AND (balance_member_id IS NULL OR destination_sha256 IS NOT NULL));

-- The existing standalone enrollment attests to phone ownership. The holder
-- must separately choose balance receipts using the private link in their SMS.
CREATE TABLE private.burimunsi_receipt_phone_ownership (
  collection_id text NOT NULL,member_id text NOT NULL,ownership_id uuid NOT NULL,destination_sha256 text NOT NULL CHECK(destination_sha256~'^[a-f0-9]{64}$'),
  PRIMARY KEY(collection_id,member_id)
);
CREATE TABLE private.burimunsi_direct_receipt_preferences (
  collection_id text NOT NULL,member_id text NOT NULL,destination_sha256 text NOT NULL CHECK(destination_sha256~'^[a-f0-9]{64}$'),
  ownership_id uuid NOT NULL,revision bigint NOT NULL CHECK(revision>0),enabled boolean NOT NULL,
  verified_at timestamptz NOT NULL,decision_at timestamptz NOT NULL,consent_evidence_sha256 text NOT NULL CHECK(consent_evidence_sha256~'^[a-f0-9]{64}$'),
  PRIMARY KEY(collection_id,member_id)
);
CREATE TABLE private.burimunsi_receipt_preference_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),digest text NOT NULL UNIQUE CHECK(digest~'^[a-f0-9]{64}$'),
  collection_id text NOT NULL,member_id text NOT NULL,ownership_id uuid NOT NULL,destination_sha256 text NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('enable','disable')),revision bigint NOT NULL CHECK(revision>=0),
  attempt_id uuid UNIQUE REFERENCES private.burimunsi_allocation_receipts(attempt_id),include_in_sms boolean NOT NULL DEFAULT true,expires_at timestamptz NOT NULL,consumed_at timestamptz,revoke_offer_id uuid REFERENCES private.burimunsi_receipt_preference_offers(id),
  CHECK(destination_sha256~'^[a-f0-9]{64}$' AND (purpose='disable' OR attempt_id IS NOT NULL))
);
CREATE TABLE private.burimunsi_receipt_link_key(singleton boolean PRIMARY KEY CHECK(singleton),key_bytes bytea NOT NULL CHECK(octet_length(key_bytes)=32));
INSERT INTO private.burimunsi_receipt_link_key VALUES(true,extensions.gen_random_bytes(32));
ALTER TABLE private.burimunsi_receipt_link_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.burimunsi_receipt_link_key FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_link_key_lookup ON private.burimunsi_receipt_link_key FOR SELECT TO postgres
  USING(current_setting('role',true)='collect_runtime' AND current_setting('collect.edge_verified',true)='true');
CREATE TRIGGER collect_fence_statement_v1 BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON private.burimunsi_receipt_link_key
  FOR EACH STATEMENT EXECUTE FUNCTION private._collect_fence_statement();
ALTER TABLE private.burimunsi_receipt_link_key ENABLE ALWAYS TRIGGER collect_fence_statement_v1;
REVOKE ALL ON private.burimunsi_receipt_link_key FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;
DO $tables$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['burimunsi_receipt_phone_ownership','burimunsi_direct_receipt_preferences','burimunsi_receipt_preference_offers'] LOOP
    EXECUTE format('REVOKE ALL ON private.%I FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime',name);
    EXECUTE format('ALTER TABLE private.%I ENABLE ROW LEVEL SECURITY',name);
    EXECUTE format('ALTER TABLE private.%I FORCE ROW LEVEL SECURITY',name);
    EXECUTE format('CREATE POLICY scoped_receipt_preference ON private.%I TO postgres USING (
      current_setting(''role'',true)=''collect_runtime'' AND current_setting(''collect.edge_verified'',true)=''true''
      AND collection_id=nullif(current_setting(''burimunsi.collection_id'',true),''''))',name);
    EXECUTE format('CREATE TRIGGER collect_fence_statement_v1 BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON private.%I
      FOR EACH STATEMENT EXECUTE FUNCTION private._collect_fence_statement()',name);
    EXECUTE format('ALTER TABLE private.%I ENABLE ALWAYS TRIGGER collect_fence_statement_v1',name);
  END LOOP;
END $tables$;
-- Only the one offer identified by the presented digest is readable before a
-- signed http_admin admission has established its server-selected collection.
CREATE POLICY receipt_offer_lookup ON private.burimunsi_receipt_preference_offers FOR SELECT TO postgres
  USING(current_setting('role',true)='collect_runtime' AND current_setting('collect.edge_verified',true)='true'
    AND digest=nullif(current_setting('burimunsi.receipt_offer_digest',true),''));

CREATE FUNCTION private._burimunsi_receipt_link_token(p_id uuid) RETURNS text
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(extensions.hmac(convert_to('burimunsi.receipt-preference.v1:'||p_id::text,'UTF8'),key_bytes,'sha256'),'hex')
  FROM private.burimunsi_receipt_link_key WHERE singleton
$$;

-- Native reviewed imports, Web reviewed imports and Web single enrollment all
-- write this same attestation only after validating the operator and all required
-- choices. Capture the exact canonical phone in that transaction. General
-- enrollment and roster rows without this event grant no ownership or consent.
CREATE FUNCTION private._burimunsi_attest_receipt_phone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_RELID<>'private.burimunsi_audit'::regclass OR current_setting('role',true) IS DISTINCT FROM 'collect_runtime'
    OR current_setting('collect.edge_verified',true) IS DISTINCT FROM 'true' OR NEW.request_id IS NULL
    OR NEW.collection_id IS DISTINCT FROM current_setting('burimunsi.collection_id',true) THEN RETURN NULL; END IF;
  INSERT INTO private.burimunsi_receipt_phone_ownership(collection_id,member_id,ownership_id,destination_sha256)
    SELECT m.collection_id,u.id,NEW.id,encode(sha256(convert_to(phone.number,'UTF8')),'hex')
    FROM app.memberships m JOIN app.users u ON u.id=m.user_id AND u.member_type='direct' AND u.access_status='active'
    CROSS JOIN LATERAL (SELECT private._burimunsi_payment_sms_phone(u.momo_number) AS number) phone
    WHERE m.collection_id=NEW.collection_id AND m.user_id=NEW.entity_id AND m.active=1 AND phone.number IS NOT NULL
    ON CONFLICT(collection_id,member_id) DO UPDATE SET ownership_id=EXCLUDED.ownership_id,destination_sha256=EXCLUDED.destination_sha256
    WHERE private.burimunsi_receipt_phone_ownership.destination_sha256<>EXCLUDED.destination_sha256;
  RETURN NULL;
END $$;
CREATE TRIGGER burimunsi_attest_receipt_phone AFTER INSERT ON private.burimunsi_audit
  FOR EACH ROW WHEN (NEW.action='burimunsi.members_import.attested') EXECUTE FUNCTION private._burimunsi_attest_receipt_phone();
ALTER TABLE private.burimunsi_audit ENABLE ALWAYS TRIGGER burimunsi_attest_receipt_phone;
REVOKE ALL ON FUNCTION private._burimunsi_attest_receipt_phone() FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;

-- A pre-migration single browser enrollment retains its exact original number
-- and its separately recorded matching attestation. An old import lacking that
-- number-to-attestation binding needs a new reviewed record.
CREATE FUNCTION private._burimunsi_direct_receipt_contact(p_group text,p_member text)
RETURNS TABLE(destination text,digest text,ownership_id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT phone.number,encode(sha256(convert_to(phone.number,'UTF8')),'hex'),coalesce(ownership.ownership_id,verified.request_id)
  FROM app.users u JOIN app.memberships m ON m.collection_id=p_group AND m.user_id=u.id AND m.active=1
  JOIN app.collections g ON g.id=m.collection_id AND g.status='active'
  CROSS JOIN LATERAL (SELECT private._burimunsi_payment_sms_phone(u.momo_number) AS number) phone
  LEFT JOIN private.burimunsi_receipt_phone_ownership ownership ON ownership.collection_id=p_group AND ownership.member_id=u.id
  LEFT JOIN LATERAL (
    SELECT r.request_id,r.response->>'phone' AS number FROM private.burimunsi_command_receipts r
    JOIN private.burimunsi_audit audit ON audit.collection_id=r.collection_id AND audit.actor_id=r.actor_id AND audit.request_id=r.request_id
      AND audit.entity_id=u.id AND audit.action='burimunsi.members_import.attested'
    WHERE ownership.ownership_id IS NULL AND r.collection_id=p_group AND r.operation='burimunsi.browser_member_enrollment' AND r.response->>'id'=u.id
      AND r.response->>'groupId'=p_group AND r.response->'active'='true'::jsonb
    ORDER BY r.created_at DESC,r.request_id DESC LIMIT 1
  ) verified ON verified.number=phone.number
  WHERE u.id=p_member AND u.member_type='direct' AND u.access_status='active' AND phone.number IS NOT NULL
    AND (ownership.destination_sha256=encode(sha256(convert_to(phone.number,'UTF8')),'hex') OR verified.request_id IS NOT NULL)
    AND NOT EXISTS (SELECT FROM app.users other WHERE other.id<>u.id AND (private._burimunsi_payment_sms_phone(other.momo_number)=phone.number
      OR private._burimunsi_payment_sms_phone(other.phone)=phone.number))
    AND NOT EXISTS (SELECT FROM app.notification_preferences n WHERE n.user_id=u.id AND n.payment_updates=0)
    AND NOT EXISTS (SELECT FROM app.assisted_sms_authorizations a WHERE a.collection_id=p_group AND a.recipient_user_id=u.id AND a.enabled=0)
    AND NOT EXISTS (SELECT FROM app.privacy_retention_barriers b WHERE b.subject_id=u.id)
$$;
-- Limit fallback lookups to attested enrollments, including old browser records.
CREATE INDEX burimunsi_receipt_attested_audit ON private.burimunsi_audit(collection_id,entity_id,actor_id,request_id)
  WHERE action='burimunsi.members_import.attested';
CREATE INDEX burimunsi_receipt_member_enrollment ON private.burimunsi_command_receipts
  (collection_id,(response->>'id'),created_at DESC,request_id DESC) WHERE operation='burimunsi.browser_member_enrollment';

CREATE FUNCTION private._burimunsi_make_receipt_offer(p_group text,p_member text,p_owner uuid,p_digest text,p_purpose text,p_revision bigint,p_attempt uuid)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE offer uuid:=gen_random_uuid();token text:=private._burimunsi_receipt_link_token(offer);
BEGIN
  INSERT INTO private.burimunsi_receipt_preference_offers(id,digest,collection_id,member_id,ownership_id,destination_sha256,purpose,revision,attempt_id,expires_at)
    VALUES(offer,encode(sha256(convert_to(token,'UTF8')),'hex'),p_group,p_member,p_owner,p_digest,p_purpose,p_revision,p_attempt,
      clock_timestamp()+CASE WHEN p_purpose='enable' THEN interval '24 hours' ELSE interval '90 days' END);
  RETURN token;
END $$;

CREATE FUNCTION private.burimunsi_redeem_receipt_preference(p_digest text,p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE offer private.burimunsi_receipt_preference_offers%ROWTYPE;pref private.burimunsi_direct_receipt_preferences%ROWTYPE;
  contact record;ack record;current_work private.collect_fence_admissions%ROWTYPE;
  at_time timestamptz:=clock_timestamp();reply jsonb:='{"status":"unavailable"}';
  prev_group text:=current_setting('burimunsi.collection_id',true);prev_inbox text:=current_setting('burimunsi.inbox_frame',true);
  prev_lookup text:=current_setting('burimunsi.receipt_offer_digest',true);new_revision bigint;revoke_token text;
BEGIN
  PERFORM private._collect_fence_require_runtime();
  current_work:=private._collect_fence_admission(nullif(current_setting('collect.fence_admission_id',true),'')::uuid,
    nullif(current_setting('collect.fence_epoch',true),'')::bigint,current_setting('collect.fence_source_sha256',true));
  IF current_work.kind IS DISTINCT FROM 'http_admin' THEN RAISE insufficient_privilege; END IF;
  IF p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR p_action IS NULL OR p_action NOT IN ('enable','disable') THEN RETURN reply; END IF;
  PERFORM set_config('burimunsi.receipt_offer_digest',p_digest,true);
  <<redeem>>
  BEGIN
    SELECT * INTO offer FROM private.burimunsi_receipt_preference_offers WHERE digest=p_digest AND purpose=p_action;
    IF NOT FOUND OR offer.expires_at<=at_time THEN EXIT redeem; END IF;
    PERFORM private.collect_fence_assert_write(current_work.admission_id,current_work.epoch,current_work.source_sha256);
    PERFORM pg_advisory_xact_lock(734636924058501::bigint);
    PERFORM set_config('burimunsi.collection_id',offer.collection_id,true),set_config('burimunsi.inbox_frame','1',true);
    SELECT * INTO STRICT offer FROM private.burimunsi_receipt_preference_offers WHERE digest=p_digest FOR UPDATE;
    at_time:=clock_timestamp();
    IF offer.expires_at<=at_time THEN EXIT redeem; END IF;
    SELECT * INTO pref FROM private.burimunsi_direct_receipt_preferences WHERE collection_id=offer.collection_id AND member_id=offer.member_id FOR UPDATE;
    -- A committed response can be lost. Replay only its original result while
    -- the same decision, recipient and ownership are current. Never re-enable here.
    IF offer.consumed_at IS NOT NULL THEN
      IF pref.revision=offer.revision+1 AND pref.destination_sha256=offer.destination_sha256 THEN
        IF p_action='enable' AND pref.enabled AND EXISTS (
          SELECT FROM private._burimunsi_direct_receipt_contact(offer.collection_id,offer.member_id) c
          WHERE c.digest=pref.destination_sha256 AND c.ownership_id=pref.ownership_id) THEN
          SELECT private._burimunsi_receipt_link_token(o.id) INTO revoke_token FROM private.burimunsi_receipt_preference_offers o
            WHERE o.id=offer.revoke_offer_id AND o.consumed_at IS NULL AND o.expires_at>at_time;
          IF FOUND THEN reply:=jsonb_build_object('status','enabled','revoke_token',revoke_token); END IF;
        ELSIF p_action='disable' AND NOT pref.enabled THEN reply:='{"status":"disabled"}'; END IF;
      END IF;
      EXIT redeem;
    END IF;
    IF coalesce(pref.revision,0)<>offer.revision THEN EXIT redeem; END IF;
    IF p_action='enable' THEN
      SELECT * INTO contact FROM private._burimunsi_direct_receipt_contact(offer.collection_id,offer.member_id);
      IF NOT FOUND OR contact.digest<>offer.destination_sha256 OR contact.ownership_id<>offer.ownership_id THEN EXIT redeem; END IF;
      SELECT c.destination,c.reason,p.member_id,r.body_sha256,r.destination_sha256 INTO ack FROM private.burimunsi_allocation_receipts r
        JOIN burimunsi.payments p ON p.collection_id=r.collection_id AND p.id=r.payment_id
        CROSS JOIN LATERAL private._burimunsi_allocation_contact(r.collection_id,r.payment_id) c
        WHERE r.attempt_id=offer.attempt_id AND r.collection_id=offer.collection_id AND r.recipient_kind='payer';
      IF NOT FOUND OR ack.reason IS NOT NULL OR ack.body_sha256 IS NULL OR ack.member_id IS DISTINCT FROM offer.member_id
        OR ack.destination IS DISTINCT FROM contact.destination OR ack.destination_sha256 IS DISTINCT FROM contact.digest THEN EXIT redeem; END IF;
    ELSIF pref.enabled IS DISTINCT FROM true OR pref.destination_sha256<>offer.destination_sha256 THEN EXIT redeem;
    END IF;
    new_revision:=offer.revision+1;
    INSERT INTO private.burimunsi_direct_receipt_preferences(collection_id,member_id,destination_sha256,ownership_id,revision,enabled,verified_at,decision_at,consent_evidence_sha256)
      VALUES(offer.collection_id,offer.member_id,offer.destination_sha256,offer.ownership_id,new_revision,p_action='enable',
        coalesce(CASE WHEN p_action='disable' THEN pref.verified_at END,at_time),at_time,
        encode(sha256(convert_to(jsonb_build_array('burimunsi.receipt-preference.v1',offer.id,offer.collection_id,offer.member_id,offer.ownership_id,offer.destination_sha256,p_action,new_revision)::text,'UTF8')),'hex'))
      ON CONFLICT(collection_id,member_id) DO UPDATE SET destination_sha256=EXCLUDED.destination_sha256,ownership_id=EXCLUDED.ownership_id,
        revision=EXCLUDED.revision,enabled=EXCLUDED.enabled,verified_at=EXCLUDED.verified_at,decision_at=EXCLUDED.decision_at,
        consent_evidence_sha256=EXCLUDED.consent_evidence_sha256;
    IF p_action='enable' THEN
      revoke_token:=private._burimunsi_make_receipt_offer(offer.collection_id,offer.member_id,offer.ownership_id,offer.destination_sha256,'disable',new_revision,NULL);
      reply:=jsonb_build_object('status','enabled','revoke_token',revoke_token);
    ELSE reply:='{"status":"disabled"}'; END IF;
    UPDATE private.burimunsi_receipt_preference_offers SET consumed_at=at_time,
      revoke_offer_id=(SELECT o.id FROM private.burimunsi_receipt_preference_offers o
        WHERE o.digest=encode(sha256(convert_to(revoke_token,'UTF8')),'hex')) WHERE id=offer.id;
  END redeem;
  PERFORM set_config('burimunsi.collection_id',coalesce(prev_group,''),true),set_config('burimunsi.inbox_frame',coalesce(prev_inbox,''),true),
    set_config('burimunsi.receipt_offer_digest',coalesce(prev_lookup,''),true);
  RETURN reply;
END $$;
REVOKE ALL ON FUNCTION private._burimunsi_receipt_link_token(uuid),private._burimunsi_direct_receipt_contact(text,text),
  private._burimunsi_make_receipt_offer(text,text,uuid,text,text,bigint,uuid),private.burimunsi_redeem_receipt_preference(text,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION private.burimunsi_redeem_receipt_preference(text,text) TO collect_runtime;

-- Reuse the member's group-specific contribution receipt opt-in and phone proof
-- from notification_operator_consent. A roster or payer number alone cannot
-- authorize disclosure. Recheck all member statement inputs for evidence holds.
CREATE FUNCTION private._burimunsi_allocation_member_contact(p_group text,p_member text,p_payment text)
RETURNS TABLE(destination text,digest text,revision bigint,authority text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $contact$
  WITH authorized AS (
  SELECT u.phone,a.destination_sha256,a.consent_revision,'managed'::text
  FROM app.users u JOIN app.memberships m ON m.user_id=u.id AND m.collection_id=p_group AND m.active=1
  JOIN app.collections g ON g.id=m.collection_id AND g.status='active'
  JOIN app.assisted_sms_authorizations a ON a.collection_id=m.collection_id AND a.recipient_user_id=m.user_id
  LEFT JOIN app.notification_preferences n ON n.user_id=u.id
  WHERE u.id=p_member AND u.member_type='app' AND u.access_status='active'
    AND coalesce(n.payment_updates,1)=1 AND a.enabled=1 AND a.consent_revision>0
    AND u.phone=private._burimunsi_payment_sms_phone(u.phone)
    AND a.destination_sha256=encode(sha256(convert_to(u.phone,'UTF8')),'hex')
    AND a.phone_verification_challenge_id IS NOT NULL
    AND private.managed_phone_binding(u.id,a.phone_verification_challenge_id,u.phone)
    AND NOT EXISTS (SELECT FROM app.users other WHERE other.id<>u.id AND other.phone=u.phone)
    AND NOT EXISTS (SELECT FROM app.privacy_retention_barriers b WHERE b.subject_id=u.id)
  UNION ALL
  SELECT d.destination,d.digest,a.revision,'direct'::text FROM private._burimunsi_direct_receipt_contact(p_group,p_member) d
  JOIN private.burimunsi_direct_receipt_preferences a ON a.collection_id=p_group AND a.member_id=p_member
    AND a.enabled AND a.destination_sha256=d.digest AND a.ownership_id=d.ownership_id
  )
  SELECT * FROM authorized WHERE true
    AND EXISTS (SELECT FROM burimunsi.payments p JOIN app.sms_receipts s ON s.id=p.sms_source_id
      JOIN app.momo_parse_attempts a ON a.raw_sms_id=s.id AND a.source_body_sha256=s.body_sha256 AND a.outcome='accepted'
      WHERE p.collection_id=p_group AND p.id=p_payment AND p.member_id=p_member AND p.direction='incoming'
        AND a.output_json::jsonb->>'event_kind'='incoming_receipt' AND a.output_json::jsonb->>'payment_outcome'='successful')
    AND NOT EXISTS (SELECT FROM burimunsi.payment_evidence_holds h JOIN burimunsi.payments p
      ON p.id=h.payment_id AND p.collection_id=h.collection_id
      WHERE p.collection_id=p_group AND p.member_id=p_member)
$contact$;
REVOKE ALL ON FUNCTION private._burimunsi_allocation_member_contact(text,text,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;

CREATE OR REPLACE FUNCTION private._burimunsi_allocation_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE member_contact record; direct_contact record; payer record; balance numeric; same_recipient boolean:=false;
  receipt_id uuid;preference_revision bigint;
  previous_inbox text:=current_setting('burimunsi.inbox_frame',true);
  recorded_at timestamptz:=clock_timestamp();
BEGIN
  IF TG_RELID <> 'burimunsi.payments'::regclass OR current_setting('role',true) IS DISTINCT FROM 'collect_runtime'
    OR current_setting('collect.edge_verified',true) IS DISTINCT FROM 'true'
    OR NEW.collection_id IS DISTINCT FROM current_setting('burimunsi.collection_id',true) THEN
    RAISE EXCEPTION 'allocation_receipt_scope_required' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('burimunsi.inbox_frame','1',true);
  SELECT * INTO member_contact FROM private._burimunsi_allocation_member_contact(NEW.collection_id,NEW.member_id,NEW.id);
  IF FOUND THEN
    -- Same complete, bounded, signed RWF closing balance as readMemberPaymentStatement.
    -- Allocation locks the membership before recording incoming AND outgoing movements.
    SELECT sum(net) INTO balance FROM (
      SELECT CASE WHEN p.direction='incoming' THEN p.amount_rwf ELSE -p.amount_rwf END AS net
      FROM burimunsi.payments p WHERE p.collection_id=NEW.collection_id AND p.member_id=NEW.member_id
      LIMIT 100101
    ) movements HAVING count(*) BETWEEN 1 AND 100100;
    SELECT * INTO payer FROM private._burimunsi_allocation_contact(NEW.collection_id,NEW.id);
    same_recipient:=payer.destination IS NOT DISTINCT FROM member_contact.destination;
    IF balance IS NOT NULL AND (NOT same_recipient OR payer.reason IS NULL) THEN
      INSERT INTO private.burimunsi_allocation_receipts(payment_id,collection_id,allocated_at,recipient_kind,
        balance_member_id,consent_revision,member_balance_rwf,destination_sha256,member_authority)
      VALUES(NEW.id,NEW.collection_id,recorded_at,CASE WHEN same_recipient THEN 'payer' ELSE 'member' END,
        NEW.member_id,member_contact.revision,balance,member_contact.digest,member_contact.authority);
    END IF;
  END IF;
  INSERT INTO private.burimunsi_allocation_receipts(payment_id,collection_id,allocated_at)
    VALUES(NEW.id,NEW.collection_id,recorded_at) ON CONFLICT(payment_id,recipient_kind) DO NOTHING;
  SELECT * INTO direct_contact FROM private._burimunsi_direct_receipt_contact(NEW.collection_id,NEW.member_id);
  IF FOUND THEN
    SELECT coalesce((SELECT revision FROM private.burimunsi_direct_receipt_preferences
      WHERE collection_id=NEW.collection_id AND member_id=NEW.member_id),0) INTO preference_revision;
    SELECT attempt_id INTO receipt_id FROM private.burimunsi_allocation_receipts
      WHERE payment_id=NEW.id AND balance_member_id=NEW.member_id;
    IF FOUND THEN
      PERFORM private._burimunsi_make_receipt_offer(NEW.collection_id,NEW.member_id,direct_contact.ownership_id,
        direct_contact.digest,'disable',preference_revision,receipt_id);
    ELSIF NOT EXISTS (SELECT FROM private.burimunsi_direct_receipt_preferences WHERE collection_id=NEW.collection_id AND member_id=NEW.member_id AND enabled
      AND ownership_id=direct_contact.ownership_id AND destination_sha256=direct_contact.digest) THEN
      SELECT * INTO payer FROM private._burimunsi_allocation_contact(NEW.collection_id,NEW.id);
      IF payer.reason IS NULL AND payer.destination=direct_contact.destination THEN
        SELECT attempt_id INTO STRICT receipt_id FROM private.burimunsi_allocation_receipts WHERE payment_id=NEW.id AND recipient_kind='payer';
        PERFORM private._burimunsi_make_receipt_offer(NEW.collection_id,NEW.member_id,direct_contact.ownership_id,
          direct_contact.digest,'enable',preference_revision,receipt_id);
      END IF;
    END IF;
  END IF;
  PERFORM set_config('burimunsi.inbox_frame',coalesce(previous_inbox,''),true);
  RETURN NULL;
END $fn$;

CREATE FUNCTION private._burimunsi_allocation_attempt_contact(r private.burimunsi_allocation_receipts)
RETURNS TABLE(destination text,amount_rwf bigint,reference text,reason text)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $contact$
BEGIN
  IF r.balance_member_id IS NULL THEN
    RETURN QUERY SELECT c.* FROM private._burimunsi_allocation_contact(r.collection_id,r.payment_id) c;
  ELSE
    RETURN QUERY SELECT c.destination,p.amount_rwf,p.provider_reference,
      CASE WHEN r.allocated_at+interval '24 hours'<=statement_timestamp() THEN 'receipt_expired'
        WHEN c.digest IS NULL OR c.digest<>r.destination_sha256 OR c.revision<>r.consent_revision OR c.authority<>r.member_authority THEN 'member_authority_changed'
        WHEN r.recipient_kind='payer' THEN payer.reason END
    FROM burimunsi.payments p
    LEFT JOIN LATERAL private._burimunsi_allocation_member_contact(p.collection_id,p.member_id,p.id) c ON true
    LEFT JOIN LATERAL private._burimunsi_allocation_contact(p.collection_id,p.id) payer ON r.recipient_kind='payer'
    WHERE p.id=r.payment_id AND p.collection_id=r.collection_id AND p.direction='incoming' AND p.member_id=r.balance_member_id;
  END IF;
END $contact$;
REVOKE ALL ON FUNCTION private._burimunsi_allocation_attempt_contact(private.burimunsi_allocation_receipts)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;

CREATE FUNCTION private._burimunsi_due_allocation_attempts(p_group text,p_app text,p_at timestamptz)
RETURNS TABLE(attempt_id uuid) LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $due$
  SELECT d.attempt_id FROM private.burimunsi_allocation_receipts d
    LEFT JOIN collect_sms.messages m ON d.body_sha256 IS NOT NULL AND m.application_id=p_app AND m.kind='receipt'
      AND m.message_id=p_app||':allocation:'||d.attempt_id::text AND m.idempotency_key='allocation:'||d.attempt_id::text
    WHERE d.collection_id=p_group AND (d.application_id IS NULL OR d.application_id=p_app)
      AND (d.lease_until IS NULL OR d.lease_until<=p_at) AND (
       (d.status IN ('pending','gateway_accepted','sent','unknown') AND d.next_check_at<=p_at
        AND (d.body_sha256 IS NULL OR (d.inspections<12 AND d.send_before+interval '24 hours'>p_at)))
       OR (m.state IS NOT NULL AND m.state IS DISTINCT FROM d.gateway_hint AND m.state IS DISTINCT FROM d.provider_state
         AND d.status<>'delivered' AND (d.status NOT IN ('failed','expired') OR m.state='delivered')))
    ORDER BY d.next_check_at,d.allocated_at,d.payment_id,d.recipient_kind LIMIT 32
$due$;
REVOKE ALL ON FUNCTION private._burimunsi_due_allocation_attempts(text,text,timestamptz)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;

-- Claim metadata becomes externally usable only after a separate, one-use prepare.
-- An armed receipt always resumes with GET on the original gateway identity.
CREATE OR REPLACE FUNCTION private.burimunsi_claim_allocation_sms(p_group text,p_enabled timestamptz,p_app text,p_request uuid,p_resume boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  r private.burimunsi_allocation_receipts%ROWTYPE; contact record;
  at timestamptz:=clock_timestamp(); admission uuid; current_work private.collect_fence_admissions%ROWTYPE;
  phase text; key text; result jsonb;
  previous_group text:=current_setting('burimunsi.collection_id',true);
  previous_inbox text:=current_setting('burimunsi.inbox_frame',true);
  previous_sms text:=current_setting('burimunsi.payment_sms_frame',true);
BEGIN
  PERFORM private._collect_fence_require_runtime();
  admission:=nullif(current_setting('collect.fence_admission_id',true),'')::uuid;
  IF p_request IS NULL OR admission IS NULL OR p_group IS NULL OR p_group !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    OR p_app IS NULL OR p_app !~ '^app_[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    OR p_enabled IS NULL OR NOT isfinite(p_enabled) OR p_resume IS NULL THEN
    RAISE EXCEPTION 'invalid_allocation_receipt_claim' USING ERRCODE='22023';
  END IF;
  PERFORM set_config('burimunsi.collection_id',p_group,true),set_config('burimunsi.inbox_frame','1',true),
    set_config('burimunsi.payment_sms_frame','1',true);
  current_work:=private._collect_fence_admission(admission,nullif(current_setting('collect.fence_epoch',true),'')::bigint,
    current_setting('collect.fence_source_sha256',true));
  IF current_work.kind IS DISTINCT FROM 'jobs' THEN RAISE EXCEPTION 'burimunsi_auto_jobs_required' USING ERRCODE='42501'; END IF;
  PERFORM private.collect_fence_assert_write(current_work.admission_id,current_work.epoch,current_work.source_sha256);
  <<claim>>
  BEGIN
    IF NOT p_resume AND NOT EXISTS (SELECT FROM private._burimunsi_due_allocation_attempts(p_group,p_app,at)) THEN
      result:='[]'::jsonb; EXIT claim;
    END IF;
    -- Positive or uncertain work retains the full original writer guard. A second
    -- read after the lock handles another worker or an allocation committing first.
    PERFORM private.burimunsi_auto_jobs_guard();
    IF p_resume THEN
      SELECT * INTO r FROM private.burimunsi_allocation_receipts
      WHERE collection_id=p_group AND application_id=p_app AND claim_request=p_request AND claim_admission=admission
        AND lease_until>at FOR SHARE;
    ELSE
      SELECT d.* INTO r FROM private._burimunsi_due_allocation_attempts(p_group,p_app,clock_timestamp()) due
      JOIN private.burimunsi_allocation_receipts d USING(attempt_id)
      ORDER BY d.next_check_at,d.allocated_at,d.payment_id,d.recipient_kind LIMIT 1 FOR UPDATE OF d SKIP LOCKED;
    END IF;
    IF NOT FOUND THEN result:='[]'::jsonb; EXIT claim; END IF;
    IF NOT p_resume THEN
      -- Multiple assignments can commit in one transaction and share a single wake.
      IF EXISTS (SELECT FROM private.burimunsi_allocation_receipts d WHERE d.collection_id=p_group AND d.status='pending'
        AND d.attempt_id<>r.attempt_id AND (d.lease_until IS NULL OR d.lease_until<=at)) THEN
        INSERT INTO private.burimunsi_sms_wakes(event_xid) VALUES(pg_current_xact_id()) ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    phase:=CASE WHEN r.body_sha256 IS NULL THEN 'send' ELSE 'inspect' END;
    SELECT * INTO contact FROM private._burimunsi_allocation_attempt_contact(r);
    IF phase='send' AND (NOT FOUND OR contact.reason IS NOT NULL OR r.allocated_at<p_enabled) THEN
      UPDATE private.burimunsi_allocation_receipts SET status='suppressed',
        reason=CASE WHEN r.allocated_at<p_enabled THEN 'before_activation' ELSE coalesce(contact.reason,'authority_changed') END,
        claim_token=NULL,claim_request=NULL,claim_admission=NULL,lease_until=NULL WHERE attempt_id=r.attempt_id;
      result:='[]'::jsonb; EXIT claim;
    END IF;
    IF NOT p_resume THEN
      IF phase='send' THEN
        -- An unarmed amount-only receipt can survive a worker outage. If its
        -- offer has expired, keep the acknowledgment and omit the unusable link.
        UPDATE private.burimunsi_receipt_preference_offers SET include_in_sms=false
          WHERE attempt_id=r.attempt_id AND purpose='enable' AND include_in_sms AND expires_at<=at;
      END IF;
      UPDATE private.burimunsi_allocation_receipts SET application_id=p_app,claim_token=gen_random_uuid(),
        claim_request=p_request,claim_admission=admission,lease_until=at+interval '45 seconds',
        send_before=CASE WHEN r.body_sha256 IS NULL AND (r.send_before IS NULL OR r.send_before<=at) THEN least(at+interval '24 hours',CASE WHEN r.balance_member_id IS NOT NULL THEN r.allocated_at+interval '24 hours' END,
          (SELECT o.expires_at FROM private.burimunsi_receipt_preference_offers o WHERE o.attempt_id=r.attempt_id AND o.include_in_sms)) ELSE r.send_before END,
        destination_sha256=coalesce(r.destination_sha256,encode(sha256(convert_to(contact.destination,'UTF8')),'hex')),
        gateway_hint=coalesce((SELECT m.state FROM collect_sms.messages m WHERE m.application_id=p_app AND m.kind='receipt'
          AND m.message_id=p_app||':allocation:'||r.attempt_id::text AND m.idempotency_key='allocation:'||r.attempt_id::text),gateway_hint),
        inspections=inspections+CASE WHEN phase='inspect' THEN 1 ELSE 0 END
      WHERE attempt_id=r.attempt_id RETURNING * INTO r;
    END IF;
    key:='allocation:'||r.attempt_id::text;
    result:=jsonb_build_array(jsonb_build_object('attempt_id',r.attempt_id,'claim_token',r.claim_token,'phase',phase,
      'collection_id',p_group,'application_id',p_app,'message_id',p_app||':'||key,'idempotency_key',key,
      'destination',CASE WHEN phase='send' THEN contact.destination END,'destination_sha256',r.destination_sha256,
      'amount_rwf',contact.amount_rwf,'reference',contact.reference,'body_sha256',r.body_sha256,
      'member_balance_rwf',r.member_balance_rwf::text,'recorded_at',r.allocated_at,
      'preference_link',(SELECT jsonb_build_object('token',private._burimunsi_receipt_link_token(o.id),'purpose',o.purpose)
        FROM private.burimunsi_receipt_preference_offers o WHERE o.attempt_id=r.attempt_id AND o.include_in_sms),
      'not_after',to_char((r.send_before) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  END claim;
  PERFORM set_config('burimunsi.collection_id',coalesce(previous_group,''),true),
    set_config('burimunsi.inbox_frame',coalesce(previous_inbox,''),true),
    set_config('burimunsi.payment_sms_frame',coalesce(previous_sms,''),true);
  RETURN result;
END $fn$;


CREATE FUNCTION private._burimunsi_prepare_allocation_sms(p_group text,p_attempt uuid,p_token uuid,p_hash text,p_template integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE r private.burimunsi_allocation_receipts%ROWTYPE; contact record; result text;
  previous_group text:=current_setting('burimunsi.collection_id',true);
  previous_inbox text:=current_setting('burimunsi.inbox_frame',true);
BEGIN
  PERFORM private.burimunsi_auto_jobs_guard();
  IF p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'invalid_receipt_body'; END IF;
  PERFORM set_config('burimunsi.collection_id',p_group,true),set_config('burimunsi.inbox_frame','1',true);
  -- The jobs guard serializes the contact recheck with opt-out and allocation
  -- writers. The transaction ends before the gateway receives an HTTP call.
  <<prepare>>
  BEGIN
    SELECT * INTO r FROM private.burimunsi_allocation_receipts WHERE collection_id=p_group AND attempt_id=p_attempt
      AND claim_token=p_token AND claim_admission=nullif(current_setting('collect.fence_admission_id',true),'')::uuid
      AND body_sha256 IS NULL AND status='pending' AND lease_until>clock_timestamp() AND send_before>clock_timestamp() FOR UPDATE;
    IF NOT FOUND OR (p_template<>2 AND (r.balance_member_id IS NOT NULL OR EXISTS (SELECT FROM private.burimunsi_receipt_preference_offers o WHERE o.attempt_id=r.attempt_id AND o.include_in_sms))) THEN result:='held'; EXIT prepare; END IF;
    SELECT * INTO contact FROM private._burimunsi_allocation_attempt_contact(r);
    IF NOT FOUND OR contact.reason IS NOT NULL OR r.destination_sha256 IS DISTINCT FROM encode(sha256(convert_to(contact.destination,'UTF8')),'hex') THEN
      UPDATE private.burimunsi_allocation_receipts SET status='suppressed',reason=coalesce(contact.reason,'authority_changed'),
        claim_token=NULL,claim_request=NULL,claim_admission=NULL,lease_until=NULL WHERE attempt_id=r.attempt_id;
      result:='suppressed'; EXIT prepare;
    END IF;
    UPDATE private.burimunsi_allocation_receipts SET body_sha256=p_hash,status='unknown',reason='gateway_unconfirmed'
      WHERE attempt_id=r.attempt_id;
    result:='prepared';
  END prepare;
  PERFORM set_config('burimunsi.collection_id',coalesce(previous_group,''),true),
    set_config('burimunsi.inbox_frame',coalesce(previous_inbox,''),true);
  RETURN result;
END $fn$;

-- An older deployed worker knows only the amount-only template. Its prepare
-- cannot arm an enriched attempt with the wrong immutable message body.
CREATE OR REPLACE FUNCTION private.burimunsi_prepare_allocation_sms(p_group text,p_attempt uuid,p_token uuid,p_hash text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $v1$
  SELECT private._burimunsi_prepare_allocation_sms(p_group,p_attempt,p_token,p_hash,1)
$v1$;
CREATE FUNCTION private.burimunsi_prepare_member_allocation_sms(p_group text,p_attempt uuid,p_token uuid,p_hash text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $v2$
  SELECT private._burimunsi_prepare_allocation_sms(p_group,p_attempt,p_token,p_hash,2)
$v2$;
REVOKE ALL ON FUNCTION private._burimunsi_prepare_allocation_sms(text,uuid,uuid,text,integer),
  private.burimunsi_prepare_member_allocation_sms(text,uuid,uuid,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION private.burimunsi_prepare_member_allocation_sms(text,uuid,uuid,text) TO collect_runtime;
DROP FUNCTION private._burimunsi_due_allocation_receipts(text,text,timestamptz);

-- The existing admin observation is explicitly a payer outcome. A distinct
-- verified member attempt must neither duplicate the observation nor appear as the payer.
DO $projection$
DECLARE definition text; anchor text:='LEFT JOIN private.burimunsi_allocation_receipts r ON ';
BEGIN
  definition:=pg_get_functiondef('private.burimunsi_admin_payment_observation_outcomes(text,text[],boolean)'::regprocedure);
  IF length(definition)-length(replace(definition,anchor,''))<>length(anchor) THEN
    RAISE EXCEPTION 'allocation_outcome_preimage_changed';
  END IF;
  EXECUTE replace(definition,anchor,anchor||'r.recipient_kind=''payer'' AND ');
END $projection$;
COMMIT;
