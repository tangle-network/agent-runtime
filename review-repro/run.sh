#!/bin/sh
# Review reproductions for the derive ledger at #3025 head eb29f6688. Scratch branch only.
fail=0
step() { name=$1; shift; echo "=== STEP $name start $(date -u +%H:%M:%S)"; "$@"; s=$?; echo "=== STEP $name exit=$s $(date -u +%H:%M:%S)"; [ "$s" -eq 0 ] || fail=1; }
repro=tests/durability/derive-review-repro.test.ts
# The PR's own gate over the PR tree: this branch adds only the repro file and this script.
mv "$repro" "$repro.off"
step pr-lint pnpm lint
step pr-build pnpm build
step pr-typecheck pnpm typecheck
mv "$repro.off" "$repro"
pgname="derive-review-pg-$$"
docker run -d --rm --name "$pgname" -e POSTGRES_PASSWORD=derive -e POSTGRES_DB=derive -p 127.0.0.1::5432 pgvector/pgvector:pg15 >/dev/null
port=$(docker port "$pgname" 5432/tcp | head -1 | sed 's/.*://')
i=0; until docker exec "$pgname" pg_isready -U postgres -d derive >/dev/null 2>&1 || [ $i -ge 90 ]; do i=$((i+1)); sleep 1; done
sleep 2
echo "=== postgres ready_after=${i}s"
export DERIVE_POSTGRES_URL="postgres://postgres:derive@127.0.0.1:$port/derive"
step repro pnpm exec vitest run --reporter=verbose "$repro"
step release-proofs pnpm exec vitest run --reporter=verbose tests/durability/derive-contention.test.ts tests/durability/derive-ledger.test.ts tests/durability/derive-entry.test.ts tests/integration/graph-derive.test.ts tests/durability/graph-kill-resume.test.ts
docker rm -f "$pgname" >/dev/null 2>&1
echo "=== GATE fail=$fail"
exit $fail
