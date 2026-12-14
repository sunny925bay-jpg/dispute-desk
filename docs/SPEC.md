# Dispute Desk: original project specification

> This file is a verbatim copy of the project owner's original specification (first message of
> the build session). It is the source of truth. Nothing below the line is summarized or edited;
> later decisions are recorded in "Decisions since the original spec" at the end of this file.
> Prettier is told to ignore this file so its text stays byte-for-byte as given.

---

You are the senior engineer on a portfolio project that must look and behave like real production software. I am a UCLA CS student building this to show recruiters I can build correct, tested, deployable money-handling systems. Build it from scratch, start to finish, in phases. Quality and correctness matter more than feature count.

# PROJECT: Dispute Desk
A payments dispute (chargeback) case manager. Stripe test-mode webhooks create dispute cases. Each case moves through a strict state machine with evidence deadlines. Every money movement is recorded in a double-entry ledger in PostgreSQL. A support agent works cases in a React web app.

# STACK (do not add major dependencies outside this list without asking)
- TypeScript everywhere, strict mode
- Backend: Node 22, Fastify, Zod for validation, `pg` (raw SQL, no ORM), node-pg-migrate for SQL migrations
- Frontend: React + Vite + TypeScript, React Router, TanStack Query, plain CSS modules (no UI kit)
- DB: PostgreSQL 16
- Tests: Vitest, fast-check (property tests), Testcontainers or a docker-compose Postgres for integration tests, Playwright + @axe-core/playwright for e2e and accessibility
- Infra: Docker, docker-compose, GitHub Actions
- Monorepo with npm workspaces: /apps/api, /apps/web, /docs

# HARD RULES
1. Never fabricate numbers. Any metric (latency, throughput, coverage, test counts, duplicate rejection) must come from a script you actually ran. Put real results in /docs/BENCHMARKS.md with the command, machine, date, and raw output. If you haven't measured it, don't claim it.
2. Money is integer minor units (cents) plus a currency code. Never floats.
3. Stripe test mode only. Never read or commit real secrets. Provide .env.example; .env is gitignored.
4. Write tests with the code, not after. No phase is done until its tests pass locally.
5. Small conventional commits (feat:, fix:, test:, docs:, chore:). Do not squash everything into one commit.
6. After each phase: run lint, typecheck, and tests, then give me a short report (what was built, what passed, what is next, any decision I should know about) and stop for my go-ahead.
7. If a requirement is ambiguous or a tradeoff matters, ask one short question instead of guessing.
8. Create /CLAUDE.md in phase 0 with the conventions above so they persist.

# DOMAIN MODEL

State machine (illegal transitions must be impossible at the database level, not only in app code):
  opened -> evidence_due -> submitted -> won | lost
  opened | evidence_due -> expired   (deadline passed with no submission)
Map Stripe dispute statuses onto these states in one documented mapping function.

Tables (design the exact columns yourself, justify choices in /docs/ARCHITECTURE.md):
- disputes: id, stripe_dispute_id (unique), stripe_charge_id, amount_cents, currency, reason, status, evidence_due_by, created_at, updated_at, version (optimistic concurrency)
- dispute_events: append-only audit log of every transition and who/what caused it
- webhook_events: stripe_event_id UNIQUE, type, payload JSONB, received_at, processed_at
- outbox: id, aggregate, payload, created_at, processed_at, attempts
- ledger_accounts, journal_entries, postings (double-entry)

Ledger rule: every journal_entry's postings must sum to zero per currency. Enforce this with a DEFERRABLE INITIALLY DEFERRED constraint trigger so unbalanced entries are rejected at commit. Postings are immutable (no UPDATE/DELETE; enforce with triggers). Corrections are new reversing entries.

Ledger flows to implement:
- dispute opened: funds held (debit disputed-funds-held, credit merchant balance) plus dispute fee
- dispute won: release held funds, fee handling per Stripe test behavior (document your assumption)
- dispute lost: write off held funds
- partial refund: separate entry type, cannot exceed remaining refundable amount

# FEATURES

