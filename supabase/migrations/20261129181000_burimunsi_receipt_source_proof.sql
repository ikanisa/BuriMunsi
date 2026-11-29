BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='90s';

DO $preflight$
BEGIN
  PERFORM private._collect_fence_require_operator();
  PERFORM pg_advisory_xact_lock(7346371,1);
  PERFORM pg_advisory_xact_lock(7346371,2);
  IF session_user<>'postgres' OR current_user<>'postgres'
    OR NOT EXISTS (SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE)
    OR EXISTS (SELECT FROM collect_ops.jobs_config c JOIN cron.job j ON j.jobid=c.cron_job_id WHERE c.singleton AND (c.enabled OR j.active))
    OR EXISTS (SELECT FROM collect_ops.jobs_dispatches WHERE state IN ('awaiting','unconfirmed')) THEN
    RAISE EXCEPTION 'receipt_source_requires_drained_release' USING ERRCODE='55000';
  END IF;
END $preflight$;

-- These are conclusions from the admitted original. Legacy rows have no
-- payer proof and no positive evidence of competing receiving wallets.
ALTER TABLE burimunsi.payments
  ADD COLUMN payer_sms_destination_sha256 text CHECK (payer_sms_destination_sha256 ~ '^[a-f0-9]{64}$'),
  ADD COLUMN receipt_wallet_confirmed boolean NOT NULL DEFAULT false;
ALTER TABLE burimunsi.payment_evidence_holds ADD COLUMN wallet_only boolean NOT NULL DEFAULT false;

CREATE POLICY burimunsi_source_hold_update ON burimunsi.payment_evidence_holds FOR UPDATE TO postgres
  USING (current_setting('role',true)='collect_runtime' AND current_setting('collect.edge_verified',true)='true'
    AND current_setting('burimunsi.payment_record_frame',true)='1'
    AND collection_id=nullif(current_setting('burimunsi.collection_id',true),''))
  WITH CHECK (current_setting('role',true)='collect_runtime' AND current_setting('collect.edge_verified',true)='true'
    AND current_setting('burimunsi.payment_record_frame',true)='1'
    AND collection_id=nullif(current_setting('burimunsi.collection_id',true),''));
CREATE POLICY burimunsi_source_hold_release ON burimunsi.payment_evidence_holds FOR DELETE TO postgres
  USING (wallet_only AND current_setting('role',true)='collect_runtime' AND current_setting('collect.edge_verified',true)='true'
    AND current_setting('burimunsi.payment_record_frame',true)='1'
    AND collection_id=nullif(current_setting('burimunsi.collection_id',true),''));

-- A later dispute over the financial facts permanently supersedes a wallet-only hold.
CREATE OR REPLACE FUNCTION private._burimunsi_hold_conflicting_payment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $hold$
BEGIN
  IF TG_RELID<>'private.burimunsi_auto_sms_jobs'::regclass OR NEW.collection_id IS DISTINCT FROM current_setting('burimunsi.collection_id',true)
    OR current_setting('burimunsi.payment_record_frame',true) IS DISTINCT FROM '1'
    OR NOT EXISTS (SELECT FROM burimunsi.payments p WHERE p.id=NEW.payment_id AND p.collection_id=NEW.collection_id
      AND p.receiving_account_id=NEW.receiving_account_id) THEN
    RAISE EXCEPTION 'payment_conflict_scope_required' USING ERRCODE='42501';
  END IF;
  INSERT INTO burimunsi.payment_evidence_holds(payment_id,collection_id) VALUES(NEW.payment_id,NEW.collection_id)
    ON CONFLICT(payment_id) DO UPDATE SET wallet_only=false WHERE burimunsi.payment_evidence_holds.wallet_only;
  RETURN NULL;
END $hold$;

