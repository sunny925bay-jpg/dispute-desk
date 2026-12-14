# Architecture

> Living document. Each section is written by the phase that builds it. Nothing here describes
> behavior that has not been implemented and tested.

## Overview

Monorepo: `apps/api` (Node 22, Postgres via `pg`, raw SQL) and `apps/web` (React + Vite).

The central design choice is that **the database enforces the money and state invariants**.
Application code computes the right entries and offers friendly errors, but a bug in it (or a
hand-written SQL statement) cannot commit an unbalanced entry, edit history, skip a state, or
leave the ledger disagreeing with a dispute's state.

```
apps/api/
  migrations/                 SQL: disputes + state machine, ledger, state/ledger consistency,
                              webhook_events + outbox, admin users + sessions
  src/db/                     pool (safe int8), transactions, snapshot reads, actor, migrations
  src/ledger/                 entry builders (pure), repository, fee resolution
  src/disputes/               state machine, lifecycle, Stripe event processing, queries, actions
  src/stripe/                 signature, event schemas, THE status mapping, fixtures, sender
  src/webhooks/, src/outbox/  intake (idempotent) and the SKIP LOCKED worker
  src/sweeper/                deadline sweeper
  src/http/, src/auth/        routes, errors, auth, CSRF, cookies, health/readiness
  src/bench/, src/scripts/    benchmarks; admin, seed, simulator, e2e server
apps/web/src/                 React app (api client, pages, components, lib/money & amount)
apps/web/e2e/                 Playwright + axe
scripts/                      demo, audit, screenshots
```

## Data model

| Table             | Purpose                                                                           | Mutability                                                |
| ----------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `disputes`        | One row per Stripe dispute (the case)                                             | `status`, `reason`, `evidence_due_by` only; never deleted |
| `dispute_events`  | Append-only audit log: creation, every status change, notes                       | Insert only                                               |
| `ledger_accounts` | Chart of accounts (5 seeded rows)                                                 | Existing rows immutable; new accounts may be added        |
| `journal_entries` | One business event in the ledger                                                  | Insert only                                               |
| `postings`        | Signed debit/credit lines of an entry                                             | Insert only, and only in the entry's own transaction      |
| `trial_balance`   | View: debits, credits and net per account and currency                            | n/a                                                       |
| `webhook_events`  | Every verified Stripe event, deduplicated by `stripe_event_id` (raw payload kept) | Only `processed_at` may change; never deleted             |
| `outbox`          | Work queue: one row per dispute event to apply (attempts, backoff, dead letters)  | Updated by the worker only                                |
| `admin_users`     | Admin accounts with argon2id password hashes                                      | Updated by `admin:create`                                 |
| `sessions`        | Server-side sessions keyed by SHA-256 of the cookie token, with CSRF token        | Deleted on logout/expiry                                  |

Column choices:

- **Money** is `bigint` minor units plus `char(3)` ISO 4217 currency, checked with
  `^[A-Z]{3}$`. Amounts are also bounded by `CHECK (abs(amount_cents) <= 2^53 - 1)` so every
  stored value can be read exactly by JavaScript. Never `numeric` or floating point. In TypeScript, int8 is parsed to `number`
  only if `Number.isSafeInteger`; otherwise parsing throws rather than rounding
  (`src/db/pg.ts`). Summing bigints in SQL yields `numeric`, so totals cannot overflow silently.
- **Ids** are `bigint GENERATED ALWAYS AS IDENTITY`: compact, ordered, and cannot be supplied
  by callers. Stripe ids are stored separately; `stripe_dispute_id` is `UNIQUE`.
- **`version`** (`bigint`, optimistic concurrency) is set by a trigger to `OLD.version + 1` on every
  update, whatever the caller writes. Callers compare-and-set with `WHERE version = $expected`
  and treat 0 rows as a conflict (HTTP 409 in phase 4).
- **`evidence_due_by`** is nullable: a case without a Stripe deadline is never auto-expired.
- **Identity and money columns** (`stripe_*_id`, `amount_cents`, `currency`, `created_at`)
  are immutable after insert, because the ledger was posted against them.

### Errors

The schema raises custom SQLSTATEs so the API can map them precisely:

| SQLSTATE | Meaning                                                             |
| -------- | ------------------------------------------------------------------- |
| `DD001`  | Illegal state transition                                            |
| `DD002`  | Unbalanced or malformed journal entry                               |
| `DD003`  | Attempt to modify immutable data                                    |
| `DD004`  | Ledger inconsistent with the dispute's state                        |
| `DD005`  | No actor set for an audited change                                  |
| `23505`  | Duplicate (for example, a second write-off)                         |
| `DD006`  | Refund not allowed (lost/expired) or exceeding the disputed amount  |
| `23514`  | CHECK violation (zero amount, bad currency, amount beyond 2^53 - 1) |

