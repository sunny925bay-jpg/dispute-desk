-- Up Migration

-- ---------------------------------------------------------------------------------------------
-- Webhook intake and the transactional outbox.
--
-- Intake (one transaction): INSERT webhook_events ... ON CONFLICT (stripe_event_id) DO NOTHING;
-- if a row was inserted, INSERT the matching outbox row. A replayed or duplicate Stripe event
-- therefore inserts nothing and is acknowledged with 200.
--
-- Worker: claims one outbox row with FOR UPDATE SKIP LOCKED, applies the state transition and
-- ledger entries in the SAME transaction, marks the row processed, commits. Safe with N workers.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE webhook_events (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stripe_event_id   text        NOT NULL UNIQUE CHECK (stripe_event_id ~ '^evt_[A-Za-z0-9_]+$'),
  type              text        NOT NULL,
  -- Stripe test mode only: live events are rejected at the door and can never be stored.
  livemode          boolean     NOT NULL CHECK (livemode = false),
  api_version       text,
  stripe_created_at timestamptz NOT NULL,
  payload           jsonb       NOT NULL,
  -- data.object.id (e.g. dp_...), extracted at intake so per-dispute event ordering is cheap.
  stripe_object_id  text,
  received_at       timestamptz NOT NULL DEFAULT now(),
  processed_at      timestamptz
);
CREATE INDEX webhook_events_object_idx ON webhook_events (stripe_object_id, stripe_created_at)
  WHERE processed_at IS NOT NULL;

CREATE TABLE outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  aggregate    text        NOT NULL CHECK (aggregate IN ('stripe_event')),
  aggregate_id bigint      NOT NULL,
  payload      jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Retry scheduling: a row is claimable once available_at has passed.
  available_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  attempts     integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error   text,
  -- Dead-lettered after too many failures (or a permanent error); needs a human.
  dead_at      timestamptz,
  CONSTRAINT outbox_one_row_per_aggregate UNIQUE (aggregate, aggregate_id),
  CONSTRAINT outbox_done_or_dead CHECK (processed_at IS NULL OR dead_at IS NULL)
);

-- The worker's claim query: oldest ready row first.
CREATE INDEX outbox_ready_idx ON outbox (available_at, id)
  WHERE processed_at IS NULL AND dead_at IS NULL;

-- Stored webhook payloads are evidence: only processed_at may ever change, and rows are never
-- deleted.
CREATE FUNCTION webhook_events_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.stripe_event_id, NEW.type, NEW.livemode, NEW.api_version,
      NEW.stripe_created_at, NEW.payload, NEW.stripe_object_id, NEW.received_at)
     IS DISTINCT FROM
     (OLD.id, OLD.stripe_event_id, OLD.type, OLD.livemode, OLD.api_version,
      OLD.stripe_created_at, OLD.payload, OLD.stripe_object_id, OLD.received_at) THEN
    RAISE EXCEPTION 'webhook_events rows are immutable except processed_at'
      USING ERRCODE = 'DD003';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER webhook_events_before_update BEFORE UPDATE ON webhook_events
  FOR EACH ROW EXECUTE FUNCTION webhook_events_before_update();
CREATE TRIGGER webhook_events_no_delete BEFORE DELETE ON webhook_events
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER webhook_events_no_truncate BEFORE TRUNCATE ON webhook_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();

-- Down Migration

DROP TABLE outbox;
DROP TABLE webhook_events;
DROP FUNCTION webhook_events_before_update();