CREATE FUNCTION private._burimunsi_record_receipt_source_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $proof$
DECLARE
  source jsonb:=nullif(current_setting('burimunsi.receipt_source_proof',true),'')::jsonb;
  payment burimunsi.payments%ROWTYPE;
  extraction jsonb;
  candidate text;
  account_identifier text;
  original boolean;
  same_wallet boolean;
BEGIN
  IF source IS NULL THEN RETURN NULL; END IF;
  PERFORM private.burimunsi_auto_jobs_guard();
  IF TG_RELID<>'private.burimunsi_auto_sms_jobs'::regclass
    OR NEW.collection_id IS DISTINCT FROM current_setting('burimunsi.collection_id',true)
    OR current_setting('burimunsi.payment_record_frame',true) IS DISTINCT FROM '1'
    OR current_setting('burimunsi.native_receipt_frame',true) IS DISTINCT FROM '1'
    OR source->>'sourceId' IS DISTINCT FROM NEW.source_id OR source->>'attempt' IS DISTINCT FROM NEW.attempt_id::text
    OR source->>'simScope' IS NULL OR source->>'simScope' NOT IN ('single','multiple','unknown') THEN
    RAISE EXCEPTION 'receipt_source_proof_scope_required' USING ERRCODE='42501';
  END IF;
  SELECT a.output_json::jsonb INTO STRICT extraction
  FROM app.momo_parse_attempts a JOIN app.sms_receipts r ON r.id=a.raw_sms_id AND r.body_sha256=a.source_body_sha256
  WHERE a.id=NEW.attempt_id::text AND r.id=NEW.source_id AND r.body_sha256=source->>'bodySha256' AND a.outcome=NEW.relation;

  SELECT p.* INTO STRICT payment FROM burimunsi.payments p WHERE p.id=NEW.payment_id
    AND p.collection_id=NEW.collection_id AND p.receiving_account_id=NEW.receiving_account_id FOR UPDATE;
  original:=NEW.relation='accepted' AND payment.sms_source_id=NEW.source_id;
  candidate:=private._burimunsi_payment_sms_phone(extraction->>'payer_identifier_raw');
  IF original AND payment.direction='incoming' AND extraction->>'event_kind'='incoming_receipt'
    AND candidate IS NOT NULL AND candidate=source->>'payer'
    AND candidate=private._burimunsi_payment_sms_phone(payment.counterparty_identifier) THEN
    UPDATE burimunsi.payments SET payer_sms_destination_sha256=encode(sha256(convert_to(candidate,'UTF8')),'hex')
      WHERE id=payment.id;
  END IF;

  IF source->>'wallet' IS NOT NULL THEN
    SELECT a.public_code INTO STRICT account_identifier FROM app.momo_receiving_accounts a
      WHERE a.id=payment.receiving_account_id AND a.status='active' AND a.provider=payment.provider;
    same_wallet:=coalesce(private._burimunsi_payment_sms_phone(source->>'wallet'),source->>'wallet')
      =coalesce(private._burimunsi_payment_sms_phone(account_identifier),account_identifier);
    IF same_wallet IS FALSE THEN
      -- An explicitly different wallet contradicts this source's group assignment.
      INSERT INTO burimunsi.payment_evidence_holds(payment_id,collection_id) VALUES(payment.id,payment.collection_id)
        ON CONFLICT(payment_id) DO UPDATE SET wallet_only=false WHERE burimunsi.payment_evidence_holds.wallet_only;
      RETURN NULL;
    END IF;
    IF same_wallet AND (original OR (NEW.relation='duplicate' AND NEW.source_id<>payment.sms_source_id
        AND payment.provider_reference=source->>'walletReference')) THEN
      UPDATE burimunsi.payments SET receipt_wallet_confirmed=true WHERE id=payment.id AND NOT receipt_wallet_confirmed;
      DELETE FROM burimunsi.payment_evidence_holds WHERE payment_id=payment.id AND collection_id=payment.collection_id AND wallet_only;
      RETURN NULL;
    END IF;
  END IF;
  IF (source->>'simScope'='multiple' OR source->'walletAmbiguous'='true'::jsonb OR (source->>'wallet' IS NOT NULL AND same_wallet IS NULL))
    AND NOT payment.receipt_wallet_confirmed THEN
    INSERT INTO burimunsi.payment_evidence_holds(payment_id,collection_id,wallet_only) VALUES(payment.id,payment.collection_id,true)
      ON CONFLICT(payment_id) DO NOTHING;
  END IF;
  RETURN NULL;