## State machine

```mermaid
stateDiagram-v2
  [*] --> opened
  opened --> evidence_due
  evidence_due --> submitted
  submitted --> won
  submitted --> lost
  opened --> expired
  evidence_due --> expired
  won --> [*]
  lost --> [*]
  expired --> [*]
```

Enforced in the database:

- `dispute_transition_allowed(from, to)` is the single list of the 6 legal transitions.
- A `BEFORE UPDATE` trigger rejects any other status change with `DD001`. This covers every
  writer, including raw SQL.
- A dispute must be **inserted** as `opened`, so every case has a complete history.
- Requesting the current status again is a no-op in `transitionDispute` (nothing is written),
  so replayed events cannot double-post.

### Stripe status mapping

`mapStripeDisputeStatus()` in `src/stripe/dispute-status.ts` is the **one** mapping from Stripe
dispute statuses to our states (ADR-009, ADR-010):

| Stripe `status`                           | Result                            |
| ----------------------------------------- | --------------------------------- |
| `needs_response`, no usable `due_by`      | target `opened`                   |
| `needs_response`, with `due_by`           | target `evidence_due`             |
| `under_review`                            | target `submitted`                |
| `won`                                     | target `won`                      |
| `lost`, evidence was submitted            | target `lost`                     |
| `lost`, no evidence ever submitted        | target `expired` (ADR-003)        |
| `warning_*` (inquiries)                   | ignored (ADR-004)                 |
| `prevented`, `appeal_*`, any other status | conflict: needs a human (ADR-010) |

- **Evidence was submitted** means the case is already `submitted` (or `lost`), or Stripe
  reports `evidence_details.submission_count > 0`.
- **A usable `due_by`** is a real, positive timestamp. Stripe documents `due_by = 0` as "the
  issuer does not allow a response", so 0 counts as no deadline, as does an invalid date.

`planFromStripe()` then compares the target with the case's current state:

| Situation                                           | Plan                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| Target is the current state                         | `steps: []` (replay; nothing to do)                               |
| Target is ahead                                     | `steps`: the shortest legal forward path (`pathBetween`, BFS)     |
| Target is behind                                    | `ignore: stale` (late or out-of-order event)                      |
| Neither (e.g. Stripe `won` for a case we wrote off) | `conflict: outcome_conflict`: case untouched, event dead-lettered |

So a case is never moved backwards, and a real disagreement about the outcome is never silently
dropped. A Stripe `won` for a case still in `evidence_due` walks
`evidence_due -> submitted -> won`, because the state machine requires `submitted`. If
`submission_count` is 0 (the cardholder withdrew, so nobody ever countered), the plan says
`counteredFeeCharged: false` and **no countered fee is posted**.

### Fee amounts

`src/ledger/fees.ts` resolves each fee and reports its source: `stripe_payload`,
`configured_default` or `not_charged`.

- **Received fee:** the itemized `fee_details` of type `stripe_fee` on the dispute's first
  balance transaction (so tax on the fee is not counted as a dispute fee), or its total `fee`
  if it has no itemized details. The amount must be a non-negative safe integer in the
  dispute's currency.
- **Countered fee:** a `fee_details` item described as a "countered fee" (and not a
  refund/reversal/return of one), in the dispute's currency.
- **Otherwise:** `DISPUTE_FEE_DEFAULTS[currency]`, which is validated strictly. With no default
  for the currency, processing **fails loudly** (the outbox retries, then dead-letters) rather
  than recording a zero fee.

A balance transaction in another (settlement) currency is never used, because this ledger does
not model FX. **Unverified:** real test-mode payload contents (ADR-002).

### Currencies

`src/money.ts` keeps an explicit table of supported currencies and their minor-unit digits,
following Stripe's zero-decimal and three-decimal lists. It does **not** use Intl/CLDR display
digits, which differ for currencies such as HUF and IDR and change with the ICU version. ISK,
HUF, TWD and UGX, which have special Stripe rules, are not supported: such an event is
dead-lettered rather than read 100× wrong.

### Audit trail

