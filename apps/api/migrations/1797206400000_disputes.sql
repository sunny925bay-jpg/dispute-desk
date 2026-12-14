-- Up Migration

-- ---------------------------------------------------------------------------------------------
-- Disputes, their append-only audit log, and the state machine.
--
-- Custom SQLSTATEs raised by this schema (class "DD"); the API maps these to HTTP errors:
--   DD001  illegal dispute state transition
--   DD002  unbalanced or malformed journal entry
--   DD003  attempt to modify an immutable row or column
--   DD004  ledger inconsistent with dispute state
--   DD005  no actor set for an audited change
--   DD006  refund not allowed or exceeds the remaining refundable amount
-- ---------------------------------------------------------------------------------------------

CREATE TYPE dispute_status AS ENUM ('opened', 'evidence_due', 'submitted', 'won', 'lost', 'expired');

-- Who or what caused a change. Recorded on every audit event.
CREATE TYPE actor_type AS ENUM ('stripe_webhook', 'sweeper', 'agent', 'system');

CREATE TYPE dispute_event_type AS ENUM ('created', 'status_changed', 'details_changed', 'note_added', 'refund_issued');

CREATE TABLE disputes (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stripe_dispute_id text        NOT NULL UNIQUE CHECK (stripe_dispute_id ~ '^dp_[A-Za-z0-9]+$'),
  stripe_charge_id  text        NOT NULL CHECK (stripe_charge_id ~ '^(ch|py)_[A-Za-z0-9]+$'),
  -- Money: integer minor units plus ISO 4217 code. Never floats.
  -- Upper bound = Number.MAX_SAFE_INTEGER, so every stored amount is exactly readable in JS.
  amount_cents      bigint      NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  currency          char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason            text        NOT NULL,
  status            dispute_status NOT NULL DEFAULT 'opened',
  -- Null when Stripe gives no deadline; such a case is never auto-expired.
  evidence_due_by   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- Optimistic concurrency. Incremented by trigger on every UPDATE; callers compare-and-set.
  version           bigint      NOT NULL DEFAULT 1 CHECK (version >= 1)
);

-- Deadline sweeper: open cases ordered by deadline.
CREATE INDEX disputes_open_deadline_idx ON disputes (evidence_due_by)
  WHERE status IN ('opened', 'evidence_due');
CREATE INDEX disputes_status_created_idx ON disputes (status, created_at DESC, id DESC);

CREATE TABLE dispute_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dispute_id  bigint             NOT NULL REFERENCES disputes (id),
  type        dispute_event_type NOT NULL,
  from_status dispute_status,
  to_status   dispute_status,
  actor_type  actor_type         NOT NULL,
  actor_id    text               NOT NULL CHECK (actor_id <> ''),
  -- What triggered it, e.g. the Stripe event id (evt_...). Optional.
  cause       text,
  data        jsonb              NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz        NOT NULL DEFAULT now(),
  CONSTRAINT dispute_events_shape CHECK (
       (type = 'created'        AND from_status IS NULL AND to_status = 'opened')
    OR (type = 'status_changed' AND from_status IS NOT NULL AND to_status IS NOT NULL
                                AND from_status <> to_status)
    OR (type = 'details_changed' AND from_status IS NULL AND to_status IS NULL)
    OR (type IN ('note_added', 'refund_issued') AND from_status IS NULL AND to_status IS NULL)
  )
);
CREATE INDEX dispute_events_dispute_idx ON dispute_events (dispute_id, id);

-- ---------------------------------------------------------------------------------------------
-- State machine. The single source of truth for legal transitions; the TypeScript state
-- machine is tested against this function.
--   opened -> evidence_due -> submitted -> won | lost
--   opened | evidence_due  -> expired
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION dispute_transition_allowed(from_s dispute_status, to_s dispute_status)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT (from_s::text || '->' || to_s::text) = ANY (ARRAY[
    'opened->evidence_due',
    'evidence_due->submitted',
    'submitted->won',
    'submitted->lost',
    'opened->expired',
    'evidence_due->expired'
  ]);
$$;

-- The actor for audited changes comes from transaction-local settings, set by the application:
--   SELECT set_config('dispute_desk.actor_type', 'agent', true),
--          set_config('dispute_desk.actor_id', 'admin@example', true),
--          set_config('dispute_desk.cause', 'evt_123', true);   -- optional
-- A missing actor is an error: no state change may go unattributed.
CREATE FUNCTION current_actor(OUT a_type actor_type, OUT a_id text, OUT a_cause text)
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  t text := nullif(current_setting('dispute_desk.actor_type', true), '');
BEGIN
  a_id    := nullif(current_setting('dispute_desk.actor_id', true), '');
  a_cause := nullif(current_setting('dispute_desk.cause', true), '');
  IF t IS NULL OR a_id IS NULL THEN
    RAISE EXCEPTION 'no actor set for audited dispute change'
      USING ERRCODE = 'DD005',
            HINT = 'set dispute_desk.actor_type and dispute_desk.actor_id with set_config(..., true)';
  END IF;
  a_type := t::actor_type;
END;
$$;

CREATE FUNCTION disputes_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'opened' THEN
    RAISE EXCEPTION 'a dispute must be created in status opened, got %', NEW.status
      USING ERRCODE = 'DD001';
  END IF;
  NEW.version    := 1;
  NEW.created_at := now();
  NEW.updated_at := NEW.created_at;
  RETURN NEW;
