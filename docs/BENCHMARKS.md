# Benchmarks

Every number on this page comes from a script that was actually run. Each section gives the
command, the machine, the date, a summary table, and the **raw output** underneath. Nothing is
estimated. Runs vary, so every run is shown, not just the best one.

## Machine

All runs: 2026-12-14, inside the development container used to build this project.
It is a shared cloud VM, so treat these as indicative, not as a capacity rating.

|                |                                                                         |
| -------------- | ----------------------------------------------------------------------- |
| CPU            | 4 x Intel(R) Xeon(R) Processor @ 2.30GHz                                |
| Memory         | 16 GiB                                                                  |
| Kernel         | Linux 6.18.44-fc-v1607                                                  |
| Node           | v22.23.5                                                                |
| PostgreSQL     | 16.16 (docker compose, `postgres:16-alpine`, default settings, same VM) |
| Load generator | autocannon 9.0.0, on the same VM as the API and Postgres                |

The API, Postgres and the load generator share the same 4 vCPUs, so the numbers include their
contention. The app runs with logging off, and the outbox worker is **not** running during the
intake benchmark, so that benchmark measures intake alone.

## 1. Webhook intake: latency and throughput

```bash
docker compose up -d postgres
npm run bench:intake -w @dispute-desk/api     # BENCH_CONNECTIONS=10 BENCH_DURATION=15 by default
```

What each request does:

- Every request is a **distinct**, correctly signed `charge.dispute.created` event with a new
  event id. Each one goes through the full intake path:
  1. HMAC-SHA256 verification over the raw body;
  2. JSON parse and Zod validation;
  3. one transaction with `INSERT … ON CONFLICT DO NOTHING` into `webhook_events` plus the
     `outbox` row;
  4. `COMMIT`.
- 10 connections, a 3 s warm-up (not reported), then 15 s measured.
- Each run uses a fresh, freshly migrated database, created and dropped by the script.

| Run | Requests | Req/s (mean) | p50 ms | p90 ms | p99 ms | max ms | non-2xx | errors | in flight at stop | stored rows consistent |
| --- | -------: | -----------: | -----: | -----: | -----: | -----: | ------: | -----: | ----------------: | ---------------------- |
| 1   |   37,214 |       2481.4 |      3 |      5 |      8 |     93 |       0 |      0 |                10 | True                   |
| 2   |   40,225 |       2682.3 |      3 |      5 |      8 |     23 |       0 |      0 |                10 | True                   |
| 3   |   41,942 |       2796.6 |      3 |      4 |      7 |     20 |       0 |      0 |                10 | True                   |

**Summary:**

- Across three runs: p50 **3 ms**, p99
  **7–8 ms**, and **2,481–2,797 requests/second**.
- Zero errors and zero non-2xx responses.
- autocannon reports latency in whole milliseconds.

**Correctness check.** The script compares stored rows with successful responses. Every 2xx
left a stored event. The only extra rows, exactly 10 per run, one per connection, are requests
that were still in flight when autocannon stopped counting. The server completed and committed
them after the clock ran out.

## 2. Duplicate rejection under replay

```bash
npm run bench:replay -w @dispute-desk/api     # BENCH_REPLAYS=1000 by default
```

- **One** signed event is sent 1000 times over 50 concurrent connections, the way a
  misbehaving sender, or an attacker replaying a captured request, would.
- The script parses every response body, counts the stored rows, then runs the outbox worker
  and counts disputes and journal entries.

| Run | Sent |  2xx | Accepted as new | Rejected as duplicate | Stored events | Outbox rows | Disputes | Journal entries | Trial balance net | Latency p50 / p99 ms |
| --- | ---: | ---: | --------------: | --------------------: | ------------: | ----------: | -------: | --------------: | ----------------: | -------------------- |
| 1   | 1000 | 1000 |               1 |                   999 |             1 |           1 |        1 |               1 |                 0 | 17 / 148             |
| 2   | 1000 | 1000 |               1 |                   999 |             1 |           1 |        1 |               1 |                 0 | 17 / 140             |
| 3   | 1000 | 1000 |               1 |                   999 |             1 |           1 |        1 |               1 |                 0 | 17 / 143             |

**Duplicate rejection count: 999 of 1000** in every run. Each
run produced exactly one event, one outbox row, one dispute and one journal entry. Every
response was a 200, as Stripe requires for replays.

## 3. Concurrency tests