Every insert, status change and change to `reason` or `evidence_due_by` (the deadline decides
sweeper expiry) writes a `dispute_events` row **from a trigger**, so it cannot be forgotten. The actor comes from transaction-local settings (`dispute_desk.actor_type`,
`dispute_desk.actor_id`, optional `dispute_desk.cause`). A status change with no actor fails
with `DD005`. `created`, `status_changed` and `details_changed` events cannot be inserted directly (only
from inside the trigger), so the log cannot be forged. Notes can be inserted by the
application, but their actor columns are overwritten from the transaction's actor, so a note
cannot claim to come from someone else.

## Ledger design

Double-entry, from the merchant's point of view. Postings carry a **signed** amount
(positive = debit, negative = credit), which makes "balanced" a single `sum() = 0`.

| Account               | Type    | Meaning                                  |
| --------------------- | ------- | ---------------------------------------- |
| `merchant_balance`    | asset   | Merchant's available balance at Stripe   |
| `disputed_funds_held` | asset   | Disputed funds withdrawn pending outcome |
| `dispute_fees`        | expense | Received and countered dispute fees      |
| `dispute_losses`      | expense | Disputed funds written off               |
| `customer_refunds`    | expense | Partial refunds to cardholders (ADR-015) |

Lifecycle entries (see [ADR-002](./DECISIONS.md) for the Stripe fee policy):

| Transition                            | Entry kind           | Dr                  | Cr                  | Amount                                           |
| ------------------------------------- | -------------------- | ------------------- | ------------------- | ------------------------------------------------ |
| created (`opened`)                    | `dispute_opened`     | disputed_funds_held | merchant_balance    | disputed amount                                  |
|                                       |                      | dispute_fees        | merchant_balance    | received fee                                     |
| `evidence_due -> submitted`           | `evidence_submitted` | dispute_fees        | merchant_balance    | countered fee                                    |
| `submitted -> won`                    | `dispute_won`        | merchant_balance    | disputed_funds_held | disputed amount                                  |
|                                       |                      | merchant_balance    | dispute_fees        | countered fee only                               |
| `submitted -> lost`, `-> expired`     | `funds_written_off`  | dispute_losses      | disputed_funds_held | disputed amount                                  |
| agent refund (not after lost/expired) | `partial_refund`     | customer_refunds    | merchant_balance    | refund amount; total ≤ disputed amount (ADR-015) |

A zero fee produces no fee postings (and a zero countered fee produces no
`evidence_submitted` entry at all, since an entry needs at least two postings). Fee amounts are
always parameters; `src/ledger/entries.ts` contains no fee amounts.

### Invariants and where they are enforced

| Invariant                                                                                                               | Mechanism                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Each entry has ≥ 2 postings, and each currency sums to 0                                                                | `DEFERRABLE INITIALLY DEFERRED` constraint triggers on `postings` and `journal_entries` |
| Postings can't be added to an entry after the transaction that created it                                               | `postings` `BEFORE INSERT`: entry's `created_xid` must be the current transaction       |
| Postings, entries, accounts and audit events are never updated or deleted                                               | `BEFORE UPDATE OR DELETE` row triggers and `BEFORE TRUNCATE` statement triggers         |
| A reversal is the exact negation of an **adjustment**, at most once; lifecycle entries and reversals are never reversed | Deferred check, plus `UNIQUE (reversal_of)`                                             |
| Each lifecycle entry has a fixed shape (accounts, directions, exact held/loss amounts)                                  | Same deferred dispute check                                                             |
| No write skew between an entry insert and a status change                                                               | Inserting a dispute's entry locks the dispute row (`FOR NO KEY UPDATE`)                 |
| Each lifecycle entry exists at most once per dispute                                                                    | Partial unique index on `(dispute_id, kind)`                                            |
| A dispute is settled once: won **or** written off                                                                       | Partial unique index on `dispute_id` for the two settlement kinds                       |
| Ledger agrees with state (required/forbidden entries per status)                                                        | Deferred `assert_dispute_ledger_consistent()` on disputes, entries **and postings**     |
| Held funds = amount while open, 0 once settled                                                                          | Same deferred check                                                                     |
| Fees only debited by open/submit, only credited by win; won ⇒ countered fee nets to 0                                   | Same deferred check                                                                     |
| All of a dispute's postings are in the dispute's currency                                                               | Same deferred check                                                                     |

Because every entry balances per currency, the trial balance (`trial_balance` view) nets to
zero per currency by construction. The tests check that directly.

**Why deferred:** an entry's postings are inserted one statement at a time, so mid-transaction
the entry is legitimately incomplete. Deferring the checks to `COMMIT` validates the finished
entry. `SET CONSTRAINTS ... IMMEDIATE` only makes the checks run earlier: every inserted row
that could change the answer (dispute, entry **or posting**) queues its own check, so rows
added after an immediate check are checked again. (The phase 1 review found that postings did
not originally re-check dispute consistency; fixed and tested, see ADR-008.)

