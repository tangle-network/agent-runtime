import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, it } from 'node:test'

// An environment throws when its grader could not run. A zero would blame the agent. The graders
// here are local programs: a Python that serves one task and plays the SWE-bench evaluator, and a
// Docker whose exit code the test sets. No network, model or container is used.

const root = realpathSync(mkdtempSync(join(tmpdir(), 'not-scored-')))
after(() => rmSync(root, { recursive: true, force: true }))

const program = (name: string, script: string): string => {
  const file = join(root, name)
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return file
}

/** The SWE-bench environment over one local task. */
async function openSwe() {
  const repo = join(root, 'example', 'repo.git')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '--quiet')
  writeFileSync(join(repo, 'source.py'), 'x = 1\n')
  git('add', '.')
  git(
    ...['user.name=Fixture', 'user.email=fixture@example.invalid', 'commit.gpgsign=false'].flatMap(
      (setting) => ['-c', setting],
    ),
    ...['-c', `core.hooksPath=${join(root, 'none')}`, '-c', 'maintenance.auto=false'],
    ...['commit', '--quiet', '-m', 'fixture'],
  )
  const row = {
    instance_id: 'example-1',
    repo: 'example/repo',
    base_commit: git('rev-parse', 'HEAD'),
    problem_statement: 'x should be 2',
  }
  writeFileSync(join(root, 'rows.json'), JSON.stringify([row]))
  writeFileSync(join(root, 'version'), '4.1.0')
  // The interpreter is read when the module loads. GitHub addresses lead to the fixture. With a
  // file `error`, the evaluator reports an error and logs that message; without one, it crashes.
  process.env.AGENT_BENCH_PYTHON = program(
    'python',
    `root='${root}'
case "$*" in
  *load_dataset*) cat "$root/rows.json"; exit;;
  *importlib.metadata*) cat "$root/version"; exit;;
  *docker.from_env*) echo ok; exit;;
  *--run_id*) ;;
  *) echo "unexpected call: $*" >&2; exit 1;;
esac
[ -f "$root/error" ] || { echo 'evaluator down' >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in --run_id) run=$2;; --predictions_path) cp "$2" "$root/predictions.json";; esac
  shift
done
log="logs/run_evaluation/$run/agent-runtime-bench/example-1"
mkdir -p "$log"
{ printf 'swebench.harness.utils.EvaluationError: example-1: '; cat "$root/error"; } > "$log/run_instance.log"
echo '{"submitted_ids":["example-1"],"error_ids":["example-1"]}' > "agent-runtime-bench.$run.json"`,
  )
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = `url.file://${root}/.insteadOf`
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/'
  const { createSweBenchEnvironment } = await import('./swe-bench-env')
  const { environment, tasks } = await createSweBenchEnvironment(1)
  const [task] = await tasks(0, 1)
  assert.ok(task)
  return { environment, task }
}
const swe = openSwe()
const evaluatorSays = (message: string) => writeFileSync(join(root, 'error'), `${message}\n`)

it('SWE-bench scores what the agent did, and nothing when its evaluator failed', async () => {
  const { environment, task } = await swe
  rmSync(join(root, 'error'), { force: true })
  const handle = await environment.open(task)
  // Nothing was changed: a zero the agent earned.
  assert.deepEqual(await environment.score(task, handle), { passes: 0, total: 1, errored: 0 })
  appendFileSync(join(handle.id, 'source.py'), 'y = 2\n')
  await assert.rejects(environment.score(task, handle), /evaluator down/)
  // The harness reports both as errors. A patch that hangs the tests is a zero, a missing image is
  // not scored.
  evaluatorSays('Test timed out after 1800 seconds.')
  assert.deepEqual(await environment.score(task, handle), { passes: 0, total: 1, errored: 0 })
  evaluatorSays('Image example not found for example-1')
  await assert.rejects(environment.score(task, handle), /evaluator failed .*Image example not found/)
  await environment.close(handle)
  await assert.rejects(environment.score(task, handle), /no workspace/)
})

it('SWE-bench grades new files, without tests and build output, and leaves the workspace alone', async () => {
  const { environment, task } = await swe
  evaluatorSays('Test timed out after 1800 seconds.')
  const handle = await environment.open(task)
  for (const dir of ['package', 'tests', '__pycache__']) mkdirSync(join(handle.id, dir))
  const paths = ['package/new.py', 'tests/helper.py', 'test_new.py', '__pycache__/a.pyc', 'fast.so']
  for (const path of paths) writeFileSync(join(handle.id, path), 'z = 3\n')
  const binary = Buffer.from([0, 255, 1, 254])
  writeFileSync(join(handle.id, 'package', 'table.bin'), binary)
  appendFileSync(join(handle.id, 'source.py'), 'y = 2\n')
  const status = () =>
    execFileSync('git', ['-C', handle.id, 'status', '--porcelain'], { encoding: 'utf8' })
  const before = status()
  // Only what was sent to the evaluator matters here, not what became of it.
  await environment.score(task, handle).catch(() => {})
  const [sent] = JSON.parse(readFileSync(join(root, 'predictions.json'), 'utf8')) as Array<{
    model_patch: string
  }>
  const files = [...(sent?.model_patch ?? '').matchAll(/^diff --git a\/(\S+)/gm)]
  assert.deepEqual(
    files.map(([, path]) => path),
    ['package/new.py', 'package/table.bin', 'source.py'],
  )
  assert.equal(status(), before)
  await environment.close(handle)
  // The evaluator applies the patch to a fresh checkout.
  const fresh = await environment.open(task)
  execFileSync('git', ['-C', fresh.id, 'apply', '-'], { input: sent?.model_patch ?? '' })
  assert.equal(readFileSync(join(fresh.id, 'source.py'), 'utf8'), 'x = 1\ny = 2\n')
  assert.deepEqual(readFileSync(join(fresh.id, 'package', 'table.bin')), binary)
  await environment.close(fresh)
})

it('SWE-bench refuses a harness that cannot grade its dataset, before any work', async () => {
  await swe
  const { createSweBenchEnvironment } = await import('./swe-bench-env')
  const { createSweBenchAdapter } = await import('./benchmarks/swe-bench')
  writeFileSync(join(root, 'version'), '5.0.2')
  const refusal = /swebench 5\.0\.2 cannot grade .+; install swebench==4\.1\.0$/
  await assert.rejects(createSweBenchEnvironment(1), refusal)
  const { preflight } = createSweBenchAdapter().runtime
  await assert.rejects(async () => preflight?.(), refusal)
  writeFileSync(join(root, 'version'), '4.1.0')
  await preflight?.()
})

it('the Lean verifier rejects a proof only when Lean ran', async () => {
  program('docker', `[ "$1" = run ] && { echo "exit $LEAN_FIXTURE_EXIT" >&2; exit "$LEAN_FIXTURE_EXIT"; }; exit 0`)
  process.env.PATH = `${root}${delimiter}${process.env.PATH ?? ''}`
  const { leanCheck } = await import('./examples/lean-verify')
  process.env.LEAN_FIXTURE_EXIT = '1'
  assert.equal((await leanCheck('theorem t : True', 'nope')).passed, false)
  process.env.LEAN_FIXTURE_EXIT = '125'
  await assert.rejects(leanCheck('theorem t : True', 'trivial'), /Lean verifier did not run/)
})
