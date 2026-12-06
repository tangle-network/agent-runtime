#!/bin/sh
# The review repros and the ledger contract file, on SQLite and Postgres. Scratch branch only.
pgname="derive-review-pg-$$"
docker run -d --rm --name "$pgname" -e POSTGRES_PASSWORD=derive -e POSTGRES_DB=derive -p 127.0.0.1::5432 pgvector/pgvector:pg15 >/dev/null
port=$(docker port "$pgname" 5432/tcp | head -1 | sed 's/.*://')
i=0; until docker exec "$pgname" pg_isready -U postgres -d derive >/dev/null 2>&1 || [ $i -ge 90 ]; do i=$((i+1)); sleep 1; done
sleep 2
export DERIVE_POSTGRES_URL="postgres://postgres:derive@127.0.0.1:$port/derive"
echo "=== STEP check start"
pnpm exec vitest run --reporter=verbose tests/durability/derive-review-repro.test.ts tests/durability/derive-ledger.test.ts
s=$?
echo "=== STEP check exit=$s"
docker rm -f "$pgname" >/dev/null 2>&1
exit $s
