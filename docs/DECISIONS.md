# Architecture Decision Records

Short ADRs. Each records the context, the decision, and its consequences. Technical ADRs for
raw SQL, the constraint trigger, the outbox and `SKIP LOCKED` are added in the phases that
implement them.

---

## ADR-001: Integration tests use real Postgres via `DATABASE_URL`, one database per test file

**Status:** accepted (phase 0)

**Context.** Most of the correctness guarantees in this project are enforced by Postgres:
deferred constraint triggers, immutability triggers, unique constraints, `SKIP LOCKED`.
Mocks cannot test these. Testcontainers requires a Docker daemon in every environment and
adds a dependency.

**Decision.** A single test harness reads `DATABASE_URL`. It works against docker-compose
Postgres locally and a Postgres service container in CI. Migrations are applied once to a
**template database**; each integration test file then gets its own throwaway database via
`CREATE DATABASE ... TEMPLATE ...`. Concurrency tests open real, separate connections.

**Consequences.** Triggers, enum types and `search_path` behave exactly as in production, and
test files are isolated and can run in parallel. Cloning a template needs exclusive access to
it, so the harness creates per-file databases serially. Testcontainers is not used.

---

## ADR-002: Dispute fees: received fee is never returned; countered fee is returned on a win

**Status:** accepted (phase 1). **Verified** against Stripe's published pages (checked by the
project owner, December 2026):