```bash
cd apps/api
npx vitest run --reporter=verbose \
  test/integration/webhook-concurrency.test.ts test/integration/outbox-worker.test.ts \
  test/integration/ledger-property.test.ts test/integration/sweeper.test.ts \
  test/integration/refund-rules.test.ts
```

| Test                                                                            | What it fires                                   | Result                                                                                             |
| ------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Same signed webhook × **100** in parallel (real HTTP, a pool of 20 connections) | 100 concurrent POSTs of one event               | **1** accepted, **99** duplicates, **1** dispute, **1** entry set, balances exact, trial balance 0 |
| Outbox, **4** concurrent workers on separate pools                              | 60 queued events                                | **60** rows, each handled **exactly once** (per-row call counter), work shared across workers      |
| Two concurrent sweepers                                                         | 30 overdue cases                                | each case expired **exactly once**, one write-off each                                             |
| Two concurrent refunds that together exceed the amount                          | 700 + 700 of 1000                               | exactly **one** commits; the other is rejected by the database (DD006)                             |
| Property test under real concurrency                                            | 25 runs of random transitions fired in parallel | every history legal, every ledger consistent, trial balance 0                                      |

All pass. Raw output:

<details><summary>Raw output (vitest, verbose)</summary>

```

 RUN  v5.1.2 /home/user/dispute-desk/apps/api

 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > expires overdue open cases (with the write-off) and leaves everything else alone 141ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > running it again is a no-op 3ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: exactly once under concurrency > 60 events, 4 concurrent workers: every row handled exactly once 557ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: exactly once under concurrency > a worker that dies mid-transaction releases its claim; another worker then processes the row 54ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > backs off exponentially, capped at 5 minutes 1ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > a transient failure is retried after its backoff and then succeeds; writes are never half-applied 47ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > dead-letters after maxAttempts 18ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > dead-letters a permanent error on the first attempt 8ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > a failure AFTER the handler (marking processed) is recorded with the real error and does not starve the queue (review finding 3.2) 47ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > two sweepers at once expire each overdue case exactly once 812ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > a job blocked on a lock times out into a normal failed attempt (review finding 3.4) 222ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > drain stops when its signal is aborted 67ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > restart safety: a sweeper that crashes mid-case leaves nothing half-done; the next run finishes it 64ms
 ✓ |integration| test/integration/outbox-worker.test.ts > outbox worker: retries, backoff and dead letters > a deferred ledger violation inside the handler is caught as a failed attempt, not a stuck row 9ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > ADR-003 at the event level: sweeper first, then Stripe lost: one write-off, case stays expired 38ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > ADR-003 the other way round: Stripe lost first, then the sweeper finds nothing to do 39ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > sweeper racing a Stripe under_review for the same overdue case: always one consistent outcome 333ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > a case Stripe moved the deadline for is judged by the new deadline 41ms
 ✓ |integration| test/integration/ledger-property.test.ts > ledger and state machine properties (real Postgres) > for any sequential ordering of requests: only legal transitions commit, the trial balance nets to zero, and each fee is expensed and returned at most once 1975ms
 ✓ |integration| test/integration/webhook-concurrency.test.ts > same signed webhook × 100 in parallel > records it once, creates exactly one dispute and one entry set, with correct balances 333ms
 ✓ |integration| test/integration/webhook-concurrency.test.ts > same signed webhook × 100 in parallel > PLAN 3.7: a locally simulated signed charge.dispute.created creates a case with balanced entries 24ms
 ✓ |integration| test/integration/sweeper.test.ts > deadline sweeper > runSweeper clears a backlog bigger than one batch in a single run, and purges expired sessions 505ms
 ✓ |integration| test/integration/refund-rules.test.ts > partial refund rules (database-enforced) > refunds may add up to exactly the disputed amount, and not a cent more 92ms
 ✓ |integration| test/integration/refund-rules.test.ts > partial refund rules (database-enforced) > refuses a refund on a lost dispute 44ms
 ✓ |integration| test/integration/refund-rules.test.ts > partial refund rules (database-enforced) > refuses a refund on a expired dispute 36ms
 ✓ |integration| test/integration/refund-rules.test.ts > partial refund rules (database-enforced) > a refund may only debit customer_refunds and credit merchant_balance 32ms
 ✓ |integration| test/integration/ledger-property.test.ts > ledger and state machine properties under real concurrency > concurrent random requests on the same disputes always leave a legal history and a consistent ledger 685ms
 ✓ |integration| test/integration/refund-rules.test.ts > partial refund rules (database-enforced) > concurrent refunds that each fit but together exceed the amount: exactly one commits 173ms

 Test Files  5 passed (5)
      Tests  28 passed (28)
   Start at  07:24:56
   Duration  3.21s (tests 86%, import 8%, transform 6%)
```

