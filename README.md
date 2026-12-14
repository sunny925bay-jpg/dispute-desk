# Dispute Desk

[![CI](https://github.com/sunny925bay-jpg/dispute-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/sunny925bay-jpg/dispute-desk/actions/workflows/ci.yml)

A payments dispute (chargeback) case manager. Stripe **test-mode** webhooks create dispute
cases. Each case moves through a state machine with evidence deadlines, and every money
movement is posted to a **double-entry ledger** in PostgreSQL. The interesting part is where
the rules live: the database itself rejects any commit that would unbalance the ledger, rewrite
a posting, skip a state, or leave the ledger disagreeing with a case. Webhooks are idempotent
under concurrent replay, and work flows through a transactional outbox that is safe with any
number of workers. A support agent works the cases in an accessible React app.

**Live demo:** _not deployed yet. Steps are ready in [docs/DEPLOY.md](docs/DEPLOY.md)._

| Dispute list                                                                           | Case detail                                                                   | Ledger                                                       |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| ![Dispute list with status filters, search and deadline countdowns](docs/img/list.png) | ![Case detail with actions, timeline and ledger entries](docs/img/detail.png) | ![Trial balance, balanced per currency](docs/img/ledger.png) |

_Screenshots of the local demo (`npm run demo`), captured with Playwright._

## Architecture

```mermaid
flowchart LR
  Stripe["Stripe (test mode)"] -- "signed webhook" --> Intake["POST /webhooks/stripe<br/>verify HMAC on raw body"]
  subgraph API["API (Node 22, Fastify)"]
    Intake -- "one transaction:<br/>INSERT … ON CONFLICT DO NOTHING<br/>+ outbox row" --> DB
    Worker["Outbox worker<br/>FOR UPDATE SKIP LOCKED"] -- "state change + ledger entries<br/>+ mark processed (one tx)" --> DB
    Sweeper["Deadline sweeper<br/>SKIP LOCKED"] -- "expire overdue + write-off" --> DB
    REST["REST API /api<br/>Zod, sessions, CSRF, 409s"] --> DB
  end
  DB[("PostgreSQL 16<br/>state machine trigger<br/>deferred balance + consistency triggers<br/>immutable postings")]
  Web["React app<br/>(same origin via proxy)"] -- "/api" --> REST
```

More detail: [ARCHITECTURE.md](docs/ARCHITECTURE.md) (data model, state machine, ledger,
outbox, concurrency, failure modes) and [DECISIONS.md](docs/DECISIONS.md) (22 short ADRs).

## Quickstart (3 commands)

Requires Node 22, Docker, and free ports 3000, 5173 and 5432.

```bash
git clone https://github.com/sunny925bay-jpg/dispute-desk.git && cd dispute-desk
```

```bash
npm ci
```

```bash
npm run demo
```

Measured from a fresh clone with a warm npm cache: about 16 s to a working app (raw output in
[BENCHMARKS.md](docs/BENCHMARKS.md#recorded-runs-quickstart-and-graceful-stop)).

Then open <http://localhost:5173> and sign in as `admin` with the `ADMIN_PASSWORD` from `.env`.
`npm run demo` creates `.env` from `.env.example` if needed, starts Postgres with docker
compose, builds and starts the API (migrations, outbox worker, deadline sweeper), creates the
admin, seeds 12 cases **through signed webhooks**, and starts the web app.

To try a single webhook yourself: `npm run simulate:webhook -w @dispute-desk/api -- --replay 3`.
With Stripe test keys in `.env`, `docker compose --profile stripe up -d` forwards real test-mode
webhooks.

## Features

**Money and correctness**

- **Integer money.** Integer minor units plus an ISO currency code everywhere, with an explicit
  minor-unit table. There are no floats anywhere: `"0.29"` becomes 29 cents, and a decimal
  comma is refused rather than read as ten times the amount.
- **Double-entry ledger.**
  - Each entry must balance per currency, checked by a `DEFERRABLE INITIALLY DEFERRED`
    constraint trigger.
  - Postings and entries are immutable; corrections are reversing entries.
  - A deferred check keeps each case's ledger consistent with its state. For example, a won
    case has returned exactly the countered fee, and an expired case never carries one.
- **State machine enforced by the database.**
  `opened → evidence_due → submitted → won | lost`, and `opened | evidence_due → expired`.
  Stripe statuses are mapped by one documented function. Late or replayed events never move a
  case backwards; real conflicts are dead-lettered for a human.
- **Stripe fee model** verified against Stripe's published pages (ADR-002). The received fee is
  never returned; the countered fee is returned on a win.

**Webhooks and background work**

- **Idempotent intake.** Signature verified over the raw body. `ON CONFLICT DO NOTHING` plus an
  outbox row in the same transaction. Replays get 200 and change nothing.
- **Outbox worker.** `FOR UPDATE SKIP LOCKED`, exactly-once effects, savepoints, backoff, dead
  letters, and lock and statement timeouts.
- **Deadline sweeper.** Restart-safe and safe with several instances. If the sweeper expires a
  case and Stripe's `lost` arrives later, the write-off is posted exactly once.

**API and operations**

- **REST API.** Zod-validated, one error shape, cursor pagination, notes, mark submitted,
  partial refunds (capped by the database, even against concurrent requests), and the trial
  balance.
- **Optimistic concurrency.** A version column, and 409 on a stale edit.
- **Admin auth.** argon2id, server-side sessions stored hashed, an `HttpOnly` `SameSite=Lax`
  cookie, a synchronizer CSRF token, and a brute-force brake.
- **Operations.**
  - Structured JSON logs with request ids.
  - `/healthz` and `/readyz`.
  - Graceful shutdown with a drain window.
  - Non-root Docker images, and a least-privilege database role that cannot disable the
    triggers.

**Web app**

- Status filters, search, and live deadline countdowns with urgency levels.
- Actions are disabled with an explanation when not allowed.
- The timeline and ledger entries for each case.
- A trial balance that shows prominently whether it nets to zero.
- A "waking up the server" state for free-tier cold starts.
- **Accessible.** axe (WCAG 2.1 AA + best practices) passes on every page and state, on desktop
  and mobile. Keyboard-only flows are tested, including where focus lands after each action.

## Tests

```bash
docker compose up -d --wait postgres && cp -n .env.example .env
npm test                         # api unit + integration (real Postgres), web unit
npm run coverage -w @dispute-desk/api
npm run e2e -w @dispute-desk/web # Playwright + axe against the real stack (own e2e database)
npm run lint && npm run typecheck && npm run format:check
```

- **Integration tests use real Postgres.** Each test file gets its own throwaway database cloned
  from a migrated template, and concurrency tests use separate real connections.
- **Highlights.**
  - Unbalanced entries are rejected at `COMMIT`.
  - Every legal and illegal transition is checked against the database.
  - 100 identical signed webhooks fired in parallel produce one case and one ledger entry set.
  - 4 concurrent workers process each outbox row exactly once.
  - The sweeper survives crashes and races.
  - Property tests (fast-check) cover random event sequences, run both sequentially and
    concurrently.
- **Independent review.** Every phase was reviewed independently. Most findings that could be
  expressed as a test got one, confirmed to fail against the old code. The exceptions are
  listed in ADR-022: the StrictMode focus fix, the CSS leak and the demo's Postgres wait were
  verified by hand (screenshots, fresh-clone runs) rather than by a regression test (see the
  ADRs and [walkthroughs](docs/walkthroughs/)).
- **Coverage.** Measured, with a CI threshold just below the measured value
  ([BENCHMARKS.md](docs/BENCHMARKS.md#coverage)).
- **Benchmarks** are real runs with their raw output: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Tradeoffs

- **Invariants in SQL triggers rather than application code.** One wall every writer hits,
  including raw SQL. The price is plpgsql that needs its own tests (it has them) and extra
  work on every write; I have not measured that overhead in isolation.
- **Raw SQL with `pg`, no ORM.** Every query that touches money is visible and tested as
  written. The cost is more boilerplate (ADR-005).
- **A transactional outbox instead of a message broker.** Atomic with the data and no extra
  infrastructure; the cost is polling latency (1 s by default) (ADR-011).
- **One process for API, worker and sweeper.** Fits a single free-tier service. Each part can be
  switched off and scaled out separately, because all of them are safe to run concurrently.
- **Server-side sessions, not JWTs.** Instant revocation for one database lookup per request
  (ADR-016).
- **Same-origin proxying instead of CORS.** Keeps the session cookie first-party.

## Known limitations and what I would do next

- **Not deployed yet.** The cloud steps in DEPLOY.md need the owner's accounts.
- **Real Stripe test-mode traffic is unverified.** Fixtures follow Stripe's documented fields,
  but `stripe listen` / `stripe trigger` were never run (no test keys here). In particular, it
  is unverified where test-mode payloads carry dispute fees, so the per-currency defaults may be
  what gets used.
- **Render's free tier sleeps** after about 15 idle minutes, and the first request then takes
  about a minute. The app shows "Waking up the server…" and retries for about 82 s.
- **Out of scope:**
  - Stripe inquiries (`warning_*`) are acknowledged but create no case.
  - `prevented` and appeals (`appeal_*`) are dead-lettered for a human rather than modelled.
  - There is no reconciliation against Stripe balance transactions
    (`funds_withdrawn`/`funds_reinstated`).
  - Partial refunds are ledger records only and do not call Stripe.
- **One admin role.** There is no MFA, password reset or per-agent permissions. The login brake
  is in memory, so it applies per instance.
- **Currencies.** An explicit allowlist. ISK, HUF, TWD and UGX, which have special Stripe rules,
  are rejected rather than misread.
- **Next:**
  - reconciliation against Stripe's balance transactions;
  - appeal handling as a modelled settlement reversal;
  - SSE live updates for the list;
  - a shared `packages/money` workspace;
  - OpenTelemetry traces;
  - an outbox metrics endpoint (queue depth, dead letters) for alerting.

## Project docs

- [docs/SPEC.md](docs/SPEC.md): the original specification and later decisions
- [PLAN.md](PLAN.md): acceptance criteria per phase, each checkable by a command
- [docs/walkthroughs/](docs/walkthroughs/): a plain-English walkthrough per phase
- [docs/DEPLOY.md](docs/DEPLOY.md): Neon, Render, Vercel and Stripe test-mode setup

## Credits

Built with AI-assisted tooling (Claude Code) and reviewed by me, Sunny Anand.

MIT licensed.
