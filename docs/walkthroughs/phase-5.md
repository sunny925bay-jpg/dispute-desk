# Phase 5 walkthrough: the agent's web app

## What was built

A React app (`apps/web`) with four pages:

- **Sign in.**
- **Dispute list.**
  - Status filter checkboxes and a search box.
  - A live deadline countdown with urgency levels: overdue, under 24 h, under 72 h, later.
  - Previous/next pagination.
  - Proper loading, empty and error states.
- **Dispute detail.**
  - Summary, status badge, deadline and timeline.
  - Ledger entries shown as debit/credit tables.
  - Three actions: mark evidence submitted, partial refund, add note. Each is disabled with a
    reason when the state machine doesn't allow it.
- **Ledger.** A big "balanced" verdict, then the trial balance per currency.

There is also a **"Waking up the server…"** banner for the free-tier cold start, and a
**seed script** that fills the database with 12 realistic cases through the real webhook path.

## Why it was built this way

- **No floats, one money module.** The web app formats amounts with the _same_ file the API
  uses, so both read every currency's minor units from one explicit table. When an agent types
  "0.29", it becomes 29 cents by string arithmetic. Floating point would give
  28.999999999999996.
- **Same origin.** The browser only talks to its own origin, and `/api` is proxied to the API.
  That keeps the session cookie `SameSite=Lax` and avoids CORS entirely.
- **Conflicts are a normal, visible outcome.** Every action sends the version it was rendered
  from. If someone (or Stripe) changed the case meanwhile, the API answers 409. The page says
  so plainly and reloads the latest version instead of silently overwriting.
- **Accessibility is built in, and tested.**
  - Landmarks, a skip link, one `h1` per page, real tables.
  - A label on every control, a visible 3 px focus ring, and status as text rather than colour
    alone.
  - Errors announced with `role="alert"`.
  - axe checks every page at WCAG 2.1 AA, on desktop and on a phone viewport.

## How to run it

```bash
docker compose up -d postgres
cp .env.example .env
npm run dev -w @dispute-desk/api            # terminal 1: API + worker + sweeper on :3000
npm run admin:create -w @dispute-desk/api   # once
npm run seed -w @dispute-desk/api           # 12 demo cases via signed webhooks
npm run dev -w @dispute-desk/web            # terminal 2: http://localhost:5173 (proxies /api)
```

End-to-end tests start everything themselves on a throwaway `dispute_desk_e2e` database:

```bash
npm run e2e -w @dispute-desk/web
```

## What the tests prove

**Unit (`npm test -w @dispute-desk/web`, 45 tests):**

- Deadline urgency boundaries.
- Amount parsing, including the 0.29 trap and European decimal commas, plus a property test
  that every amount round-trips with the formatter.
- The API client: error shape, CSRF only on writes, wake detection, retry policy, and the
  session-ended signal.

**E2E (`npm run e2e -w @dispute-desk/web`, 26 tests on 2026-12-14, all passing in three
consecutive runs after the review fixes):**

| Spec               | Proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seed.setup.ts`    | The seed script creates all 12 cases through signed webhooks plus a note and a refund through the API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `flows.spec.ts`    | Pagination over three real pages, with focus kept on the page indicator; **a session revoked mid-visit sends the agent to sign in and back**; redirect to sign in; wrong password explained; list with urgency text; filter and search update the URL and results; empty state; mark submitted, after which the button becomes disabled and the timeline and ledger update; refund over the limit refused with a clear message; a valid refund updates the refundable amount and timeline; **a stale page gets the conflict message and the latest data**; the ledger shows "balanced" for USD, EUR and JPY; sign out |
| `a11y.spec.ts`     | **axe (WCAG 2.0/2.1 A + AA + best practices) finds zero violations on every page and state**: login (with and without an error), list (populated and empty), detail (open and settled), ledger, not-found, error state, "waking up" state, on desktop _and_ a phone viewport                                                                                                                                                                                                                                                                                                                                          |
| `keyboard.spec.ts` | Keyboard only: sign in, focus lands on the new heading, skip link on reload, open a case (focus on its heading), add a note (focus moves to the result). Every focus stop shows a 3 px outline                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mobile.spec.ts`   | No horizontal scrolling on list, detail or ledger at phone width                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `wake-up.spec.ts`  | With the API answering 503 like a sleeping host, the banner appears, the page recovers by itself, and the banner disappears                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The axe check was confirmed not to be vacuous: removing the search box's label made the list
page test fail with `label (critical): Form elements must have labels`.

## Independent review

The reviewer drove the app in a real browser and found two serious bugs, both fixed (ADR-019):

- **Typing `2,0` on a euro case refunded €20.00.** The parser silently stripped every comma.
  Commas are now accepted only between thousands. A European decimal comma is refused with a
  hint, and six tests pin this down; all six fail against the old parser.
- **An expired session left the agent on a dead page.** The page showed "sign in first" and a
  retry button that could never work. Any 401 now sends the agent to sign in and back to where
  they were.

It also found focus falling to `<body>` after actions and route changes, and refund errors not
tied to their field. Two doc claims were also wrong: "about 90 s" was really about 2.5 minutes,
and CI did not install browsers yet. All are fixed, and the e2e suite now asserts where focus
lands. axe also runs its best-practice rules and checks the error and "waking up" states.

## Three likely interview questions

**1. How do you know the UI is accessible, beyond "I used semantic HTML"?**
Three layers. Structure: landmarks, headings, real tables, labels and live regions. Automated
checks: axe runs at WCAG 2.1 AA on every page and state, on desktop and on a phone, and fails
on any violation. I made sure it can fail by deleting a label. Behaviour axe can't see: a
keyboard-only test signs in, opens a case and adds a note, and checks that every focus stop
shows a visible ring.

**2. How does the frontend handle two people editing the same case?**
Each action carries the version the page was rendered from. The API compares under a row lock
and answers 409 if the case moved on. The page shows "changed by someone else (or by Stripe)"
and refetches. An e2e test changes the case behind the page's back and checks both the message
and that the latest data appears.

**3. What happens when the free-tier server is asleep?**
The first requests fail at the network or get a 502/503/504 from the host's proxy. The client
classifies those as "server waking", shows a status banner, and React Query retries with
backoff for about 82 seconds (I first claimed 90 and actually retried for about 2.5 minutes,
a reviewer caught the mismatch, and a unit test now pins the budget). Real 4xx errors are never retried. A Playwright test simulates
the cold start and checks that the banner appears and the page then recovers by itself.
