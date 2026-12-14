# Architecture

> Living document. Sections are filled in by the phase that builds them. Nothing here
> describes behavior that has not been implemented and tested.

## Overview

_Phase 1+._ Monorepo: `apps/api` (Fastify, Postgres via `pg`), `apps/web` (React + Vite).

## Data model

_Phase 1._

## State machine

_Phase 1–2._ `opened -> evidence_due -> submitted -> won | lost`; `opened | evidence_due -> expired`.
Illegal transitions are rejected by the database.

## Ledger design

_Phase 1–2._

## Idempotency and outbox

_Phase 3._

## Concurrency model

_Phase 3–4._

## Failure modes

_Phase 3–4._

## Recorded product decisions

Full reasoning is in [DECISIONS.md](./DECISIONS.md).

| Decision                       | Summary                                                                                                     | ADR     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------- |
| Test database                  | Real Postgres via `DATABASE_URL`, one cloned database per test file                                         | ADR-001 |
| Fee on win                     | Assumed refunded. **Pending verification against current Stripe docs**                                      | ADR-002 |
| Stripe `lost` without evidence | Maps to `expired`; same write-off as `lost`; posted at most once even if the sweeper expired the case first | ADR-003 |
| Inquiries (`warning_*`)        | Out of scope; acknowledged, no case created                                                                 | ADR-004 |