Backend:
1. POST /webhooks/stripe: verify signature on the raw body; insert into webhook_events with ON CONFLICT DO NOTHING on stripe_event_id; in the SAME transaction write an outbox row. Replayed or duplicate events must be a no-op that still returns 200.
2. Outbox worker: claims rows with FOR UPDATE SKIP LOCKED, applies the state transition and ledger entries in one transaction, retries with backoff, marks processed. Safe to run multiple instances.
3. Deadline sweeper: periodic job that moves overdue cases to expired. Restart-safe and safe if two instances run (use SKIP LOCKED or advisory locks).
4. REST API (Zod-validated, consistent error shape): list disputes (filter by status, search, cursor pagination), get dispute with timeline and ledger entries, add internal note, mark evidence submitted, issue partial refund, get ledger trial balance.
5. Optimistic concurrency on case updates (version column, 409 on conflict).
6. Structured JSON logging with a request id, /healthz and /readyz endpoints, graceful shutdown.
7. Simple admin auth: one seeded admin user, password hashed with argon2, httpOnly session cookie, CSRF protection. (If this threatens the schedule, tell me and make it the first thing cut.)

Frontend:
1. Login page.
2. Dispute list: status filters, search, deadline countdown with urgency styling, pagination, loading/empty/error states.
3. Dispute detail: summary, state badge, timeline of events, evidence deadline, notes, actions (mark submitted, refund) that are disabled when illegal, ledger entries panel.
4. Ledger page: trial balance that must always net to zero, shown prominently.
5. Fully keyboard navigable, semantic HTML, visible focus, labelled controls, color contrast AA. Responsive down to mobile width.

# TESTING (this is the heart of the project)
- Unit tests: state machine (every legal and illegal transition), Stripe status mapping, money helpers.
- Property tests (fast-check): random sequences of ledger operations always keep every journal entry balanced and the trial balance at zero; random event sequences never produce an illegal state.
- Integration tests against real Postgres: unbalanced insert is rejected; posting UPDATE/DELETE is rejected; duplicate webhook creates exactly one case; outbox processed exactly once under 2+ concurrent workers; sweeper restart safety.
- Concurrency test: fire the same signed webhook N times in parallel (N=100) and assert exactly one dispute, one ledger entry set, correct final balances.
- E2E (Playwright): login, view list, open a case, perform an action, run axe on every page and fail on violations.
- Report coverage; set a sensible CI threshold only after measuring real coverage.

# CI/CD AND DEPLOY
- Dockerfiles for api and web (multi-stage, non-root), docker-compose for local dev with Postgres and the Stripe CLI forwarding webhooks.
- GitHub Actions: on every PR and push to main run install, lint, typecheck, unit + integration (Postgres service container), e2e. Cache dependencies. Add a status badge to the README.
- Deployment target: Neon (Postgres), Render (api), Render static site or Vercel (web). Provide a `docs/DEPLOY.md` with exact steps. The README must honestly note that Render's free tier cold-starts, and the web app should show a "waking up the server" state.
- Seed script that creates demo disputes through the real code path (not by writing directly to tables), so a recruiter can click around instantly.

# DOCUMENTATION (treat as a deliverable)
- README: one-paragraph pitch, screenshot/GIF placeholder, live demo link placeholder, architecture diagram (Mermaid), quickstart that works in under 5 commands, feature list, test instructions, tradeoffs section.
- /docs/ARCHITECTURE.md: data model, state machine diagram, ledger design, idempotency + outbox design, concurrency model, failure modes and how each is handled.
- /docs/DECISIONS.md: short ADRs (why raw SQL over ORM, why constraint trigger, why outbox, why SKIP LOCKED).
- /docs/BENCHMARKS.md: only real, reproducible measurements: webhook intake p50/p99 latency and throughput (use autocannon or a script you write), duplicate rejection count under replay, concurrency test results.
- A "Known limitations and what I would do next" section. Be honest.