**Concurrency:** under READ COMMITTED, a deferred check reads a snapshot that does not include
another transaction's uncommitted rows. Inserting a dispute's entry therefore locks the dispute
row, so a concurrent status change waits and then re-checks against the committed entry.

**Who can bypass this:** a superuser **or the table owner** can disable triggers
(`ALTER TABLE ... DISABLE TRIGGER`); `session_replication_role` needs superuser. Production
should run the app as a role that neither owns the tables nor is a superuser (ADR-020). Local
dev, tests and CI use the owner role.

**Corrections:** postings are never edited. A correction is a `reversal` entry that exactly
negates an earlier **adjustment**, plus a new entry if needed. Dispute lifecycle entries can
never be reversed (the database rejects it): a dispute's money follows its state, and
reversing, say, `evidence_submitted` would let a win return the received fee.

### Expired vs. a late Stripe `lost` (ADR-003)

If the sweeper expires a case and Stripe's `lost` arrives later: `expired -> lost` is not a legal
transition (`DD001`), a replayed `expired` is a no-op, and a second write-off insert hits the
unique index (`23505`). The integration tests cover all three, plus two concurrent writers
racing to settle the same dispute (exactly one wins).

### Source of truth for money movement

Ledger entries are derived from **dispute state transitions**. Those are driven by the
`status` field of Stripe's `charge.dispute.created`, `charge.dispute.updated` and
`charge.dispute.closed` events (see "Stripe status mapping"), and by agent
actions in this app. Fee amounts come from the dispute's balance-transaction fee details in
the payload when present, otherwise from a configured per-currency default (phase 3; flagged
when used). What test-mode payloads actually contain is **unverified** (ADR-002).

`charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated` are **not** used to post
entries. Using them, and the dispute's `balance_transactions`, to reconcile the ledger against
what Stripe actually moved is a possible future improvement.

## Idempotency and outbox

```mermaid
sequenceDiagram
  participant S as Stripe
  participant API as POST /webhooks/stripe
  participant DB as Postgres
  participant W as Outbox worker (N instances)
  S->>API: event + Stripe-Signature
  API->>API: verify HMAC over raw body, check timestamp, reject livemode
  API->>DB: BEGIN; INSERT webhook_events ON CONFLICT (stripe_event_id) DO NOTHING
  API->>DB: if inserted: INSERT outbox; COMMIT
  API-->>S: 200 {duplicate: true|false}
  W->>DB: BEGIN; SELECT ... FROM outbox FOR UPDATE SKIP LOCKED LIMIT 1
  W->>DB: SAVEPOINT; state transitions + ledger entries; SET CONSTRAINTS ALL IMMEDIATE
  W->>DB: mark outbox + webhook_event processed; COMMIT
```

**Intake** (`src/http/webhook-route.ts`, `src/webhooks/intake.ts`):

- The route has its own buffer content-type parser, so the signature is checked against the
  exact raw bytes.
- `verifyStripeSignature` implements Stripe's documented scheme: HMAC-SHA256 over
  `t.rawBody`, any matching `v1` accepted, timing-safe comparison, and a 300 s window either
  side of now.
- The verified event is stored with `INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING`. The
  outbox row is written **in the same transaction**, and only if the insert happened.
- New and duplicate deliveries both return **200**, so Stripe stops retrying a replay.
- Live-mode events are rejected (400), and a `CHECK (livemode = false)` makes them impossible
  to store anyway.
- Non-dispute event types are stored for audit and marked processed, with no outbox row.

**Worker** (`src/outbox/worker.ts`):

- `processOne` claims the oldest ready row with `FOR UPDATE SKIP LOCKED`.
- It runs the handler and marks the row processed **in the same transaction**. A row is
  therefore processed exactly once: either all of its effects commit together with
  `processed_at`, or none do and the row is retried.
- The handler runs inside a `SAVEPOINT` and ends with `SET CONSTRAINTS ALL IMMEDIATE`, so
  deferred ledger checks fire inside the savepoint, where a failure can be caught. On failure
  the worker rolls back to the savepoint, keeps the row lock, and records `attempts`,
  `last_error` and the next `available_at`. Backoff is 1 s, 2 s, 4 s … capped at 5 minutes.
  The row is dead-lettered (`dead_at`) after `OUTBOX_MAX_ATTEMPTS`, or immediately for a
  permanent error: a malformed payload, an unsupported currency, or a Stripe conflict
  (ADR-010).

