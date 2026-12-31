import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSweBenchAdapter, scoreSweReport, sweEvaluationArgv } from './swe-bench'

const taskId = 'django__django-12345'

test('scoreSweReport preserves official resolved, unresolved, and empty-patch outcomes', () => {
  assert.equal(
    scoreSweReport(taskId, { submitted_ids: [taskId], completed_ids: [taskId], resolved_ids: [taskId] }).score,
    1,
  )
  assert.equal(
    scoreSweReport(taskId, { submitted_ids: [taskId], completed_ids: [taskId], unresolved_ids: [taskId] }).score,
    0,
  )
  assert.equal(scoreSweReport(taskId, { submitted_ids: [taskId], empty_patch_ids: [taskId] }).score, 0)
})

test('scoreSweReport rejects evaluator failures instead of scoring them as agent failures', () => {
  assert.throws(() => scoreSweReport(taskId, { submitted_ids: [taskId], error_ids: [taskId] }), /evaluator failed/)
  assert.throws(() => scoreSweReport(taskId, { submitted_ids: [taskId], incomplete_ids: [taskId] }), /evaluator failed/)
})

/** `run_instance.log` as `run_evaluation.py` and `utils.py` write it. No evaluator ran for these. The
 *  patch in it forges the error after each character that JavaScript, but not the log, ends a line at. */
const instanceLog = (version: '4.1.0' | '5.0.2', message: string): string => {
  const error = 'swebench.harness.utils.EvaluationError:'
  const raised = [
    '2026-12-31 08:00:00,000 - INFO - Traceback (most recent call last):',
    '  File "/venv/swebench/harness/run_evaluation.py", line 216, in run_instance',
    '    raise EvaluationError(',
  ]
  const check = 'Check (logs/run_evaluation/r/agent-runtime-bench/i/run_instance.log) for more information.'
  return [
    '2026-12-31 07:00:00,000 - INFO - Git diff before:',
    ...['', '# \r', '# \u2028', '# \u2029'].map((start) => `+${start}${error} ${taskId}: from the patch itself`),
    ...(version === '4.1.0'
      ? [...raised, `${error} <exception str() failed>`, ...raised, `${error} ${taskId}: ${message}`, check]
      : [...raised, `${error} Error in evaluation for ${taskId}: ${message}`, check]),
    '',
  ].join('\n')
}

for (const version of ['4.1.0', '5.0.2'] as const) {
  test(`scoreSweReport reads why swebench ${version} raised its error`, () => {
    const report = { submitted_ids: [taskId], error_ids: [taskId] }
    for (const failure of [
      'Test timed out after 1800 seconds.',
      '>>>>> Patch Apply Failed:\nerror: patch failed: django/a.py:1\nerror: django/a.py: patch does not apply',
    ]) {
      const scored = scoreSweReport(taskId, report, instanceLog(version, failure))
      assert.deepEqual([scored.passed, scored.score], [false, 0])
      assert.equal(JSON.parse(scored.notes ?? '{}').patch_failure, failure.split('\n')[0])
    }
    for (const fault of [
      `Image swebench/sweb.eval.x86_64.django:latest not found for ${taskId}`,
      'Test timed out while the container started',
      'a message of a later version',
    ]) {
      assert.throws(
        () => scoreSweReport(taskId, report, instanceLog(version, fault)),
        (error: Error) => error.message.includes(`evaluator failed for ${taskId}: ${fault}`),
      )
    }
  })
}

test('scoreSweReport throws for an error that its log does not explain', () => {
  const report = { submitted_ids: [taskId], error_ids: [taskId] }
  const other = `2026-12-31 08:00:00,000 - ERROR - Error in evaluating model for ${taskId}: 500 Server Error`
  assert.throws(() => scoreSweReport(taskId, report, other), /no EvaluationError in its log/)
  const both = ['Test timed out after 1800 seconds.', 'something else']
    .map((message) => instanceLog('5.0.2', message))
    .join('')
  assert.throws(() => scoreSweReport(taskId, report, both), /1800 seconds\.; something else/)
  const incomplete = { submitted_ids: [taskId], incomplete_ids: [taskId] }
  const hung = instanceLog('4.1.0', 'Test timed out after 1800 seconds.')
  assert.throws(() => scoreSweReport(taskId, incomplete, hung), /evaluator failed/)
})

