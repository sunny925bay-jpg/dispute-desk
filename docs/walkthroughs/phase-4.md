# Phase 4 walkthrough: the API an agent actually uses

## What was built

- **REST API under `/api`** (`src/http/api-routes.ts`):
  - list cases, filtered by status and searched by Stripe ids or reason, with cursor
    pagination;
  - case detail, with timeline, ledger entries, refundable amount and which actions are
    allowed;
  - add a note, mark evidence submitted, issue a partial refund;
  - the trial balance;
  - a dead-letter list for operators.

  Every input is validated by a strict Zod schema, and every error has the same shape.

- **Optimistic concurrency.** Actions carry `expectedVersion`. A stale version gets **409**
  with the current version, so two agents can't silently overwrite each other.
- **Partial refunds** (ADR-015). A new ledger entry kind. The database refuses refunds that
  would exceed the disputed amount in total, even from two concurrent requests, and refuses
  refunds after `lost`/`expired`.
- **Admin auth** (ADR-016):
  - argon2id password hashes;
  - server-side sessions stored only as a SHA-256 of the cookie token, in an `HttpOnly`,
    `SameSite=Lax` cookie;
  - a CSRF token required on every write;
  - identical answers for unknown users and wrong passwords;
  - a brute-force brake.
- **Deadline sweeper** (`src/sweeper/sweeper.ts`). Expires overdue cases, one short
  `SKIP LOCKED` transaction per case.
- **Operations:**
  - `/healthz` (liveness) and `/readyz` (database reachable, migrations applied, not
    shutting down);
  - JSON logs with a request id, honoured from `X-Request-Id` when well formed, with
    sensitive headers redacted;
  - graceful `SIGTERM` handling.

## Why it was built this way

- **The database stays the authority.** The API checks versions, legal transitions and refund
  limits so it can give a precise error (409, 422) instead of a generic failure. The triggers
  from phases 1–3 still refuse the same things if any code path forgets.
- **Keyset, not OFFSET, pagination.** Pages are fetched by `id < last id`. A case that arrives
  while you page cannot shift the rows under you and cause duplicates or gaps. A test inserts
  a case mid-walk to prove it.
- **Sessions in the database, not JWTs.** Logging out or changing the password ends access
  immediately. Storing only a hash of the token means a database leak doesn't hand out live
  sessions.
- **One case per sweeper transaction.** A failure affects one case, two sweepers never touch
  the same case, and a crash leaves nothing half-done.

## How to run it

```bash
docker compose up -d postgres
cp .env.example .env
npm run dev -w @dispute-desk/api           # API + worker + sweeper on :3000 (runs migrations)
npm run admin:create -w @dispute-desk/api  # uses ADMIN_USERNAME / ADMIN_PASSWORD from .env
```

Then, with curl (`jar` keeps the cookie):

```bash
curl -c jar -H 'content-type: application/json' \
  -d '{"username":"admin","password":"change-me-to-a-long-passphrase"}' localhost:3000/api/auth/login
curl -b jar 'localhost:3000/api/disputes?status=evidence_due&limit=5'
```

Checked by hand on 2026-12-14 against the running server (a manual observation; the console
output was not retained, and the same behaviour is asserted by `api-auth.test.ts` and
`api-ledger.test.ts`): sign-in returned a 43-character
CSRF token; the list returned the case created in phase 3; the trial balance reported
`balanced: true` (USD debits 5700 = credits 5700); a note was created; the same POST without the
CSRF header was refused with 403.

## What the tests prove

| Test                   | Proves                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-auth.test.ts`     | 401 without a session; argon2id hash stored; same 401 for an unknown user and a wrong password; cookie flags exactly `HttpOnly; SameSite=Lax`, plus `Secure` when configured; the token is stored only hashed; CSRF required and must match; logout and expiry; a password change ends sessions; 429 after 10 failures |
| `api-disputes.test.ts` | Newest first; every page walked once with no duplicates or gaps, even when a case arrives mid-walk; single and multiple status filters; case-insensitive search with `%` taken literally; strict validation; detail content                                                                                            |
| `api-actions.test.ts`  | Notes attributed to the agent; mark-submitted posts the countered fee and bumps the version; a stale version gets 409 and changes nothing; **two concurrent submits: exactly one 200 and one 409, fee charged once**; illegal transitions get 422; refund limits, statuses and validation                              |
| `refund-rules.test.ts` | The same refund rules hold in raw SQL; **two concurrent refunds that together exceed the amount: exactly one commits**                                                                                                                                                                                                 |
| `sweeper.test.ts`      | Expires only overdue open cases, attributed to the sweeper; idempotent; **two concurrent sweepers expire each of 30 cases exactly once**; **a crash mid-case leaves nothing, and the next run finishes it**; ADR-003 both ways round; a sweeper racing Stripe `under_review` always ends consistent                    |
| `api-ops.test.ts`      | healthz/readyz in each state (ready, draining, database unreachable); request-id rules; JSON logs carry the request id and no cookie; a 500 leaks nothing; **the real process on SIGTERM exits 0, promptly, even with the worker asleep in a 60 s poll**                                                               |

## Three likely interview questions

**1. How does optimistic concurrency work here, and why not just lock?**
Each case has a `version` that a trigger increments on every update. An action sends the
version the agent last saw. The server locks the row briefly, compares, and either applies the
change or returns 409 with the current version. Holding a lock while a human thinks would block
everyone. A version check turns "someone changed this while you were looking" into an explicit,
recoverable conflict. A test fires two submits with the same version at once and gets exactly
one 200 and one 409.

**2. Walk me through your CSRF protection.**
The session cookie is `HttpOnly` and `SameSite=Lax`, so other sites' scripts can't read it, and
most cross-site requests don't carry it. On top of that, every write must send
`X-CSRF-Token`. That token is tied to the session and only ever delivered in a JSON response
body, which another origin cannot read. Even if a browser did send the cookie cross-site, the
attacker couldn't supply the matching header. The check uses a constant-time comparison.

**3. How do you make sure a refund can never exceed the disputed amount?**
In three places. The API checks first, to give a friendly 422. The database's deferred check
refuses any commit that would make total refunds exceed the amount, which covers raw SQL too.
And inserting a refund entry locks the dispute row, so two concurrent refunds serialize: the
second one's check runs after the first has committed, and it fails. A test does this with two
real connections.

## Independent review

The reviewer found one critical bug and two major gaps, all fixed (ADR-017):

- **Critical: `/readyz` leaked database connections.** It raced `pool.connect()` against a
  timeout. When the timeout won, the connection that arrived later was never returned, so a
  few health probes against a busy pool could leave the API with no connections while
  `/healthz` still said "ok". Now the late connection is released the moment it arrives. A test
  saturates a one-connection pool to prove it.
- **The login brake didn't hold against a concurrent burst.** All requests passed the check
  before any failure was recorded. Attempts are now reserved before the password check.
- **PLAN.md cited a test file that didn't exist.** It exists now and covers the trial balance
  across three currencies and the dead-letter list.

Smaller fixes:

- NUL characters in user text give 400 instead of 500.
- A real drain window on shutdown, tested with a request held in flight across `SIGTERM`.
- A corrupted cursor gives 400.
- Expired sessions are purged.
- Proxy-aware client IPs for the login brake.
- The sweeper clears backlogs.
- Refunds appear in the timeline.
