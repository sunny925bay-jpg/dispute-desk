# PLAN: phases and acceptance criteria

Source of truth: [docs/SPEC.md](docs/SPEC.md). Every criterion below is checked by a command.
Status: ✅ passed (with date run) · ⏳ not yet run · 🔒 needs owner credentials (unverified).

Common gate for every phase (run from the repo root, Postgres up via `docker compose up -d postgres`):

```bash
npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
```

## Phase 0: scaffold ✅

| #   | Criterion                                     | Command                                       | Status |
| --- | --------------------------------------------- | --------------------------------------------- | ------ |
| 0.1 | Workspaces install from lockfile              | `npm ci`                                      | ✅     |
| 0.2 | Format, lint (0 warnings), strict typecheck   | common gate                                   | ✅     |
| 0.3 | Postgres 16 comes up healthy via compose      | `docker compose up -d --wait postgres`        | ✅     |
| 0.4 | CI workflow parses and mirrors the local gate | `.github/workflows/ci.yml` (runs once pushed) | 🔒     |

## Phase 1: schema, ledger, state machine in the database ✅

| #    | Criterion                                                                            | Command / test                                                                 | Status |
| ---- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------ |
| 1.1  | Migrations apply, roll back fully and re-apply                                       | `test/integration/migrations.test.ts`                                          | ✅     |
| 1.2  | Per-file throwaway database cloned from migrated template; isolated                  | `test/integration/harness-{a,b}.test.ts`                                       | ✅     |
| 1.3  | Unbalanced entry rejected **at COMMIT** (deferred), incl. per-currency               | `test/integration/ledger-balance.test.ts`                                      | ✅     |
| 1.4  | Posting/entry/account/audit UPDATE, DELETE, TRUNCATE rejected                        | `test/integration/ledger-immutability.test.ts`                                 | ✅     |
| 1.5  | All 30 distinct status pairs: 6 legal commit, 24 illegal rejected by the DB          | `test/integration/dispute-state-machine.test.ts`                               | ✅     |
| 1.6  | Ledger must agree with dispute state at commit; write-off at most once               | `test/integration/dispute-ledger-consistency.test.ts`                          | ✅     |
| 1.7  | Property: random legal/illegal interleavings keep trial balance 0, fees ≤ 1×         | `test/integration/ledger-property.test.ts`, `test/unit/ledger-entries.test.ts` | ✅     |
| 1.8  | Every trigger mutation is caught by a test (manual mutation run)                     | recorded in `docs/walkthroughs/phase-1.md`                                     | ✅     |
| 1.9  | Every phase 1 review finding has a test that failed on the old schema and passes now | `test/integration/dispute-ledger-attacks.test.ts`                              | ✅     |
| 1.10 | Property holds under real concurrency (parallel transactions on the same disputes)   | `test/integration/ledger-property.test.ts`                                     | ✅     |

## Phase 2: domain layer ✅

| #   | Criterion                                                                        | Command / test                                  | Status |
| --- | -------------------------------------------------------------------------------- | ----------------------------------------------- | ------ |
| 2.1 | TS state machine: every one of 36 pairs tested (legal + illegal)                 | `test/unit/state-machine.test.ts`               | ✅     |
| 2.2 | TS state machine agrees with `dispute_transition_allowed()` on all 36 pairs      | `test/integration/state-machine-parity.test.ts` | ✅     |
| 2.3 | One documented Stripe status mapping; every Stripe status × every local state    | `test/unit/stripe-mapping.test.ts`              | ✅     |
| 2.4 | Property: random Stripe status sequences never yield an illegal state/transition | `test/unit/stripe-mapping.test.ts` (fast-check) | ✅     |
| 2.5 | Money helpers: integer-only, same-currency arithmetic, display formatting        | `test/unit/money.test.ts`                       | ✅     |
| 2.6 | Fee resolution: payload fee details first, else per-currency config; flagged     | `test/unit/fees.test.ts`                        | ✅     |

## Phase 3: webhook intake, outbox, worker ✅

| #   | Criterion                                                                                  | Command / test                                           | Status |
| --- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ------ |
| 3.1 | Stripe signature verified on raw body (valid, tampered, expired, wrong secret, multi-v1)   | `test/unit/stripe-signature.test.ts`                     | ✅     |
| 3.2 | Valid event → webhook_events + outbox in one transaction; duplicate → 200, no new rows     | `test/integration/webhook-intake.test.ts`                | ✅     |
| 3.3 | N=100 parallel identical signed webhooks → 1 event, 1 dispute, 1 entry set, right balances | `test/integration/webhook-concurrency.test.ts`           | ✅     |
| 3.4 | Outbox processed exactly once under 4 concurrent workers (real separate connections)       | `test/integration/outbox-worker.test.ts`                 | ✅     |
| 3.5 | Failing event retried with backoff, attempts counted, dead-lettered after max              | `test/integration/outbox-worker.test.ts`                 | ✅     |
| 3.6 | Out-of-order and replayed Stripe events converge to the right state and ledger             | `test/integration/event-processing.test.ts`              | ✅     |
| 3.7 | Locally simulated signed `charge.dispute.created` → case + balanced entries                | `npm run simulate:webhook -w @dispute-desk/api` (script) | ✅     |
| 3.8 | Real `stripe trigger charge.dispute.created` → case + balanced entries                     | needs Stripe test keys                                   | 🔒     |

## Phase 4: REST API, auth, concurrency, sweeper, ops ✅