</details>

## Coverage

```bash
npm run coverage -w @dispute-desk/api
```

Unit and integration tests together. `src/main.ts`, `src/scripts/**` and `src/bench/**` are
excluded: those are process entry points and command-line wrappers, exercised by the e2e suite
and by manual runs.

```
 Test Files  33 passed (33)
      Tests  742 passed (742)
Statements   : 94.61% ( 844/892 )
Branches     : 85.34% ( 489/573 )
Functions    : 94.44% ( 187/198 )
Lines        : 96.65% ( 781/808 )
```

**CI threshold** (set after measuring, in `apps/api/vitest.config.ts`): statements 92,
branches 82, functions 92, lines 94. That is a little below the measured values, so CI fails on
a real drop and not on noise.

Coverage varies slightly between runs. For example, an independent review run on the same day
measured 94.73 / 85.51 / 94.94 / 96.78. The figures above are from the run whose full output
follows.

<details><summary>Raw output: per-file coverage</summary>

```
-------------------|---------|----------|---------|---------|-------------------
File               | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s
-------------------|---------|----------|---------|---------|-------------------
All files          |   94.61 |    85.34 |   94.44 |   96.65 |
 src               |   97.43 |       80 |     100 |   98.61 |
  app.ts           |    97.5 |    82.05 |     100 |   97.22 | 55
  money.ts         |   97.36 |    76.19 |     100 |     100 | 95-106
 src/auth          |   84.84 |    63.63 |   81.81 |     100 |
  passwords.ts     |      70 |       75 |      50 |     100 | 8
  sessions.ts      |    91.3 |    57.14 |     100 |     100 | 35-79
 src/config        |     100 |    94.11 |     100 |     100 |
  env.ts           |     100 |    94.11 |     100 |     100 | 54
 src/db            |    92.1 |    61.11 |   72.72 |    92.1 |
  migrate.ts       |     100 |       75 |     100 |     100 | 26-32
  pg.ts            |    90.9 |       50 |   66.66 |    90.9 | 26,86,111
 src/disputes      |   95.95 |    87.27 |   92.59 |    98.1 |
  actions.ts       |   94.11 |    78.57 |     100 |     100 | 34,85,127
  lifecycle.ts     |    92.3 |    84.61 |     100 |     100 | 49-86
  ...ripe-event.ts |   95.23 |    87.17 |      50 |   95.12 | 44-45
  state-machine.ts |   95.83 |    66.66 |   83.33 |   95.23 | 33
 src/http          |   94.73 |    85.58 |   98.24 |   96.38 |
  api-routes.ts    |     100 |    83.33 |     100 |     100 | 44
  auth.ts          |   96.47 |    89.13 |     100 |     100 | 63,92,99,142-154
  cookies.ts       |   85.71 |    83.33 |     100 |   91.66 | 14
  errors.ts        |   86.36 |    84.21 |     100 |      85 | 74-82
  ops-routes.ts    |   88.57 |       75 |    90.9 |   90.32 | 65,71-72
  webhook-route.ts |   96.87 |    86.36 |     100 |   96.77 | 52
 src/ledger        |    96.9 |    89.18 |     100 |    97.7 |
  entries.ts       |   97.22 |    95.83 |     100 |   97.05 | 136
  fees.ts          |     100 |    90.47 |     100 |     100 | 35,140,142-143
  repository.ts    |    87.5 |     62.5 |     100 |   93.33 | 37
 src/outbox        |   91.04 |    75.75 |   83.33 |   93.54 |
  worker.ts        |   91.04 |    75.75 |   83.33 |   93.54 | 156-160,185
 src/stripe        |     100 |       99 |     100 |     100 |
  events.ts        |     100 |       50 |     100 |     100 | 68
 src/sweeper       |    82.5 |    60.86 |      80 |   86.11 |
  sweeper.ts       |    82.5 |    60.86 |      80 |   86.11 | 56-59,90
 src/webhooks      |      90 |    73.33 |     100 |   94.11 |
  handler.ts       |      80 |    71.42 |     100 |   88.88 | 18
  intake.ts        |     100 |       75 |     100 |     100 | 35-39
-------------------|---------|----------|---------|---------|-------------------
```