**Processing one Stripe event** (`src/disputes/process-stripe-event.ts`):

1. Parse the dispute with Zod.
2. Take a transaction-level advisory lock on the Stripe dispute id, so two workers holding two
   events for the same dispute serialize.
3. Lock the case row.
4. Plan from the mapping (ADR-009/010).
5. Create the case if needed, with the received fee from the payload or the configured default.
6. Walk the planned steps, posting each step's entry. Each fee entry's description records the
   fee's source.

## REST API (phase 4)

All under `/api` and all require a session. Every write also needs `X-CSRF-Token`. Request
bodies and queries are validated with strict Zod schemas: unknown fields are rejected.

| Method & path                                    | Purpose                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `POST /api/auth/login`                           | Username + password → httpOnly session cookie, and `csrfToken` in the body                  |
| `POST /api/auth/logout`                          | Ends the session server-side                                                                |
| `GET /api/auth/session`                          | Current user and `csrfToken` (for page reloads)                                             |
| `GET /api/disputes?status=a,b&q=&limit=&cursor=` | List, newest first, keyset pagination on `id`; a corrupted cursor is a 400 `invalid_cursor` |
| `GET /api/disputes/:id`                          | Case + timeline + ledger entries with postings + refunded/refundable + allowed actions      |
| `POST /api/disputes/:id/notes`                   | Internal note (does not change the case, so no version check)                               |
| `POST /api/disputes/:id/submit-evidence`         | `{expectedVersion}` → `evidence_due -> submitted` + countered fee                           |
| `POST /api/disputes/:id/refunds`                 | `{expectedVersion, amountCents, note}` → partial refund (ADR-015)                           |
| `GET /api/ledger/trial-balance`                  | Per account and currency, totals per currency, `balanced`                                   |
| `GET /api/admin/dead-letters`                    | Dead-lettered outbox rows with their errors                                                 |
| `GET /healthz`, `GET /readyz`                    | Liveness (no DB) and readiness (DB reachable, migrations applied, not draining)             |

**Error shape** (everywhere, including 404 and 500):
`{"error": {"code", "message", "requestId", "details?"}}`.

| Status  | `code`                                                                                                                 | When                                         |
| ------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 400     | `validation_failed` (`details` lists the issues), `bad_request`                                                        | Bad query, body or params                    |
| 401     | `unauthenticated`, `invalid_credentials`                                                                               | No/expired session; wrong login              |
| 403     | `csrf_failed`                                                                                                          | Write without the right `X-CSRF-Token`       |
| 404     | `not_found`                                                                                                            | Unknown case or route                        |
| 409     | `version_conflict` (`details.currentVersion`), `conflict`                                                              | Stale `expectedVersion`; unique violation    |
| 413/415 | `payload_too_large`, `unsupported_media_type`                                                                          |                                              |
| 422     | `illegal_transition`, `refund_exceeds_remaining`, `refund_not_allowed`, `ledger_rule_violation`, `fee_default_missing` | Business rule refused                        |
| 429     | `too_many_attempts`                                                                                                    | Login brute-force brake                      |
| 500     | `internal`                                                                                                             | Anything unexpected; details only in the log |

**Optimistic concurrency.** Every update to a case bumps `version`, enforced by a trigger.
Actions take `expectedVersion`, lock the row, compare, and answer **409** with the current
version on a mismatch, so two agents cannot silently overwrite each other. Notes do not change
the case and need no version.

**Auth (ADR-016).**

- One or a few admin users, with argon2id password hashes. Created by
  `npm run admin:create`, which is idempotent; a password change ends that user's sessions.