END;
$$;

CREATE FUNCTION disputes_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Identity and money are fixed at creation: the ledger was posted against them.
  IF NEW.id <> OLD.id
     OR NEW.stripe_dispute_id <> OLD.stripe_dispute_id
     OR NEW.stripe_charge_id  <> OLD.stripe_charge_id
     OR NEW.amount_cents      <> OLD.amount_cents
     OR NEW.currency          <> OLD.currency
     OR NEW.created_at        <> OLD.created_at THEN
    RAISE EXCEPTION 'dispute % identity and amount columns are immutable', OLD.id
      USING ERRCODE = 'DD003';
  END IF;

  IF NEW.status <> OLD.status AND NOT dispute_transition_allowed(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'illegal dispute transition % -> % (dispute %)', OLD.status, NEW.status, OLD.id
      USING ERRCODE = 'DD001';
  END IF;

  NEW.version    := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE FUNCTION disputes_audit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  act record;
BEGIN
  SELECT * INTO act FROM current_actor();
  IF TG_OP = 'INSERT' THEN
    INSERT INTO dispute_events (dispute_id, type, from_status, to_status, actor_type, actor_id, cause)
    VALUES (NEW.id, 'created', NULL, NEW.status, act.a_type, act.a_id, act.a_cause);
  ELSE
    INSERT INTO dispute_events (dispute_id, type, from_status, to_status, actor_type, actor_id, cause)
    VALUES (NEW.id, 'status_changed', OLD.status, NEW.status, act.a_type, act.a_id, act.a_cause);
  END IF;
  RETURN NULL;
END;
$$;

-- Changes to the deadline (which decides sweeper expiry) and reason are audited too.
CREATE FUNCTION disputes_audit_details() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  act     record;
  changes jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO act FROM current_actor();
  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    changes := changes || jsonb_build_object('reason', jsonb_build_object('from', OLD.reason, 'to', NEW.reason));
  END IF;
  IF NEW.evidence_due_by IS DISTINCT FROM OLD.evidence_due_by THEN
    changes := changes || jsonb_build_object('evidence_due_by',
      jsonb_build_object('from', OLD.evidence_due_by, 'to', NEW.evidence_due_by));
  END IF;
  INSERT INTO dispute_events (dispute_id, type, actor_type, actor_id, cause, data)
  VALUES (NEW.id, 'details_changed', act.a_type, act.a_id, act.a_cause, changes);
  RETURN NULL;
END;
$$;

CREATE FUNCTION reject_modification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: rows are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'DD003';
END;
$$;

-- 'created', 'status_changed' and 'details_changed' events may only be written by the audit
-- triggers above (trigger depth > 1), never forged directly by the application. Notes may be
-- inserted directly, but their actor always comes from current_actor(), never from the caller.
CREATE FUNCTION dispute_events_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  act record;
BEGIN
  IF NEW.type NOT IN ('note_added', 'refund_issued') AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION '% events are written by the database, not inserted directly', NEW.type
      USING ERRCODE = 'DD003';
  END IF;
  IF NEW.type IN ('note_added', 'refund_issued') THEN
    SELECT * INTO act FROM current_actor();
    NEW.actor_type := act.a_type;
    NEW.actor_id   := act.a_id;
    NEW.cause      := act.a_cause;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER disputes_before_insert BEFORE INSERT ON disputes
  FOR EACH ROW EXECUTE FUNCTION disputes_before_insert();
CREATE TRIGGER disputes_before_update BEFORE UPDATE ON disputes
  FOR EACH ROW EXECUTE FUNCTION disputes_before_update();
CREATE TRIGGER disputes_audit_insert AFTER INSERT ON disputes
  FOR EACH ROW EXECUTE FUNCTION disputes_audit();
CREATE TRIGGER disputes_audit_status AFTER UPDATE OF status ON disputes
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION disputes_audit();
CREATE TRIGGER disputes_audit_details AFTER UPDATE OF reason, evidence_due_by ON disputes
  FOR EACH ROW
  WHEN (OLD.reason IS DISTINCT FROM NEW.reason OR OLD.evidence_due_by IS DISTINCT FROM NEW.evidence_due_by)
  EXECUTE FUNCTION disputes_audit_details();
-- Cases are never deleted: the audit trail and ledger reference them.
CREATE TRIGGER disputes_no_delete BEFORE DELETE ON disputes
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER disputes_no_truncate BEFORE TRUNCATE ON disputes
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();

CREATE TRIGGER dispute_events_before_insert BEFORE INSERT ON dispute_events
  FOR EACH ROW EXECUTE FUNCTION dispute_events_before_insert();
CREATE TRIGGER dispute_events_immutable BEFORE UPDATE OR DELETE ON dispute_events
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER dispute_events_no_truncate BEFORE TRUNCATE ON dispute_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();

-- Down Migration

DROP TABLE dispute_events;
DROP TABLE disputes;
DROP FUNCTION dispute_events_before_insert();
DROP FUNCTION reject_modification();
DROP FUNCTION disputes_audit_details();
DROP FUNCTION disputes_audit();
DROP FUNCTION disputes_before_update();
DROP FUNCTION disputes_before_insert();
DROP FUNCTION current_actor();
DROP FUNCTION dispute_transition_allowed(dispute_status, dispute_status);
DROP TYPE dispute_event_type;
DROP TYPE actor_type;
DROP TYPE dispute_status;
