-- Shop data erasure on PostgreSQL 18.
--
-- stocky_privacy_erase_shop_batch deletes table by table and skips a parent
-- table whose rows are still referenced, to take it on a later pass. It
-- recognised that case by the error class foreign_key_violation (23503).
-- PostgreSQL 18 reports a delete refused by an ON DELETE RESTRICT key as
-- restrict_violation (23001) instead, so there the first such parent (the
-- inventory ledger's operations, held by their lines) ended the call with an
-- error and no shop with ledger rows could be erased.
--
-- The function now skips on either class; both names exist on every
-- supported PostgreSQL version. Nothing else changes. CREATE OR REPLACE keeps
-- the function's owner and grants, so a database where sync:roles:provision
-- has already handed it to stocky_privacy_erasure_owner needs nothing rerun.
CREATE OR REPLACE FUNCTION stocky_privacy_erase_shop_batch(p_shop_id text, p_max_rows integer)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_enabled boolean;
  v_reason text;
  v_table text;
  v_step bigint;
  v_deleted bigint := 0;
  v_budget bigint;
  v_blocked text := NULL;
BEGIN
  IF p_shop_id IS NULL OR p_shop_id = '' THEN
    RAISE EXCEPTION 'stocky_privacy_erasure_invalid_shop'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_max_rows IS NULL OR p_max_rows < 1 OR p_max_rows > 100000 THEN
    RAISE EXCEPTION 'stocky_privacy_erasure_invalid_batch'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_budget := p_max_rows;

  -- One erasure per shop at a time.
  PERFORM pg_advisory_xact_lock(hashtextextended('stocky_privacy_erasure:' || p_shop_id, 0));

  SELECT s."processingEnabled", s."processingDisabledReason"::text
    INTO v_enabled, v_reason
    FROM public."Shop" s
   WHERE s."id" = p_shop_id;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  IF v_enabled OR v_reason IS DISTINCT FROM 'REDACTED' THEN
    RAISE EXCEPTION 'stocky_privacy_erasure_refused: shop is not marked REDACTED'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- Row-level policies for the function owner only match this shop.
  PERFORM set_config('stocky.privacy_erasure_shop_id', p_shop_id, true);

  FOR v_table IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND a.attname = 'shopId'
       AND a.attnum > 0
       AND NOT a.attisdropped
     ORDER BY c.relname
  LOOP
    EXIT WHEN v_budget <= 0;
    BEGIN
      EXECUTE format(
        'DELETE FROM public.%1$I WHERE ctid IN (SELECT ctid FROM public.%1$I WHERE "shopId" = $1 LIMIT $2)',
        v_table
      ) USING p_shop_id, v_budget;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_deleted := v_deleted + v_step;
      v_budget := v_budget - v_step;
    EXCEPTION WHEN foreign_key_violation OR restrict_violation THEN
      v_blocked := v_table;
    END;
  END LOOP;

  IF v_deleted > 0 OR v_budget <= 0 THEN
    RETURN v_deleted;
  END IF;

  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION 'stocky_privacy_erasure_stalled: rows in % are still referenced', v_blocked
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  DELETE FROM public."Shop" s WHERE s."id" = p_shop_id;
  RETURN 1;
END;
$$;
