# CLAUDE.md: Dispute Desk conventions

These rules persist across sessions. Read them before changing anything.

**`docs/SPEC.md` is the source of truth** (the original spec, verbatim, plus later decisions).
Re-read it at the start of every phase, together with `PLAN.md` and `docs/DECISIONS.md`.

## What this is

A payments dispute (chargeback) case manager. Stripe **test-mode** webhooks create dispute
cases; each case moves through a strict state machine; every money movement is recorded in a
double-entry ledger in PostgreSQL; a support agent works cases in a React web app.

Portfolio project: correctness, tests and honesty over feature count.

## Hard rules

1. **Never fabricate numbers.** Any metric (latency, throughput, coverage, test counts,
   duplicate rejection) must come from a command that was actually run. Record it in
   `docs/BENCHMARKS.md` with the command, machine, date and raw output. Unmeasured = unclaimed.
2. **Money is integer minor units (cents) plus an ISO 4217 currency code.** Never floats.
   In SQL: `bigint` + `char(3)`. In TS: `number` checked with `Number.isSafeInteger` (or
   `bigint` where needed). `parseFloat` is banned by lint.
3. **Stripe test mode only.** Never read or commit real secrets. `.env` is gitignored;
   keep `.env.example` up to date. Never ask the user to paste keys into chat.
4. **Tests are written with the code, not after.** A phase is not done until its tests pass.
5. **Small conventional commits:** `feat:`, `fix:`, `test:`, `docs:`, `chore:`, `refactor:`,
   `ci:`. Never squash a phase into one commit. Keep the `Co-Authored-By: Claude` trailer.
6. **After each phase:** run format check, lint, typecheck, tests and build; get an
   independent review against SPEC.md, this file and PLAN.md; write
   `docs/walkthroughs/phase-N.md`; commit; bundle all branches. In autonomous mode, continue
   to the next phase; stop only for GitHub push access, Stripe test keys or Neon/Render logins.
   Never weaken, skip or delete a test to make it pass. Three failed attempts at the same
   problem → write `BLOCKED.md` and stop.
7. **Ambiguity or a meaningful tradeoff → ask one short question** instead of guessing.
8. `main` stays green. Work on a branch per phase, each branched from the previous one. Until
   push access exists: no merges and no PRs; bundle all branches instead (SPEC decision 1).
   Once pushed, open one PR per phase.

## Git identity

- Author: `Sunny Anand <229214724+sunny925bay-jpg@users.noreply.github.com>`.
  Use no other email anywhere: git config, package.json, docs.

## Stack (do not add major dependencies without asking)

- TypeScript everywhere, `strict` (+ `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- Backend: Node 22, Fastify, Zod, `pg` (raw SQL, **no ORM**), node-pg-migrate (SQL migrations).
- Frontend: React + Vite, React Router, TanStack Query, plain CSS modules (no UI kit).
- DB: PostgreSQL 16.
- Tests: Vitest, fast-check, real Postgres via `DATABASE_URL` (docker-compose locally,
  service container in CI), Playwright + @axe-core/playwright. **No Testcontainers.**
- Infra: Docker, docker-compose, GitHub Actions. Deploy: Neon, Render, Render static/Vercel.
- TypeScript is pinned to `~6.0` because typescript-eslint does not yet support TS 7.

## Layout

```
apps/api   Fastify API, workers, migrations, integration tests
apps/web   React app
docs/      ARCHITECTURE.md, DECISIONS.md, BENCHMARKS.md, DEPLOY.md
```

## Database rules

- Invariants live **in the database**, not only in app code: ledger balance (deferred
  constraint trigger), immutable postings (triggers), legal state transitions (trigger).
- Ledger corrections are new reversing entries. Never UPDATE/DELETE postings.
- All SQL is parameterized. No string-concatenated SQL with user input.
- Multi-statement business operations run in one transaction.
- Workers claim with `FOR UPDATE SKIP LOCKED`; must be safe with N instances.
- Migrations are plain `.sql` files in `apps/api/migrations` (`-- Up Migration` /
  `-- Down Migration`), timestamp-prefixed, each with a working down migration.
- Create pools/clients only via `createPool` / `connectClient` in `src/db/pg.ts` (registers the
  safe int8 parser). Every transaction that changes a dispute calls `setActor` first.
- Schema errors use custom SQLSTATEs `DD001`–`DD006` (see ARCHITECTURE.md, "Errors").

## Testing rules

- Each integration test file gets its **own throwaway database** cloned from a migrated
  template database (not just a schema), so triggers, enums and search_path behave as in prod.
- Concurrency tests use **real, separate connections** (not one client).
- Unit tests for pure logic; fast-check property tests for ledger and state machine;
  integration tests for every DB-enforced invariant.
- Coverage threshold in CI is set only after measuring real coverage.

## Commands

```bash
npm ci                 # install
npm run lint           # eslint, zero warnings
npm run typecheck      # tsc in every workspace
npm test               # vitest in every workspace
npm run format         # prettier
npm run coverage -w @dispute-desk/api   # with thresholds (set after measuring)
npm run e2e -w @dispute-desk/web        # Playwright + axe on the real stack
npm run bench:intake -w @dispute-desk/api && npm run bench:replay -w @dispute-desk/api
npm run audit          # hard-rule audit (identity, secrets, floats, raw benchmark output)
npm run demo           # local demo: API + worker + sweeper + seed + web
docker compose up -d --wait postgres
```
