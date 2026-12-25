/**
 * harvey-lab-run.sh retries the publisher's harness once when it fails before its first model call, and never after.
 * The publisher's agent loop opens transcript.jsonl just before its first model call, so a failed harness that left no
 * transcript never reached the model. A stand-in `uv` on the script's own PATH prefix (.agent-bench/bin in the checkout)
 * plays the harness and the judge: the harness fails as the 15.0.16 release check saw it (podman's 30 s container start
 * timed out) or after its transcript opened (a model-stage failure), and the judge passes a task with a written answer.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PUBLISHED_BENCHMARKS } from './published'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/harvey-lab-run.sh', import.meta.url))
const TASK = 'firm-knowledge/tasks/012'
const START_TIMEOUT = "subprocess.TimeoutExpired: Command '['podman', 'run', '-d', '--rm']' timed out after 30 seconds"

// $1=run $2=python $3=the harness or judge script. Each call appends to ./calls.
const standInUv = `#!/bin/sh
mode=$(cat mode)
run='' prev=''
for arg in "$@"; do [ "$prev" = --run-id ] && run=$arg; prev=$arg; done
if [ "\${3##*/}" = harvey-lab-harness.py ]; then
  echo harness >> calls
  mkdir -p "results/$run/output"
  if [ "$mode" = start-timeout ] && [ "$(grep -c harness calls)" = 1 ]; then
    echo 'Traceback (most recent call last):' >&2
    echo "${START_TIMEOUT}" >&2
    exit 1
  fi
  : > "results/$run/transcript.jsonl"
  [ "$mode" = model-failure ] && { echo 'openai.APIConnectionError: Connection error.' >&2; exit 1; }
  echo 'The firm has not done a financing with a springing lien.' > "results/$run/output/response.md"
  exit 0
fi
echo judge >> calls
if [ -e "results/$run/output/response.md" ]; then pass=true passed=1; else pass=false passed=0; fi
printf '{"all_pass":%s,"n_passed":%s,"n_criteria":1,"criteria_results":[]}\\n' "$pass" "$passed" > "results/$run/scores.json"
`

// The image is there unless ./image-gone says a host's cleanup took it; a build puts it back.
const standInPodman = `#!/bin/sh
case $1 in
  image) [ ! -e image-gone ] ;;
  build) echo "$*" >> calls; rm image-gone ;;
esac
`

async function harveyRun(mode: 'start-timeout' | 'model-failure' | 'image-gone') {
  const checkout = await mkdtemp(path.join(tmpdir(), 'harvey-lab-run-'))
  const out = path.join(checkout, 'result')
  await mkdir(path.join(checkout, '.agent-bench', 'bin'), { recursive: true })
  for (const [name, source] of [['uv', standInUv], ['podman', standInPodman]] as const) {
    await writeFile(path.join(checkout, '.agent-bench', 'bin', name), source)
    await chmod(path.join(checkout, '.agent-bench', 'bin', name), 0o755)
  }
  if (mode === 'image-gone') await writeFile(path.join(checkout, 'image-gone'), '')
  await writeFile(path.join(checkout, '.agent-bench', 'sandbox-image'), 'agent-bench/lab-sandbox:test\n')
  await writeFile(path.join(checkout, 'mode'), mode)
  const { stderr } = await run('sh', [script, out, 'http://127.0.0.1:9/v1', 'stand-in-model', 'HARVEY_TEST_KEY', '1', TASK,
    'bridge/stand-in-judge'], { cwd: checkout, env: { ...process.env, HARVEY_TEST_KEY: 'test' } })
  const calls = (await readFile(path.join(checkout, 'calls'), 'utf8')).trim().split('\n')
  const retries = await readFile(path.join(out, 'harness-retries.tsv'), 'utf8').catch(() => null)
  const [score] = await PUBLISHED_BENCHMARKS['harvey-lab']!.parse(out)
  await rm(checkout, { recursive: true, force: true })
  return { calls, retries, score: score!, stderr }
}

test('a harness whose container never started runs once more, and the result records why', async () => {
  const { calls, retries, score, stderr } = await harveyRun('start-timeout')
  assert.deepEqual(calls, ['harness', 'harness', 'judge'])
  const [row, ...rest] = retries!.trim().split('\n')
  assert.deepEqual(rest, [])
  assert.deepEqual(row!.split('\t').slice(1), [TASK, START_TIMEOUT])
  assert.match(stderr, /failed before its first model call on firm-knowledge\/tasks\/012; retrying once/)
  assert.equal(score.passed, true)
  assert.equal(score.raw?.harnessRetries, 1)
  assert.match(score.notes!, /retried once after it failed before its first model call: subprocess\.TimeoutExpired/)
})

test('a harness that failed after its first model call is graded as it stands, not retried', async () => {
  const { calls, retries, score, stderr } = await harveyRun('model-failure')
  assert.deepEqual(calls, ['harness', 'judge'])
  assert.equal(retries, null)
  assert.match(stderr, /the harness failed on firm-knowledge\/tasks\/012/)
  assert.doesNotMatch(stderr, /retrying once/)
  assert.equal(score.passed, false)
  assert.equal(score.raw?.harnessRetries, undefined)
})

test('an image the host removed since the install is built again before the harness starts', async () => {
  const { calls, retries, score } = await harveyRun('image-gone')
  assert.deepEqual(calls, ['build -q -f lab_core/sandbox/Dockerfile -t agent-bench/lab-sandbox:test lab_core/sandbox', 'harness', 'judge'])
  assert.equal(retries, null)
  assert.equal(score.passed, true)
})

test("a container that needs longer than the publisher's limit still starts, and its other limits stay", async () => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'harvey-lab-start-'))
  const files = {
    'lab_core/__init__.py': '',
    'lab_core/harness/__init__.py': '',
    // The publisher's harness gives the start 30 s; this stand-in gives it, and one other call, a tenth of a second.
    'lab_core/harness/run.py': `import subprocess, sys
start = subprocess.run(['podman', 'run', '-d', '--rm'], capture_output=True, text=True, timeout=0.1)
try:
    subprocess.run(['podman', 'info'], capture_output=True, timeout=0.1)
    info = 'waited'
except subprocess.TimeoutExpired:
    info = 'timed out'
print(start.stdout.strip(), info, *sys.argv[1:], __name__)
`,
    'bin/podman': '#!/bin/sh\nsleep 1\necho started\n',
  }
  for (const [name, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(checkout, name)), { recursive: true })
    await writeFile(path.join(checkout, name), source)
  }
  await chmod(path.join(checkout, 'bin/podman'), 0o755)
  const harness = fileURLToPath(new URL('../scripts/harvey-lab-harness.py', import.meta.url))
  const { stdout } = await run('python3', [harness, '--task', TASK], { cwd: checkout,
    env: { ...process.env, PATH: `${path.join(checkout, 'bin')}:${process.env.PATH}`, PYTHONPATH: checkout } })
  await rm(checkout, { recursive: true, force: true })
  assert.equal(stdout, `started timed out --task ${TASK} __main__\n`)
})