| #   | Criterion                                                                                    | Command / test                          | Status |
| --- | -------------------------------------------------------------------------------------------- | --------------------------------------- | ------ |
| 4.1 | List: status filter, search, cursor pagination (stable, no dupes/gaps), Zod-validated query  | `test/integration/api-disputes.test.ts` | ✅     |
| 4.2 | Detail: dispute + timeline + ledger entries + allowed actions                                | `test/integration/api-disputes.test.ts` | ✅     |
| 4.3 | Notes, mark submitted, partial refund; refund cap enforced in DB, incl. concurrent refunds   | `test/integration/api-actions.test.ts`  | ✅     |
| 4.4 | Stale `expectedVersion` → 409 with the consistent error shape                                | `test/integration/api-actions.test.ts`  | ✅     |
| 4.5 | Trial balance endpoint nets to zero per currency                                             | `test/integration/api-ledger.test.ts`   | ✅     |
| 4.6 | Auth: argon2 hash, httpOnly session cookie, CSRF required on mutations, 401 without session  | `test/integration/api-auth.test.ts`     | ✅     |
| 4.7 | Sweeper expires overdue cases; two concurrent sweepers + restart → each expired exactly once | `test/integration/sweeper.test.ts`      | ✅     |
| 4.8 | ADR-003 race at the event level: sweeper expiry then Stripe `lost` → one write-off           | `test/integration/sweeper.test.ts`      | ✅     |
| 4.9 | JSON logs with request id; /healthz, /readyz (DB down → 503); graceful shutdown              | `test/integration/api-ops.test.ts`      | ✅     |

## Phase 5: frontend, accessibility, e2e ✅

| #   | Criterion                                                                                                             | Command / test                                                          | Status |
| --- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------ |
| 5.1 | Unit tests for countdown urgency, amount parsing (no floats), API client errors and wake detection                    | `npm test -w @dispute-desk/web`                                         | ✅     |
| 5.2 | E2E: login, list, filter/search, open case, mark submitted, refund, 409 conflict, ledger, sign out                    | `npm run e2e -w @dispute-desk/web` (`e2e/flows.spec.ts`)                | ✅     |
| 5.3 | axe (WCAG 2.1 A + AA + best practices) on every page and state (incl. error, waking) with zero violations             | `npm run e2e` (`e2e/a11y.spec.ts`)                                      | ✅     |
| 5.4 | Keyboard-only flow; focus lands on the heading after navigation and on results after actions; mobile without overflow | `npm run e2e` (`e2e/keyboard.spec.ts`, `flows.spec.ts`, mobile project) | ✅     |
| 5.5 | "Waking up the server" state shown while API is unreachable/slow                                                      | `npm run e2e` (`e2e/wake-up.spec.ts`)                                   | ✅     |
| 5.6 | Session ending mid-visit sends the agent to sign in and back afterwards                                               | `npm run e2e` (`e2e/flows.spec.ts`)                                     | ✅     |

## Phase 6: containers, CI, deploy, seed ✅ (cloud deploy 🔒)

| #   | Criterion                                                                                                                    | Command / test                                                                 | Status                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| 6.1 | Multi-stage, non-root images: api builds, runs as uid 1000, healthy, graceful stop; web build stage builds                   | `docker build -f apps/api/Dockerfile .`, `docker run`, `docker stop`           | ✅ api / ⚠ web runtime stage not pullable here (CI builds it) |
| 6.2 | Compose: postgres + api run; /readyz ready; graceful stop                                                                    | `docker compose --profile app up -d --no-build api`                            | ✅ (web container: see 6.1)                                   |
| 6.3 | Seed creates 12 cases through webhooks → outbox → worker, note + refund via API; idempotent                                  | `test/integration/seed.test.ts`, e2e `seed.setup.ts`                           | ✅                                                            |
| 6.4 | CI: format, lint, typecheck, unit+integration with coverage (Postgres service), build, e2e (Playwright + axe), docker builds | `.github/workflows/ci.yml` (runs once pushed); every step run locally          | ✅ locally / 🔒 on GitHub                                     |
| 6.5 | DEPLOY.md exact steps for Neon + Render + Vercel + Stripe, least-privilege DB role                                           | `docs/DEPLOY.md`, `docs/sql/app-role.sql`, `test/integration/app-role.test.ts` | ✅                                                            |
| 6.6 | Deployed demo live                                                                                                           | needs Neon/Render logins                                                       | 🔒                                                            |

## Phase 7: benchmarks, docs, audit ✅

| #   | Criterion                                                                                                                | Command / test                                                                       | Status |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------ |
| 7.1 | Webhook intake p50/p99 latency + throughput measured (3 runs), raw output recorded                                       | `npm run bench:intake -w @dispute-desk/api` → docs/BENCHMARKS.md §1                  | ✅     |
| 7.2 | Duplicate rejection under replay measured (3 runs × 1000)                                                                | `npm run bench:replay -w @dispute-desk/api` → §2                                     | ✅     |
| 7.3 | Coverage measured; CI threshold set just below it                                                                        | `npm run coverage -w @dispute-desk/api` (thresholds in vitest.config.ts) → §Coverage | ✅     |
| 7.4 | README: pitch, badge, screenshots, diagram, 5-command quickstart verified from a fresh clone on a fresh database, limits | fresh clone + `npm run demo` (docs/walkthroughs/phase-7.md)                          | ✅     |
| 7.5 | Final audit against SPEC.md hard rules (identity, secrets, floats, raw numbers), shown to fail on a planted violation    | `npm run audit`                                                                      | ✅     |