- Sessions are server-side rows keyed by the **SHA-256 of a 256-bit random token**. The
  raw token lives only in the `dd_session` cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`,
  `Secure` in production, 12 h lifetime.
- CSRF uses a per-session synchronizer token. It is delivered only in JSON bodies and
  compared in constant time on every write.
- Login answers identically for "no such user" and "wrong password", and spends the same
  argon2 time on both. An in-memory brake allows 10 failures per IP + username per
  15 minutes.
- Each sign-in creates a new session, so there is no session fixation.

**Refunds in the timeline.** Each refund also writes a `refund_issued` audit event, with the
actor forced from the transaction, like notes.

**Consistent reads.** Case detail is read inside one `REPEATABLE READ READ ONLY` transaction, so
its version, timeline and ledger always come from the same moment.

**Logging.** Pino JSON lines from Fastify. Each request carries `reqId`, which is the incoming
`X-Request-Id` if it matches `[A-Za-z0-9._-]{1,128}` and a UUID otherwise, and is echoed back
in the response header. Cookie, CSRF, authorization and Stripe signature headers are redacted.

## Deadline sweeper (phase 4)

`src/sweeper/sweeper.ts`: every `SWEEPER_INTERVAL_MS` (default 60 s), expire cases in `opened`
or `evidence_due` whose `evidence_due_by` has passed. Each case gets its own short transaction:

1. Claim the case with `FOR UPDATE SKIP LOCKED`.
2. Run `transitionDispute(... 'expired')`, which posts the write-off.
3. Commit.

Properties:

- **Safe with several sweepers.** Each case is claimed by exactly one of them, and none waits
  on another.
- **Backlogs.** It keeps sweeping while batches come back full, so a backlog after downtime is
  cleared in one run. It also purges expired admin sessions.
- **Restart-safe.** There is no state outside the database. A crash rolls back that one case,
  and the next run picks it up.
- **ADR-003 holds either way round.** A case that Stripe settles first is no longer open, so
  the sweeper skips it. A late Stripe `lost` after expiry is a no-op.
- **Stripe `under_review` versus the sweeper.** If Stripe says evidence was submitted and the
  sweeper got there first, the event becomes a conflict for a human (ADR-010).

## Web app (phase 5)

React + Vite + TypeScript, with React Router, TanStack Query and plain CSS modules (no UI kit).

| Route           | Page                                                                                                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/login`        | Sign-in form; errors are announced (`role="alert"`) and receive focus                                                                                                                                                               |
| `/disputes`     | Status checkboxes (in a `fieldset`), a labelled search, a table that becomes labelled cards on mobile, a live deadline countdown with urgency (text + icon + colour), previous/next pagination, and loading, empty and error states |
| `/disputes/:id` | Summary, status badge, deadline, actions (mark submitted, partial refund, note) that are disabled with an explanation when not allowed, the timeline, and ledger entries as debit/credit tables                                     |
| `/ledger`       | A prominent balanced/not-balanced verdict with the net per currency, then the trial balance per currency with a totals row                                                                                                          |

- **Same origin.** The browser only ever talks to its own origin. `/api` is proxied to the API
  by Vite in dev and preview, and by the host's rewrite in production. So the session cookie
  stays `SameSite=Lax`, and there is no CORS (ADR-016).
- **Money** is formatted by the _same module_ as the API (`apps/api/src/money.ts`, imported by
  `src/lib/money.ts`). Typed amounts are parsed to minor units with string arithmetic
  (`src/lib/amount.ts`). There is no float anywhere: `"0.29"` becomes 29, not 28.
- **Waking up the server.** A network failure, or a 502/503/504 from the host while a free
  instance boots, raises `ServerWakingError`. Queries retry it with backoff for about 82 s (18 retries: 1+2+4+15×5 s),
  while a banner (`role="status"`) says "Waking up the server…". 4xx errors are never
  retried.
- **Session expiry.** Any 401 outside sign-in clears the cached data and sends the agent to
  `/login` with "Your session has ended". After signing in again, they return to the page they
  were on. A 403 `csrf_failed` (for example after signing in from another tab) refetches the
  session's token so the retry succeeds.
- **Optimistic concurrency in the UI.** Every action sends the case version it was rendered
  from. A 409 shows "changed by someone else (or by Stripe)", and the page refetches, so the
  agent sees the latest state before trying again.
- **Accessibility.**
  - Semantic landmarks, a skip link, one `h1` per page in every state (loading and error
    included), and real `table`/`th scope` markup. Explicit ARIA table roles keep table
    semantics on mobile, where rows render as cards.
  - Focus management: after every in-app navigation, focus moves to the new page's `h1`. After
    an action, focus moves to its result message, because the button just used is often
    disabled afterwards. After paging, focus moves to the page indicator. Buttons are never
    disabled mid-request; they use `aria-disabled` and ignore repeat clicks instead.
  - Form errors are tied to the field at fault (`aria-invalid` and `aria-describedby`), and
    focus moves to that field.
  - Every control is labelled.
  - A 3 px focus ring on every focusable element.
  - Colour pairs chosen for AA contrast; status is always text, never colour alone.
  - `prefers-reduced-motion` is respected.
  - Responsive down to phone width.

## Containers and deployment (phase 6)

