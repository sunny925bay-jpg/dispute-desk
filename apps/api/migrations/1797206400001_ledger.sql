-- Up Migration

-- ---------------------------------------------------------------------------------------------
-- Double-entry ledger.
--
-- Sign convention: postings.amount_cents is SIGNED. Positive = debit, negative = credit.
-- Invariant (enforced at COMMIT): for every journal entry and every currency, the postings sum
-- to exactly zero. Therefore the trial balance across all entries also nets to zero.
-- Postings and journal entries are immutable; corrections are new 'reversal' entries.
-- ---------------------------------------------------------------------------------------------

CREATE TYPE ledger_account_type AS ENUM ('asset', 'liability', 'equity', 'revenue', 'expense');

CREATE TABLE ledger_accounts (
  id         smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code       text NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  name       text NOT NULL,
  type       ledger_account_type NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The merchant's books. Accounts are currency-agnostic; each posting carries its currency.
-- Existing accounts can never be changed or removed (triggers below); new ones may be added.
INSERT INTO ledger_accounts (code, name, type) VALUES
  ('merchant_balance',    'Merchant balance at Stripe',            'asset'),
  ('disputed_funds_held', 'Disputed funds held pending outcome',   'asset'),
  ('dispute_fees',        'Dispute fees (received and countered)', 'expense'),
  ('dispute_losses',      'Disputed funds written off',            'expense'),
  ('customer_refunds',    'Partial refunds issued to cardholders',  'expense');

CREATE TYPE journal_entry_kind AS ENUM (
  'dispute_opened',      -- hold disputed funds + expense the received fee
  'evidence_submitted',  -- expense the countered fee
  'dispute_won',         -- release held funds + reverse the countered fee
  'funds_written_off',   -- write off held funds (lost or expired)
  'partial_refund',      -- refund part of the disputed amount to the cardholder (ADR-015)
  'adjustment',          -- manual entry not tied to a dispute
  'reversal'             -- exact negation of an earlier entry (corrections)
);

CREATE TABLE journal_entries (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        journal_entry_kind NOT NULL,
  dispute_id  bigint REFERENCES disputes (id),
  reversal_of bigint UNIQUE REFERENCES journal_entries (id),
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- Transaction that created the entry. Postings may only be added in that same transaction,
  -- so a committed entry can never grow new postings later.
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT journal_entries_reversal_shape CHECK ((kind = 'reversal') = (reversal_of IS NOT NULL)),
  CONSTRAINT journal_entries_dispute_kinds CHECK (
    kind IN ('adjustment', 'reversal') OR dispute_id IS NOT NULL
  ),
  CONSTRAINT journal_entries_adjustment_shape CHECK (
    kind <> 'adjustment' OR (dispute_id IS NULL AND description <> '')
  )
);

-- Each lifecycle entry happens at most once per dispute. This is what makes a duplicate or
-- racing write-off (sweeper expiry vs. Stripe 'lost') impossible: the second insert fails.
CREATE UNIQUE INDEX journal_entries_one_lifecycle_kind_per_dispute
  ON journal_entries (dispute_id, kind)
  WHERE kind IN ('dispute_opened', 'evidence_submitted', 'dispute_won', 'funds_written_off');

-- A dispute settles exactly one way: released (won) or written off (lost/expired), never both.
CREATE UNIQUE INDEX journal_entries_one_settlement_per_dispute
  ON journal_entries (dispute_id)
  WHERE kind IN ('dispute_won', 'funds_written_off');

CREATE TABLE postings (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  journal_entry_id bigint   NOT NULL REFERENCES journal_entries (id),
  account_id       smallint NOT NULL REFERENCES ledger_accounts (id),
  currency         char(3)  NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Signed: + debit, - credit. Zero postings are meaningless and rejected. Bounded by
  -- Number.MAX_SAFE_INTEGER so every stored amount is exactly readable in JS.
  amount_cents     bigint   NOT NULL
                   CHECK (amount_cents <> 0 AND abs(amount_cents) <= 9007199254740991),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX postings_entry_idx ON postings (journal_entry_id);
CREATE INDEX postings_account_idx ON postings (account_id, currency);

-- --- Entry creation: pin created_xid/created_at so they cannot be forged -----------------------
-- Also locks the dispute row. A plain FK check only takes FOR KEY SHARE, which does not conflict
-- with a status UPDATE; without this lock, two READ COMMITTED transactions (one adding an entry,
-- one changing the status) could each pass their deferred consistency check against a snapshot
-- missing the other's rows and both commit an inconsistent result (write skew).
--
-- A partial refund is refused once the dispute is lost or expired: the cardholder already has
-- the disputed funds back through the chargeback, so a refund would pay them twice.
CREATE FUNCTION journal_entries_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st dispute_status;
BEGIN
  IF NEW.dispute_id IS NOT NULL THEN
    SELECT status INTO st FROM disputes WHERE id = NEW.dispute_id FOR NO KEY UPDATE;
    IF NEW.kind = 'partial_refund' AND st IN ('lost', 'expired') THEN
      RAISE EXCEPTION 'dispute % is %: refunds are not allowed', NEW.dispute_id, st
        USING ERRCODE = 'DD006';
    END IF;
  END IF;
  NEW.created_xid := pg_current_xact_id();
  NEW.created_at  := now();
  RETURN NEW;
END;
$$;

-- --- Postings only in the entry's own transaction --------------------------------------------
CREATE FUNCTION postings_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry_xid xid8;
BEGIN
  SELECT created_xid INTO entry_xid FROM journal_entries WHERE id = NEW.journal_entry_id;
  IF entry_xid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'postings can only be added in the transaction that created journal entry %',
      NEW.journal_entry_id
      USING ERRCODE = 'DD002';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;

-- --- The balance rule -------------------------------------------------------------------------
-- Checks one journal entry: at least two postings, each currency sums to zero, and a reversal
-- is the exact negation of the (adjustment) entry it reverses.
CREATE FUNCTION assert_journal_entry_valid(p_entry_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  e          journal_entries%ROWTYPE;
  n_postings int;
  bad        record;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_entry_id;

  SELECT count(*) INTO n_postings FROM postings WHERE journal_entry_id = p_entry_id;
  IF n_postings < 2 THEN
    RAISE EXCEPTION 'journal entry % has % posting(s); at least 2 are required', p_entry_id, n_postings
      USING ERRCODE = 'DD002';
  END IF;

  SELECT currency, sum(amount_cents) AS total INTO bad
    FROM postings WHERE journal_entry_id = p_entry_id
    GROUP BY currency HAVING sum(amount_cents) <> 0
    LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'journal entry % is unbalanced: % postings sum to % (must be 0)',
      p_entry_id, bad.currency, bad.total
      USING ERRCODE = 'DD002';
  END IF;

  IF e.kind = 'reversal' THEN
    -- Only manual adjustments can be reversed. A dispute's money follows its state, so its
    -- lifecycle entries are never reversed (that would, e.g., return a received fee), and a
    -- reversal is never itself reversed (post a new adjustment instead).
    IF (SELECT kind FROM journal_entries WHERE id = e.reversal_of) <> 'adjustment' THEN
      RAISE EXCEPTION 'journal entry % reverses a % entry; only adjustments can be reversed',
        p_entry_id, (SELECT kind FROM journal_entries WHERE id = e.reversal_of)
        USING ERRCODE = 'DD002';
    END IF;
    IF e.dispute_id IS DISTINCT FROM (SELECT dispute_id FROM journal_entries WHERE id = e.reversal_of) THEN
      RAISE EXCEPTION 'reversal % must belong to the same dispute as entry %', p_entry_id, e.reversal_of
        USING ERRCODE = 'DD002';
    END IF;
    PERFORM 1 FROM (
      SELECT account_id, currency, sum(amount_cents) AS s
        FROM postings WHERE journal_entry_id = p_entry_id GROUP BY 1, 2
    ) r
    FULL JOIN (
      SELECT account_id, currency, -sum(amount_cents) AS s
        FROM postings WHERE journal_entry_id = e.reversal_of GROUP BY 1, 2
    ) o USING (account_id, currency)
    WHERE r.s IS DISTINCT FROM o.s;
    IF FOUND THEN
      RAISE EXCEPTION 'reversal % is not the exact negation of entry %', p_entry_id, e.reversal_of
        USING ERRCODE = 'DD002';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION journal_entries_check_deferred() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_entry_valid(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION postings_check_deferred() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_entry_valid(NEW.journal_entry_id);
  RETURN NULL;
END;
$$;

-- DEFERRABLE INITIALLY DEFERRED: postings of one entry are inserted one by one, so the entry is
-- only complete at COMMIT. The checks run then, and an unbalanced entry aborts the whole
-- transaction. `SET CONSTRAINTS ... IMMEDIATE` can only make them run sooner, never skip them.
-- Firing on journal_entries as well catches an entry with zero postings.
CREATE CONSTRAINT TRIGGER journal_entry_balanced
  AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION postings_check_deferred();

CREATE CONSTRAINT TRIGGER journal_entry_has_postings
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entries_check_deferred();

CREATE TRIGGER journal_entries_before_insert BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_before_insert();
CREATE TRIGGER postings_before_insert BEFORE INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION postings_before_insert();

-- --- Immutability -----------------------------------------------------------------------------
CREATE TRIGGER postings_immutable BEFORE UPDATE OR DELETE ON postings
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE ON postings
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();
CREATE TRIGGER ledger_accounts_immutable BEFORE UPDATE OR DELETE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION reject_modification();
CREATE TRIGGER ledger_accounts_no_truncate BEFORE TRUNCATE ON ledger_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION reject_modification();

-- --- Trial balance ----------------------------------------------------------------------------
-- One row per account and currency that has postings. Debits and credits are reported as
-- positive numbers. For each currency, sum(net_cents) over all rows is always 0.
-- Casting the numeric sums to bigint means an (unimaginable) overflow errors instead of
-- silently losing precision.
CREATE VIEW trial_balance AS
SELECT a.code         AS account_code,
       a.name         AS account_name,
       a.type         AS account_type,
       p.currency,
       coalesce(sum(p.amount_cents) FILTER (WHERE p.amount_cents > 0), 0)::bigint  AS debit_cents,
       coalesce(-sum(p.amount_cents) FILTER (WHERE p.amount_cents < 0), 0)::bigint AS credit_cents,
       sum(p.amount_cents)::bigint                                                AS net_cents
  FROM postings p
  JOIN ledger_accounts a ON a.id = p.account_id
 GROUP BY a.code, a.name, a.type, p.currency;

-- Down Migration

DROP VIEW trial_balance;
DROP TABLE postings;
DROP TABLE journal_entries;
DROP TABLE ledger_accounts;
DROP FUNCTION postings_check_deferred();
DROP FUNCTION journal_entries_check_deferred();
DROP FUNCTION assert_journal_entry_valid(bigint);
DROP FUNCTION postings_before_insert();
DROP FUNCTION journal_entries_before_insert();
DROP TYPE journal_entry_kind;
DROP TYPE ledger_account_type;
