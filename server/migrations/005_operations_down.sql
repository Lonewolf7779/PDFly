BEGIN;
LOCK TABLE pdfly_operations, pdfly_dispatch IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pdfly_operations WHERE settled_at IS NULL OR expires_at > now()) THEN
    RAISE EXCEPTION 'Drain operations and allow the replay window to expire before rollback';
  END IF;
END $$;
DROP TABLE pdfly_dispatch;
DROP TABLE pdfly_operations;
COMMIT;