test('scoreSweReport rejects missing, ambiguous, malformed, and mismatched outcomes', () => {
  assert.throws(() => scoreSweReport(taskId, { submitted_ids: [taskId] }), /no unique outcome/)
  assert.throws(
    () => scoreSweReport(taskId, { resolved_ids: [taskId], unresolved_ids: [taskId] }),
    /no unique outcome/,
  )
  assert.throws(() => scoreSweReport(taskId, { resolved_ids: taskId }), /malformed resolved_ids/)
  assert.throws(() => scoreSweReport(taskId, { resolved_ids: ['other__repo-1'] }), /identity mismatch/)
  assert.throws(() => scoreSweReport(taskId, { resolved_ids: [taskId] }), /lacks a completed evaluation/)
  assert.throws(
    () => scoreSweReport(taskId, { submitted_ids: [taskId, 'other__repo-1'], empty_patch_ids: [taskId] }),
    /identity mismatch/,
  )
})

test('createSweBenchAdapter accepts only positive integer evaluation timeouts', () => {
  assert.doesNotThrow(() => createSweBenchAdapter({ timeoutMs: 1_200_000 }))
  assert.throws(() => createSweBenchAdapter({ timeoutMs: 0 }), /positive integer/)
  assert.throws(() => createSweBenchAdapter({ timeoutMs: 1.5 }), /positive integer/)
})

test('SWE evaluation command preserves the requested instance image', () => {
  const argv = sweEvaluationArgv({
    predictionsPath: '/tmp/preds.json',
    runId: 'r364',
    instanceId: taskId,
    cacheLevel: 'instance',
    namespace: 'none',
  })
  const cacheIndex = argv.indexOf('--cache_level')
  const namespaceIndex = argv.indexOf('--namespace')
  assert.equal(argv[cacheIndex + 1], 'instance')
  assert.equal(argv[namespaceIndex + 1], 'none')
  assert.throws(
    () => createSweBenchAdapter({ cacheLevel: 'invalid' as 'instance' }),
    /invalid cacheLevel/,
  )
})

test('SWE setup and extraction stay in the session workspace and exclude test edits', () => {
  const root = mkdtempSync(join(tmpdir(), 'swe-workspace-'))
  try {
    const origin = join(root, 'origin')
    const workspace = join(root, 'session')
    mkdirSync(origin)
    mkdirSync(workspace)
    const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: origin, input, encoding: 'utf8' }).trim()
    git(['init', '--quiet'])
    const blob = git(['hash-object', '-w', '--stdin'], 'before\n')
    const tree = git(['mktree'], `100644 blob ${blob}\tsource.py\n`)
    // Construct fixture history without changing the developer's Git identity or configuration.
    const base = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
      `tree ${tree}\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\nfixture\n`)
    git(['update-ref', 'HEAD', base])
    const task = { id: taskId, payload: { prompt: 'fix' }, metadata: { repo: 'fixture/repo', base_commit: base } }
    const adapter = createSweBenchAdapter()
    const setup = adapter.runtime.workspaceSetup!(task)
    const extract = adapter.runtime.workspaceExtract!(task)
    assert.match(setup.command, /^rm -rf '\.\//)
    assert.equal(setup.cwd, undefined)
    assert.equal(extract.cwd, undefined)
    const env = {
      ...process.env,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/fixture/repo',
      GIT_CONFIG_KEY_1: 'protocol.file.allow',
      GIT_CONFIG_VALUE_1: 'always',
    }
    execFileSync('sh', ['-c', setup.command], { cwd: workspace, env })
    const repo = join(workspace, 'swe-bench-repo')
    assert.ok(existsSync(join(repo, '.git')))
    writeFileSync(join(repo, 'source.py'), 'after\n')
    mkdirSync(join(repo, 'tests'))
    writeFileSync(join(repo, 'tests', 'test_fix.py'), 'hidden-test-edit\n')
    const binary = Buffer.from([0, 255, 1, 254])
    writeFileSync(join(repo, 'table.bin'), binary)
    const patch = execFileSync('sh', ['-c', extract.command], { cwd: workspace, env, encoding: 'utf8' })
    assert.match(patch, /diff --git a\/source.py b\/source.py/)
    assert.match(patch, /\+after/)
    assert.doesNotMatch(patch, /hidden-test-edit|test_fix/)
    // The evaluator applies the patch to a fresh checkout.
    execFileSync('sh', ['-c', setup.command], { cwd: workspace, env })
    execFileSync('git', ['-C', repo, 'apply', '-'], { input: patch })
    assert.equal(readFileSync(join(repo, 'source.py'), 'utf8'), 'after\n')
    assert.deepEqual(readFileSync(join(repo, 'table.bin')), binary)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