- **`apps/api/Dockerfile`** (build from the repo root) has three stages:
  1. compile with all dependencies;
  2. install production dependencies only;
  3. a `node:22-bookworm-slim` runtime that runs as the non-root `node` user, with `dist` and
     the SQL migrations, a `HEALTHCHECK` on `/healthz`, and exec-form `CMD` so `SIGTERM` reaches
     Node.

  Debian rather than Alpine, so argon2's prebuilt glibc binary is used.

- **`apps/web/Dockerfile`** builds the static app, then serves it with
  `nginx-unprivileged` (non-root, port 8080). nginx proxies `/api` to the API, so the browser
  sees one origin.
- **Base images and proxy settings are build arguments.** Base images can come from a mirror,
  and a TLS-intercepting proxy's CA can be passed as a BuildKit secret, never stored in a
  layer. Normal builds need none of this.
- **`docker-compose.yml`:**
  - `postgres` always;
  - `--profile app` adds the api and web containers;
  - `--profile stripe` adds `stripe listen` forwarding test-mode webhooks.
- **Least privilege in production (ADR-020).** The API runs as `dispute_desk_app`, which can
  read and write but neither owns the tables nor is a superuser, so it cannot disable the
  ledger's triggers. Migrations use the owner's connection (`MIGRATION_DATABASE_URL`).
  `docs/sql/app-role.sql` creates the role, and `app-role.test.ts` proves its limits.
- **Hosting:** Neon (Postgres 16, direct connection), a Render web service (Docker) and Vercel
  (static app, with a rewrite of `/api` to Render). Exact steps are in
  [DEPLOY.md](./DEPLOY.md). They have not been executed yet; they need the owner's accounts.

## Concurrency model

| Race                                             | Defence                                                                                     | Test                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Same webhook delivered many times at once        | `UNIQUE (stripe_event_id)` + `ON CONFLICT DO NOTHING`; outbox written only by the winner    | `webhook-concurrency.test.ts` (N = 100, real HTTP) |
| Many workers                                     | `FOR UPDATE SKIP LOCKED`: each row claimed by one worker; others skip it instead of waiting | `outbox-worker.test.ts` (4 workers, 60 rows)       |
| Two events for the same new dispute, two workers | `pg_advisory_xact_lock(hashtextextended(stripe_dispute_id))`                                | `event-processing.test.ts`                         |
| Status change vs. ledger entry (raw SQL)         | Entry insert locks the dispute row (`FOR NO KEY UPDATE`)                                    | `dispute-ledger-attacks.test.ts`                   |
| Two writers settling one dispute                 | `transitionDispute` locks the row; unique settlement index as backstop                      | `dispute-ledger-consistency.test.ts`               |
| Sweeper vs. late Stripe `lost`                   | `expired -> lost` illegal; mapping makes it a no-op; write-off unique                       | `sweeper.test.ts`, `event-processing.test.ts`      |
| Two sweepers                                     | `FOR UPDATE SKIP LOCKED`, one case per transaction                                          | `sweeper.test.ts` (30 cases, 2 sweepers)           |
| Two agents editing one case                      | `expectedVersion` checked under a row lock → 409                                            | `api-actions.test.ts`                              |
| Two refunds that together exceed the amount      | Entry insert locks the dispute row; deferred cap check sees the committed first refund      | `refund-rules.test.ts`                             |

## Failure modes

| Failure                                                            | What happens                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bad/missing signature, stale timestamp                             | 400, nothing stored; Stripe retries (and keeps failing) until the secret is fixed                                                                                                                                                                               |
| DB error during intake                                             | 500; the transaction rolls back, so neither the event nor its outbox row is kept; Stripe retries later, and the retry is _not_ treated as a duplicate (tested)                                                                                                  |
| Worker crashes mid-row                                             | The transaction dies with the connection; the row lock is released; another worker processes it (tested with `pg_terminate_backend`)                                                                                                                            |
| Handler throws / deferred ledger check fails                       | Rolled back to the savepoint; attempt recorded with error and backoff (tested)                                                                                                                                                                                  |
| Malformed payload, unsupported currency, Stripe conflict           | Dead-lettered on the first attempt with the reason; the case is untouched (tested)                                                                                                                                                                              |
| Missing fee default for a currency                                 | Retried with backoff (an operator can add the default), dead-lettered after max attempts (tested)                                                                                                                                                               |
| Marking processed or `COMMIT` fails after a successful handler     | Whole transaction rolled back; the attempt and the real error are recorded in a fresh transaction with backoff, so the row cannot block the queue (tested; review finding, ADR-014)                                                                             |
| A job waits on a lock (e.g. a stuck session holding a dispute row) | `lock_timeout` 5 s and `statement_timeout` 30 s per job turn it into a normal failed attempt (tested)                                                                                                                                                           |
| An older Stripe event is processed after a newer one               | It can never move the deadline back: only an event at least as new as every applied event for that dispute may change `evidence_due_by` (tested)                                                                                                                |
| Signed payload contains U+0000 (jsonb cannot store it)             | Replaced with U+FFFD before storing instead of failing with 500 forever (tested)                                                                                                                                                                                |
| Idle DB connection dies (restart/failover)                         | The pool logs it and drops the connection; the process does not crash (tested in unit)                                                                                                                                                                          |
| `SIGTERM`                                                          | `/readyz` → 503; keep serving for `SHUTDOWN_DRAIN_MS` so the load balancer drains; close the listener and wait for in-flight requests; background loops finish their current item; close the pool; exit 0 (tested with a request held in flight across SIGTERM) |
| Readiness probe while the pool is saturated                        | Connect with a 2 s deadline that never leaks: a late connection is released as soon as it arrives (tested; review finding, ADR-017)                                                                                                                             |
| Login brute force, including concurrent bursts                     | Attempts are reserved before the argon2 check (10 per IP + username per 15 min, per instance); with `TRUST_PROXY_HOPS` set, the key is the real client IP (tested)                                                                                              |

