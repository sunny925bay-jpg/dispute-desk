-- Up Migration

-- ---------------------------------------------------------------------------------------------
-- Cross-table invariant: a dispute's ledger entries must match its state, checked at COMMIT.
--
--   status          required entries                      forbidden entries
--   opened          dispute_opened                        evidence_submitted, dispute_won, funds_written_off
--   evidence_due    dispute_opened                        evidence_submitted, dispute_won, funds_written_off
--   submitted       dispute_opened (+ evidence_submitted)  dispute_won, funds_written_off
--   won             dispute_opened, dispute_won (+ e_s)    funds_written_off
--   lost            dispute_opened, funds_written_off (+ e_s) dispute_won
--   expired         dispute_opened, funds_written_off     evidence_submitted, dispute_won
--
-- (evidence_submitted is optional where allowed because a zero countered fee has no postings.)
--
-- Money checks:
--   * disputed_funds_held for the dispute = amount_cents while open, 0 once settled.
--   * Fees are only ever debited by dispute_opened / evidence_submitted, and only ever credited
--     by dispute_won; no other lifecycle entry touches dispute_fees.
--   * When won, the countered fee nets to exactly 0 (reversed in full, nothing more), so the
--     received fee stays expensed.
--   * Every posting of the dispute's entries is in the dispute's currency.
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION assert_dispute_ledger_consistent(p_dispute_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  d                disputes%ROWTYPE;
  n_opened         int;
  n_submitted      int;
  n_won            int;
  n_written_off    int;
  held             numeric;
  countered_net    numeric;
  bad_fee_sign     boolean;
  wrong_currency   text;
  fees_account     smallint := (SELECT id FROM ledger_accounts WHERE code = 'dispute_fees');
  held_account     smallint := (SELECT id FROM ledger_accounts WHERE code = 'disputed_funds_held');
BEGIN
  SELECT * INTO d FROM disputes WHERE id = p_dispute_id;

  SELECT count(*) FILTER (WHERE kind = 'dispute_opened'),
         count(*) FILTER (WHERE kind = 'evidence_submitted'),
         count(*) FILTER (WHERE kind = 'dispute_won'),
         count(*) FILTER (WHERE kind = 'funds_written_off')
    INTO n_opened, n_submitted, n_won, n_written_off
    FROM journal_entries WHERE dispute_id = p_dispute_id;

  IF n_opened <> 1 THEN
    RAISE EXCEPTION 'dispute % has no dispute_opened ledger entry', p_dispute_id
      USING ERRCODE = 'DD004';
  END IF;

  IF n_submitted > 0 AND d.status NOT IN ('submitted', 'won', 'lost') THEN
    RAISE EXCEPTION 'dispute % in status % cannot have an evidence_submitted entry', p_dispute_id, d.status
      USING ERRCODE = 'DD004';
  END IF;

  IF (n_won = 1) <> (d.status = 'won') THEN
    RAISE EXCEPTION 'dispute % in status % has % dispute_won entries', p_dispute_id, d.status, n_won
      USING ERRCODE = 'DD004';
  END IF;

  IF (n_written_off = 1) <> (d.status IN ('lost', 'expired')) THEN
    RAISE EXCEPTION 'dispute % in status % has % funds_written_off entries', p_dispute_id, d.status, n_written_off
      USING ERRCODE = 'DD004';
  END IF;

  SELECT p.currency INTO wrong_currency
    FROM postings p JOIN journal_entries j ON j.id = p.journal_entry_id
   WHERE j.dispute_id = p_dispute_id AND p.currency <> d.currency
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'dispute % is in % but has a % posting', p_dispute_id, d.currency, wrong_currency
      USING ERRCODE = 'DD004';
  END IF;

  SELECT coalesce(sum(p.amount_cents), 0) INTO held
    FROM postings p JOIN journal_entries j ON j.id = p.journal_entry_id
   WHERE j.dispute_id = p_dispute_id AND p.account_id = held_account;
  IF d.status IN ('won', 'lost', 'expired') AND held <> 0 THEN
    RAISE EXCEPTION 'dispute % is settled (%) but % cents are still held', p_dispute_id, d.status, held
      USING ERRCODE = 'DD004';
  ELSIF d.status IN ('opened', 'evidence_due', 'submitted') AND held <> d.amount_cents THEN
    RAISE EXCEPTION 'dispute % must hold % cents while open, holds %', p_dispute_id, d.amount_cents, held
      USING ERRCODE = 'DD004';
  END IF;

  SELECT bool_or(
           (j.kind IN ('dispute_opened', 'evidence_submitted') AND p.amount_cents < 0)
        OR (j.kind = 'dispute_won' AND p.amount_cents > 0)
        OR (j.kind = 'funds_written_off'))
    INTO bad_fee_sign
    FROM postings p JOIN journal_entries j ON j.id = p.journal_entry_id
   WHERE j.dispute_id = p_dispute_id AND p.account_id = fees_account
     AND j.kind IN ('dispute_opened', 'evidence_submitted', 'dispute_won', 'funds_written_off');
  IF bad_fee_sign THEN
    RAISE EXCEPTION 'dispute % has a dispute_fees posting in the wrong direction or entry', p_dispute_id
      USING ERRCODE = 'DD004';
  END IF;

  IF d.status = 'won' THEN
    SELECT coalesce(sum(p.amount_cents), 0) INTO countered_net
      FROM postings p JOIN journal_entries j ON j.id = p.journal_entry_id
     WHERE j.dispute_id = p_dispute_id AND p.account_id = fees_account
       AND j.kind IN ('evidence_submitted', 'dispute_won');
    IF countered_net <> 0 THEN
      RAISE EXCEPTION 'dispute % won: countered fee must be reversed exactly, net is % cents',
        p_dispute_id, countered_net
        USING ERRCODE = 'DD004';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION disputes_check_ledger_deferred() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_dispute_ledger_consistent(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION journal_entries_check_dispute_deferred() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.dispute_id IS NOT NULL THEN
    PERFORM assert_dispute_ledger_consistent(NEW.dispute_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER dispute_ledger_consistent
  AFTER INSERT OR UPDATE ON disputes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION disputes_check_ledger_deferred();

CREATE CONSTRAINT TRIGGER journal_entry_dispute_consistent
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entries_check_dispute_deferred();

-- Down Migration

DROP TRIGGER journal_entry_dispute_consistent ON journal_entries;
DROP TRIGGER dispute_ledger_consistent ON disputes;
DROP FUNCTION journal_entries_check_dispute_deferred();
DROP FUNCTION disputes_check_ledger_deferred();
DROP FUNCTION assert_dispute_ledger_consistent(bigint);
