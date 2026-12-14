# Phase 2 walkthrough: the domain layer

## What was built

Four small, pure TypeScript modules in `apps/api/src/`, each with unit and property tests:

1. **State machine** (`disputes/state-machine.ts`). The six legal transitions as data, plus
   `canTransition`, `isTerminal`, `assertTransition` (throws an error carrying the same `DD001`
   code the database uses) and `pathBetween`, which finds the shortest legal forward path between
   two states.
2. **Stripe status mapping** (`stripe/dispute-status.ts`). `mapStripeDisputeStatus()` is the one
   documented function that turns a Stripe dispute status into one of our states.
   `planFromStripe()` turns that into concrete forward steps; "ignore" when the event is
   stale or an inquiry; or "conflict" when Stripe and the case disagree in a way no forward
   step can fix, or the status is unsupported (for example `prevented` or `appeal_*`).
3. **Money** (`money.ts`). An immutable `{ amountCents, currency }` value with checked
   arithmetic that refuses to mix currencies or leave the safe-integer range. Display
   formatting is exact and built with string arithmetic. Supported currencies and their
   minor-unit digits are an explicit table. No floats anywhere.
4. **Fees** (`ledger/fees.ts`). Resolves the received and countered dispute fees from the
   Stripe payload when it has a usable value, otherwise from `DISPUTE_FEE_DEFAULTS`, and always
   reports which source it used.

## Why it was built this way

The database already _enforces_ the rules (phase 1). The TypeScript layer exists so the API
can say which actions are possible, so webhook processing can plan a sequence of legal steps,
and so error messages are clear. To keep the two from drifting apart, an integration test asks
Postgres about all 36 state pairs and compares the answers with the TypeScript table.

Stripe events can arrive late, twice, or out of order. Rather than trusting arrival order, the
mapping computes a _target_ state and the planner only ever moves **forward** along legal
edges. A late `needs_response` for a case already `submitted` is ignored. A `won` for a case
still in `evidence_due` walks through `submitted` first, so the countered fee is posted and then
returned, exactly as if every event had arrived (ADR-009).

`opened` vs `evidence_due` was not defined by the spec. I chose: `opened` = no deadline known
yet; `evidence_due` = Stripe gave an `evidence_details.due_by` (ADR-009).

## How to run it

```bash
npm test -w @dispute-desk/api -- test/unit          # pure tests, no database needed
npm test -w @dispute-desk/api                       # everything (needs Postgres)
```

## What the tests prove

| Test                                       | Proves                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit/state-machine.test.ts`               | All 36 pairs against a hand-written list; shortest paths; every returned path is legal                                                                                                                                                                                                                                          |
| `integration/state-machine-parity.test.ts` | TypeScript and the database agree on the status list and all 36 transitions                                                                                                                                                                                                                                                     |
| `unit/stripe-mapping.test.ts`              | All 308 combinations of 11 Stripe statuses × 7 local states × deadline × submissions against a hand-written oracle; ADR-003 race; appeals and conflicts; `due_by = 0`; 500-run properties: random event sequences never produce an illegal or backwards step, terminal states stick, an expired case never gets a countered fee |
| `unit/money.test.ts`                       | Validation, currency mixing, overflow, 0/2/3-digit currencies, exact formatting at 2^53 − 1; properties: add/subtract inverse, decimal strings round-trip exactly                                                                                                                                                               |
| `unit/fees.test.ts`                        | Payload fee preferred; settlement-currency, negative and fractional fees fall back to the default; missing default fails loudly                                                                                                                                                                                                 |

## Independent review

The reviewer found three major problems, all fixed (ADR-010):

1. **Currency digits.** I first took minor-unit digits from `Intl`, which reports CLDR
   _display_ digits. That reads HUF or IDR amounts 100× wrong. There is now an explicit
   currency table.
2. **Statuses and conflicts.** Stripe's newer statuses (`prevented`, `appeal_*`) weren't
   handled. An appeal that flips `lost` to `won` was silently dropped as "stale". Conflicts
   now dead-letter for a human.
3. **Won without evidence.** A `won` with no evidence submitted invented a countered fee.

It also found `due_by = 0`, tax counted inside the fee, and "fee refund" lines mistaken for
the fee. The mapping test grew from 11 hand-picked rows to all 308 combinations against a
hand-written oracle.

Two bugs were also caught by the tests while writing them: `pathBetween` first returned a
depth-first path (`opened -> evidence_due -> expired`) instead of the shortest
(`opened -> expired`), and Zod 4 replaced a custom validation message with a generic one.

## Three likely interview questions

**1. Why do you keep a TypeScript copy of the state machine if the database enforces it?**
The database is the guarantee; the TypeScript copy is for planning and UX: deciding which
buttons to enable and which steps a Stripe event implies. Duplication is dangerous only if the
copies can drift, so a test compares them on every one of the 36 pairs against the real database.

**2. Stripe delivers events at least once and in no guaranteed order. How does your mapping cope?**
It never applies "the event" directly. It maps the event to a target state and walks the shortest
legal forward path from where the case is now. Anything behind the current state is ignored, and
a repeat is a no-op. A property test throws 500 random event sequences at it, including garbage
statuses, and checks that no step is ever illegal or backwards.

**3. How do you format money without floating point?**
The amount stays an integer. For display, I build the decimal string with string operations
(`123456` and 2 digits becomes `"1234.56"`) and pass that string to `Intl.NumberFormat`, which
formats decimal strings exactly. A test formats 2^53 − 1 cents and gets every digit right,
which a float conversion would not guarantee.
