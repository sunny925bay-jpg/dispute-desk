# Phase 3 walkthrough: webhooks in, ledger out, exactly once

## What was built

- **`POST /webhooks/stripe`** (`src/http/webhook-route.ts`). It verifies the `Stripe-Signature`
  header against the raw request bytes, validates the event, and rejects live-mode events. In
  one transaction it stores the event (deduplicated by Stripe's event id) and an **outbox**
  row. New and duplicate deliveries both get `200`.
- **Outbox worker** (`src/outbox/worker.ts`). It claims one row at a time with
  `FOR UPDATE SKIP LOCKED` and applies it in the same transaction that marks it processed.
  Failures are retried with exponential backoff and dead-lettered after a limit, or at once if
  retrying cannot help.
- **Event processing** (`src/disputes/process-stripe-event.ts`). It turns a Stripe dispute
  event into legal forward steps (phase 2's mapping) and posts each step's ledger entry
  (phase 1). Each fee entry's description records where the amount came from.
- **A real server** (`src/main.ts`): HTTP API plus the worker in one process, with
  `SIGTERM`/`SIGINT` handling.
- **A local stand-in for `stripe trigger`** (`npm run simulate:webhook`). It sends a realistic,
  correctly signed test-mode `charge.dispute.created` to the running server.

## Why it was built this way

Stripe delivers webhooks _at least once_, sometimes in parallel, sometimes out of order, and
retries anything that isn't a 2xx. So:

- **Deduplicate at the door.** `INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING`. Under
  any concurrency, exactly one request inserts; the rest see "nothing inserted" and answer
  `200 {duplicate: true}`.
- **Don't do the real work in the request.** The request only records the event. The work
  (state changes plus ledger entries) happens in the worker, so a bug or a missing fee default
  becomes a visible retry or dead letter instead of an error Stripe keeps retrying into.
- **Outbox, not a message broker.** The event and the "work to do" row are written in the
  same transaction, so we can never record an event without its work or the reverse. No extra
  infrastructure is needed.
- **Process each row in the transaction that marks it done.** Either every effect commits
  along with `processed_at`, or nothing does. That is "exactly once" with respect to the
  database.

One detail worth knowing: the ledger checks are _deferred_ to `COMMIT`. A violation would
otherwise surface only after the handler returned, where it can't be caught cleanly. The worker
runs `SET CONSTRAINTS ALL IMMEDIATE` inside a savepoint at the end of the handler, so a ledger
violation becomes a normal, recorded failed attempt. There is a test for exactly this.

## How to run it

```bash
docker compose up -d postgres
cp .env.example .env                      # STRIPE_WEBHOOK_SECRET=whsec_replace_me works locally
npm run dev -w @dispute-desk/api          # builds, runs migrations, starts API + worker on :3000
npm run simulate:webhook -w @dispute-desk/api -- --replay 2   # in another terminal
```

Output of that simulator run on 2026-12-14 (this container, local Postgres 16):

```
{"eventId":"evt_test26ff…","attempt":1,"status":200,"body":{"received":true,"duplicate":false}}
{"eventId":"evt_test26ff…","attempt":2,"status":200,"body":{"received":true,"duplicate":true}}
{"eventId":"evt_test26ff…","attempt":3,"status":200,"body":{"received":true,"duplicate":true}}
```

Afterwards the database held one dispute (`evidence_due`, 4200 USD), one `dispute_opened` entry
(held +4200, fees +1500, merchant −5700), and a trial balance that nets to 0.

**Not yet verified:** the real `stripe listen` / `stripe trigger charge.dispute.created` path.
That needs Stripe test keys (PLAN 3.8).

## What the tests prove

| Test                                      | Proves                                                                                                                                                                                                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit/stripe-signature.test.ts`           | The signature matches an HMAC computed independently with `openssl`. Rejects tampering, the wrong secret, changed or stale timestamps and malformed headers; accepts several `v1` values                                                                                              |
| `integration/webhook-intake.test.ts`      | Event + outbox row stored; replays return 200 and add nothing; bad signatures, altered bodies, non-JSON, non-events and live mode are rejected with nothing stored; **if the outbox insert fails, the event is not kept either** (same transaction), and Stripe's retry then succeeds |
| `integration/webhook-concurrency.test.ts` | **100 identical signed requests in parallel over real HTTP**: exactly 1 accepted and 99 duplicates, 1 event, 1 outbox row, 1 dispute, 1 entry set, correct balances. Also the PLAN 3.7 simulator path                                                                                 |
| `integration/outbox-worker.test.ts`       | 60 rows across 4 workers on separate connections: every row handled exactly once and the work really was shared. A worker killed mid-transaction releases its claim. Backoff timing, dead-lettering, permanent errors, and a deferred ledger violation caught as a failed attempt     |
| `integration/event-processing.test.ts`    | Full lifecycles; out-of-order delivery reaches the same state and money; replays change nothing; ADR-003 race; won without evidence; conflicts and unsupported statuses dead-lettered; inquiries ignored; deadline extensions audited; JPY; unsupported and unconfigured currencies   |

## Three likely interview questions

**1. How do you make a webhook handler idempotent?**
Use the provider's unique event id as a database key and let the database pick the winner:
`INSERT ... ON CONFLICT DO NOTHING`. Under concurrency, exactly one request inserts. Everyone
else gets "nothing inserted", answers 200, and stops. My test fires 100 identical signed
requests at once over real HTTP and checks for exactly one accepted, one dispute and one set
of ledger entries.

**2. Why an outbox instead of processing in the request or publishing to a queue?**
Processing in the request ties Stripe's retries to my bugs and slows the response. Publishing
to a queue after committing can lose the message if the process dies between the two steps.
The outbox row is written in the same transaction as the event, so it is impossible to have
one without the other. The worker then applies it in a transaction that also marks it done.

**3. What does SKIP LOCKED do, and what happens if a worker dies mid-job?**
`FOR UPDATE SKIP LOCKED` lets each worker grab a row no one else holds, without waiting. The
"claim" is just a row lock inside the worker's transaction, so if the worker dies the
connection drops, Postgres releases the lock, and the next worker picks the row up. There is no
stuck "in progress" status to clean up. A test kills a worker's backend with
`pg_terminate_backend` and checks that another worker then processes the row.

## Independent review

The reviewer found no signature bypass and no double processing, but two real bugs:

- **A late, older event could move the evidence deadline back.** Order matters for the one
  field that isn't a forward-only status. Now only an event at least as new as everything
  already applied can change the deadline.
- **A failure _after_ the handler blocked the queue.** For example, a failure while marking
  the row processed left the row first in line forever, with the real error hidden. Now the
  attempt is recorded in a fresh transaction, with backoff.

It also found: a test that passed even without the lock it claimed to prove; no lock or
statement timeouts; no runbook for dead letters; and a NUL character that jsonb cannot store.
All are fixed and tested (ADR-014). The bug tests were confirmed to fail against the old code.
