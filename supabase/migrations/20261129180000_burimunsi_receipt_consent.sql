-- Revalidate the original allocation and phone owner at the online send permit.
BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  PERFORM private._collect_fence_require_operator();
  PERFORM pg_advisory_xact_lock(7346371,1),pg_advisory_xact_lock(7346371,2);
  IF NOT EXISTS (SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'receipt_consent_requires_fence' USING ERRCODE='55000';
  END IF;
END $preflight$;

ALTER TABLE private.burimunsi_allocation_receipts ADD COLUMN phone_ownership_key text;
ALTER TABLE collect_sms.applications ADD COLUMN gateway_installation_id text REFERENCES collect_sms.devices(installation_id);

CREATE FUNCTION private._burimunsi_balance_ownership(p_group text,p_member text,p_authority text)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE p_authority
    WHEN 'managed' THEN (SELECT a.phone_verification_challenge_id FROM app.assisted_sms_authorizations a
      WHERE a.collection_id=p_group AND a.recipient_user_id=p_member AND a.enabled=1)
    WHEN 'direct' THEN (SELECT d.ownership_id::text FROM private.burimunsi_direct_receipt_preferences d
      WHERE d.collection_id=p_group AND d.member_id=p_member AND d.enabled)
  END
$$;

-- New attempts capture their original verification. Historical direct attempts
-- retained it in their disable offer. An old managed authorization is proof only
-- if its last change preceded the allocation. Missing proof closes that route.
CREATE FUNCTION private._burimunsi_balance_owner_matches(r private.burimunsi_allocation_receipts)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(private._burimunsi_balance_ownership(r.collection_id,r.balance_member_id,r.member_authority) =
    coalesce(r.phone_ownership_key,
      CASE r.member_authority
        WHEN 'direct' THEN (SELECT o.ownership_id::text FROM private.burimunsi_receipt_preference_offers o
          WHERE o.attempt_id=r.attempt_id AND o.collection_id=r.collection_id AND o.member_id=r.balance_member_id
          AND o.destination_sha256=r.destination_sha256 AND o.revision=r.consent_revision AND o.purpose='disable')
        WHEN 'managed' THEN (SELECT a.phone_verification_challenge_id FROM app.assisted_sms_authorizations a
          WHERE a.collection_id=r.collection_id AND a.recipient_user_id=r.balance_member_id
          AND a.destination_sha256=r.destination_sha256 AND a.consent_revision=r.consent_revision
          AND CASE WHEN pg_input_is_valid(to_jsonb(a)->>'updated_at','timestamptz')
            THEN (to_jsonb(a)->>'updated_at')::timestamptz<=r.allocated_at ELSE false END)
      END),false)
$$;

DO $bind$
DECLARE
  fn text:=pg_get_functiondef('private._burimunsi_allocation_receipt()'::regprocedure);
  cols constant text:='member_balance_rwf,destination_sha256,member_authority)';
  vals constant text:='balance,member_contact.digest,member_contact.authority)';
  contact text:=pg_get_functiondef('private._burimunsi_allocation_attempt_contact(private.burimunsi_allocation_receipts)'::regprocedure);
  guard constant text:='WHEN c.digest IS NULL OR';
  payer_guard constant text:='WHEN r.recipient_kind=''payer'' THEN payer.reason END';
BEGIN
  IF length(fn)-length(replace(fn,cols,''))<>length(cols) OR length(fn)-length(replace(fn,vals,''))<>length(vals)
    OR length(contact)-length(replace(contact,guard,''))<>length(guard)
    OR length(contact)-length(replace(contact,payer_guard,''))<>length(payer_guard) THEN RAISE EXCEPTION 'receipt_ownership_preimage_changed'; END IF;
  fn:=replace(fn,cols,'member_balance_rwf,destination_sha256,member_authority,phone_ownership_key)');
  EXECUTE replace(fn,vals,$v$balance,member_contact.digest,member_contact.authority,
          coalesce(private._burimunsi_balance_ownership(NEW.collection_id,NEW.member_id,member_contact.authority),''))$v$);
  contact:=replace(contact,guard,'WHEN NOT private._burimunsi_balance_owner_matches(r) OR c.digest IS NULL OR');
  EXECUTE replace(contact,payer_guard,$v$WHEN r.recipient_kind='payer' THEN CASE
          WHEN payer.reason IS NULL AND payer.destination IS DISTINCT FROM c.destination THEN 'unverified_destination' ELSE payer.reason END END$v$);
