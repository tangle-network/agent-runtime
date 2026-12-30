#!/bin/sh
# Harvey LAB through its publisher's own harness and rubric grader (harveyai/harvey-labs lab_core), from the publisher checkout:
#   harvey-lab-run.sh <result folder> <base url> <model> <key env var> <task count|all> <task ids,> <judge> [--area a] [--max-turns n] [--parallel n]
# Each task runs lab_core.harness.run (harvey-lab-harness.py gives its container longer to start) with the publisher's
# baseten/ adapter (OpenAI-compatible chat completions with tools) at <base url>, in the sandbox image built from the pinned
# checkout's own Dockerfile, then lab_core.evaluation.run_eval.
# <judge> is `publisher` (the LAB standard pair, claude-sonnet-4-6 + gpt-5.5, which bills ANTHROPIC_API_KEY and OPENAI_API_KEY)
# or bridge/<harness/model>, a substituted judge on a CLI Bridge at AGENT_BENCH_JUDGE_URL (harvey-lab-judge.py).
# Tasks are the given ids, or the first <task count> task ids in sorted order (under tasks/<area> with --area).
# Each run's results/<run id> folder moves to <result folder>, and tasks.tsv maps run ids to task ids.
# A harness that fails before its first model call (no transcript.jsonl, which the publisher's agent loop opens just before
# it) runs once more; harness-retries.tsv records the run id, task id and the failure's last stderr line.
set -eu
out=$1 base=$2 model=$3 keyvar=$4 tasks=$5 ids=$6 judge=$7
shift 7
area='' max_turns=200 parallel=2
while [ $# -gt 0 ]; do
  case $1 in
    --area) area=$2; shift 2 ;;
    --max-turns) max_turns=$2; shift 2 ;;
    --parallel) parallel=$2; shift 2 ;;
    *) echo "harvey-lab-run: unknown option $1" >&2; exit 2 ;;
  esac
done
here=$(cd "$(dirname "$0")" && pwd)
PATH="$PWD/.agent-bench/bin:$PATH"
export PATH
if [ "$judge" = publisher ] && { [ -z "${ANTHROPIC_API_KEY:-}" ] || [ -z "${OPENAI_API_KEY:-}" ]; }; then
  echo "harvey-lab-run: the publisher's judges need ANTHROPIC_API_KEY and OPENAI_API_KEY; pass --judge bridge/<harness/model> to substitute one" >&2
  exit 2
fi
mkdir -p "$out"
if [ -n "$ids" ]; then
  list=$(echo "$ids" | tr ',' '\n')
else
  list=$(find "tasks${area:+/$area}" -name task.json | sed 's|^tasks/||; s|/task.json$||' | sort)
  [ "$tasks" = all ] || list=$(echo "$list" | head -n "$tasks")
fi
[ -n "$list" ] || { echo "harvey-lab-run: no tasks under tasks${area:+/$area}" >&2; exit 2; }
image=$(cat .agent-bench/sandbox-image)
# A host's image cleanup can take the image while this checkout stays. The harness would build it again under its own
# 10-minute limit, which a busy host missed twice in the 17.0.0 release check.
podman image inspect "$image" >/dev/null 2>&1 || podman build -q -f lab_core/sandbox/Dockerfile -t "$image" lab_core/sandbox >&2
BASETEN_BASE_URL=$base
BASETEN_API_KEY=$(printenv "$keyvar")
export BASETEN_BASE_URL BASETEN_API_KEY
err=$(mktemp)
trap 'rm -f "$err"' EXIT
harness() {
  status=0
  uv run python "$here/harvey-lab-harness.py" --model "baseten/$model" --task "$task" --run-id "$run" --max-turns "$max_turns" \
    --sandbox-image "$image" 2>"$err" || status=$?
  cat "$err" >&2
  return "$status"
}
for task in $list; do
  run="agent-bench-$$-$(echo "$task" | tr '/' '_')"
  printf '%s\t%s\n' "$run" "$task" >> "$out/tasks.tsv"
  # agent-bench counts each task's calls apart from the others' at a base URL of its own.
  [ -z "${AGENT_BENCH_TASK_BASE_URL:-}" ] || BASETEN_BASE_URL=$(echo "$AGENT_BENCH_TASK_BASE_URL" | sed "s|{task}|$(echo "$task" | tr '/' '_')|")
  # A harness or grading failure leaves the task without scores, which the parser counts as failed.
  if ! harness; then
    if [ -e "results/$run/transcript.jsonl" ]; then
      echo "harvey-lab-run: the harness failed on $task" >&2
    else
      reason=$(grep -v '^[[:space:]]*$' "$err" | tail -n 1 | tr '\t' ' ' | cut -c 1-500)
      reason=${reason:-the harness exited before its first model call without a message}
      printf '%s\t%s\t%s\n' "$run" "$task" "$reason" >> "$out/harness-retries.tsv"
      echo "harvey-lab-run: the harness failed before its first model call on $task; retrying once: $reason" >&2
      harness || echo "harvey-lab-run: the harness failed on $task" >&2
    fi
  fi
  if [ "$judge" = publisher ]; then
    uv run python -m lab_core.evaluation.run_eval --run-id "$run" --task "$task" --parallel "$parallel" || echo "harvey-lab-run: grading failed on $task" >&2
  else
    uv run python "$here/harvey-lab-judge.py" --run-id "$run" --task "$task" --judges "$judge" --parallel "$parallel" || echo "harvey-lab-run: grading failed on $task" >&2
  fi
  [ ! -d "results/$run" ] || mv "results/$run" "$out/$run"
done
