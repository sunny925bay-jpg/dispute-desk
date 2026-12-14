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

## ADR-002: Dispute fee is assumed refunded when a dispute is won

**Status:** proposed. **Must be verified against Stripe's current documentation (with a
cited URL) before the ledger flows are written.** If the docs disagree, stop and ask.

**Context.** Stripe charges a dispute fee when a dispute is opened. Whether it is returned on
a win affects the `won` ledger flow.

**Decision (pending verification).** Model the fee as debited on `opened` and reversed on `won`.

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
