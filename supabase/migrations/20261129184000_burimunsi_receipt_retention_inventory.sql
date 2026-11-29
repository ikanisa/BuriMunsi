-- Include the allocation receipt, its consent evidence and the shared link key
-- in the existing retention inventory without returning their contents.
BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $inventory$
DECLARE classes jsonb; names text; body text; definition text;
  anchor constant text:='''managed:storage_iceberg''';
BEGIN
  PERFORM private._collect_fence_require_operator();
  IF NOT EXISTS(SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'receipt_inventory_requires_fence';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('name','private:'||name,'relation','private.'||name,'scope','unmapped_private',
    'purpose',purpose,'known_links',links,'blocked',true) ORDER BY name),
    string_agg(quote_literal('private:'||name),',' ORDER BY name) INTO classes,names FROM (VALUES
    ('burimunsi_allocation_receipts','Original amount and balance receipt dispatch record','Group, payment, intended member and original gateway attempt'),
    ('burimunsi_receipt_phone_ownership','Verified member contact attestation','Group, member, ownership event and destination digest'),
    ('burimunsi_direct_receipt_preferences','Current balance receipt decision','Group, member, destination digest and consent revision'),
    ('burimunsi_receipt_preference_offers','Issue and redemption of private receipt links','Original attempt, group, member, phone ownership and consent decision'),
    ('burimunsi_receipt_link_key','Shared key for deriving private capability links','System-wide key shared by active receipt preferences')
  ) v(name,purpose,links);
  IF EXISTS(SELECT FROM jsonb_array_elements(classes) c WHERE to_regclass(c->>'relation') IS NULL OR EXISTS(
    SELECT FROM jsonb_array_elements(private._retention_manifest_catalog_v2()->'private_classes') prior WHERE prior->>'name'=c->>'name')) THEN
    RAISE EXCEPTION 'receipt_inventory_predecessor_changed';
  END IF;
  SELECT prosrc,pg_get_functiondef(oid) INTO STRICT body,definition FROM pg_proc
    WHERE oid='private._retention_manifest_catalog_v2()'::regprocedure AND proowner='postgres'::regrole;
  IF length(definition)-length(replace(definition,body,''))<>length(body) THEN RAISE EXCEPTION 'receipt_inventory_catalog_changed'; END IF;
  EXECUTE replace(definition,body,format('SELECT jsonb_set(base,''{private_classes}'',(base->''private_classes'')||%L::jsonb) FROM (%s) prior(base)',
    classes::text,rtrim(body,E'; \t\r\n')));
  SELECT prosrc,pg_get_functiondef(oid) INTO STRICT body,definition FROM pg_proc
    WHERE oid='private.retention_capture_inventory_v2(uuid,text,bigint,text,integer)'::regprocedure AND proowner='postgres'::regrole;
  IF length(body)-length(replace(body,anchor,''))<>length(anchor) THEN RAISE EXCEPTION 'receipt_inventory_capture_changed'; END IF;
  EXECUTE replace(definition,body,replace(body,anchor,names||','||anchor));
END $inventory$;
COMMIT;
