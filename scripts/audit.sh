#!/usr/bin/env bash
# Final audit against the hard rules in docs/SPEC.md and CLAUDE.md. Exits non-zero on failure.
# Pattern-based: it catches the common violations, not every possible one. In particular, the
# "Numbers" check only confirms BENCHMARKS.md carries raw output; whether every number in the
# docs is backed by a recorded run is checked by review, not by this script.
#   npm run audit
set -u
fail=0
ok() { printf '  PASS  %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }
NOREPLY='229214724+sunny925bay-jpg@users.noreply.github.com'

echo "Identity"
emails=$(git grep -hoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' -- . ':!package-lock.json' | sort -u | grep -vxF "$NOREPLY" || true)
[ -z "$emails" ] && ok "no email in tracked files except the noreply address" || bad "other emails found: $emails"
authors=$(git log --all --format='%an <%ae>%n%cn <%ce>' | sort -u)
[ "$authors" = "Sunny Anand <$NOREPLY>" ] && ok "every commit authored and committed as Sunny Anand <noreply>" || bad "unexpected authors: $authors"
missing=$(git log --all --format='%H %B' | awk '/^[0-9a-f]{40} /{if (h && !t) print h; h=$1; t=0} /Co-Authored-By: Claude/{t=1} END{if (h && !t) print h}')
[ -z "$missing" ] && ok "every commit has the Co-Authored-By: Claude trailer" || bad "commits without trailer: $missing"
bad_subjects=$(git log --all --format='%s' | grep -vE '^(feat|fix|test|docs|chore|ci|refactor)(\([a-z0-9-]+\))?: ' || true)
[ -z "$bad_subjects" ] && ok "every commit subject is conventional" || bad "non-conventional subjects: $bad_subjects"

echo "Secrets"
git ls-files | grep -qE '(^|/)\.env$' && bad ".env is tracked" || ok ".env is not tracked"
git check-ignore -q .env && ok ".env is gitignored" || bad ".env is not gitignored"
live=$(git grep -nE '(sk|rk)_live_[A-Za-z0-9]{8,}' -- . || true)
[ -z "$live" ] && ok "no live Stripe keys anywhere" || bad "live key pattern: $live"
realish=$(git grep -nE '(sk_test_|whsec_)[A-Za-z0-9]{24,}' -- . ':!**/*.test.ts' || true)
[ -z "$realish" ] && ok "no realistic-looking Stripe test keys or signing secrets (only placeholders)" || bad "check these: $realish"

echo "Money"
floats=$(git grep -nE 'parseFloat|toFixed\(|Math\.round\([^)]*cents|/ ?100(\.0)?\b|\* ?100(\.0)?\b' -- 'apps/*/src/**' || true)
[ -z "$floats" ] && ok "no float parsing/rounding of money in application code" || bad "suspicious float use: $floats"
git grep -qE 'amount_cents +(real|double|numeric|float)' -- 'apps/api/migrations' && bad "non-integer money column" || ok "money columns are bigint"

echo "Numbers"
grep -q 'Raw output' docs/BENCHMARKS.md && ok "BENCHMARKS.md carries raw output" || bad "BENCHMARKS.md lacks raw output"

[ $fail -eq 0 ] && echo "AUDIT PASSED" || echo "AUDIT FAILED"
exit $fail
