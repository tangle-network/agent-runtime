import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, it } from 'node:test'

// An environment throws when its grader could not run. A zero would blame the agent. The graders
// here are local programs: a Python that serves one task and fails to evaluate, and a Docker whose
// exit code the test sets. No network, model or container is used.

const root = realpathSync(mkdtempSync(join(tmpdir(), 'not-scored-')))
after(() => rmSync(root, { recursive: true, force: true }))

const program = (name: string, script: string): string => {
  const file = join(root, name)
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return file
}

it('SWE-bench does not score an artifact when its evaluator fails or its workspace is gone', async () => {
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
  // The interpreter is read when the module loads. GitHub addresses lead to the fixture.
  process.env.AGENT_BENCH_PYTHON = program(
    'python',
    `case "$*" in *load_dataset*) cat '${join(root, 'rows.json')}';; *) echo 'evaluator down' >&2; exit 1;; esac`,
  )
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = `url.file://${root}/.insteadOf`
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/'
  const { createSweBenchEnvironment } = await import('./swe-bench-env')
  const { environment, tasks } = await createSweBenchEnvironment(1)
  const [task] = await tasks(0, 1)
  assert.ok(task)
  const handle = await environment.open(task)
  // Nothing was changed: a zero the agent earned.
  assert.deepEqual(await environment.score(task, handle), { passes: 0, total: 1, errored: 0 })
  appendFileSync(join(handle.id, 'source.py'), 'y = 2\n')
  await assert.rejects(environment.score(task, handle), /evaluator down|swebench/)
  await environment.close(handle)
  await assert.rejects(environment.score(task, handle), /no workspace/)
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