END $bind$;

CREATE FUNCTION private._burimunsi_downgrade_unarmed_payer(r private.burimunsi_allocation_receipts)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF r.status<>'pending' OR r.body_sha256 IS NOT NULL OR r.recipient_kind<>'payer' OR r.balance_member_id IS NULL
    OR NOT EXISTS (SELECT FROM private._burimunsi_allocation_attempt_contact(r) c WHERE c.reason='member_authority_changed')
    OR NOT EXISTS (SELECT FROM private._burimunsi_allocation_contact(r.collection_id,r.payment_id) p
      WHERE p.reason IS NULL AND encode(sha256(convert_to(p.destination,'UTF8')),'hex')=r.destination_sha256)
    THEN RETURN false; END IF;
  UPDATE private.burimunsi_allocation_receipts SET balance_member_id=NULL,member_balance_rwf=NULL,
    member_authority=NULL,consent_revision=NULL,phone_ownership_key=NULL
    WHERE attempt_id=r.attempt_id AND status='pending' AND body_sha256 IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE private.burimunsi_receipt_preference_offers SET include_in_sms=false WHERE attempt_id=r.attempt_id AND include_in_sms;
  RETURN true;
END $$;

DO $claim$
DECLARE
  fn text:=pg_get_functiondef('private.burimunsi_claim_allocation_sms(text,timestamptz,text,uuid,boolean)'::regprocedure);
  anchor constant text:='SELECT * INTO contact FROM private._burimunsi_allocation_attempt_contact(r);';
BEGIN
  IF length(fn)-length(replace(fn,anchor,''))<>length(anchor) THEN RAISE EXCEPTION 'receipt_downgrade_preimage_changed'; END IF;
  EXECUTE replace(fn,anchor,$before$IF phase='send' AND private._burimunsi_downgrade_unarmed_payer(r) THEN
      SELECT * INTO STRICT r FROM private.burimunsi_allocation_receipts d WHERE d.attempt_id=r.attempt_id;
    END IF;
    $before$||anchor);
END $claim$;