</details>

### Web unit tests

```bash
npm run coverage -w @dispute-desk/web
```

Covers the logic the web unit tests target: `src/lib/**` (money, amount parsing, deadlines,
labels) and `src/api/client.ts`. React pages and components are covered by the Playwright
suite in a real browser instead, which reports no line coverage. **CI threshold**
(`apps/web/vite.config.ts`): statements 86, branches 90, functions 72, lines 88.

<details><summary>Raw output: web coverage</summary>

```

> @dispute-desk/web@0.0.0 coverage
> vitest run --coverage


 RUN  v5.1.2 /home/user/dispute-desk/apps/web
      Coverage enabled with v8


 Test Files  4 passed (4)
      Tests  52 passed (52)
   Start at  07:51:43
   Duration  366ms (tests 30%, worker 28%, import 27%, transform 14%)

 % Coverage report from v8

=============================== Coverage summary ===============================
Statements   : 88.8% ( 111/125 )
Branches     : 93.25% ( 83/89 )
Functions    : 75% ( 18/24 )
Lines        : 91.17% ( 93/102 )
================================================================================
--------------|---------|----------|---------|---------|------------------------
File          | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s
--------------|---------|----------|---------|---------|------------------------
All files     |    88.8 |    93.25 |      75 |   91.17 |
 api          |   81.08 |    88.63 |    64.7 |   85.48 |
  client.ts   |   81.08 |    88.63 |    64.7 |   85.48 | 43,51-53,66-68,131,144
 lib          |     100 |    97.77 |     100 |     100 |
  labels.ts   |     100 |    85.71 |     100 |     100 | 32
--------------|---------|----------|---------|---------|------------------------
```

</details>

## Recorded runs: quickstart and graceful stop

These back figures quoted in the README and the walkthroughs.

