# Deploying Dispute Desk (Neon + Render + Vercel)

> **Status: these steps have NOT been executed yet.** They need the owner's Neon, Render,
> Vercel and Stripe accounts. Everything up to the cloud boundary was verified locally: both
> container images build, run as non-root, and pass health checks (docs/walkthroughs/phase-6.md).
> Dashboard wording may differ slightly; the settings themselves are what matter. Update this
> file with anything that differs when the deploy is performed.

Target architecture:

```
browser ──► Vercel (static web app, rewrites /api/* to Render, same origin for cookies)
                 │
                 ▼
            Render Web Service (Docker: apps/api/Dockerfile)  ◄── Stripe test-mode webhooks
                 │                                                 POST /webhooks/stripe
                 ▼
            Neon Postgres 16
```

Free tiers sleep when idle. Render's free web service spins down after about 15 minutes
without traffic, and its first request then takes about a minute. The web app shows a
"Waking up the server…" banner and keeps retrying (ADR-018). Neon's free compute also
auto-suspends; its wake-up is much shorter.

## 0. Before you start

- Accounts: Neon, Render, Vercel, and Stripe (**test mode** only).
- The repository pushed to GitHub (`sunny925bay-jpg/dispute-desk`), with the phase branches
  merged to `main`.
- Locally: Node 22, `psql`, and a clone of the repo with `npm ci` done.
- Generate two secrets locally (never paste them into chat or commit them):

  ```bash
  openssl rand -base64 32   # app database password
  openssl rand -base64 24   # admin password (12+ characters required)
  ```

## 1. Neon (Postgres 16)

1. Neon console → **New project**:
   - name `dispute-desk`;
   - Postgres version **16**;
   - region close to your Render region (e.g. US East (Ohio) for Render Ohio / AWS us-east-2).
2. **Connection details** → select the default database (`neondb`) and owner role → choose the
   **direct** (not pooled) connection string, with `sslmode=require`.
   - Why direct: node-pg-migrate takes a _session_ advisory lock, which a transaction-mode
     pooler (PgBouncer) does not support.
   - The traffic here is tiny; the pooler is not needed.
   - Save it locally as `OWNER_DATABASE_URL`.
3. Apply the migrations once, from your machine:

   ```bash
   cd apps/api
   DATABASE_URL="$OWNER_DATABASE_URL" npx node-pg-migrate up --migrations-dir migrations
   ```

4. Create the least-privilege runtime role (ADR-020). It can read and write data but cannot
   disable the ledger's triggers:

   ```bash
   psql "$OWNER_DATABASE_URL" -v app_password="'<app database password>'" -f ../../docs/sql/app-role.sql
   ```

   Build the app's connection string from the owner string by swapping the user and password:
   `postgresql://dispute_desk_app:<app database password>@<neon host>/neondb?sslmode=require`.
   Save it as `APP_DATABASE_URL`.

5. Create the admin user:

   ```bash
   DATABASE_URL="$APP_DATABASE_URL" STRIPE_WEBHOOK_SECRET=whsec_placeholder \
   ADMIN_USERNAME=admin ADMIN_PASSWORD='<admin password>' npm run admin:create -w @dispute-desk/api
   ```

**From here on, migrations are append-only** (ADR-008).

## 2. Render (API)

1. Render dashboard → **New → Web Service** → connect the GitHub repo.
2. Settings:
   - Language / runtime: **Docker**.
   - Branch: `main`.
   - Root directory: _(leave empty: the build context is the repo root)_.
   - Dockerfile path: `apps/api/Dockerfile`.
   - Instance type: **Free**.
   - Health check path: **`/readyz`**.