# PHASES (stop after each for my approval)
0. Repo scaffold, workspaces, TypeScript/ESLint/Prettier, CLAUDE.md, docker-compose with Postgres, CI skeleton that runs on an empty test.
1. Schema and migrations: ledger tables, balance constraint trigger, immutable postings triggers, state machine enforcement. Integration + property tests for the ledger. This phase must be rock solid.
2. Domain layer: state machine, Stripe mapping, ledger posting functions. Unit + property tests.
3. Webhook intake + outbox + worker. Concurrency and idempotency tests. FIRST VISIBLE RESULT: `stripe trigger charge.dispute.created` creates a case and balanced ledger entries in the local DB.
4. REST API, auth, optimistic concurrency, deadline sweeper, structured logging, health checks.
5. Frontend pages, accessibility, Playwright e2e + axe.
6. Dockerfiles, full CI, deploy docs, seed script, deployed demo.
7. Benchmarks, README, architecture docs, polish, final audit against the rules above.

# SCOPE CONTROL
If we fall behind, cut in this order: (1) live-update/SSE features if any, (2) reconciliation, (3) admin auth, (4) partial refunds. Never cut tests, the ledger constraint, idempotency, or the outbox: those are the point of the project.

Start with phase 0. Before writing code, restate the plan in 10 lines or fewer and list any questions you need answered.

---

## Decisions since the original spec

Recorded from later instructions by the project owner. Where these conflict with the text above,
these win. Full reasoning is in [DECISIONS.md](./DECISIONS.md).

1. **Repository and identity.** GitHub repo `sunny925bay-jpg/dispute-desk` (public). Commit
   author `Sunny Anand <229214724+sunny925bay-jpg@users.noreply.github.com>`; no other email
   anywhere in the repo, git config, package.json or docs. Keep the `Co-Authored-By: Claude`
   trailer. The README states the project was built with AI-assisted tooling (Claude Code) and
   reviewed by the owner. Work stays local until push access exists: one branch per phase,
   each branched from the previous phase, no merges or PRs yet, and a git bundle of all
   branches at the end of every phase.
2. **Test database (ADR-001).** No Testcontainers. One harness reads `DATABASE_URL` and works
   with docker-compose Postgres locally and a Postgres service container in CI. Each test file
   gets its own throwaway **database** cloned from a migrated template database (not just a
   schema). Concurrency tests use real, separate connections.
3. **Dispute fees, Option A (ADR-002), verified against Stripe's published pages**
   (<https://support.stripe.com/questions/dispute-fees-faq>,
   <https://support.stripe.com/questions/june-2025-pricing-updates-for-disputes>):
   - Opened: hold the disputed funds and expense the dispute **received** fee (never returned).
   - Submitted: expense the dispute **countered** fee, only on the evidence-submitted transition.
   - Won: release held funds and reverse only the countered fee; the received fee stays expensed.
   - Lost or expired: write off held funds; keep both fees. Expired never incurs a countered fee.
   - Fee amounts come from the webhook payload's fee details when present, otherwise a
     configured default per currency (flagged in the docs). Never hard-coded in ledger logic.
   - What Stripe test-mode payloads actually contain is unverified.
4. **Stripe `lost` with no evidence submitted maps to `expired` (ADR-003).** `expired` writes off
   held funds exactly like `lost`. If the sweeper expires a case first and Stripe's `lost`
   arrives later, the case stays `expired` and the write-off is not posted twice; the database
   allows the write-off only once per dispute, and a test covers the race.
5. **Stripe inquiries (`warning_*` statuses) are out of scope (ADR-004)** and listed under known
   limitations.
6. **Source of truth for money movement.** Documented in ARCHITECTURE.md; using
   `charge.dispute.funds_withdrawn` / `funds_reinstated` is a possible future improvement.
7. **Secrets.** Never ask for Stripe keys in chat; read them from a local gitignored `.env`;
   keep `.env.example` current.
8. **Autonomous mode (from phase 1 completion onward).** Do not stop between phases. Per phase:
   build with tests; run format, lint, typecheck, tests and build; independent review against
   this spec, CLAUDE.md and PLAN.md; a plain-English walkthrough in `docs/walkthroughs/`;
   commit and bundle. Stop only for GitHub push access, Stripe test keys for live
   `stripe listen` verification, or Neon/Render logins, and label anything left unverified. If
   the same problem fails three attempts, write BLOCKED.md and stop. Never weaken, skip or
   delete a test to make it pass. Scope cuts, in order: SSE/live updates, reconciliation, admin
   auth, partial refunds.
