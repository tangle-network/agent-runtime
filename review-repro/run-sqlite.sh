#!/bin/sh
# SQLite half of review-repro/run.sh, for a host with no container daemon. Postgres cases skip.
fail=0
step() { name=$1; shift; echo "=== STEP $name start $(date -u +%H:%M:%S)"; "$@"; s=$?; echo "=== STEP $name exit=$s $(date -u +%H:%M:%S)"; [ "$s" -eq 0 ] || fail=1; }
repro=tests/durability/derive-review-repro.test.ts
mv "$repro" "$repro.off"
step pr-lint pnpm lint
step pr-build pnpm build
step pr-typecheck pnpm typecheck
mv "$repro.off" "$repro"
unset DERIVE_POSTGRES_URL
step repro pnpm exec vitest run --reporter=verbose "$repro"
step release-proofs pnpm exec vitest run --reporter=verbose tests/durability/derive-contention.test.ts tests/durability/derive-ledger.test.ts tests/durability/derive-entry.test.ts tests/integration/graph-derive.test.ts tests/durability/graph-kill-resume.test.ts
echo "=== GATE fail=$fail"
exit $fail