-- Both candidate hashes belong to the same original attempt and destination.
-- Only the winner of this single-use prepare may submit the selected body.
CREATE FUNCTION private.burimunsi_prepare_member_allocation_sms_v3(
  p_group text,p_attempt uuid,p_token uuid,p_hash text,p_payer_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r private.burimunsi_allocation_receipts%ROWTYPE; result text:='held';
  prior_group text:=current_setting('burimunsi.collection_id',true);
  prior_inbox text:=current_setting('burimunsi.inbox_frame',true);
BEGIN
  PERFORM private.burimunsi_auto_jobs_guard();
  IF p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' OR p_payer_hash IS NULL OR p_payer_hash !~ '^[a-f0-9]{64}$'
    THEN RAISE EXCEPTION 'invalid_receipt_body'; END IF;
  PERFORM set_config('burimunsi.collection_id',p_group,true),set_config('burimunsi.inbox_frame','1',true);
  SELECT * INTO r FROM private.burimunsi_allocation_receipts WHERE collection_id=p_group AND attempt_id=p_attempt
    AND claim_token=p_token AND claim_admission=nullif(current_setting('collect.fence_admission_id',true),'')::uuid
    AND status='pending' AND body_sha256 IS NULL AND balance_member_id IS NOT NULL
    AND lease_until>clock_timestamp() AND send_before>clock_timestamp() FOR UPDATE;
  IF FOUND THEN
    IF private._burimunsi_downgrade_unarmed_payer(r) THEN
      result:=private.burimunsi_prepare_allocation_sms(p_group,p_attempt,p_token,p_payer_hash);
      IF result='prepared' THEN result:='prepared_payer'; END IF;
    ELSE
      result:=private.burimunsi_prepare_member_allocation_sms_v3(p_group,p_attempt,p_token,p_hash);
    END IF;
  END IF;
  PERFORM set_config('burimunsi.collection_id',coalesce(prior_group,''),true),
    set_config('burimunsi.inbox_frame',coalesce(prior_inbox,''),true);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION private._burimunsi_balance_ownership(text,text,text),
  private._burimunsi_balance_owner_matches(private.burimunsi_allocation_receipts),
  private._burimunsi_downgrade_unarmed_payer(private.burimunsi_allocation_receipts),
  private.burimunsi_prepare_member_allocation_sms_v3(text,uuid,uuid,text,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_importer,collect_runtime,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION private.burimunsi_prepare_member_allocation_sms_v3(text,uuid,uuid,text,text) TO collect_runtime;

-- Both the gateway key and its namespaced message ID carry the journal's
-- UUID. Resolve the indexed attempt directly, including during settings drift.
CREATE FUNCTION private._burimunsi_allocation_attempt_id(p_key text) RETURNS uuid
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN p_key ~ '(^|:)allocation:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN right(p_key,36)::uuid END
$$;
REVOKE ALL ON FUNCTION private._burimunsi_allocation_attempt_id(text)
  FROM PUBLIC,anon,authenticated,service_role,collect_importer,collect_runtime,collect_sms_runtime;

-- Pinned applications can coexist with other receipt devices. Existing single-
-- sender installations retain their route. Readiness cannot silently elect a
-- different phone when the intended sender goes offline.
CREATE FUNCTION private._burimunsi_allocation_sender_allowed(p_app text,p_device text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM collect_sms.applications a JOIN collect_sms.devices d ON d.installation_id=p_device
    WHERE a.application_id=p_app AND a.revoked_at IS NULL AND d.revoked_at IS NULL AND d.ready=1
      AND a.allowed_kinds::jsonb ? 'receipt' AND d.allowed_kinds::jsonb ? 'receipt'
      AND (a.gateway_installation_id=d.installation_id OR (a.gateway_installation_id IS NULL AND NOT EXISTS (
        SELECT FROM collect_sms.devices other WHERE other.installation_id<>d.installation_id
          AND other.revoked_at IS NULL AND other.allowed_kinds::jsonb ? 'receipt'))))
$$;

CREATE FUNCTION private._burimunsi_allocation_gateway_current(p_group text,p_app text,m collect_sms.messages)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM private.burimunsi_allocation_receipts r
    CROSS JOIN LATERAL private._burimunsi_allocation_attempt_contact(r) contact
    WHERE r.attempt_id=private._burimunsi_allocation_attempt_id(m.idempotency_key)
      AND r.collection_id=p_group AND r.application_id=p_app AND m.application_id=p_app AND m.kind='receipt'
      AND m.message_id=p_app||':allocation:'||r.attempt_id::text AND m.idempotency_key='allocation:'||r.attempt_id::text
      AND m.priority=80 AND m.campaign_id IS NULL AND m.content_redacted_at IS NULL
      AND m.payload_digest=(SELECT encode(sha256(convert_to('collect-sms-payload-v1'||chr(10)||
        string_agg(octet_length(convert_to(f.value,'UTF8'))::text||':'||f.value,'' ORDER BY f.ordinal),'UTF8')),'hex')
        FROM unnest(ARRAY[m.message_id,m.application_id,m.kind,m.to_number,m.text,m.priority::text,m.not_after,m.available_at,''])
          WITH ORDINALITY AS f(value,ordinal))
      AND r.body_sha256=encode(sha256(convert_to(m.text,'UTF8')),'hex')
      AND r.destination_sha256=encode(sha256(convert_to(m.to_number,'UTF8')),'hex')
      AND r.send_before>clock_timestamp() AND m.not_after=to_char(r.send_before AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND r.status IN ('unknown','gateway_accepted') AND contact.reason IS NULL
      AND contact.destination=m.to_number)
$$;

-- Only the definer's nested lookups see this frame. The restricted gateway
-- login has no direct grants on product records. Global phone collisions,
-- preferences and privacy barriers must all remain visible to these checks.
CREATE FUNCTION private._burimunsi_allocation_permit_group() RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN current_setting('role',true)='collect_sms_runtime' AND current_setting('collect.sms_verified',true)='true'
    AND current_setting('burimunsi.allocation_permit_frame',true)='1'
    THEN nullif(current_setting('burimunsi.collection_id',true),'') END
$$;
REVOKE ALL ON FUNCTION private._burimunsi_allocation_permit_group()
  FROM PUBLIC,anon,authenticated,service_role,collect_importer,collect_runtime,collect_sms_runtime;

DO $policies$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['private.burimunsi_allocation_receipts','private.burimunsi_receipt_preference_offers',
    'private.burimunsi_receipt_phone_ownership','private.burimunsi_direct_receipt_preferences',
    'private.burimunsi_command_receipts','private.burimunsi_audit','private.burimunsi_scopes',
    'burimunsi.payments','burimunsi.payment_evidence_holds','app.memberships','app.assisted_sms_authorizations'] LOOP
    EXECUTE format('CREATE POLICY allocation_permit_read ON %s FOR SELECT TO postgres USING (collection_id=private._burimunsi_allocation_permit_group())',rel::regclass);
  END LOOP;
  FOREACH rel IN ARRAY ARRAY['collect_sms.devices','collect_sms.applications','app.users','app.notification_preferences','app.privacy_retention_barriers'] LOOP
    EXECUTE format('CREATE POLICY allocation_permit_read ON %s FOR SELECT TO postgres USING (private._burimunsi_allocation_permit_group() IS NOT NULL)',rel::regclass);
  END LOOP;
END $policies$;
-- A renamed/misrouted message may belong to a different original group. The
-- exact key lookup prevents treating that original as another app's normal job.
CREATE POLICY allocation_permit_identity ON private.burimunsi_allocation_receipts FOR SELECT TO postgres
  USING (private._burimunsi_allocation_permit_group() IS NOT NULL AND
    attempt_id IN (private._burimunsi_allocation_attempt_id(current_setting('burimunsi.permit_key',true)),
      private._burimunsi_allocation_attempt_id(current_setting('burimunsi.permit_message',true))));
CREATE POLICY allocation_permit_read ON private.managed_phone_verifications FOR SELECT TO postgres
  USING (EXISTS (SELECT FROM app.assisted_sms_authorizations a WHERE a.collection_id=private._burimunsi_allocation_permit_group()
    AND a.recipient_user_id=managed_phone_verifications.user_id AND a.phone_verification_challenge_id=managed_phone_verifications.challenge_id));
CREATE POLICY allocation_permit_read ON private.auth_principal_links FOR SELECT TO postgres
  USING (EXISTS (SELECT FROM app.assisted_sms_authorizations a WHERE a.collection_id=private._burimunsi_allocation_permit_group()
    AND a.recipient_user_id=auth_principal_links.user_id));
CREATE POLICY allocation_permit_read ON private.supabase_otp_challenges FOR SELECT TO postgres
  USING (EXISTS (SELECT FROM app.assisted_sms_authorizations a WHERE a.collection_id=private._burimunsi_allocation_permit_group()
    AND a.phone_verification_challenge_id=supabase_otp_challenges.id));
CREATE POLICY allocation_permit_read ON app.collections FOR SELECT TO postgres
  USING (id=private._burimunsi_allocation_permit_group());
CREATE POLICY allocation_permit_read ON app.sms_receipts FOR SELECT TO postgres
  USING (EXISTS (SELECT FROM burimunsi.payments p WHERE p.collection_id=private._burimunsi_allocation_permit_group() AND p.sms_source_id=sms_receipts.id));
CREATE POLICY allocation_permit_read ON app.momo_parse_attempts FOR SELECT TO postgres
  USING (EXISTS (SELECT FROM burimunsi.payments p WHERE p.collection_id=private._burimunsi_allocation_permit_group() AND p.sms_source_id=momo_parse_attempts.raw_sms_id));
CREATE POLICY allocation_permit_read ON collect_sms.messages FOR SELECT TO postgres
  USING (private._burimunsi_allocation_permit_group() IS NOT NULL AND
    (application_id=current_setting('burimunsi.permit_application',true) OR message_id=current_setting('burimunsi.permit_message',true)));
CREATE POLICY allocation_permit_cancel ON collect_sms.messages FOR UPDATE TO postgres
  USING (private._burimunsi_allocation_permit_group() IS NOT NULL AND application_id=current_setting('burimunsi.permit_application',true)
    AND kind='receipt' AND cancel_requested=0 AND state IN ('accepted','assigned','phone_accepted','queued'))
  WITH CHECK (private._burimunsi_allocation_permit_group() IS NOT NULL AND application_id=current_setting('burimunsi.permit_application',true)
    AND kind='receipt' AND cancel_requested=1 AND
    ((owner_installation_id IS NULL AND state='cancelled') OR (owner_installation_id IS NOT NULL AND state IN ('assigned','phone_accepted','queued'))));

-- The gateway receives a decision only. Raw payer evidence, membership,
-- preference records and balances are never granted to the SMS login.
CREATE FUNCTION collect_sms.burimunsi_allocation_gate(
  p_device text,p_token_hash text,p_group text,p_app text,p_message text,p_version bigint,p_stage text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE m collect_sms.messages%ROWTYPE; answer text:='held';
  previous_group text:=current_setting('burimunsi.collection_id',true);
  previous_inbox text:=current_setting('burimunsi.inbox_frame',true);
  previous_wake text:=current_setting('burimunsi.gateway_wake_frame',true);
  previous_frame text:=current_setting('burimunsi.allocation_permit_frame',true);
  previous_app text:=current_setting('burimunsi.permit_application',true);
  previous_message text:=current_setting('burimunsi.permit_message',true);
  previous_key text:=current_setting('burimunsi.permit_key',true);
BEGIN
  IF current_setting('role',true) IS DISTINCT FROM 'collect_sms_runtime'
    OR current_setting('collect.sms_verified',true) IS DISTINCT FROM 'true' THEN RAISE insufficient_privilege; END IF;
  PERFORM collect_sms.work_assert_write(nullif(current_setting('collect.fence_admission_id',true),'')::uuid,
    nullif(current_setting('collect.fence_epoch',true),'')::bigint,current_setting('collect.fence_source_sha256',true));
  IF p_stage IS NULL OR p_stage NOT IN ('claim','permit','refresh') OR p_token_hash IS NULL THEN RETURN answer; END IF;
  IF p_stage='refresh' AND (p_group IS NULL OR p_app IS NULL) THEN RETURN answer; END IF;
  PERFORM set_config('burimunsi.collection_id',coalesce(p_group,'unconfigured'),true),set_config('burimunsi.inbox_frame','1',true),
    set_config('burimunsi.gateway_wake_frame','1',true),set_config('burimunsi.permit_application',coalesce(p_app,''),true),
    set_config('burimunsi.permit_message',coalesce(p_message,''),true),set_config('burimunsi.permit_key','',true),
    set_config('burimunsi.allocation_permit_frame','1',true);
  <<decision>>
  BEGIN
    IF NOT EXISTS (SELECT FROM collect_sms.devices WHERE installation_id=p_device AND token_hash=p_token_hash
      AND ready=1 AND revoked_at IS NULL) THEN EXIT decision; END IF;
    -- The same writer lock orders this decision with an in-flight preference
    -- change. The following commands read a fresh READ COMMITTED snapshot.
    PERFORM pg_advisory_xact_lock(734636924058501::bigint);
    IF p_stage<>'refresh' THEN
      SELECT * INTO m FROM collect_sms.messages WHERE message_id=p_message;
      IF NOT FOUND THEN EXIT decision; END IF;
      PERFORM set_config('burimunsi.permit_key',m.idempotency_key,true);
      IF p_group IS NULL OR p_app IS NULL OR m.application_id<>p_app THEN
        -- Other applications may use the same key convention. The UUID of an
        -- actual BuriMunsi attempt, however, cannot change application owners.
        IF m.application_id IS DISTINCT FROM p_app AND NOT EXISTS (SELECT FROM private.burimunsi_allocation_receipts r
          WHERE r.attempt_id IN (private._burimunsi_allocation_attempt_id(m.idempotency_key),private._burimunsi_allocation_attempt_id(m.message_id)))
          THEN answer:='allow'; END IF;
        EXIT decision;
      END IF;
    END IF;
    IF NOT private._burimunsi_allocation_sender_allowed(p_app,p_device)
      OR NOT EXISTS (SELECT FROM private.burimunsi_scopes s JOIN app.collections g ON g.id=s.collection_id
        WHERE s.collection_id=p_group AND g.status='active') THEN EXIT decision; END IF;
    IF p_stage='refresh' THEN
      -- Unassigned work cannot have reached a radio. After assignment only
      -- the handset's cancellation event may establish the terminal state.
      WITH pending AS MATERIALIZED (
        SELECT g FROM collect_sms.messages g
        JOIN private.burimunsi_allocation_receipts r ON r.attempt_id=private._burimunsi_allocation_attempt_id(g.message_id)
          AND g.message_id=p_app||':allocation:'||r.attempt_id::text
        WHERE r.collection_id=p_group AND r.application_id=p_app AND g.application_id=p_app AND g.kind='receipt'
          AND g.cancel_requested=0 AND g.state IN ('accepted','assigned','phone_accepted','queued')
          AND g.not_after>to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ORDER BY g.created_at,g.message_id LIMIT 25
      ), stale AS (
        SELECT (p.g).message_id FROM pending p WHERE NOT private._burimunsi_allocation_gateway_current(p_group,p_app,p.g)
      )
      UPDATE collect_sms.messages g SET cancel_requested=1,
        state=CASE WHEN g.owner_installation_id IS NULL THEN 'cancelled' ELSE g.state END,
        updated_at=to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM stale WHERE g.message_id=stale.message_id;
      answer:='refreshed'; EXIT decision;
    END IF;
    IF m.cancel_requested=1 AND p_stage='permit' AND m.owner_installation_id=p_device AND m.assignment_version=p_version
      AND m.state IN ('assigned','phone_accepted','queued') THEN answer:='withdrawn'; EXIT decision; END IF;
    IF m.cancel_requested<>0 OR m.state NOT IN ('accepted','assigned','phone_accepted','queued')
      OR (m.owner_installation_id IS NOT NULL AND m.owner_installation_id<>p_device)
      OR (p_stage='permit' AND (m.owner_installation_id IS DISTINCT FROM p_device
        OR m.assignment_version IS DISTINCT FROM p_version OR m.state='accepted')) THEN EXIT decision; END IF;
    IF private._burimunsi_allocation_gateway_current(p_group,p_app,m) THEN answer:='allow';
    ELSIF p_stage='permit' THEN
      -- A refusal from a different group or a fabricated identity cannot
      -- cancel someone else's message. It still cannot authorize a handoff.
      IF EXISTS (SELECT FROM private.burimunsi_allocation_receipts r WHERE r.attempt_id=private._burimunsi_allocation_attempt_id(m.message_id)
        AND r.collection_id=p_group AND r.application_id=p_app AND m.message_id=p_app||':allocation:'||r.attempt_id::text) THEN
        UPDATE collect_sms.messages SET cancel_requested=1,
          updated_at=to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          WHERE message_id=p_message AND owner_installation_id=p_device AND assignment_version=p_version
            AND state IN ('assigned','phone_accepted','queued');
        IF FOUND THEN answer:='withdrawn'; END IF;
      END IF;
    END IF;
  END decision;
  PERFORM set_config('burimunsi.collection_id',coalesce(previous_group,''),true),
    set_config('burimunsi.inbox_frame',coalesce(previous_inbox,''),true),
    set_config('burimunsi.gateway_wake_frame',coalesce(previous_wake,''),true),
    set_config('burimunsi.allocation_permit_frame',coalesce(previous_frame,''),true),set_config('burimunsi.permit_application',coalesce(previous_app,''),true),
    set_config('burimunsi.permit_message',coalesce(previous_message,''),true),set_config('burimunsi.permit_key',coalesce(previous_key,''),true);
  RETURN answer;
END $$;
REVOKE ALL ON FUNCTION private._burimunsi_allocation_sender_allowed(text,text),
  private._burimunsi_allocation_gateway_current(text,text,collect_sms.messages),
  collect_sms.burimunsi_allocation_gate(text,text,text,text,text,bigint,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_importer,collect_runtime,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION collect_sms.burimunsi_allocation_gate(text,text,text,text,text,bigint,text) TO collect_sms_runtime;
COMMIT;