3. **Environment** variables:

   | Key                      | Value                                                                                                             |
   | ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
   | `NODE_ENV`               | `production`                                                                                                      |
   | `DATABASE_URL`           | `APP_DATABASE_URL` from step 1.4                                                                                  |
   | `MIGRATION_DATABASE_URL` | `OWNER_DATABASE_URL` from step 1.2 (lets future deploys apply new migrations)                                     |
   | `RUN_MIGRATIONS`         | `true`                                                                                                            |
   | `STRIPE_WEBHOOK_SECRET`  | from step 4 (use `whsec_placeholder` until then)                                                                  |
   | `DISPUTE_FEE_DEFAULTS`   | e.g. `{"USD":{"received":1500,"countered":1500}}`: **set to your Stripe account's actual dispute fees** (ADR-002) |
   | `TRUST_PROXY_HOPS`       | `1` (Render's proxy; see ADR-017)                                                                                 |
   | `COOKIE_SECURE`          | `true`                                                                                                            |
   | `COOKIE_SAMESITE`        | `Lax`                                                                                                             |
   | `SHUTDOWN_DRAIN_MS`      | `5000`                                                                                                            |
   | `LOG_LEVEL`              | `info`                                                                                                            |

4. **Create Web Service.** When the deploy finishes, open `https://<service>.onrender.com/readyz`.
   It should return `{"status":"ready","migrations":5}`. Note the URL as `API_URL`.

## 3. Vercel (web app)

1. Edit `apps/web/vercel.json`: replace `YOUR-API.onrender.com` (three places) with your Render
   host. Commit and push.
2. Vercel → **Add New → Project** → import the repo:
   - Framework preset: **Vite**.
   - Root directory: **`apps/web`**. "Include files outside the root directory" must stay
     enabled, because the build reads `apps/api/src/money.ts`.
   - Install command: `cd ../.. && npm ci`.
   - Build command: `cd ../.. && npm run build -w @dispute-desk/web`.
   - Output directory: `dist`.
3. **Deploy.** Open the Vercel URL. You should see the sign-in page; after a Render cold start,
   the "Waking up the server…" banner and then the app.

Why rewrites rather than calling Render directly: the browser only ever talks to the Vercel
origin. The session cookie therefore stays first-party with `SameSite=Lax`, and no CORS is
needed (ADR-016).

_Alternative: Render static site._ Build command `npm ci && npm run build -w @dispute-desk/web`,
publish directory `apps/web/dist`, with a rewrite rule `/api/*` → `https://<api>/api/*` and
`/*` → `/index.html`. Not verified that Render static rewrites proxy to an external origin;
prefer Vercel.

## 4. Stripe (test mode)

1. Stripe dashboard, **test mode** on → Developers → **Webhooks** → **Add endpoint**:
   - URL: `https://<service>.onrender.com/webhooks/stripe`. Webhooks go straight to the API,
     not through Vercel.
   - Events: `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`
     (`charge.dispute.funds_withdrawn` / `funds_reinstated` are stored but not needed).
2. Copy the endpoint's **signing secret** (`whsec_...`) into Render's `STRIPE_WEBHOOK_SECRET`
   and redeploy.
3. Try it. Either:
   - create a test dispute (a test card that triggers a dispute, per Stripe's testing docs), or
   - locally, with the Stripe CLI logged in to your test account: `stripe trigger charge.dispute.created`.

   The case should appear in the app within a few seconds.

**Unverified until done:** the contents of real test-mode payloads (ADR-002), especially
whether fee details appear in `balance_transactions`. Check a stored payload:

```sql
SELECT payload FROM webhook_events ORDER BY id DESC LIMIT 1;
```

Then check the fee-source note on the resulting `dispute_opened` journal entry.

## 5. Demo data (optional)

Seed the deployed app through its real webhook endpoint:

```bash
API_URL=https://<service>.onrender.com STRIPE_WEBHOOK_SECRET=<whsec from step 4> \
ADMIN_USERNAME=admin ADMIN_PASSWORD='<admin password>' SEED_TAG=demo \
npm run seed -w @dispute-desk/api
```

It is idempotent: running it again sends duplicate events, which are acknowledged and ignored.

## 6. After deploying

- Put the live URL in the README ("Live demo").
- Check the dead-letter list: `GET /api/admin/dead-letters` (signed in). See the runbook in
  ARCHITECTURE.md.
- Rotate `STRIPE_WEBHOOK_SECRET` and the admin password if they were ever shared.

## Troubleshooting

| Symptom                                            | Likely cause                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/readyz` → `migrations_pending`                   | `RUN_MIGRATIONS` off, or `MIGRATION_DATABASE_URL` missing when migrations were added                                |
| Stripe shows 400 `invalid_signature`               | `STRIPE_WEBHOOK_SECRET` does not match the endpoint's signing secret                                                |
| Sign-in works but the next request is 401          | The web app is calling Render directly instead of through the Vercel rewrite (the cookie is set for the wrong host) |
| Every login gets 429 quickly                       | `TRUST_PROXY_HOPS` not set: every client shares Render's proxy IP                                                   |
| Events dead-lettered with `MissingFeeDefaultError` | Add the currency to `DISPUTE_FEE_DEFAULTS`, then re-queue (ARCHITECTURE.md runbook)                                 |
