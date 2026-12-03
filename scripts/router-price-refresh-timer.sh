#!/bin/bash
# Refresh the Runtime's Router price copy. The user timer
# router-price-refresh.timer runs this on the build host.
# The copy is fetched inside a gate. This host only commits, with its own git identity, and opens
# the pull request. It does not install, build, or run the test suite.
set -euo pipefail

REPO=https://github.com/tangle-network/agent-runtime.git
ROOT=/mnt/traces/scratch/router-price-sync/2026-12-03/agent-runtime
DIR=/mnt/traces/scratch/router-price-sync/2026-12-03
RECORD=$DIR/refresh-record.txt
export BEELINK_GATE_LANE=router-price-sync

record() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$RECORD"; }

stamp=$(date -u +%Y%m%dT%H%M%SZ)
log=$DIR/refresh-$stamp.log
err=$DIR/refresh-$stamp.err
mkdir -p "$DIR"

sha=$(gh-drew api repos/tangle-network/agent-runtime/commits/main --jq .sha)
record "schedule gate base=$sha"
set +e
beelink-gate auto "$REPO" "$sha" -- node scripts/refresh-router-prices.mjs --schedule >"$log" 2>"$err"
rc=$?
set -e
if [[ $rc -ne 0 ]]; then
  record "schedule gate exit=$rc log=$log"
  exit "$rc"
fi
if ! grep -q '^router-price-refresh: ' "$log"; then
  cat "$err" >> "$log"
fi
if grep -q '^router-price-refresh: unchanged ' "$log"; then
  unchanged=$(grep '^router-price-refresh: unchanged ' "$log" | tail -1)
  record "$unchanged"
  exit 0
fi
if ! grep -q '^router-price-refresh: changed ' "$log"; then
  record "schedule record missing log=$log"
  exit 1
fi

if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  record "refusing: scratch clone is dirty"
  exit 1
fi
git -C "$ROOT" fetch --depth 1 origin main
git -C "$ROOT" checkout -B main origin/main

commit_out=$DIR/refresh-$stamp.commit
node "$ROOT/scripts/refresh-router-prices.mjs" --commit-log "$log" --runtime "$ROOT" >"$commit_out"
line=$(grep '^router-price-refresh: ' "$commit_out" | tail -1)
record "$line"
if [[ "$line" == router-price-refresh:\ unchanged\ * ]]; then
  exit 0
fi
branch=$(printf '%s\n' "$line" | sed -n 's/^router-price-refresh: committed branch=\([^ ]*\) head=\([^ ]*\) router=\([^ ]*\)$/\1/p')
head=$(printf '%s\n' "$line" | sed -n 's/^router-price-refresh: committed branch=\([^ ]*\) head=\([^ ]*\) router=\([^ ]*\)$/\2/p')
router=$(printf '%s\n' "$line" | sed -n 's/^router-price-refresh: committed branch=\([^ ]*\) head=\([^ ]*\) router=\([^ ]*\)$/\3/p')
if [[ -z "$branch" || -z "$head" || -z "$router" ]]; then
  record "commit record did not name a branch"
  exit 1
fi

title="chore(pricing): copy the Router price card at ${router:0:10}"
body=$(cat <<EOF
Copies the Router catalog commit ${router} into \`src/pricing/router-prices.generated.ts\`.

The build-host timer ran \`scripts/refresh-router-prices.mjs --schedule\` inside a gate, which fetched tangle-network/tangle-router over the SSH remote gate hosts already use. Rates stay in that catalog and in the committed copy.
EOF
)

number=$(gh-drew pr list --repo tangle-network/agent-runtime --head "$branch" --state open --json number --jq '.[0].number // ""')
if [[ -z "$number" ]]; then
  url=$(gh-drew pr create --repo tangle-network/agent-runtime --base main --head "$branch" --title "$title" --body "$body")
  number=${url##*/}
fi
record "pull request #$number branch=$branch head=$head"

for older in $(gh-drew pr list --repo tangle-network/agent-runtime --state open --json number,headRefName --jq ".[] | select((.headRefName | startswith(\"chore/router-prices-sync/\")) and .headRefName != \"$branch\") | .number"); do
  gh-drew pr close "$older" --repo tangle-network/agent-runtime --comment "superseded by #$number, which copies a newer Router card"
done

proof=$DIR/proof-$stamp.log
proof_err=$DIR/proof-$stamp.err
set +e
beelink-gate auto "$REPO" "$head" -- sh -c 'pnpm lint && pnpm build && pnpm typecheck && pnpm exec vitest run scripts/sync-router-prices.test.mjs' >"$proof" 2>"$proof_err"
prc=$?
set -e
record "proof gate exit=$prc head=$head"
if [[ $prc -ne 0 ]]; then
  exit "$prc"
fi

beelink-gate --receipt "$REPO" "$head" >"$DIR/receipt-$stamp.txt"
record "receipt written receipt-$stamp.txt"

oid=$(gh-drew pr view "$number" --repo tangle-network/agent-runtime --json headRefOid --jq .headRefOid)
if [[ "$oid" != "$head" ]]; then
  record "refusing merge: pull request head is $oid"
  exit 1
fi
draft=$(gh-drew pr view "$number" --repo tangle-network/agent-runtime --json isDraft --jq .isDraft)
if [[ "$draft" == "true" ]]; then
  record "refusing merge: pull request #$number is a draft"
  exit 1
fi
gh-drew pr merge "$number" --repo tangle-network/agent-runtime --merge --match-head-commit "$head"
merged=$(gh-drew pr view "$number" --repo tangle-network/agent-runtime --json mergedAt,mergeCommit,state --jq '"mergedAt=\(.mergedAt) merge=\(.mergeCommit.oid) state=\(.state)"')
record "pr #$number $merged router=$router"