END $proof$;
REVOKE ALL ON FUNCTION private._burimunsi_record_receipt_source_proof()
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_sms_runtime,collect_importer;
CREATE TRIGGER burimunsi_record_receipt_source_proof AFTER UPDATE OF state ON private.burimunsi_auto_sms_jobs
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM 'completed' AND NEW.state='completed' AND NEW.payment_id IS NOT NULL
    AND NEW.relation IN ('accepted','duplicate')) EXECUTE FUNCTION private._burimunsi_record_receipt_source_proof();
ALTER TABLE private.burimunsi_auto_sms_jobs ENABLE ALWAYS TRIGGER burimunsi_record_receipt_source_proof;

-- Withhold the unproved number itself: a guessed payer cannot suppress an
-- independently authorised member receipt by accidentally sharing its number.
CREATE OR REPLACE FUNCTION private._burimunsi_allocation_contact(p_group text,p_payment text)
RETURNS TABLE(destination text,amount_rwf bigint,reference text,reason text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT contact.phone,p.amount_rwf,p.provider_reference,
    CASE WHEN EXISTS (SELECT FROM burimunsi.payment_evidence_holds h WHERE h.payment_id=p.id AND h.collection_id=p.collection_id)
      THEN 'payment_evidence_conflict'
    WHEN contact.phone IS NULL THEN 'unverified_destination'
    WHEN EXISTS(SELECT FROM app.users u LEFT JOIN app.notification_preferences n ON n.user_id=u.id
      LEFT JOIN app.assisted_sms_authorizations auth ON auth.recipient_user_id=u.id AND auth.collection_id=p_group
      WHERE private._burimunsi_payment_sms_phone(u.momo_number)=contact.phone
        AND (n.payment_updates=0 OR auth.enabled=0 OR (auth.recipient_user_id IS NOT NULL AND
          (auth.destination_sha256 IS DISTINCT FROM encode(sha256(convert_to(contact.phone,'UTF8')),'hex')
           OR (auth.phone_verification_challenge_id IS NOT NULL
             AND private.managed_phone_binding(u.id,auth.phone_verification_challenge_id,contact.phone) IS DISTINCT FROM true)))
          OR EXISTS(SELECT FROM app.privacy_retention_barriers b WHERE b.subject_id=u.id))) THEN 'preferences_disabled'
    END
  FROM burimunsi.payments p
  LEFT JOIN LATERAL (
    SELECT private._burimunsi_payment_sms_phone(p.counterparty_identifier) AS phone
    WHERE p.payer_sms_destination_sha256=encode(sha256(convert_to(private._burimunsi_payment_sms_phone(p.counterparty_identifier),'UTF8')),'hex')
      AND EXISTS (SELECT FROM app.sms_receipts s JOIN app.momo_parse_attempts a
        ON a.raw_sms_id=s.id AND a.source_body_sha256=s.body_sha256 AND a.outcome='accepted'
        WHERE s.id=p.sms_source_id AND a.output_json::jsonb->>'event_kind'='incoming_receipt'
          AND private._burimunsi_payment_sms_phone(a.output_json::jsonb->>'payer_identifier_raw')=private._burimunsi_payment_sms_phone(p.counterparty_identifier))
  ) contact ON true
  WHERE p.collection_id=p_group AND p.id=p_payment AND p.member_id IS NOT NULL AND p.direction='incoming'
$fn$;
COMMIT;
