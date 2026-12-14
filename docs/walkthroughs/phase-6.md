# Phase 6 walkthrough: shipping it

## What was built

- **Container images.**
  - `apps/api/Dockerfile` has three stages: compile, production dependencies, and a slim
    runtime that runs as the non-root `node` user with a health check and graceful `SIGTERM`.
  - `apps/web/Dockerfile` builds the static app, then serves it from non-root nginx, which also
    proxies `/api` to the API.
- **`docker-compose.yml`.** Postgres by default. `--profile app` adds the api and web
  containers; `--profile stripe` adds the Stripe CLI forwarding test-mode webhooks.
- **Full CI** (`.github/workflows/ci.yml`), three jobs:
  - **verify**: format, lint, typecheck, unit and integration tests with coverage against a
    Postgres service container, and build;
  - **e2e**: Playwright and axe against the real stack;
  - **docker**: builds both images.

  npm, Playwright browsers and Docker layers are cached.

- **`docs/DEPLOY.md`.** Exact steps for Neon, Render, Vercel and Stripe test mode, with a
  troubleshooting table.
- **A least-privilege database role** (`docs/sql/app-role.sql`). Production runs the API as a
  role that can use the data but cannot switch off the ledger's triggers.
- **Seed script** (`npm run seed`), built in phase 5 and tested here. It creates 12 cases across
  every state through signed webhooks, then a note and a refund through the API, and it is
  idempotent.

## Why it was built this way

- **Non-root containers, exec-form `CMD`.** The process doesn't run as root, and Node is PID 1,
  so `SIGTERM` reaches it and graceful shutdown (phase 4) actually happens on a deploy.
- **Same origin in every environment.** Vite proxies locally, nginx proxies in compose, and
  Vercel rewrites in production. The browser only ever talks to one origin, so the session
  cookie stays first-party.
- **The database's guarantees need a role that can't turn them off.** Triggers protect the
  ledger, but the table owner can disable triggers. So migrations run as the owner and the app
  runs as a role with DML only. A test proves the role can work normally but is refused
  (`42501`) when it tries `DISABLE TRIGGER`, `DROP TRIGGER` or `session_replication_role`.

## How to run it

```bash
docker compose up -d postgres                       # dev: run api/web with npm
docker build -f apps/api/Dockerfile -t dispute-desk-api:local .
docker compose --profile app up -d --no-build api   # API in a container on :3000
curl localhost:3000/readyz                          # {"status":"ready","migrations":5}
```

Verified in this container on 2026-12-14:

- The API image built.
- It runs as `node` (uid 1000) and reported ready after applying 5 migrations.
- `docker stop` triggered "shutting down … shutdown complete" and exit code 0, in 171 ms. A later
  recorded run, with raw output, is in `docs/BENCHMARKS.md` ("Recorded runs"): 178 ms, exit 0.

**What could not be verified here, and why:**

- **The web image's runtime stage.** Docker Hub rate-limited this container (429), and the
  mirrors' download hosts are blocked by its network policy. The web build stage did build.
  CI builds the whole image.
- **The CI run itself.** It needs the repository pushed to GitHub. Every step it runs was run
  locally.
- **The cloud deploy.** It needs the owner's Neon, Render, Vercel and Stripe accounts. DEPLOY.md
  is written step by step, ready to follow.

## What the tests prove

| Test                           | Proves                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration/seed.test.ts`     | The seed sends 18 signed webhooks for 12 cases that end in every state (7 evidence due, 1 each of opened, submitted, won, lost, expired), and adds the note and refund through the API as the admin. The trial balance is 0. **A second run changes nothing** (a fingerprint of disputes, postings and events is identical) |
| `integration/app-role.test.ts` | The production role can open and transition disputes; `ALTER TABLE ... DISABLE TRIGGER`, `DROP TRIGGER` and `SET session_replication_role` are refused (42501); postings and entries are still immutable for it                                                                                                             |

The CI-equivalent run locally at the end of phase 6 (2026-12-14; console output not retained, so
treat these as historical; current counts with raw output are in `docs/BENCHMARKS.md` and the
phase-7 walkthrough): format, lint, typecheck clean; api 738/738 tests
with coverage (94.61% statements, 85.34% branches, 94.44% functions, 96.65% lines); web 45/45;
build; e2e 26/26.

## Independent review

The reviewer replayed the whole DEPLOY.md flow against a Neon-like database (a non-superuser
owner), and it worked. It also found one real bug: the password command in DEPLOY.md
(`openssl rand -base64`) produces `/` about half the time, which breaks the connection URL so the
API wouldn't start. It is now hex.

It also found:

- the owner's credentials sitting in the running service;
- the app role able to write the migrations table;
- `.env` files in subfolders leaking into Docker builds;
- missing security headers on assets;
- a seed script that could report success after a failed API call;
- rate limiting behind Vercel being effectively per username (now documented as a limitation).

All are fixed (ADR-021). The web app now runs its whole e2e suite under the production
Content-Security-Policy, with a test that fails on any violation.

## Three likely interview questions

**1. Your ledger relies on triggers. Can't someone just disable them?**
The table owner or a superuser can. So in production the API connects as a separate role that
has only data permissions, and migrations use the owner's credentials. A test creates that role
from the same SQL file the deploy uses and checks that `DISABLE TRIGGER`, `DROP TRIGGER` and
`session_replication_role` are all refused, while the normal write path still works.

**2. How does graceful shutdown actually work in a container?**
The image uses exec-form `CMD ["node", ...]`, so Node is PID 1 and receives `SIGTERM` directly.
On `SIGTERM` the app marks itself not-ready, keeps serving during a configurable drain window,
closes the listener, lets in-flight requests finish, lets the worker and sweeper finish their
current item, and closes the pool. I verified it with `docker stop`: exit code 0. A test also
holds a real request in flight across `SIGTERM`.

**3. Why put the web app and API on one origin?**
Cookies. If the browser called the API's own domain, the session cookie would be third-party
and need `SameSite=None`, which browsers increasingly block, plus CORS. Proxying `/api` through
the web origin (Vite locally, nginx in Docker, a Vercel rewrite in production) keeps the cookie
first-party with `SameSite=Lax` and needs no CORS at all.
