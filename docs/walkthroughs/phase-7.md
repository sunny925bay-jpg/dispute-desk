# Phase 7 walkthrough: measuring it, explaining it, auditing it

## What was built

- **Benchmarks with raw output** ([BENCHMARKS.md](../BENCHMARKS.md)).
  - `npm run bench:intake` fires distinct, correctly signed webhooks at the real server with
    autocannon.
  - `npm run bench:replay` fires one signed webhook 1000 times over 50 connections.
  - Both create their own throwaway database and check correctness afterwards, not just
    speed. Every run is recorded, not just the best one.
- **Coverage threshold set after measuring.** Statements 92, branches 82, functions 92 and
  lines 94, just below the measured 94.61 / 85.34 / 94.44 / 96.65.
- **README.** Pitch, CI badge, real screenshots, a Mermaid architecture diagram, a
  five-command quickstart, features, test instructions, tradeoffs, and known limitations.
- **`npm run demo`.** One command that waits for Postgres, starts the API, worker and sweeper,
  creates the admin, seeds 12 cases through signed webhooks, and starts the web app.
- **`npm run audit`.** It checks the hard rules: no other email anywhere, commit identity and
  trailer, conventional subjects, no secrets or live keys, no float handling of money, and raw
  output in BENCHMARKS.md.
- **Polish.**
  - ESLint 10; its new `preserve-caught-error` rule found a rethrown error without its cause.
  - Two UI bugs found by looking at the screenshots (below).

## Results (2026-12-14, 4 vCPU shared VM; full details in BENCHMARKS.md)

| Measure                                                       | Result                                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Webhook intake, 10 connections, 3 × 15 s                      | p50 3 ms, p99 7–8 ms, 2,481–2,797 req/s, 0 errors, 0 non-2xx                                                             |
| Replay of one signed event × 1000 over 50 connections, 3 runs | 1 accepted, **999 rejected as duplicates** every run; 1 event, 1 outbox row, 1 dispute, 1 journal entry; trial balance 0 |
| Same webhook × 100 in parallel (test)                         | 1 accepted, 99 duplicates, 1 dispute, 1 entry set                                                                        |
| 4 workers × 60 outbox rows (test)                             | each row handled exactly once                                                                                            |
| Coverage                                                      | 94.61% statements, 85.34% branches, 94.44% functions, 96.65% lines (742 tests, 33 files)                                 |

## Verifying the quickstart for real

The five README commands were run from a **fresh clone on a freshly initialised database**.
That surfaced two problems that unit tests could not have found.

1. **A stale local database.** The first attempt failed with a 500. This container's dev
   database had been migrated before I edited the migrations in place (allowed before release,
   ADR-008), so `pgmigrations` said "applied" for a schema that was out of date. A new user can
   never hit this. Recreating the volume fixed it, and the lesson is recorded: from the first
   deploy on, migrations are append-only.
2. **A real quickstart race.** `docker compose up -d postgres` returns before Postgres is
   ready, and a brand-new Postgres restarts once during initialisation, so the API's first
   connection was cut off. Fixed twice over: the README uses `--wait`, and `npm run demo`
   itself waits until two queries in a row succeed.

After the fixes, the quickstart was cut to three commands (`git clone`, `npm ci`, `npm run demo`;
`demo` now creates `.env` and starts Postgres itself). From a fresh clone with the Docker volume
removed, they gave a working app in about 16 s: clone 39 ms, `npm ci` 3.5 s, `npm run demo`
12.6 s until the web app answered. That was with a warm npm cache in this container; a
first-time clone downloads dependencies and takes longer. Raw output: `docs/BENCHMARKS.md`,
"Recorded runs".

Looking at the screenshots found two more UI bugs, both fixed:

- **A focus ring on the page heading after a full load in development.** React StrictMode runs
  effects twice, which defeated the "skip the first load" rule. The rule now compares paths.
- **The Actions card sat 1rem lower than Summary.** A bare `section + section` rule in one CSS
  module leaked into every page, because element selectors are not scoped by CSS modules.

One self-inflicted scare is also worth recording. A heredoc with an unquoted delimiter made the
shell try to execute the Markdown backticks in a document template. Nothing destructive ran,
and I checked for stray processes, files and databases before continuing. The generator now
lives in a file.

## The final audit

An independent auditor then checked the whole repository against SPEC.md, CLAUDE.md and
PLAN.md. Its findings and the fixes are in ADR-022. The most instructive one: a fix that ADR-021
claimed (the seed script failing loudly) had never been applied, because a scripted edit
silently failed to match after Prettier rewrapped the file. A new test,
`seed-failures.test.ts`, now proves the behaviour, and every scripted edit since asserts that it
matched. Other fixes: the quickstart went from five commands to three, web coverage is measured
and enforced, manual observations are labelled as such, and the quickstart and `docker stop`
timings are recorded with raw output.

## How to run it

```bash
docker compose up -d --wait postgres
npm run bench:intake -w @dispute-desk/api
npm run bench:replay -w @dispute-desk/api
npm run coverage -w @dispute-desk/api
npm run coverage -w @dispute-desk/web
npm run audit
```

## Three likely interview questions

**1. Your p99 is 8 ms. What would you need to know before trusting that number?**
Where and how it was measured. It's a 4 vCPU shared VM with Postgres and the load generator on
the same machine, 10 connections, distinct events, logging off, and the worker not running.
That's useful for comparing changes, not as a capacity claim. Every run is recorded with its
raw output. I also note what _isn't_ measured: worker throughput, trigger overhead in
isolation, and the free tier.

**2. How do you know your benchmark measured the right thing?**
Each run checks its own result. For intake, every 2xx left a stored event, and the only extra
rows are the requests still in flight when the load generator stopped: exactly one per
connection. That gap first showed up as a mismatch; I traced it rather than hiding it. For
replay, I count the response bodies and then the rows: exactly 1 accepted, 999 duplicates, one
dispute, one journal entry.

**3. What did you learn from actually running your own quickstart?**
That a quickstart is code and needs testing like code. A fresh clone exposed a race
(`docker compose up -d` returns before Postgres is ready, and a new Postgres restarts once
while initialising) that no unit test could see. The fix lives both in the docs (`--wait`) and
in the tool, so the README works for someone who skims it.