### Runbook: dead letters

Dead-lettered events are never processed automatically again. To inspect them:

```sql
SELECT o.id, w.stripe_event_id, w.type, o.attempts, o.last_error, o.dead_at
  FROM outbox o JOIN webhook_events w ON w.id = o.aggregate_id
 WHERE o.dead_at IS NOT NULL ORDER BY o.dead_at DESC;
```

(`GET /api/admin/dead-letters` returns the same list.) After fixing the cause, for
example by adding a missing `DISPUTE_FEE_DEFAULTS` entry, re-queue one event:

```sql
UPDATE outbox SET dead_at = NULL, attempts = 0, last_error = NULL, available_at = now()
 WHERE id = $1 AND processed_at IS NULL;
```

Re-queuing is safe: processing is idempotent, and a conflict will simply dead-letter again.

## Testing approach

- **Harness** (ADR-001): one migrated template database per run; every integration test file
  gets its own clone and real, separate connections.
- **Database-first tests** write raw SQL that bypasses the TypeScript layer, to prove the
  database itself rejects bad writes.
- **Property tests** (fast-check): pure builders over random legal histories; a real-Postgres
  property that applies random (legal, illegal and repeated) transition requests across several
  disputes in random sequential orderings; and a variant that fires them **concurrently** on
  real connections. Each dispute is checked against an independent reference model
  (`test/support/model.ts`).
- **Attack tests** (`dispute-ledger-attacks.test.ts`): one per hole found by the phase 1
  independent review. Each was confirmed to fail against the original migrations.
- **Mutation checks** (manual, phase 1): each trigger was broken on purpose to confirm a test
  fails. This was done by hand and is not part of CI.

## Recorded product decisions

Full reasoning is in [DECISIONS.md](./DECISIONS.md).

| Decision                       | Summary                                                                                                     | ADR     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------- |
| Test database                  | Real Postgres via `DATABASE_URL`, one cloned database per test file                                         | ADR-001 |
| Dispute fees                   | Received fee never returned; countered fee returned on a win. Verified against Stripe's published pages     | ADR-002 |
| Stripe `lost` without evidence | Maps to `expired`; same write-off as `lost`; posted at most once even if the sweeper expired the case first | ADR-003 |
| Inquiries (`warning_*`)        | Out of scope; acknowledged, no case created                                                                 | ADR-004 |
| Raw SQL, no ORM                | Invariants live in SQL; queries are explicit                                                                | ADR-005 |
| Deferred constraint triggers   | Balance and state/ledger consistency checked at COMMIT                                                      | ADR-006 |
| Signed posting amounts         | One signed `bigint` column instead of debit/credit columns                                                  | ADR-007 |
| Stripe conflicts, currencies   | Conflicts and unsupported statuses dead-letter for a human; explicit currency table                         | ADR-010 |
| Partial refunds                | `partial_refund` entries; total ≤ disputed amount; refused after lost/expired                               | ADR-015 |
| Admin auth                     | argon2id, hashed server-side sessions, httpOnly cookie, synchronizer CSRF token, same origin                | ADR-016 |
| Production database role       | API runs as a non-owner, non-superuser role; migrations use the owner                                       | ADR-020 |
| Phase 1 review hardening       | Four consistency holes closed; pre-release migrations edited in place                                       | ADR-008 |
