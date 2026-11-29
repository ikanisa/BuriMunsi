-- Read-only custodian export for wallet_reconciliation.py. Supply all five
-- psql variables. A payment with unknown event time requires human placement.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '1s';

-- Reject accidental broad or ambiguous inputs before writing any CSV bytes.
WITH bounds AS MATERIALIZED (
  SELECT :'start'::text AS window_start, :'end'::text AS window_end
)
SELECT CASE WHEN
  length(btrim(:'collection_id')) BETWEEN 1 AND 160
  AND length(btrim(:'receiving_account_id')) BETWEEN 1 AND 160
  AND length(btrim(:'provider')) BETWEEN 1 AND 160
  AND :'start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  AND :'end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  AND pg_input_is_valid(:'start', 'timestamp with time zone')
  AND pg_input_is_valid(:'end', 'timestamp with time zone')
THEN window_start::timestamptz < window_end::timestamptz ELSE false END AS wallet_export_inputs_valid FROM bounds \gset
\if :wallet_export_inputs_valid
SET LOCAL burimunsi.collection_id = :'collection_id';
COPY (
  SELECT collection_id, receiving_account_id, provider, 'RWF' AS currency,
         occurred_at, provider_reference, direction, amount_rwf, allocation_state
  FROM burimunsi.payments
  WHERE collection_id = :'collection_id'
    AND receiving_account_id = :'receiving_account_id'
    AND provider = :'provider'
    AND (occurred_at IS NULL OR
         (occurred_at >= :'start'::timestamptz AND occurred_at < :'end'::timestamptz))
  ORDER BY occurred_at NULLS LAST, id
) TO STDOUT WITH (FORMAT csv, HEADER);
\else
SELECT 'invalid_wallet_export_inputs'::integer;
\endif
COMMIT;
