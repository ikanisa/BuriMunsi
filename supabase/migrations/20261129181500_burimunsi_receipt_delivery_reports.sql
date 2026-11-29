-- The gateway can close the report window after every part has been sent.
-- Keep that evidence distinct from an explicit unknown carrier callback.
BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $migration$
DECLARE
  definition text:=pg_get_functiondef('private.burimunsi_finish_allocation_sms(text,uuid,uuid,text,text,text)'::regprocedure);
  states constant text:='p_state NOT IN (''accepted'',''suppressed'',''unknown'')';
  accepted constant text:='IF p_state=''accepted'' THEN';
  lane constant text:='lane:=CASE WHEN p_provider IN';
  reason constant text:='why:=CASE WHEN p_provider IN';
  anchor text;
BEGIN
  PERFORM private._collect_fence_require_operator();
  IF NOT EXISTS(SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'receipt_delivery_reports_require_fence';
  END IF;
  FOREACH anchor IN ARRAY ARRAY[states,accepted,lane,reason] LOOP
    IF length(definition)-length(replace(definition,anchor,''))<>length(anchor) THEN
      RAISE EXCEPTION 'receipt_delivery_report_preimage_changed';
    END IF;
  END LOOP;
  definition:=replace(definition,states,'p_state NOT IN (''accepted'',''suppressed'',''unknown'',''carrier_report_overdue'')');
  definition:=replace(definition,accepted,$body$IF p_state IN ('accepted','carrier_report_overdue') THEN
    IF p_state='carrier_report_overdue' AND p_provider IS DISTINCT FROM 'delivery_unconfirmed' THEN RETURN false; END IF;$body$);
  definition:=replace(definition,lane,'lane:=CASE WHEN p_state=''carrier_report_overdue'' THEN ''sent'' WHEN p_provider IN');
  EXECUTE replace(definition,reason,'why:=CASE WHEN p_state=''carrier_report_overdue'' THEN p_state WHEN p_provider IN');
END $migration$;
COMMIT;
