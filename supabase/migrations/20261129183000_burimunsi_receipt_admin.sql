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
    OR NOT EXISTS (SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'allocation_receipt_admin_requires_fence' USING ERRCODE='55000';
  END IF;
END $preflight$;

CREATE FUNCTION private.burimunsi_admin_allocation_receipts(p_collection text,p_payment text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE result jsonb; prior_group text:=current_setting('burimunsi.collection_id',true);
  prior_inbox text:=current_setting('burimunsi.inbox_frame',true);
BEGIN
  PERFORM private.burimunsi_observation_admin_scope(p_collection,false);
  PERFORM private._burimunsi_assert_browser_sms_payments_read(p_collection);
  PERFORM set_config('burimunsi.collection_id',p_collection,true),set_config('burimunsi.inbox_frame','1',true);
  SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'recipient',CASE WHEN r.recipient_kind='payer' AND r.balance_member_id IS NOT NULL THEN 'payer_and_member' ELSE r.recipient_kind END,
      'status',r.status,'reason',r.reason) ORDER BY r.recipient_kind='member'),'[]'::jsonb)
    FROM private.burimunsi_allocation_receipts r WHERE r.collection_id=p.collection_id AND r.payment_id=p.id)
    INTO result FROM burimunsi.payments p WHERE p.collection_id=p_collection AND p.id=p_payment;
  PERFORM set_config('burimunsi.collection_id',coalesce(prior_group,''),true),set_config('burimunsi.inbox_frame',coalesce(prior_inbox,''),true);
  RETURN result;
END $fn$;

CREATE FUNCTION private.burimunsi_admin_allocation_sms_health(p_collection text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE result jsonb; principal text; prior_group text:=current_setting('burimunsi.collection_id',true);
BEGIN
  principal:=private.burimunsi_observation_admin_scope(p_collection,false)->>'principalId';
  IF principal IS NULL OR private.assert_actor('system_health.read',NULL,NULL,1,NULL) IS DISTINCT FROM principal THEN
    RAISE EXCEPTION 'admin_health_required' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('burimunsi.collection_id',p_collection,true);
  -- A combined notice represents one gateway message and one outcome for each intended recipient.
  WITH notices AS MATERIALIZED (
    SELECT recipients.role,r.status,r.reason,r.allocated_at,r.evidence_sha256 IS NULL AS unobserved,
      r.status IN ('pending','gateway_accepted','sent','unknown') AS outstanding
    FROM private.burimunsi_allocation_receipts r
    CROSS JOIN (VALUES ('payer'),('member')) recipients(role)
    WHERE r.collection_id=p_collection AND
      (r.recipient_kind=recipients.role OR (recipients.role='member' AND r.balance_member_id IS NOT NULL))
  ), totals AS (
    SELECT role,status,count(*) AS n FROM notices GROUP BY role,status
  ), reasons AS (
    SELECT role,reason,count(*) AS n FROM notices WHERE reason IS NOT NULL GROUP BY role,reason
  )
  SELECT jsonb_object_agg(roles.role,jsonb_build_object(
    'counts',(SELECT jsonb_object_agg(s.status,coalesce(t.n,0)) FROM
      unnest(ARRAY['pending','gateway_accepted','sent','delivered','failed','unknown','suppressed','expired']) s(status)
      LEFT JOIN totals t ON t.status=s.status AND t.role=roles.role),
    'reasons',coalesce((SELECT jsonb_object_agg(reason,n) FROM reasons WHERE role=roles.role),'{}'::jsonb),
    'unobserved',(SELECT count(*) FROM notices WHERE role=roles.role AND outstanding AND unobserved),
    'oldest_outstanding_seconds',(SELECT greatest(0,floor(extract(epoch FROM statement_timestamp()-min(allocated_at))))::bigint
      FROM notices WHERE role=roles.role AND outstanding HAVING count(*)>0),
    'oldest_pending_seconds',(SELECT greatest(0,floor(extract(epoch FROM statement_timestamp()-min(allocated_at))))::bigint
      FROM notices WHERE role=roles.role AND status='pending' HAVING count(*)>0)
  )) INTO result FROM (VALUES ('payer'),('member')) roles(role);
  PERFORM set_config('burimunsi.collection_id',coalesce(prior_group,''),true);
  RETURN result;
END $fn$;

REVOKE ALL ON FUNCTION private.burimunsi_admin_allocation_receipts(text,text),
  private.burimunsi_admin_allocation_sms_health(text)
  FROM PUBLIC,anon,authenticated,service_role,collect_runtime,collect_importer,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION private.burimunsi_admin_allocation_receipts(text,text),
  private.burimunsi_admin_allocation_sms_health(text) TO collect_runtime;

COMMIT;
