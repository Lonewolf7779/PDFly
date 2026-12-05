BEGIN;
CREATE TABLE pdfly_operations (
  id uuid PRIMARY KEY,
  subject_key text NOT NULL,
  period text NOT NULL,
  scope text NOT NULL,
  idem_hash char(64),
  fingerprint char(64) NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  kind text NOT NULL CHECK (kind IN ('async','sync')),
  state text NOT NULL CHECK (state IN ('queued','processing','completed','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  attempt uuid,
  lease_until timestamptz,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  expires_at timestamptz NOT NULL,
  UNIQUE(subject_key, scope, idem_hash)
);
CREATE INDEX pdfly_operations_lease ON pdfly_operations(lease_until) WHERE state='processing';
CREATE INDEX pdfly_operations_expiry ON pdfly_operations(expires_at);
CREATE INDEX pdfly_operations_outstanding ON pdfly_operations(id) WHERE kind='async' AND settled_at IS NULL;
CREATE TABLE pdfly_dispatch (
  operation_id uuid PRIMARY KEY REFERENCES pdfly_operations(id) ON DELETE CASCADE,
  sends integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pdfly_dispatch_due ON pdfly_dispatch(available_at);
COMMIT;