- [Dispute fees FAQ](https://support.stripe.com/questions/dispute-fees-faq)
- [June 2025 pricing updates for disputes](https://support.stripe.com/questions/june-2025-pricing-updates-for-disputes)

**Context.** Stripe charges two separate dispute fees:

- **Dispute received fee:** charged when the dispute opens. It cannot be avoided and is
  **not returned**, even when the merchant wins.
- **Dispute countered fee:** charged **only** when the merchant counters (submits evidence),
  and **returned if the merchant wins**.

**Decision.** Ledger flows:

| Transition                        | Entry kind           | Postings (Dr = debit, Cr = credit)                                                                                                                        |
| --------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dispute created (`opened`)        | `dispute_opened`     | Dr disputed_funds_held / Cr merchant_balance (disputed amount); Dr dispute_fees / Cr merchant_balance (received fee)                                      |
| `evidence_due -> submitted`       | `evidence_submitted` | Dr dispute_fees / Cr merchant_balance (countered fee)                                                                                                     |
| `submitted -> won`                | `dispute_won`        | Dr merchant_balance / Cr disputed_funds_held (disputed amount); Dr merchant_balance / Cr dispute_fees (the countered fee actually expensed, nothing else) |
| `submitted -> lost`, `-> expired` | `funds_written_off`  | Dr dispute_losses / Cr disputed_funds_held (disputed amount). Both fees stay expensed                                                                     |

An `expired` case never submitted evidence, so it never incurred a countered fee.

**Fee amounts.** Ledger code never hard-codes a fee. Amounts come from the fee details in the
Stripe webhook payload when present; otherwise from a configured default per currency
(configuration arrives with webhook intake in phase 3, and every use of a default is flagged in
the docs).

**Unverified.** What Stripe **test-mode** webhook payloads actually contain (whether the
received and countered fees appear in `balance_transactions[].fee_details`, and when) has
**not** been verified. This must be checked against real test-mode events in phase 3 before
relying on it.

**Consequences.** Winning a dispute still costs the received fee. The database enforces that a
dispute's net countered fee is zero once won, that `expired` disputes carry no
`evidence_submitted` entry, and that each lifecycle entry exists at most once per dispute (see
ARCHITECTURE.md, "Ledger design").

---

## ADR-003: Stripe `lost` with no evidence submitted maps to `expired`

**Status:** accepted (phase 0, implemented in phases 2–4)

**Context.** Our state machine only allows `submitted -> lost`. Stripe can close a dispute as
`lost` without the merchant ever submitting evidence.

**Decision.** A Stripe `lost` on a case in `opened` or `evidence_due` moves it to `expired`.
`expired` writes off the held funds **exactly as** `lost` does.

**Race.** If our deadline sweeper expires a case first and Stripe's `lost` event arrives
later, the case stays `expired` and the write-off is **not** posted a second time. The
write-off will be keyed to the dispute so the database itself allows it at most once
(designed in phase 1), and a dedicated test will cover this race.

---

## ADR-004: Stripe inquiries (`warning_*` statuses) are out of scope

**Status:** accepted (phase 0)

**Context.** Inquiries (`warning_needs_response`, `warning_under_review`, `warning_closed`)
are pre-dispute and move no funds.

**Decision.** Webhooks for disputes in `warning_*` statuses are recorded in `webhook_events`
and acknowledged, but do not create cases. Listed under "Known limitations".

---

## ADR-005: Raw SQL with `pg`, no ORM

**Status:** accepted (phase 1)

**Context.** The project's guarantees are database features: constraint triggers, partial
unique indexes, `FOR UPDATE`, `SKIP LOCKED`, transaction-local settings. ORMs tend to hide
these, generate queries the author didn't write, and encourage enforcing rules in app code.

**Decision.** SQL migrations (node-pg-migrate, `.sql` files) and parameterized queries through
`pg`. Small typed repository functions wrap the queries.

**Consequences.** More boilerplate when mapping rows to types; in exchange, every query that
touches money is visible in review and testable as written.

---

## ADR-006: Ledger balance and state consistency as DEFERRABLE INITIALLY DEFERRED constraint triggers

**Status:** accepted (phase 1)

**Context.** A `CHECK` constraint sees one row, and an immediate trigger sees an entry that is
still half-written. "This entry's postings sum to zero" and "this dispute's ledger matches its
state" are properties of a set of rows that is complete only at the end of the transaction.

**Decision.** Constraint triggers declared `DEFERRABLE INITIALLY DEFERRED`, firing per inserted
row and checking at `COMMIT`. They fire on both `postings` and `journal_entries`, so an entry with
no postings is caught too. Postings may only be inserted in the entry's own transaction, so a
committed entry cannot be changed by appending rows later.

**Consequences.** A violating transaction fails at `COMMIT`, so callers must treat COMMIT errors
as normal failures (`withTransaction` does). Checks run once per inserted row; with ≤ 4 postings
per entry that is negligible. Benchmarked in phase 7.

---

## ADR-007: Signed posting amounts

**Status:** accepted (phase 1)

**Context.** Postings can be stored as `(debit, credit)` columns, as `direction + amount`, or as
one signed amount.

**Decision.** One signed `bigint amount_cents` with `CHECK (amount_cents <> 0)`: positive is a
debit, negative a credit. The `trial_balance` view presents debit and credit columns for humans.

**Consequences.** Balance checks are `sum() = 0` with no case analysis. The convention must be
stated wherever amounts are shown; it is in the migration header and in ARCHITECTURE.md.

---

## ADR-008: Phase 1 review hardening; migrations are edited in place until first deploy

**Status:** accepted (phase 1, after independent review)

**Context.** An independent review of phase 1 found that raw SQL could still commit a ledger
that disagreed with a dispute's state:

1. `SET CONSTRAINTS ALL IMMEDIATE` ran the queued consistency checks early; postings appended
   afterwards only re-ran the balance check.
2. A `reversal` of a lifecycle entry (e.g. `evidence_submitted`) was accepted, so a later win
   could return more than the countered fee.
3. Write skew: an entry insert took only the FK's `FOR KEY SHARE` lock, which does not conflict
   with a status `UPDATE`, so two concurrent transactions could each pass their check.
4. Lifecycle entries' shape was not pinned (e.g. `dispute_opened` could post to `dispute_losses`).

Also: amounts above 2^53 − 1 were storable but unreadable by the app; deadline/reason changes
were not audited; notes took the caller's claimed actor; several doc claims were too strong.

**Decision.**

- Postings fire the deferred consistency check too.
- Only `adjustment` entries can be reversed.
- Inserting a dispute's entry locks the dispute row (`FOR NO KEY UPDATE`).
- `assert_dispute_ledger_consistent` pins every lifecycle entry's accounts, directions and
  exact held/loss amounts.
- `CHECK` bounds on amounts.
- A `details_changed` audit event, with the actor required.
- Note actors are forced from the transaction's actor.
- `version` becomes `bigint`.

Each finding has a test in `dispute-ledger-attacks.test.ts`. 14 of those tests were run against
the original migrations and failed, confirming they catch the holes. A concurrent variant of the
property test was added because the original only applied transactions one after another.

**Migrations edited in place.** These migrations have never run outside a developer machine or
a throwaway test database. Until the first real deployment (phase 6), fixing them in place keeps
the schema readable. **From the first deployment on, migrations are append-only.**

**Tests changed.** None of the existing tests were weakened or removed. One test name was
reworded ("any interleaving" became "any sequential ordering"), because it never ran
transactions concurrently.

---

## ADR-009: What `opened` vs `evidence_due` mean, and how Stripe statuses map onto them

**Status:** accepted (phase 2). Decided autonomously; the spec does not define when a case
leaves `opened`.

**Context.** Stripe has a single `needs_response` status, but our state machine has two
pre-submission states. Stripe events can also arrive late, be replayed, or arrive out of order.

**Decision.**

- `opened` means "the case exists but Stripe has given no evidence deadline".
- `evidence_due` means "a deadline (`evidence_details.due_by`) is known".
- Stripe `lost` maps to `lost` only if evidence was submitted (our state, or
  `submission_count > 0`); otherwise it maps to `expired` (ADR-003).
- Events only ever move a case **forward** along the shortest legal path. Stale events are
  ignored.
- Unknown statuses: superseded by ADR-010. They are now dead-lettered for a human rather than
  ignored. This still cannot wedge the outbox, because other rows keep flowing.
- Missing fee data with no configured default fails loudly instead of recording a zero fee.

**Consequences.**

- Most real disputes arrive with a `due_by`, so they pass through `opened` into `evidence_due`
  in the same transaction. The timeline shows both steps.
- Walking intermediate steps for a skipped event (`evidence_due` straight to Stripe `won`)
  posts the countered fee and returns it in the same processing run, which keeps the ledger
  identical to having seen every event. If Stripe says no evidence was ever submitted, no
  countered fee is posted (ADR-010).
- When an agent marks evidence submitted in our app, there is no Stripe payload, so the
  countered fee comes from the configured default. Stripe's later `under_review` is then a
  no-op, and its fee details are not used to correct it. This is a known limitation;
  reconciliation is out of scope.

---

## ADR-010: Unsupported Stripe statuses and outcome conflicts go to a human; explicit currency table

**Status:** accepted (phase 2, after independent review)

**Context.** The phase 2 review found five problems:

- Stripe's current API also has `prevented`, `appeal_needs_response` and `appeal_under_review`.
- An appeal can turn `lost` into `won`. The first version labelled such disagreements "stale"
  and dropped them silently.
- A Stripe `won` with no evidence (the cardholder withdrew) walked through `submitted` and
  invented a countered fee.
- `due_by = 0` (Stripe: no response allowed) was treated as a 1970 deadline.
- Currency digits came from Intl/CLDR display data, which is 100× wrong for some currencies.

**Decision.**

- **Statuses and conflicts.** `planFromStripe` distinguishes **stale** (the target is behind
  the current state: ignore) from **conflict** (no forward path and not behind, or an
  unsupported status). Conflicts throw a permanent processing error. The event is
  dead-lettered with the reason and the case is left untouched for a human. Handling appeals
  and `prevented` automatically needs a modelled reversal of a settlement; that is out of scope
  and listed as a known limitation.
- **Won without evidence.** `counteredFeeCharged: false` when the plan reaches `won` via
  `submitted` with `submission_count = 0`. No countered fee is posted, and none is required
  from config.
- **Deadlines.** `due_by` of 0, a missing value or an invalid date counts as "no deadline".
  `submission_count` must be a non-negative integer.
- **Currencies.** An explicit allowlist with minor units (Stripe's zero- and three-decimal
  lists). Currencies with special Stripe rules (ISK, HUF, TWD, UGX) are unsupported. Formatting
  pins the fraction digits.
- **Fees.** Received fees use itemized `stripe_fee` details, so tax is excluded. The countered
  fee must be described as a "countered fee" and not a refund of one. Resolvers validate the
  currency. Fee defaults are parsed strictly, so a misspelled key is rejected.

**Tests changed.** The mapping test is now exhaustive: 11 statuses × 7 states × deadline ×
submissions, against a hand-written oracle. Three fee tests set only the total `fee` while
keeping an itemized detail that now takes precedence; their fixtures were updated so each
still tests the case it names. Itemized versions of the same bad values were added alongside.
Nothing was weakened or removed.

**Source caveat.** The currency lists follow Stripe's documentation as known to the author.
They have not been re-checked against the live page from this environment, because
docs.stripe.com is not reachable from here.

---

## ADR-011: Transactional outbox between webhook intake and processing

**Status:** accepted (phase 3)

**Context.** Stripe needs a fast 2xx, delivers at least once, and retries on failure.
Processing a dispute (state changes plus ledger entries) can fail for reasons that have
nothing to do with the request: a missing fee default, a deferred-constraint violation, a
database blip. Doing that work inside the request would couple Stripe's retries to our bugs.
Queueing to an external broker would lose atomicity with the database.

**Decision.** The request does only two things: verify the signature, and in one transaction
store the event (deduplicated by `stripe_event_id`) and an outbox row. A worker later applies
the event and marks the row processed **in the same transaction** as its effects.

**Consequences.**

- Intake is idempotent and quick.
- Processing is exactly-once with respect to the database.
- Failures are retried with backoff and dead-lettered visibly.
- No extra infrastructure: the outbox is a table.
- The cost is a small delay between receipt and effect (the poll interval, 1 s by default),
  and one more moving part to monitor (dead letters).

---

## ADR-012: `FOR UPDATE SKIP LOCKED` for the worker (and the sweeper)

**Status:** accepted (phase 3)

**Context.** The worker must be safe with several instances, for example a rolling deploy.

**Decision.** Claim with `SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1` inside the transaction
that does the work.

**Consequences.**

- A row being processed is invisible to other workers, so they move on instead of queueing
  behind the lock, and there is no separate "claimed" status to clean up after a crash: the
  lock dies with the connection.
- Ordering is best-effort (oldest ready first). The mapping's forward-only planning (ADR-009)
  makes processing order irrelevant to the final _status_. The one non-monotonic field,
  `evidence_due_by`, is ordered explicitly by Stripe's event timestamp (ADR-014).
- Per-dispute serialization uses a transaction-scoped advisory lock on the Stripe dispute id.

---

## ADR-013: Stripe signature verification without the Stripe SDK

**Status:** accepted (phase 3)

**Context.** Verification needs about 30 lines of HMAC code. The SDK is a large dependency,
the spec asks before adding major dependencies, and the API never calls Stripe outbound.

**Decision.** Implement Stripe's documented scheme in `src/stripe/signature.ts`.

**Verification so far.**

- Tested against an HMAC computed independently with `openssl`.
- Tested for tampering, timestamps outside the window, and multiple `v1` values.
- **Not yet verified against a live `stripe listen` session**, which needs test keys
  (PLAN 3.8).

**Tests changed in phase 3.**

- `env.test.ts`: the config gained required settings (`STRIPE_WEBHOOK_SECRET`), so the
  expected defaults object was extended. No assertion was removed.
- `migrations.test.ts`: the expected table list and migration count now include the new
  migration.

---

## ADR-014: Phase 3 review fixes

**Status:** accepted (phase 3, after independent review)

**Findings and fixes.**

1. **Old events could move the deadline back.** When the status did not change, a late, older
   event overwrote a newer `due_by`. Intake now records `stripe_object_id` (`data.object.id`),
   and a deadline may change only if the event is at least as new as every event already
   applied to that dispute. On a tie, the later deadline wins.
2. **A failure after the handler could stall the queue.** If marking the row processed (or
   `COMMIT`) failed, the code tried to roll back to a released savepoint. That hid the real
   error, recorded nothing, and left the row first in line forever. Now the transaction is
   rolled back and the attempt is recorded in a fresh one, with backoff.
3. The "two events, same new dispute" test passed even without the advisory lock. It now also
   asserts that no retry was needed.
4. **No timeouts.** Each job now sets `lock_timeout` (5 s) and `statement_timeout` (30 s), so a
   stuck lock holder causes a failed attempt instead of a frozen worker.
5. **Dead letters had no runbook.** Added to ARCHITECTURE.md; phase 4 adds an admin endpoint.
6. **Nits.**
   - `drain` honours the abort signal.
   - Connections whose `ROLLBACK` failed are destroyed rather than returned to the pool.
   - 413/415 responses have their own error codes.
   - U+0000 in a payload is replaced with U+FFFD before storing.

Every fix has a test. The tests for findings 1, 2 and 4 were run against the old code and
failed. No test was weakened.

---

## ADR-015: What a "partial refund" is in this system

**Status:** accepted (phase 4). Decided autonomously; the spec says only "separate entry type,
cannot exceed remaining refundable amount".

**Context.** In Stripe, a disputed charge generally cannot be refunded (the payload's
`is_charge_refundable` is false), and this service never calls Stripe outbound.

**Decision.**

- **What it records.** An agent records a refund made to the cardholder for part of the
  disputed amount, for example a goodwill settlement. It is posted as its own entry kind,
  `partial_refund`: Dr `customer_refunds` (expense), Cr `merchant_balance`. Held funds are not
  touched; the dispute's outcome still settles them.
- **Remaining refundable** = `amount_cents` − refunds so far. The database enforces that refunds
  never exceed the disputed amount in total (deferred check, `DD006`). Concurrent refunds
  serialize on the dispute row lock.
- **Allowed statuses.** Refunds are allowed in `opened`, `evidence_due`, `submitted` and `won`.
  They are refused in `lost` and `expired`, because the cardholder already has the money back
  through the chargeback. The database enforces this at insert time.
- **Concurrency.** A refund bumps the case `version`, because it changes what the agent sees.

**Consequences and limitations.**

- Refunds are a ledger record only. Nothing is sent to Stripe, and nothing reconciles them
  with Stripe refunds.
- A refund followed by a later `lost` is not prevented. In reality that would mean the
  cardholder was paid twice; spotting it needs reconciliation, which is out of scope.

---

## ADR-016: Admin auth design

**Status:** accepted (phase 4)

**Decision.** argon2id password hashes. Server-side sessions are stored as SHA-256 of a
256-bit token, referenced by an `HttpOnly; SameSite=Lax` cookie (`Secure` in production). CSRF
uses a synchronizer token returned in JSON and required in `X-CSRF-Token` on every write.

**Same origin.** The web app reaches the API through a same-origin path: the Vite dev proxy
locally, a host rewrite in production. That way cookies stay `SameSite=Lax` and no CORS is
needed. A cross-site deployment can set `COOKIE_SAMESITE=None`, which is only accepted together
with `COOKIE_SECURE=true`.

**Why not JWT.** A server-side session can be revoked instantly (logout, password change). A
signed token cannot, without a denylist. One database lookup per request is negligible here.

**Limitations.**

- The login brute-force brake is in memory, so it applies per instance.
- There is no MFA, password reset or role model: there is one class of user, admin.

**Tests changed in phase 4.**

- `env.test.ts`, `migrations.test.ts`: expected objects and lists extended for the new
  settings and tables.
- `test/support/model.ts`: the `Balances` type excludes the new refunds account, because the
  model covers lifecycle entries only.
- The event-processing replay test now uses fixed timestamps. The fixture derived them from the
  current second, so a "replay" could be a genuinely newer event with a different deadline,
  which made the test flaky. The assertion itself is unchanged.
- The `api-disputes` garbage-cursor test now compares against the current first page instead
  of a case that an earlier test in the same file had pushed down.

---

## ADR-017: Phase 4 review fixes

**Status:** accepted (phase 4, after independent review)

**Findings and fixes.**

1. **Critical: `/readyz` leaked pool connections.** When `pool.connect()` lost a race against
   the 2 s timeout, the client it later obtained was never released. A few probes against a
   saturated pool drained it for good while `/healthz` stayed green. Now the late connection
   is released when it arrives and the timer is cleared. Tested with a saturated one-connection
   pool.
2. **The login brake could be bypassed by a concurrent burst,** because every request passed
   the check before any failure was recorded. Attempts are now reserved before the argon2
   check. Tested with 30 concurrent guesses: at most 10 get through. Stale keys are pruned.
3. **PLAN 4.5 cited a test file that did not exist.** `api-ledger.test.ts` now covers trial
   balance totals across three currencies, `balanced`, the dead-letter list, and 401s.
4. **U+0000 in notes, refund reasons or search gave a 500.** These are now 400
   `validation_failed`.
5. **Shutdown could not drain through readiness.** `SHUTDOWN_DRAIN_MS` keeps the server
   answering, with `/readyz` = 503, before the listener closes. The test now holds a real
   request in flight across `SIGTERM` and checks that it completes.
6. **A corrupted cursor silently restarted from page 1.** It is now a 400 `invalid_cursor`.
   This deliberately changes the earlier test, which asserted the restart; see "Tests changed".
7. **Expired sessions were never purged.** The sweeper loop now purges them.
8. **Behind a proxy, `req.ip` is the proxy.** `TRUST_PROXY_HOPS` trusts exactly N hops, so the
   brake keys on real client IPs.
   - Tradeoff: with hops = 0 behind a proxy, the key is effectively the username alone, so
     anyone can lock the admin out for 15 minutes.
   - Set `TRUST_PROXY_HOPS=1` on Render.
9. **The sweeper expired at most 100 cases per interval.** It now loops while batches are full.
10. **Nits.**
    - Ids must be plain decimals (`1e0`, `0x1` and `01` are rejected).
    - Case detail is read from one snapshot.
    - Refunds now appear in the timeline as `refund_issued`.
    - Fixed an ADR reference.

**Tests changed.**

- "a garbage cursor starts from the beginning" became "a corrupted cursor is a 400", because
  the behaviour changed deliberately (finding 6).
- The shutdown test was strengthened (finding 5).

Nothing was weakened. The tests for findings 1 and 2 were run against the old code and failed.

---

## ADR-018: Frontend plumbing decisions

**Status:** accepted (phase 5)

- **One money implementation.** The web app imports `apps/api/src/money.ts`, which has no
  dependencies, instead of keeping a second copy. Both apps therefore read and format amounts
  with the same explicit minor-unit table (ADR-010). This shared-file import is the only
  coupling between the apps; a `packages/money` workspace would be the next step if more code
  needed sharing.
- **Tests without a DOM library.** Pure logic (deadline urgency, amount parsing, the API
  client's error and wake handling) is unit-tested in Node. Components are exercised in a real
  browser by Playwright. Adding jsdom and Testing Library would have meant more dependencies
  for less realistic coverage.
- **Playwright.** `@playwright/test` is pinned to 1.63.0 to match the Chromium build available
  here. A root `overrides` forces `playwright-core` 1.63.0, because `@axe-core/playwright`'s
  open peer range had pulled in 1.66 with incompatible types. The phase 6 CI workflow installs
  the matching browser with `npx playwright install --with-deps chromium`.
- **E2E runs the real stack.**
  - The real API runs against a throwaway `*_e2e` database. The reset script refuses any
    database whose name lacks "e2e".
  - The worker and sweeper are running.
  - A production web build is served by `vite preview` with the `/api` proxy.
  - Data is seeded through signed webhooks and the API, never by writing tables.

**Tests changed.** In `flows.spec.ts`, the status filter uses `click()` followed by
`expect(...).toBeChecked()` instead of `check()`. The checkbox is controlled by the URL, and
React Router v8 applies the navigation asynchronously; `check()` insists the state changes on
the click itself. The assertion that the filter applies is unchanged.

---

## ADR-019: Phase 5 review fixes

**Status:** accepted (phase 5, after independent review)

1. **Major: a European decimal comma became a 10x/100x refund.** `"2,0"` on a EUR case posted
   €20.00. Commas are now accepted only as thousands separators in groups of three. Anything
   else is rejected with "use a dot for decimals". Six rejection cases were added; all six fail
   against the old parser.
2. **Major: an expired or revoked session never sent the agent back to sign in.** Any 401
   outside sign-in now clears the cache and redirects to `/login` with a notice, then returns
   to the original page. A `csrf_failed` refetches the token. Covered by a new e2e test.
3. **Focus dropped to `<body>`** after actions, on the last page, and on route changes. Now:
   - focus moves to the `h1` after every in-app navigation;
   - it moves to the result message after an action;
   - it moves to the page indicator after paging;
   - buttons are never disabled mid-request.

   Asserted in e2e, including a real three-page walk (`?limit=5`).

4. **Refund errors were not tied to their field.** `aria-invalid` and `aria-describedby` are
   now set on the field at fault only, and focus moves to it.
5. **Doc claims fixed.**
   - The wake retry budget is now honest: 18 retries, about 82 s, asserted by a unit test.
   - ADR-018's CI claim is now scoped to phase 6.
   - Loading and error states now have an `h1`.
6. **Waking state.** Errors from a sleeping server say so, and the banner clears when the
   retries are exhausted.
7. **Nits.**
   - The case id is validated before fetching (no more `/api/disputes/NaN`).
   - Explicit table roles are kept for mobile card layout.
   - Logout navigates only after the server has ended the session.
   - axe now also runs its best-practice rules, plus the error and "waking up" states.

**Tests changed.**

- `client.test.ts`: the retry expectation changed from 30 to 18 attempts, because the budget
  itself was corrected to about 82 s (18 retries; asserted by the test).
- `keyboard.spec.ts`: the skip-link check now runs after a page reload. After in-app
  navigation, focus deliberately goes to the heading rather than the top of the document.

Both are behaviour changes, not weakened assertions. New assertions were added for the focus
target after each action.

---

## ADR-020: Least-privilege runtime role, deploy topology, and container choices

**Status:** accepted (phase 6)

**Context.** The ledger's guarantees are triggers. ADR-008 noted that a superuser _or the
table owner_ can disable them. Local dev, tests and CI run as the owner. Production should not.

**Decision.**

- **Runtime role.** Production runs the API as `dispute_desk_app`, created by
  `docs/sql/app-role.sql`. It has DML on all tables, sequence usage and function execute, and
  nothing else. Migrations run with the owner's connection: `MIGRATION_DATABASE_URL` at
  startup, or a one-off command. `app-role.test.ts` proves four things:
  - the role can run the normal write path;
  - it gets 42501 for `ALTER TABLE ... DISABLE TRIGGER` and `DROP TRIGGER`;
  - it gets 42501 for `SET session_replication_role`;
  - immutability still holds for it.
- **Topology.**
  - Neon: direct connection, because node-pg-migrate's session advisory lock does not work
    through a transaction-mode pooler.
  - Render: a Docker web service, with `/readyz` as its health check and
    `TRUST_PROXY_HOPS=1`.
  - Vercel: the static app, with a rewrite of `/api` to Render, so cookies stay first-party
    and `SameSite=Lax`.
  - Stripe sends webhooks straight to Render.
- **Images.**
  - Debian slim for Node (argon2 prebuilt binaries); `nginx-unprivileged` for the web.
  - Both run as non-root.
  - Base images are build args (mirrors).
  - A proxy CA can be passed as an optional BuildKit secret, never baked into a layer.
- **Seed through the real path.** `npm run seed` sends signed webhooks over HTTP, then calls
  the REST API as the admin for a note and a refund. It is idempotent (stable Stripe ids).

**Verified locally (2026-12-14, this container):**

- The API image builds.
- It runs as uid 1000 (`node`) and applies all 5 migrations; `/readyz` reports ready.
- `docker stop` triggers a graceful shutdown that exits 0, and the same holds via
  `docker compose --profile app`.
- The web image's build stage builds.

**Not verified here:**

- The web image's final nginx stage. The base image could not be pulled in this environment:
  Docker Hub answered 429, and the mirrors' blob hosts are not allowed by this session's network
  policy. The CI `docker` job builds both images.
- Every cloud step in DEPLOY.md, which needs the owner's accounts.
- The CI workflow, which runs once the repository is pushed.

---

## ADR-021: Phase 6 review fixes

**Status:** accepted (phase 6, after independent review)

1. **Major: the documented app password broke its own URL about half the time.**
   `openssl rand -base64` output contains `/` and `+`, which are invalid unencoded in a
   connection URL. Now `openssl rand -hex 32`. `app-role.sql` uses `:'app_password'`, so psql
   quotes the value itself.
2. **Owner credentials in the running service.** With `MIGRATION_DATABASE_URL` set on Render, a
   compromised process could still disable the triggers. DEPLOY.md now sets
   `RUN_MIGRATIONS=false` on Render and applies migrations from a trusted machine before each
   deploy that needs them. `/readyz` reports `migrations_pending` if that was forgotten. The
   variable remains for local and self-hosted use.
3. **The app role could write `pgmigrations`.** Insert, update, delete and truncate are now
   revoked. Tested: the role gets 42501.
4. **Rate limiting behind Vercel is effectively per username,** because Vercel's egress IP
   arrives as the client after one trusted hop. Documented as a limitation: anyone can lock out
   `admin` for 15 minutes. Two hops would let direct callers forge `X-Forwarded-For`. A
   production fix is a header only the edge can set, or an edge rate limiter.
5. **Doc corrections.** Two troubleshooting rows were wrong, and the Stripe cold-start note was
   missing (Stripe's timeout is shorter than a Render cold start).
6. **`.dockerignore`.** It now excludes `.env*` at any depth. A nested `apps/web/.env.local`
   could otherwise have baked `VITE_*` values into the bundle.
7. **`.env.example`** documents `MIGRATION_DATABASE_URL`.
8. **The seed script fails loudly.** It throws if a note or refund call isn't 2xx, or if the
   cases never reach their final states.
9. **Compose.** The API binds to `127.0.0.1` only, because it trusts one proxy hop; web waits
   for the API to be _healthy_.
10. **nginx.**
    - Security headers on every response (`always`, and repeated where a location adds its
      own).
    - A strict CSP: no inline scripts or styles, same-origin only.
    - `server_tokens off` and gzip.

    The same CSP is in `vercel.json` and in `vite preview`. The **e2e suite therefore runs under
    the production CSP**, and `csp.spec.ts` fails on any violation. The one inline style in
    the app was moved to CSS.

**Tests changed.** `app-role.test.ts` now substitutes the psql-quoted placeholder with
`replaceAll`. The SQL comment that explains the quoting contains the same text, so `replace`
hit the comment first. The file failed in `beforeAll`, and its 5 tests were skipped, not
passed. That was caught by checking the "Test Files" line of the run, not only the test count.
A pgmigrations write test was added.

**Still unverified here.** The cloud deploy, real Vercel cookie passthrough, Render's actual hop
count, and the web image's nginx stage.

## ADR-022: Phase 7 final-audit fixes

**Status:** accepted (phase 7, after an independent final audit)

An independent auditor checked the finished repository against SPEC.md, CLAUDE.md and PLAN.md.
Its findings and what was done:

1. **A fix claimed in ADR-021 (item 8) had not been applied.** The seed script did not throw on
   a failed note or refund call. The edit had silently failed to match after Prettier rewrapped
   the file. Fixed, and this time covered by `integration/seed-failures.test.ts`, which fails
   against the old code. Since then every scripted edit asserts that it matched.
2. **The quickstart had five commands; the spec asks for fewer than five.** It is now three:
   `npm run demo` creates `.env` from `.env.example` and starts Postgres with
   `docker compose up -d --wait`. The demo also prints its "Open" line only once the web app
   answers: the first timed run showed the line before Vite was listening.
3. **Numbers without recorded raw output.**
   - The quickstart timing and the graceful `docker stop` are now recorded with raw output in
     BENCHMARKS.md, "Recorded runs". The old "19 s" figure (five commands) is replaced.
   - The phase-1 mutation table, the phase-4 manual API check and the phase-6 test counts are
     now labelled as manual or historical observations whose output was not retained. Each is
     also asserted by tests, whose current counts are recorded.
4. **No web coverage.** Measured and thresholded (`apps/web/vite.config.ts`), raw output in
   BENCHMARKS.md; `labels.test.ts` added.
5. **Doc drift.** ARCHITECTURE.md (nine places), the ADR count in the README, ADR-019's retry
   time (82 s, not 90 s), the README's claim about regression tests, and CLAUDE.md's PR wording.
6. **`.env.example` gaps.** It now lists `HOST`, `COOKIE_SECURE`, `API_URL` and `SEED_TAG`.
7. **Small items.** A note that `stripe-cli:latest` in compose is a dev-only tool image; the
   audit script's header documents what its regex checks cannot catch.

**Verified by hand, not by a regression test.** These fixes are UI or process behaviour with no
cheap automated check, so they rest on manual verification:

- The route-focus fix under React StrictMode (development only; production has no double
  effect). Checked on screenshots of a full page load in `npm run demo`.
- The CSS-module leak (`section + section` moved to a scoped class). Checked on screenshots.
- The demo's Postgres readiness wait and web readiness wait. Checked by fresh-clone runs on a
  removed Docker volume; the last run's output is in BENCHMARKS.md.