**Quickstart from a fresh clone** (the README's three commands). Timed with `date +%s%N`
around each command; "ready" is when `npm run demo` printed its "Open" line, which it does
only once the web app answers through its proxy. The npm cache was warm, so a first-time
install on a new machine takes longer.

```
date: 2026-12-14T07:48:26Z
machine: 4 vCPU, 15 GiB, Linux 6.18.44-fc-v1607, node v22.23.5, docker 29.9.3
state: fresh clone; docker volume removed (docker compose down -v); npm cache warm

$ git clone … && cd dispute-desk      # here: git clone --branch phase-7-polish /home/user/dispute-desk
  -> 39 ms
$ npm ci
found 0 vulnerabilities
  -> 3543 ms
$ npm run demo
  -> ready after 12610 ms
Created .env from .env.example (local-only placeholder values).
▶ Waiting for Postgres to accept connections
▶ Building the API
▶ Starting the API on http://localhost:3000 (migrations, worker, sweeper)
▶ Creating the admin user (from .env)
{"adminUserId":1,"username":"admin"}
▶ Seeding demo disputes through signed webhooks
sent 18 signed webhooks for 12 cases
added a note and a partial refund through the API
{"cases":12,"eventsSent":18}
▶ Starting the web app
  VITE v8.4.2  ready in 137 ms
✔ Open http://localhost:5173 and sign in with ADMIN_USERNAME / ADMIN_PASSWORD from .env (Ctrl+C to stop).
$ curl -s localhost:5173/readyz
{"status":"ready","migrations":5}
$ curl -s -o /dev/null -w "%{http_code}" localhost:5173/
200
```

**Graceful stop of the API container.** The API drains in-flight work and closes the pool on
SIGTERM.

```
date: 2026-12-14T07:49:14Z
machine: 4 vCPU, Linux 6.18.44-fc-v1607, docker 29.9.3; image dispute-desk-api:local built from 0b8cbcc
$ docker compose --profile app up -d --no-build --wait api
 Container dispute-desk-postgres-1 Running
 Container dispute-desk-api-1 Creating
 Container dispute-desk-api-1 Created
 Container dispute-desk-postgres-1 Waiting
 Container dispute-desk-postgres-1 Healthy
 Container dispute-desk-api-1 Starting
 Container dispute-desk-api-1 Started
 Container dispute-desk-api-1 Waiting
 Container dispute-desk-postgres-1 Waiting
 Container dispute-desk-postgres-1 Healthy
 Container dispute-desk-api-1 Healthy
$ docker exec dispute-desk-api-1 id
uid=1000(node) gid=1000(node) groups=1000(node)
$ curl -s localhost:3000/readyz
{"status":"ready","migrations":5}
$ time docker stop <api>
  -> 178 ms
$ docker inspect -f "{{.State.ExitCode}}" <api>
0
$ docker logs <api> | grep -i shut
{"level":30,"time":1797234561042,"pid":1,"hostname":"2e7314a1975b","signal":"SIGTERM","drainMs":0,"msg":"shutting down"}
{"level":30,"time":1797234561043,"pid":1,"hostname":"2e7314a1975b","msg":"shutdown complete"}
```

## Raw output: benchmark runs

<details><summary>Intake run 1</summary>

```
{"machine":{"date":"2026-12-14T07:23:41.610Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬──────┬───────┬──────┬─────────┬─────────┬───────┐
│ Stat    │ 2.5% │ 50%  │ 97.5% │ 99%  │ Avg     │ Stdev   │ Max   │
├─────────┼──────┼──────┼───────┼──────┼─────────┼─────────┼───────┤
│ Latency │ 2 ms │ 3 ms │ 7 ms  │ 8 ms │ 3.49 ms │ 2.32 ms │ 93 ms │
└─────────┴──────┴──────┴───────┴──────┴─────────┴─────────┴───────┘
┌───────────┬────────┬────────┬────────┬────────┬─────────┬─────────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg     │ Stdev   │ Min    │
├───────────┼────────┼────────┼────────┼────────┼─────────┼─────────┼────────┤
│ Req/Sec   │ 2,001  │ 2,001  │ 2,461  │ 3,003  │ 2,481.4 │ 269.17  │ 2,001  │
├───────────┼────────┼────────┼────────┼────────┼─────────┼─────────┼────────┤
│ Bytes/Sec │ 516 kB │ 516 kB │ 635 kB │ 775 kB │ 640 kB  │ 69.5 kB │ 516 kB │
└───────────┴────────┴────────┴────────┴────────┴─────────┴─────────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 15

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 1            │
├────────────┼──────────────┤
│ 0.01       │ 1            │
├────────────┼──────────────┤
│ 0.1        │ 1            │
├────────────┼──────────────┤
│ 1          │ 1            │
├────────────┼──────────────┤
│ 2.5        │ 2            │
├────────────┼──────────────┤
│ 10         │ 2            │
├────────────┼──────────────┤
│ 25         │ 2            │
├────────────┼──────────────┤
│ 50         │ 3            │
├────────────┼──────────────┤
│ 75         │ 4            │
├────────────┼──────────────┤
│ 90         │ 5            │
├────────────┼──────────────┤
│ 97.5       │ 7            │
├────────────┼──────────────┤
│ 99         │ 8            │
├────────────┼──────────────┤
│ 99.9       │ 17           │
├────────────┼──────────────┤
│ 99.99      │ 93           │
├────────────┼──────────────┤
│ 99.999     │ 93           │
└────────────┴──────────────┘

37k requests in 15s, 9.6 MB read

{"benchmark":"webhook intake (distinct signed events)","connections":10,"durationSec":15,"requests":37214,"2xx":37214,"non2xx":0,"errors":0,"timeouts":0,"throughputReqPerSec":{"mean":2481.4,"p50":2461},"latencyMs":{"p50":3,"p90":5,"p99":8,"max":93,"mean":3.49},"storedEvents":37224,"inFlightAtStop":10,"storedConsistent":true}
```

</details>

<details><summary>Intake run 2</summary>

```
{"machine":{"date":"2026-12-14T07:24:06.321Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬──────┬───────┬──────┬─────────┬─────────┬───────┐
│ Stat    │ 2.5% │ 50%  │ 97.5% │ 99%  │ Avg     │ Stdev   │ Max   │
├─────────┼──────┼──────┼───────┼──────┼─────────┼─────────┼───────┤
│ Latency │ 2 ms │ 3 ms │ 6 ms  │ 8 ms │ 3.19 ms │ 1.34 ms │ 23 ms │
└─────────┴──────┴──────┴───────┴──────┴─────────┴─────────┴───────┘
┌───────────┬────────┬────────┬────────┬────────┬──────────┬─────────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg      │ Stdev   │ Min    │
├───────────┼────────┼────────┼────────┼────────┼──────────┼─────────┼────────┤
│ Req/Sec   │ 2,357  │ 2,357  │ 2,621  │ 3,121  │ 2,682.34 │ 203.41  │ 2,356  │
├───────────┼────────┼────────┼────────┼────────┼──────────┼─────────┼────────┤
│ Bytes/Sec │ 608 kB │ 608 kB │ 676 kB │ 805 kB │ 692 kB   │ 52.5 kB │ 608 kB │
└───────────┴────────┴────────┴────────┴────────┴──────────┴─────────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 15

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 0            │
├────────────┼──────────────┤
│ 0.01       │ 1            │
├────────────┼──────────────┤
│ 0.1        │ 1            │
├────────────┼──────────────┤
│ 1          │ 1            │
├────────────┼──────────────┤
│ 2.5        │ 2            │
├────────────┼──────────────┤
│ 10         │ 2            │
├────────────┼──────────────┤
│ 25         │ 2            │
├────────────┼──────────────┤
│ 50         │ 3            │
├────────────┼──────────────┤
│ 75         │ 4            │
├────────────┼──────────────┤
│ 90         │ 5            │
├────────────┼──────────────┤
│ 97.5       │ 6            │
├────────────┼──────────────┤
│ 99         │ 8            │
├────────────┼──────────────┤
│ 99.9       │ 12           │
├────────────┼──────────────┤
│ 99.99      │ 21           │
├────────────┼──────────────┤
│ 99.999     │ 23           │
└────────────┴──────────────┘

40k requests in 15s, 10.4 MB read

{"benchmark":"webhook intake (distinct signed events)","connections":10,"durationSec":15,"requests":40225,"2xx":40225,"non2xx":0,"errors":0,"timeouts":0,"throughputReqPerSec":{"mean":2682.34,"p50":2621},"latencyMs":{"p50":3,"p90":5,"p99":8,"max":23,"mean":3.19},"storedEvents":40235,"inFlightAtStop":10,"storedConsistent":true}
```

</details>

<details><summary>Intake run 3</summary>

```
{"machine":{"date":"2026-12-14T07:24:25.640Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬──────┬───────┬──────┬─────────┬─────────┬───────┐
│ Stat    │ 2.5% │ 50%  │ 97.5% │ 99%  │ Avg     │ Stdev   │ Max   │
├─────────┼──────┼──────┼───────┼──────┼─────────┼─────────┼───────┤
│ Latency │ 1 ms │ 3 ms │ 6 ms  │ 7 ms │ 3.04 ms │ 1.24 ms │ 20 ms │
└─────────┴──────┴──────┴───────┴──────┴─────────┴─────────┴───────┘
┌───────────┬────────┬────────┬────────┬────────┬─────────┬─────────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg     │ Stdev   │ Min    │
├───────────┼────────┼────────┼────────┼────────┼─────────┼─────────┼────────┤
│ Req/Sec   │ 2,573  │ 2,573  │ 2,785  │ 3,023  │ 2,796.6 │ 118.2   │ 2,573  │
├───────────┼────────┼────────┼────────┼────────┼─────────┼─────────┼────────┤
│ Bytes/Sec │ 664 kB │ 664 kB │ 718 kB │ 780 kB │ 721 kB  │ 30.5 kB │ 664 kB │
└───────────┴────────┴────────┴────────┴────────┴─────────┴─────────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 15

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 1            │
├────────────┼──────────────┤
│ 0.01       │ 1            │
├────────────┼──────────────┤
│ 0.1        │ 1            │
├────────────┼──────────────┤
│ 1          │ 1            │
├────────────┼──────────────┤
│ 2.5        │ 1            │
├────────────┼──────────────┤
│ 10         │ 2            │
├────────────┼──────────────┤
│ 25         │ 2            │
├────────────┼──────────────┤
│ 50         │ 3            │
├────────────┼──────────────┤
│ 75         │ 3            │
├────────────┼──────────────┤
│ 90         │ 4            │
├────────────┼──────────────┤
│ 97.5       │ 6            │
├────────────┼──────────────┤
│ 99         │ 7            │
├────────────┼──────────────┤
│ 99.9       │ 11           │
├────────────┼──────────────┤
│ 99.99      │ 18           │
├────────────┼──────────────┤
│ 99.999     │ 20           │
└────────────┴──────────────┘

42k requests in 15s, 10.8 MB read

{"benchmark":"webhook intake (distinct signed events)","connections":10,"durationSec":15,"requests":41942,"2xx":41942,"non2xx":0,"errors":0,"timeouts":0,"throughputReqPerSec":{"mean":2796.6,"p50":2785},"latencyMs":{"p50":3,"p90":4,"p99":7,"max":20,"mean":3.04},"storedEvents":41952,"inFlightAtStop":10,"storedConsistent":true}
```

</details>

<details><summary>Replay run 1</summary>

```
{"machine":{"date":"2026-12-14T07:24:45.043Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬───────┬───────┬────────┬─────────┬──────────┬────────┐
│ Stat    │ 2.5% │ 50%   │ 97.5% │ 99%    │ Avg     │ Stdev    │ Max    │
├─────────┼──────┼───────┼───────┼────────┼─────────┼──────────┼────────┤
│ Latency │ 6 ms │ 17 ms │ 92 ms │ 148 ms │ 22.7 ms │ 22.67 ms │ 178 ms │
└─────────┴──────┴───────┴───────┴────────┴─────────┴──────────┴────────┘
┌───────────┬────────┬────────┬────────┬────────┬────────┬───────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg    │ Stdev │ Min    │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Req/Sec   │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 0     │ 1,000  │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Bytes/Sec │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 0 B   │ 257 kB │
└───────────┴────────┴────────┴────────┴────────┴────────┴───────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 1

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 2            │
├────────────┼──────────────┤
│ 0.01       │ 2            │
├────────────┼──────────────┤
│ 0.1        │ 2            │
├────────────┼──────────────┤
│ 1          │ 4            │
├────────────┼──────────────┤
│ 2.5        │ 6            │
├────────────┼──────────────┤
│ 10         │ 12           │
├────────────┼──────────────┤
│ 25         │ 14           │
├────────────┼──────────────┤
│ 50         │ 17           │
├────────────┼──────────────┤
│ 75         │ 22           │
├────────────┼──────────────┤
│ 90         │ 31           │
├────────────┼──────────────┤
│ 97.5       │ 92           │
├────────────┼──────────────┤
│ 99         │ 148          │
├────────────┼──────────────┤
│ 99.9       │ 176          │
├────────────┼──────────────┤
│ 99.99      │ 178          │
├────────────┼──────────────┤
│ 99.999     │ 178          │
└────────────┴──────────────┘

1k requests in 1.01s, 257 kB read

{"benchmark":"duplicate rejection under replay (one event, sent repeatedly)","sent":1000,"connections":50,"2xx":1000,"non2xx":0,"errors":0,"acceptedAsNew":1,"rejectedAsDuplicate":999,"unparsedBodies":0,"storedEvents":1,"outboxRows":1,"workerProcessed":1,"disputes":1,"journalEntries":1,"trialBalanceNet":0,"latencyMs":{"p50":17,"p99":148,"max":178}}
```

</details>

<details><summary>Replay run 2</summary>

```
{"machine":{"date":"2026-12-14T07:24:46.870Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬───────┬────────┬────────┬──────────┬──────────┬────────┐
│ Stat    │ 2.5% │ 50%   │ 97.5%  │ 99%    │ Avg      │ Stdev    │ Max    │
├─────────┼──────┼───────┼────────┼────────┼──────────┼──────────┼────────┤
│ Latency │ 6 ms │ 17 ms │ 104 ms │ 140 ms │ 22.31 ms │ 21.94 ms │ 185 ms │
└─────────┴──────┴───────┴────────┴────────┴──────────┴──────────┴────────┘
┌───────────┬────────┬────────┬────────┬────────┬────────┬───────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg    │ Stdev │ Min    │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Req/Sec   │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 0     │ 1,000  │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Bytes/Sec │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 0 B   │ 257 kB │
└───────────┴────────┴────────┴────────┴────────┴────────┴───────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 1

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 2            │
├────────────┼──────────────┤
│ 0.01       │ 2            │
├────────────┼──────────────┤
│ 0.1        │ 2            │
├────────────┼──────────────┤
│ 1          │ 4            │
├────────────┼──────────────┤
│ 2.5        │ 6            │
├────────────┼──────────────┤
│ 10         │ 13           │
├────────────┼──────────────┤
│ 25         │ 15           │
├────────────┼──────────────┤
│ 50         │ 17           │
├────────────┼──────────────┤
│ 75         │ 22           │
├────────────┼──────────────┤
│ 90         │ 26           │
├────────────┼──────────────┤
│ 97.5       │ 104          │
├────────────┼──────────────┤
│ 99         │ 140          │
├────────────┼──────────────┤
│ 99.9       │ 182          │
├────────────┼──────────────┤
│ 99.99      │ 185          │
├────────────┼──────────────┤
│ 99.999     │ 185          │
└────────────┴──────────────┘

1k requests in 1.01s, 257 kB read

{"benchmark":"duplicate rejection under replay (one event, sent repeatedly)","sent":1000,"connections":50,"2xx":1000,"non2xx":0,"errors":0,"acceptedAsNew":1,"rejectedAsDuplicate":999,"unparsedBodies":0,"storedEvents":1,"outboxRows":1,"workerProcessed":1,"disputes":1,"journalEntries":1,"trialBalanceNet":0,"latencyMs":{"p50":17,"p99":140,"max":185}}
```

</details>

<details><summary>Replay run 3</summary>

```
{"machine":{"date":"2026-12-14T07:24:48.669Z","cpu":"4 x Intel(R) Xeon(R) Processor @ 2.30GHz","memory":"16 GiB","kernel":"Linux 6.18.44-fc-v1607","node":"v22.23.5","postgres":"16.16"}}

┌─────────┬──────┬───────┬────────┬────────┬──────────┬──────────┬────────┐
│ Stat    │ 2.5% │ 50%   │ 97.5%  │ 99%    │ Avg      │ Stdev    │ Max    │
├─────────┼──────┼───────┼────────┼────────┼──────────┼──────────┼────────┤
│ Latency │ 8 ms │ 17 ms │ 112 ms │ 143 ms │ 22.05 ms │ 21.78 ms │ 172 ms │
└─────────┴──────┴───────┴────────┴────────┴──────────┴──────────┴────────┘
┌───────────┬────────┬────────┬────────┬────────┬────────┬───────┬────────┐
│ Stat      │ 1%     │ 2.5%   │ 50%    │ 97.5%  │ Avg    │ Stdev │ Min    │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Req/Sec   │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 1,000  │ 0     │ 1,000  │
├───────────┼────────┼────────┼────────┼────────┼────────┼───────┼────────┤
│ Bytes/Sec │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 257 kB │ 0 B   │ 257 kB │
└───────────┴────────┴────────┴────────┴────────┴────────┴───────┴────────┘

Req/Bytes counts sampled once per second.
# of samples: 1

┌────────────┬──────────────┐
│ Percentile │ Latency (ms) │
├────────────┼──────────────┤
│ 0.001      │ 1            │
├────────────┼──────────────┤
│ 0.01       │ 1            │
├────────────┼──────────────┤
│ 0.1        │ 1            │
├────────────┼──────────────┤
│ 1          │ 5            │
├────────────┼──────────────┤
│ 2.5        │ 8            │
├────────────┼──────────────┤
│ 10         │ 12           │
├────────────┼──────────────┤
│ 25         │ 14           │
├────────────┼──────────────┤
│ 50         │ 17           │
├────────────┼──────────────┤
│ 75         │ 21           │
├────────────┼──────────────┤
│ 90         │ 25           │
├────────────┼──────────────┤
│ 97.5       │ 112          │
├────────────┼──────────────┤
│ 99         │ 143          │
├────────────┼──────────────┤
│ 99.9       │ 169          │
├────────────┼──────────────┤
│ 99.99      │ 172          │
├────────────┼──────────────┤
│ 99.999     │ 172          │
└────────────┴──────────────┘

1k requests in 1.01s, 257 kB read

{"benchmark":"duplicate rejection under replay (one event, sent repeatedly)","sent":1000,"connections":50,"2xx":1000,"non2xx":0,"errors":0,"acceptedAsNew":1,"rejectedAsDuplicate":999,"unparsedBodies":0,"storedEvents":1,"outboxRows":1,"workerProcessed":1,"disputes":1,"journalEntries":1,"trialBalanceNet":0,"latencyMs":{"p50":17,"p99":143,"max":172}}
```

</details>

## Not measured

- **Performance on the deployed free tier** (Render and Neon). Not deployed yet, and
  cold-start dominated anyway.
- **Outbox worker throughput** (events applied per second) and **trigger overhead** in
  isolation. Neither has a script yet, so no number is claimed for either.
