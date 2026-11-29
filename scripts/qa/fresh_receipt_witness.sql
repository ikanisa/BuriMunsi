-- Read-only witness for one independently observed, ordinary incoming MoMo
-- receipt. Run with -X -qAt -v ON_ERROR_STOP=1 and private psql bindings.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';

-- Reject missing or ambiguous evidence bindings before setting scope or reading rows.
WITH inputs AS MATERIALIZED (
  SELECT :'amount_rwf'::text AS amount, :'start'::text AS starts, :'end'::text AS ends
)
SELECT CASE WHEN
  :'collection_id' ~ '^[^[:space:]]{1,160}$'
  AND :'receiving_account_id' ~ '^[^[:space:]]{1,160}$'
  AND :'provider' ~ '^[^[:space:]]{1,160}$'
  AND :'provider_reference' ~ '^[^[:space:]]{1,160}$'
  AND amount ~ '^[0-9]{1,16}$'
  AND starts ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  AND ends ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  AND pg_input_is_valid(starts, 'timestamp with time zone')
  AND pg_input_is_valid(ends, 'timestamp with time zone')
THEN amount::bigint BETWEEN 1 AND 9007199254740991
  AND ends::timestamptz > starts::timestamptz
  AND ends::timestamptz - starts::timestamptz <= interval '1 day'
ELSE false END AS valid_witness_input FROM inputs \gset
\if :valid_witness_input
SET LOCAL burimunsi.collection_id = :'collection_id';
SELECT json_build_object(
  'visible_reference_rows', count(*),
  'matching_incoming_rows', count(*) FILTER (WHERE direction = 'incoming' AND amount_matches AND event_in_window),
  'fresh_sms_linked_rows', count(*) FILTER (
    WHERE direction = 'incoming' AND amount_matches AND event_in_window
      AND payment_in_window AND capture_in_window
  )
)
FROM (
  SELECT p.direction, p.amount_rwf = :'amount_rwf'::bigint AS amount_matches,
         p.occurred_at >= :'start'::timestamptz AND p.occurred_at < :'end'::timestamptz AS event_in_window,
         p.created_at >= :'start'::timestamptz AND p.created_at < :'end'::timestamptz AS payment_in_window,
         s.stored_at >= :'start'::timestamptz AND s.stored_at < :'end'::timestamptz AS capture_in_window
  FROM burimunsi.payments p
  LEFT JOIN burimunsi.raw_sms s ON s.id = p.sms_source_id AND s.collection_id = p.collection_id
  WHERE p.collection_id = :'collection_id'
    AND p.receiving_account_id = :'receiving_account_id'
    AND p.provider = :'provider'
    AND p.provider_reference = :'provider_reference'
) witness;
\else
-- Raise a fixed error rather than returning an apparent zero-count result.
SELECT 'invalid_fresh_receipt_witness_input'::integer;
\endif
COMMIT;
