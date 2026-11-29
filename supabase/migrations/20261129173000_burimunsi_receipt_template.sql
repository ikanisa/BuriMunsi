-- Keep the original rendering for an already-armed message. New balance texts
-- use the member's payment amount and signed group balance only.
BEGIN;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
  PERFORM private._collect_fence_require_operator();
  IF NOT EXISTS (SELECT FROM private.collect_fence_control WHERE singleton AND mode='fenced' FOR UPDATE) THEN
    RAISE EXCEPTION 'receipt_template_requires_fence' USING ERRCODE='55000';
  END IF;
END $preflight$;

ALTER TABLE private.burimunsi_allocation_receipts
  ADD COLUMN receipt_template_version smallint NOT NULL DEFAULT 1 CHECK (receipt_template_version IN (1,2));
ALTER TABLE private.burimunsi_allocation_receipts ALTER COLUMN receipt_template_version SET DEFAULT 2;

-- Change only the result of the established scoped claim. Reconciliation can
-- still reconstruct the old body and private link after a lost acknowledgment.
DO $claim$
DECLARE
  definition text:=pg_get_functiondef('private.burimunsi_claim_allocation_sms(text,timestamptz,text,uuid,boolean)'::regprocedure);
  anchor constant text:='''member_balance_rwf'',r.member_balance_rwf::text';
BEGIN
  IF length(definition)-length(replace(definition,anchor,''))<>length(anchor) THEN
    RAISE EXCEPTION 'receipt_template_claim_preimage_changed';
  END IF;
  EXECUTE replace(definition,anchor,
    '''receipt_template_version'',CASE WHEN r.body_sha256 IS NULL THEN 2 ELSE r.receipt_template_version END,'||anchor);
END $claim$;

-- Older workers cannot arm a balance in the previous format during a rolling
-- upgrade. Payer-only acknowledgments and enrollment invitations keep their contract.
DO $prepare$
DECLARE
  definition text:=pg_get_functiondef('private._burimunsi_prepare_allocation_sms(text,uuid,uuid,text,integer)'::regprocedure);
  guard constant text:='p_template<>2 AND (r.balance_member_id IS NOT NULL OR EXISTS (SELECT FROM private.burimunsi_receipt_preference_offers o WHERE o.attempt_id=r.attempt_id AND o.include_in_sms))';
  save constant text:='SET body_sha256=p_hash,status=';
BEGIN
  IF length(definition)-length(replace(definition,guard,''))<>length(guard) OR
     length(definition)-length(replace(definition,save,''))<>length(save) THEN
    RAISE EXCEPTION 'receipt_template_prepare_preimage_changed';
  END IF;
  definition:=replace(definition,guard,
    '(r.balance_member_id IS NOT NULL AND p_template<>3) OR (p_template=3 AND r.balance_member_id IS NULL) OR (p_template=1 AND EXISTS (SELECT FROM private.burimunsi_receipt_preference_offers o WHERE o.attempt_id=r.attempt_id AND o.include_in_sms))');
  EXECUTE replace(definition,save,'SET receipt_template_version=CASE WHEN p_template=3 THEN 2 ELSE r.receipt_template_version END,body_sha256=p_hash,status=');
END $prepare$;

CREATE FUNCTION private.burimunsi_prepare_member_allocation_sms_v3(p_group text,p_attempt uuid,p_token uuid,p_hash text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $prepare$
  SELECT private._burimunsi_prepare_allocation_sms(p_group,p_attempt,p_token,p_hash,3)
$prepare$;
REVOKE ALL ON FUNCTION private.burimunsi_prepare_member_allocation_sms_v3(text,uuid,uuid,text)
  FROM PUBLIC,anon,authenticated,service_role,collect_importer,collect_sms_runtime;
GRANT EXECUTE ON FUNCTION private.burimunsi_prepare_member_allocation_sms_v3(text,uuid,uuid,text) TO collect_runtime;

-- The confirmed enrollment page already gives the member a private turn-off
-- link. Avoid issuing a second link on each new balance-bearing receipt.
DO $offer$
DECLARE
  definition text:=pg_get_functiondef('private._burimunsi_allocation_receipt()'::regprocedure);
  anchor constant text:=$old$IF FOUND THEN
      PERFORM private._burimunsi_make_receipt_offer(NEW.collection_id,NEW.member_id,direct_contact.ownership_id,
        direct_contact.digest,'disable',preference_revision,receipt_id);
    ELSIF NOT EXISTS$old$;
BEGIN
  IF length(definition)-length(replace(definition,anchor,''))<>length(anchor) THEN
    RAISE EXCEPTION 'balance_preference_offer_preimage_changed';
  END IF;
  EXECUTE replace(definition,anchor,'IF NOT FOUND AND NOT EXISTS');
END $offer$;

-- A member can revisit the original opt-in SMS to recover a turn-off link.
-- Expiry still prevents a new opt-in. A consumed invitation can only recover
-- the off-only capability for the same active decision, verified owner and
-- destination. Reopening it cannot revive a withdrawn or superseded decision.
DO $recovery$
DECLARE
  definition text:=pg_get_functiondef('private.burimunsi_redeem_receipt_preference(text,text)'::regprocedure);
  expiry constant text:='offer.expires_at<=at_time';
  recovered constant text:=$old$IF FOUND THEN reply:=jsonb_build_object('status','enabled','revoke_token',revoke_token); END IF;$old$;
BEGIN
  IF length(definition)-length(replace(definition,expiry,''))<>2*length(expiry) OR
     length(definition)-length(replace(definition,recovered,''))<>length(recovered) THEN
    RAISE EXCEPTION 'receipt_preference_recovery_preimage_changed';
  END IF;
  definition:=replace(definition,expiry,
    '(offer.expires_at<=at_time AND (p_action<>''enable'' OR offer.consumed_at IS NULL))');
  EXECUTE replace(definition,recovered,$new$IF NOT FOUND THEN
            revoke_token:=private._burimunsi_make_receipt_offer(offer.collection_id,offer.member_id,
              offer.ownership_id,offer.destination_sha256,'disable',pref.revision,NULL);
            UPDATE private.burimunsi_receipt_preference_offers SET revoke_offer_id=(
              SELECT o.id FROM private.burimunsi_receipt_preference_offers o
              WHERE o.digest=encode(sha256(convert_to(revoke_token,'UTF8')),'hex')
            ) WHERE id=offer.id;
          END IF;
          reply:=jsonb_build_object('status','enabled','revoke_token',revoke_token);$new$);
END $recovery$;
COMMIT;
