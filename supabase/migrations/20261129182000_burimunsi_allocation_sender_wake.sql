-- Use the same enrolled sender at wake, job selection and final radio permit.
-- The signal contains no recipient, balance, receipt ID or payment reference.
BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  PERFORM private._collect_fence_require_operator();
  IF NOT EXISTS(SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'receipt_sender_wake_requires_fence';
  END IF;
END $preflight$;

CREATE POLICY burimunsi_wake_allocation_receipt ON private.burimunsi_allocation_receipts FOR SELECT TO postgres
 USING(current_setting('burimunsi.gateway_wake_frame',true)='1' AND current_setting('role',true)='collect_sms_runtime'
   AND current_setting('collect.sms_verified',true)='true');

CREATE OR REPLACE FUNCTION private._burimunsi_gateway_wake_allowed(p_device text,p_binding text,p_group text,p_app text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $wake$
  SELECT EXISTS(SELECT FROM collect_sms.devices d
    JOIN private.burimunsi_scopes s ON s.collection_id=p_group AND (s.enabled OR s.active_binding_id IS NULL)
    JOIN app.collections c ON c.id=s.collection_id AND c.status='active'
    WHERE d.installation_id=p_device AND d.ready=1 AND d.revoked_at IS NULL
      AND p_binding=encode(sha256(convert_to('burimunsi:gateway-wake:v1:'||d.token_hash,'UTF8')),'hex')
      AND private._burimunsi_allocation_sender_allowed(p_app,p_device)
      AND EXISTS(SELECT FROM private.collect_fence_control WHERE singleton AND mode='open'));
$wake$;

CREATE OR REPLACE FUNCTION private._burimunsi_gateway_wake_message() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $wake$
DECLARE prior text:=current_setting('burimunsi.gateway_wake_frame',true); prior_topic text:=current_setting('realtime.topic',true);
  channel text; attempt uuid; body_hash text; destination_hash text;
BEGIN
  IF NEW.kind<>'receipt' OR current_setting('role',true) IS DISTINCT FROM 'collect_sms_runtime'
    OR current_setting('collect.sms_verified',true) IS DISTINCT FROM 'true' THEN RETURN NULL; END IF;
  PERFORM set_config('burimunsi.gateway_wake_frame','1',true);
  IF NEW.idempotency_key ~ '^allocation:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND NEW.message_id=NEW.application_id||':'||NEW.idempotency_key THEN
    attempt:=substr(NEW.idempotency_key,12)::uuid;
  END IF;
  body_hash:=encode(sha256(convert_to(NEW.text,'UTF8')),'hex');
  destination_hash:=encode(sha256(convert_to(NEW.to_number,'UTF8')),'hex');
  SELECT w.topic INTO channel FROM private.burimunsi_gateway_wake_channels w
    WHERE w.application_id=NEW.application_id AND w.expires_at>clock_timestamp()
      AND (NEW.owner_installation_id IS NULL OR w.installation_id=NEW.owner_installation_id)
      AND (EXISTS(SELECT FROM private.burimunsi_allocation_receipts r WHERE r.attempt_id=attempt
             AND r.application_id=w.application_id AND r.collection_id=w.collection_id
             AND r.body_sha256=body_hash AND r.destination_sha256=destination_hash)
        OR EXISTS(SELECT FROM private.burimunsi_payment_sms_deliveries d WHERE d.message_id=NEW.message_id
             AND d.application_id=w.application_id AND d.collection_id=w.collection_id AND d.idempotency_key=NEW.idempotency_key
             AND d.body_sha256=body_hash AND d.destination_sha256=destination_hash))
      AND private._burimunsi_gateway_wake_allowed(w.installation_id,w.credential_binding,w.collection_id,w.application_id);
  IF FOUND THEN PERFORM realtime.send('{"changed":true}'::jsonb,'gateway_sync',channel,true); END IF;
  PERFORM set_config('burimunsi.gateway_wake_frame',coalesce(prior,''),true),set_config('realtime.topic',coalesce(prior_topic,''),true);
  RETURN NULL;
EXCEPTION WHEN OTHERS OR query_canceled OR assert_failure THEN RAISE WARNING 'burimunsi_gateway_wake_unavailable'; RETURN NULL;
END $wake$;
COMMIT;
