// Flow graph check nodes -> real /bin/sh processes in the run's working directory; no model.

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { scanMaterializedWorkspaceManifest } from '../../src/candidate-execution/artifacts'
import { contentAddress } from '../../src/durable/content-address'
import { parseCommittedJsonLines } from '../../src/durable/jsonl-file'
import { loadSpawnForest } from '../../src/durable/spawn-journal/spawn-forest'
import type { IsolatedCheckOutputEvidence } from '../../src/runtime/isolated-checker'
import { createPrivateCasArtifactPort } from '../../src/runtime/private-cas'
import { runGraph } from '../../src/runtime/supervise/graph'
import { graphWorkspace, loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import {
  createFileRunContext,
  createInMemoryRunContext,
} from '../../src/runtime/supervise/run-context'
import { validateStoredGraph } from '../../src/runtime/supervise/stored-graph-validation'
import { parseWorkerToolTraceArtifact } from '../../src/runtime/supervise/trace-evidence'
import { projectTopGraphRoutes, serveTopWeb, type TopSnapshotFrame } from '../../src/tui'

const run = promisify(execFile)

const yaml = `
graph: check-loop
workspace: cwd
params:
  target: { type: integer, default: 2 }
nodes:
  - id: build
    check:
      command: 'echo "token=$GITHUB_TOKEN" >&2; n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; echo "{\\"count\\": $n}"'
      secrets: [GITHUB_TOKEN]
  - id: verify
    check:
      command: 'echo "count=$(cat count) target=\${params.target}"; test "$(cat count)" -ge \${params.target}'
  - id: report
    check:
      command: 'grep -q "\\"pass\\":true" "$GRAPH_EVIDENCE/verify.json" && cat "$GRAPH_EVIDENCE/build.json"'
entry: [build]
edges:
  - { kind: routes, from: build, to: verify, directive: { surface: delegates/worker-brief, version: 1 } }
  - kind: routes
    from: verify
    to: build
    when: { pointer: /pass, equals: false }
    maxTraversals: 3
    directive: { surface: delegates/worker-brief, version: 1 }
  - kind: routes
    from: verify
    to: report
    when: { pointer: /pass, equals: true }
    evidence: [build]
    directive: { surface: delegates/worker-brief, version: 1 }
budget: { maxIterations: 20 }
check: { node: report, pointer: /pass, equals: true }
`

it('runs check nodes, loops on /pass=false, and hands evidence to a downstream check', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-nodes-'))
  try {
    const loaded = await loadGraphFile(join(directory, 'check-loop.yaml'), { source: yaml })
    expect(validateStoredGraph(loaded.graph).digest).toBe(loaded.graph.digest)
    expect(loaded.graph.workspace).toBe('cwd')
    expect(loaded.graph.nodes[0]).toEqual({
      id: 'build',
      profile: { name: 'build' },
      check: {
        command: expect.stringContaining('echo $n > count'),
        secrets: ['GITHUB_TOKEN'],
      },
    })
    const cwd = await graphWorkspace(loaded.graph, { cwd: join(directory, 'work'), runId: 'x' })
    await mkdir(cwd)
    const runDir = join(directory, 'run')
    process.env.GITHUB_TOKEN = 'ghs_check_node_proof_secret'
    const result = await runGraph(graphFromStored(loaded.graph), {
      backend: { backend: 'bridge', bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
      runDir,
      runId: 'check-loop',
      driverRetry: { enabled: false },
    })
    expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
    // build ran twice: verify failed at count 1, the /pass=false route looped back, then passed.
    expect((await readFile(join(cwd, 'count'), 'utf8')).trim()).toBe('2')
    if (result.result.kind === 'winner') {
      const report = (result.result.out as { report: Record<string, unknown> }).report
      expect(report).toMatchObject({ pass: true, exitCode: 0, json: { json: { count: 2 } } })
      expect(report.output).toContain('{"pass":true')
    }
    const routed = result.ledger.filter((row) => row.kind === 'routes').map((row) => row.to)
    expect(routed).toEqual(['build', 'verify', 'build', 'verify', 'report'])
    const file = join(runDir, 'command-checks.jsonl')
    const receipts = parseCommittedJsonLines<Record<string, unknown>>(
      await readFile(file, 'utf8'),
      file,
    )
    expect(receipts.map((row) => [row.nodeName, row.exitCode])).toEqual([
      ['build', 0],
      ['verify', 1],
      ['build', 0],
      ['verify', 0],
      ['report', 0],
    ])
    expect(receipts[1]).toMatchObject({ valid: false, output: 'count=1 target=2\n' })
    const context = createFileRunContext(runDir)
    const forest = await loadSpawnForest(context.journal, 'check-loop')
    const checks = forest.nodes.filter((node) => node.runtime === 'graph-check')
    expect(checks.map((node) => node.providerModel)).toEqual(
      receipts.map(() => ({ status: 'known', attempts: [], models: [] })),
    )
    for (const row of receipts) {
      const { binding, checkDigest, nodeId, attemptId, exitCode } = row
      const check = checks.find((node) => node.id === nodeId)!
      const receiptDigest = contentAddress(row)
      const hash = contentAddress({ binding, checkDigest, nodeId, attemptId }).slice(7, 31)
      const staged = await scanMaterializedWorkspaceManifest(join(runDir, 'graph-evidence', hash))
      const inputDigest = canonicalCandidateDigest(staged)
      const transcriptDigest = contentAddress(row.output)
      expect(row.observation).toMatchObject({ transport: 'local', inputDigest, transcriptDigest })
      expect(check.materialization).toMatchObject({
        status: 'known',
        backend: 'graph-check',
        execution: { kind: 'graph-check-receipt', id: receiptDigest },
        model: { status: 'unknown' },
        resources: { status: 'unknown' },
      })
      expect(check.executionBindings).toMatchObject([
        { status: 'known', attemptId, descriptor: { disposition: 'executed', receiptDigest } },
      ])
      expect(check.trace).toMatchObject({ status: 'available', spanCount: 1 })
      if (check.trace?.status !== 'available') throw new Error('missing command trace')
      const ref = check.trace.traceRef
      const { spans } = parseWorkerToolTraceArtifact(await context.blobs.get(ref), ref)
      expect(spans).toMatchObject([
        {
          toolName: 'graph-check',
          status: row.valid ? 'ok' : 'error',
          attributes: { toolCallId: attemptId, exitCode },
          args: { checkDigest, binding, transport: 'local', inputDigest },
          result: { receiptDigest, transcriptDigest, outputTruncated: false },
        },
      ])
      const visible = JSON.stringify([spans, check.materialization, check.executionBindings])
      expect(visible).not.toContain(directory)
      expect(visible).not.toContain('GITHUB_TOKEN')
      expect(visible).not.toContain('ghs_check_node_proof_secret')
    }
    expect(result.result.providerModel).toMatchObject({ status: 'unknown', models: [] })
    // A resolved secret never leaves the check: not in a receipt, not in downstream evidence.
    const journal = await readFile(file, 'utf8')
    expect(journal).not.toContain('ghs_check_node_proof_secret')
    expect(receipts[0]?.output).toContain('token=[redacted:GITHUB_TOKEN]')
    if (result.result.kind === 'winner')
      expect(JSON.stringify(result.result.out)).toContain('[redacted:GITHUB_TOKEN]')

    const fresh = await graphWorkspace(
      { workspace: 'fresh' },
      { cwd, runId: 'check-loop', root: join(directory, 'workspaces') },
    )
    expect(fresh).toBe(join(directory, 'workspaces', 'check-loop'))
    await expect(
      loadGraphFile(join(directory, 'rooted.yaml'), {
        source: yaml.replace('entry: [build]\n', ''),
      }),
    ).rejects.toThrow('check nodes run only in a flow graph')
    await expect(
      loadGraphFile(join(directory, 'mixed.yaml'), {
        source: yaml.replace('  - id: report\n', '  - id: report\n    seat: codex\n'),
      }),
    ).rejects.toThrow('takes no profile, seat, needs or budget')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)

it('runs a local check when a declared secret is absent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-optional-secret-'))
  const previous = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    const loaded = await loadGraphFile(join(directory, 'optional.yaml'), {
      source: `
graph: check-optional-secret
workspace: cwd
nodes:
  - id: intake
    check:
      command: 'test -z "$GITHUB_TOKEN" && echo "{\\"ok\\":true}"'
      secrets: [GITHUB_TOKEN]
entry: [intake]
edges: []
budget: { maxIterations: 4 }
check: { node: intake, pointer: /pass, equals: true }
`,
    })
    const cwd = await graphWorkspace(loaded.graph, {
      cwd: join(directory, 'work'),
      runId: 'optional',
    })
    await mkdir(cwd)
    const result = await runGraph(graphFromStored(loaded.graph), {
      backend: { backend: 'bridge', bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
      runDir: join(directory, 'run'),
      runId: 'check-optional-secret',
      driverRetry: { enabled: false },
    })
    expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)

it('retains fresh logs from repeated local checks and refuses unchanged stale output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-output-local-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const source = `
graph: local-output
nodes:
  - id: verify
    check:
      command: 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; echo attempt=$n > verification.log; test $n -ge 2'
      outputs: { paths: [verification.log], maxFileBytes: 1024, maxTotalBytes: 1024 }
entry: [verify]
edges:
  - { kind: routes, from: verify, to: verify, when: { pointer: /pass, equals: false }, maxTraversals: 1, directive: { surface: delegates/worker-brief, version: 1 } }
  - { kind: routes, from: verify, to: { finish: checked }, when: { pointer: /pass, equals: true }, directive: { surface: delegates/worker-brief, version: 1 } }
budget: { maxIterations: 4 }
check: { node: verify, pointer: /pass, equals: true }
`
  const loaded = await loadGraphFile(join(directory, 'local.yaml'), { source })
  const options = {
    backend: { backend: 'bridge' as const, bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
    runDir: join(directory, 'run'),
    runId: 'local-output',
    driverRetry: { enabled: false },
  }
  expect(() => runGraph(graphFromStored(loaded.graph), options)).toThrow(
    'outputs require checkArtifacts',
  )
  await expect(readFile(join(cwd, 'verification.log'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const path of ['../private.log', '.git/config', '*.log'])
    await expect(
      loadGraphFile(join(directory, 'unsafe.yaml'), {
        source: source.replace('paths: [verification.log]', `paths: [${JSON.stringify(path)}]`),
      }),
    ).rejects.toThrow('portable relative files')
  const checkArtifacts = createPrivateCasArtifactPort(
    join(options.runDir, 'artifacts'),
    'local-output',
  )
  const result = await runGraph(graphFromStored(loaded.graph), { ...options, checkArtifacts })
  expect(result.result.kind).toBe('winner')
  const file = join(options.runDir, 'command-checks.jsonl')
  const receipts = parseCommittedJsonLines<{
    valid: boolean
    outputs: IsolatedCheckOutputEvidence
  }>(await readFile(file, 'utf8'), file)
  expect(receipts).toMatchObject([
    { valid: false, outputs: { status: 'retained' } },
    { valid: true, outputs: { status: 'retained' } },
  ])
  const stale = await loadGraphFile(join(directory, 'stale.yaml'), {
    source: source
      .replace(/command: '[^\n]*'/, "command: 'true'")
      .replace(
        'check: { node: verify, pointer: /pass, equals: true }',
        'check: { node: verify, pointer: /outputs/status, equals: incomplete }',
      )
      .replace(/edges:[\s\S]*?budget:/, 'edges: []\nbudget:'),
  })
  const staleResult = await runGraph(graphFromStored(stale.graph), {
    ...options,
    runId: 'stale-output',
    runDir: join(directory, 'stale-run'),
    checkArtifacts,
  })
  expect(staleResult.result.kind).toBe('winner')
  expect(JSON.stringify(staleResult.result)).toContain('capture-failed')
  await rm(cwd, { recursive: true })
  const logs = await Promise.all(
    receipts.map(async (receipt) =>
      Buffer.from(await checkArtifacts.read(receipt.outputs.files[0]!.artifact)).toString(),
    ),
  )
  expect(logs).toEqual(['attempt=1\n', 'attempt=2\n'])
  const web = await serveTopWeb({ roots: [options.runDir], workflowTitle: 'Proof & "review" <1>' })
  onTestFinished(() => web.close())
  const page = await fetch(web.url).then((res) => res.text())
  expect(page).toContain('data-workflow-title="Proof &amp; &quot;review&quot; &lt;1&gt;"')
  const { snapshots } = (await fetch(new URL('api/top', web.url)).then((res) =>
    res.json(),
  )) as TopSnapshotFrame
  const run = snapshots[0]!.supervisors[0]!
  const attempts = run.workers.filter((worker) => worker.runtime === 'graph-check')
  expect(run.routes).toEqual([
    { from: 'entry', to: 'verify', id: attempts[0]!.id, sources: [] },
    { from: 'verify', to: 'verify', id: attempts[1]!.id, sources: [attempts[0]!.id] },
  ])
  expect(run.checks?.map((check) => check.pass)).toEqual([false, true])
  for (const [index, check] of run.checks!.entries()) {
    const artifact = check.outputs!.files[0]!
    expect(artifact.path).toBe('verification.log')
    expect(artifact.artifact).not.toHaveProperty('locator')
    const response = await fetch(new URL(`api/top/artifacts/${artifact.artifactId}`, web.url))
    expect(await response.text()).toEqual(logs[index])
  }
  expect((await fetch(new URL(`api/top/artifacts/${'0'.repeat(64)}`, web.url))).status).toBe(404)
}, 60_000)

it('binds a retry and its concurrent audit to the same failed attempt on replay', async () => {
  const runId = 'retry-with-audit'
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-audit-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const runDir = join(directory, 'run')
  const { graph } = await loadGraphFile(join(directory, 'audit.yaml'), {
    source: `
graph: retry-with-audit
nodes:
  - id: verify
    check: { command: 'test -s manifest || { echo recovered > manifest; exit 1; }' }
  - id: audit
    check:
      command: |
        grep -q '"pass":false' "$GRAPH_EVIDENCE/verify.json"
  - id: read
    check: { command: 'grep -q recovered manifest' }
entry: [verify]
edges:
  - { kind: routes, from: verify, to: [verify, audit], when: { pointer: /pass, equals: false }, evidence: [verify], maxTraversals: 1, directive: { surface: delegates/worker-brief, version: 1 } }
  - { kind: routes, from: verify, to: read, when: { pointer: /pass, equals: true }, directive: { surface: delegates/worker-brief, version: 1 } }
budget: { maxIterations: 8 }
check: { node: read, pointer: /pass, equals: true }
`,
  })
  const { result } = await runGraph(graphFromStored(graph), {
    backend: { backend: 'bridge', bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
    runDir,
    runId,
    driverRetry: { enabled: false },
  })
  expect(result.kind).toBe('winner')
  const forest = await loadSpawnForest(createFileRunContext(runDir).journal, runId)
  const routes = projectTopGraphRoutes(forest)
  const [failed, retry] = routes
  expect(routes.map(({ to, sources }) => [to, sources])).toEqual([
    ['verify', []],
    ['verify', [failed!.id]],
    ['audit', [failed!.id]],
    ['read', [retry!.id]],
  ])
  // Older runs did not retain source IDs. Recover only from the original fork declaration.
  const legacy = JSON.parse(
    JSON.stringify(forest, (key, value) => (key === 'sourceWorkers' ? undefined : value)),
  )
  expect(projectTopGraphRoutes(legacy, graph)).toEqual(routes)
  expect(projectTopGraphRoutes(legacy).find(({ to }) => to === 'audit')?.sources).toEqual([])
}, 60_000)

it('passes hostile trigger strings as structured input and binds local resume to that exact event', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-trigger-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const source = `
graph: literal-trigger
nodes:
  - id: intake
    check:
      command: 'cat "$GRAPH_INPUT" > received.json; echo ran >> count'
entry: [{ node: intake, task: { hello: world } }]
edges: []
budget: { maxIterations: 2 }
check: { node: intake, pointer: /pass, equals: true }
`
  const loaded = await loadGraphFile(join(directory, 'trigger.yaml'), { source })
  const trigger = { body: `$(touch escaped); "quoted"\n\${HOME}`, deliveryId: 'event-1' }
  const options = {
    backend: { backend: 'bridge' as const, bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
    runDir: join(directory, 'run'),
    runId: 'literal-trigger',
    trigger,
  }
  const graph = graphFromStored(loaded.graph)
  expect((await runGraph(graph, options)).result.kind).toBe('winner')
  const run = { id: options.runId, executions: [] }
  expect(JSON.parse(await readFile(join(cwd, 'received.json'), 'utf8'))).toEqual({
    task: { hello: 'world' },
    trigger,
    run,
  })
  await expect(readFile(join(cwd, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await runGraph(graph, { ...options, resume: true })).result.kind).toBe('winner')
  await expect(
    runGraph(graph, { ...options, resume: true, trigger: { ...trigger, deliveryId: 'event-2' } }),
  ).rejects.toThrow(/taskDigest|different task/)
  // Restore only the driver's committed check file. There is no settled graph or journal to
  // short-circuit execution. The new attempt must carry the original receipt without a tool call.
  const restored = join(directory, 'restored')
  const file = 'command-checks.jsonl'
  const original = await readFile(join(options.runDir, file), 'utf8')
  await mkdir(restored)
  await writeFile(join(restored, file), original)
  const [receipt] = parseCommittedJsonLines<Record<string, unknown>>(original, file)
  expect((await runGraph(graph, { ...options, runDir: restored })).result.kind).toBe('winner')
  const { journal } = createFileRunContext(restored)
  const forest = await loadSpawnForest(journal, options.runId)
  const [node] = forest.nodes.filter((n) => n.runtime === 'graph-check')
  const [binding] = node!.executionBindings!
  expect(binding).toMatchObject({
    status: 'known',
    descriptor: { disposition: 'replay', receiptDigest: contentAddress(receipt) },
  })
  expect(binding!.attemptId).not.toBe(receipt!.attemptId)
  expect(node!.trace).toEqual({ status: 'unavailable', reason: 'no-tool-spans-captured' })
  expect(await readFile(join(restored, file), 'utf8')).toBe(original)
  expect(await readFile(join(cwd, 'count'), 'utf8')).toBe('ran\n')
  const changed = join(directory, 'different-task')
  await mkdir(changed)
  await writeFile(join(changed, file), original)
  const next = await loadGraphFile(join(directory, 'trigger.yaml'), {
    source: source.replace('hello: world', 'hello: again'),
  })
  expect(
    (await runGraph(graphFromStored(next.graph), { ...options, runDir: changed })).result.kind,
  ).toBe('winner')
  expect(JSON.parse(await readFile(join(cwd, 'received.json'), 'utf8'))).toEqual({
    task: { hello: 'again' },
    trigger,
    run,
  })
  expect(await readFile(join(cwd, 'count'), 'utf8')).toBe('ran\nran\n')
}, 60_000)

/** Run one box check node against a Sandbox HTTP peer. The peer runs the box's `find` for real over
 *  the uploaded tree. Unless `tear` is set it refuses the check's `/bin/sh` the way the box's sidecar
 *  refuses an executable it cannot start; with `tear` it runs it, and ends each process's first
 *  log stream before its exit event, as a dropped connection does. */
async function boxCheck(
  runtimeField: string,
  tear = false,
  capture?: {
    exit: number
    missing?: boolean
    refuseDelete?: boolean
    trigger?: Record<string, unknown>
  },
) {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-runtime-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'box')
  const creates: Record<string, unknown>[] = []
  const requests: string[] = []
  const ran: { stdout: string; exitCode: number }[] = []
  const torn = new Set<number>()
  const box = {
    id: 'sandbox-check-box',
    status: 'running',
    createdAt: new Date(0).toISOString(),
    filesystemIncarnationId: '11111111-1111-4111-8111-111111111111',
    filesystemIncarnationProvenance: 'fresh',
    filesystemIncarnationReadiness: 'ready',
    resources: { cpuCores: 8, memoryMB: 12288, diskGB: 10 },
    egressPolicy: { mode: 'blocked' },
    createReceipt: {
      outcome: 'created',
      idempotencyKeyApplied: true,
      ownerContext: 'isolated',
      injectedSecrets: [],
    },
  }
  const answer = async (method: string, path: string, body: Buffer, type = '') => {
    const self = `/v1/sandboxes/${box.id}`
    const runtime = `${self}/runtime`
    if (path === '/v1/me') {
      const id = 'cust_graph_owner'
      const me = { customer_id: id, billing_owner_id: id, api_key_id: null }
      return { data: { ...me, billing_delegation_authorized: false }, success: true }
    }
    if (method === 'POST' && path === '/v1/sandboxes') {
      creates.push(JSON.parse(body.toString('utf8')))
      return box
    }
    if (path === self) {
      if (method === 'DELETE') {
        if (capture?.refuseDelete) return { status: 409, body: { error: 'box still busy' } }
        await rm(root, { recursive: true, force: true })
        return { outcome: 'destroyed' }
      }
      return box
    }
    if (path === `${self}/stop`) {
      box.status = 'stopped'
      return box
    }
    if (path === `${runtime}/fs/upload-dir`) {
      const form = await new Response(body, { headers: { 'content-type': type } }).formData()
      const archive = form.get('archive') as Blob
      const into = join(root, String(form.get('path')))
      await mkdir(into, { recursive: true })
      await writeFile(join(directory, 'upload.tar.gz'), Buffer.from(await archive.arrayBuffer()))
      await run('tar', ['-xzf', join(directory, 'upload.tar.gz'), '-C', into])
      return { success: true }
    }
    if (path === `${runtime}/process/spawn`) {
      const spawn = JSON.parse(body.toString('utf8'))
      if (spawn.executable === '/bin/sh' && !tear) {
        const message = 'Command setup failed (identity, cwd or exec): ENOENT'
        return { status: 500, body: { success: false, error: { code: 'SPAWN_FAILED', message } } }
      }
      const args = [...spawn.args]
      if (spawn.executable === '/usr/bin/python3') args[4] = join(root, args[4])
      const done = await run(spawn.executable, args, {
        cwd: spawn.cwd ? join(root, spawn.cwd) : root,
        env: { ...process.env, ...spawn.env },
      }).then(
        (out) => ({ stdout: out.stdout, exitCode: 0 }),
        (error: { stdout: string; code: number }) => ({
          stdout: error.stdout,
          exitCode: error.code,
        }),
      )
      ran.push(done)
      // Artifact capture uses stdout/stderr file streams; the fixture tears command logs only.
      if (spawn.executable === '/usr/bin/python3') torn.add(ran.length)
      return { data: { pid: ran.length } }
    }
    const pid = Number(/\/process\/(\d+)/.exec(path)?.[1])
    if (path.endsWith('/logs')) {
      const output = `event: stdout\ndata: ${JSON.stringify({ data: ran[pid - 1]?.stdout, timestamp: 1 })}\n\n`
      if (tear && !torn.has(pid)) return torn.add(pid) && output
      return `${output}event: exit\ndata: {}\n\n`
    }
    if (pid)
      return {
        data: { pid, running: false, exitCode: ran[pid - 1]?.exitCode, startedAt: box.createdAt },
      }
    return { status: 404, body: { error: { code: 'NOT_FOUND', message: path } } }
  }
  const peer = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', async () => {
      const path = new URL(request.url ?? '/', 'http://peer').pathname
      requests.push(`${request.method} ${path}`)
      const type = request.headers['content-type']
      const out = await answer(request.method ?? '', path, Buffer.concat(chunks), type)
      if (typeof out === 'string') {
        response.setHeader('content-type', 'text/event-stream')
        return response.end(out)
      }
      response.setHeader('content-type', 'application/json')
      const failed = 'status' in out && typeof out.status === 'number'
      response.statusCode = failed ? out.status : 200
      response.end(JSON.stringify(failed ? out.body : out))
    })
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        peer.close(() => resolve())
        peer.closeAllConnections()
      }),
  )
  const address = peer.address()
  if (!address || typeof address === 'string') throw new Error('missing local Sandbox peer')
  const loaded = await loadGraphFile(join(directory, 'box.yaml'), {
    source: `
graph: check-box-runtime
workspace: cwd
nodes:
  - id: verify
    check:
      command: '${capture ? `cat "$GRAPH_INPUT" > invocation.json; printf "before=$PROOF_SECRET\\n" > verification.log; head -c 90000 /dev/zero >> verification.log; echo landed; exit ${capture.exit}` : 'echo landed'}'
      environment: agent-container
      resources: { cpuCores: 8, memoryMB: 16384 }${runtimeField}${
        capture
          ? `
      secrets: [PROOF_SECRET]
      outputs:
        paths: [verification.log, invocation.json${capture.missing ? ', missing.log' : ''}]
        maxFileBytes: 100000
        maxTotalBytes: 200000`
          : ''
      }
entry: [verify]
edges: []
budget: { maxIterations: 2 }
check: { node: verify, pointer: /pass, equals: true }
`,
  })
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const context = createInMemoryRunContext()
  const artifacts = createPrivateCasArtifactPort(join(directory, 'cas'), 'graph-check-proof')
  const outcome = await runGraph(graphFromStored(loaded.graph), {
    backend: { backend: 'bridge', bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: '', cwd },
    ...(capture
      ? { runContext: context, checkArtifacts: artifacts }
      : { runDir: join(directory, 'run') }),
    runId: 'check-box-runtime',
    ...(capture?.trigger && { trigger: capture.trigger }),
    driverRetry: { enabled: false },
    checkPlacement: {
      env: { PROOF_SECRET: 'private-check-log-secret' },
      client: new Sandbox({
        apiKey: 'no-live-credentials',
        baseUrl: `http://127.0.0.1:${address.port}`,
        directExec: false,
      }),
    },
  }).catch((error: unknown) => error)
  expect(creates.length).toBeGreaterThan(0)
  for (const body of creates)
    expect(body).toMatchObject({ environment: 'agent-container', ownerContext: 'isolated' })
  const said = outcome instanceof Error ? outcome.message : JSON.stringify(outcome)
  const evidence = []
  for (const event of (await context.journal.loadTree('check-box-runtime')) ?? [])
    if (event.kind === 'execution-evidence') evidence.push(await context.blobs.get(event.outRef))
  return { creates, requests, said, evidence, directory, artifacts }
}

it('a box check node sends its runtime in the Sandbox create, and none when unset', async () => {
  for (const body of (await boxCheck('\n      runtime: firecracker')).creates)
    expect(body.runtime).toBe('firecracker')
  for (const body of (await boxCheck('')).creates) expect(body).not.toHaveProperty('runtime')
}, 60_000)

it('a box that cannot start the check command refuses it and is deleted', async () => {
  const { requests, said } = await boxCheck('')
  expect(said, requests.join('\n')).toContain(
    'check node verify box refused: Command setup failed (identity, cwd or exec): ENOENT',
  )
  expect(requests.filter((line) => line.endsWith('/process/spawn'))).toHaveLength(2)
  expect(requests).toContain('DELETE /v1/sandboxes/sandbox-check-box')
}, 60_000)

it('a box check whose log stream ends before its exit reads the retained output again', async () => {
  const { requests, said } = await boxCheck('', true)
  expect(said, requests.join('\n')).not.toContain('refused')
  expect(said).toContain('"kind":"winner"')
  expect(said).toContain('landed')
  expect(requests.filter((line) => line.endsWith('/process/2/logs'))).toHaveLength(2)
}, 60_000)

it('retains complete redacted check logs in run evidence after cloud cleanup on success and failure', async () => {
  for (const exit of [0, 7]) {
    const trigger = { body: `$(touch escaped); "quoted"\n\${HOME}`, deliveryId: `event-${exit}` }
    const result = await boxCheck('', true, { exit, trigger })
    expect(result.requests).toContain('DELETE /v1/sandboxes/sandbox-check-box')
    const receipt = result.evidence
      .map(
        (value) =>
          (
            value as {
              graphCheckReceipt?: {
                exitCode: number
                valid: boolean
                outputs: IsolatedCheckOutputEvidence
                box: { sandboxId: string; inputDigest: string }
              }
            }
          ).graphCheckReceipt,
      )
      .find(Boolean)!
    expect(receipt).toMatchObject({
      exitCode: exit,
      valid: exit === 0,
      outputs: { status: 'retained', missing: [] },
      observation: {
        transport: 'sandbox',
        inputDigest: receipt.outputs.inputDigest,
        grantedMemoryMB: 12288,
      },
      box: { sandboxId: 'sandbox-check-box', inputDigest: receipt.outputs.inputDigest },
    })
    const { nodes } = JSON.parse(result.said).result.tree
    const applied = nodes.find((node: { runtime: string }) => node.runtime === 'graph-check')
      .materialization.resources
    expect(applied).toMatchObject({ status: 'known', memoryMb: 12288, origin: 'reported' })
    expect(applied).not.toHaveProperty('cpu')
    const reopened = createPrivateCasArtifactPort(
      join(result.directory, 'cas'),
      'graph-check-proof',
    )
    const bytes = Buffer.from(await reopened.read(receipt.outputs.files[0]!.artifact))
    expect(bytes.toString('utf8')).toBe(`before=[redacted:PROOF_SECRET]\n${'\0'.repeat(90000)}`)
    const input = JSON.parse(
      Buffer.from(await reopened.read(receipt.outputs.files[1]!.artifact)).toString(),
    )
    expect(input.trigger).toEqual(trigger)
    expect(JSON.stringify(result.evidence)).not.toContain('private-check-log-secret')
    expect(result.said).not.toContain('private-check-log-secret')
    expect(result.said).not.toContain('"sandboxId"')
  }
}, 60_000)

it('keeps the verified input when a successful check cannot release its sandbox', async () => {
  const result = await boxCheck('', true, { exit: 0, refuseDelete: true })
  expect(result.requests).toContain('DELETE /v1/sandboxes/sandbox-check-box')
  const receipt = result.evidence
    .map(
      (e) =>
        (e as { graphCheckReceipt?: { outputs: IsolatedCheckOutputEvidence } }).graphCheckReceipt,
    )
    .find(Boolean)!
  expect(receipt).toMatchObject({
    exitCode: 0,
    valid: false,
    nativeValid: false,
    outputs: { status: 'retained' },
    observation: { transport: 'sandbox', inputDigest: receipt.outputs.inputDigest },
  })
  expect(receipt.outputs.inputDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
  expect(result.said).toContain('"kind":"no-winner"')
}, 60_000)

it('records incomplete retention as a failed check and keeps private recovery custody out of routed output', async () => {
  const result = await boxCheck('', true, { exit: 0, missing: true })
  const receipt = result.evidence
    .map(
      (value) =>
        (
          value as {
            graphCheckReceipt?: {
              valid: boolean
              outputs: IsolatedCheckOutputEvidence
            }
          }
        ).graphCheckReceipt,
    )
    .find(Boolean)!
  expect(receipt).toMatchObject({
    valid: false,
    outputs: {
      status: 'incomplete',
      missing: [{ path: 'missing.log', reason: 'missing' }],
      source: { kind: 'sandbox', sandboxId: 'sandbox-check-box', state: 'stopped' },
    },
  })
  expect(result.requests).not.toContain('DELETE /v1/sandboxes/sandbox-check-box')
  expect(result.said).not.toContain('"source"')
}, 60_000)

it('resumes an interrupted command check when the host supplies a model recovery executor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'interrupted-graph-check-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'work'))
  await writeFile(
    join(directory, 'checks.yaml'),
    `
graph: interrupted-check
workspace: cwd
nodes:
  - id: publish
    check: { command: 'echo publish >> publishes' }
  - id: verify
    check:
      command: 'if [ ! -f started ]; then touch started; kill -KILL "$(cat first-pid)"; exit 1; fi; echo verified'
entry: [publish]
edges:
  - { kind: routes, from: publish, to: verify, directive: { surface: delegates/worker-brief, version: 1 } }
budget: { maxIterations: 10 }
check: { node: verify, pointer: /pass, equals: true }
`,
  )
  const child = [
    '--import',
    'tsx',
    'tests/integration/fixtures/interrupted-graph-check.ts',
    directory,
  ]
  const options = { timeout: 60_000 }
  await expect(
    run(process.execPath, [...child, 'start'], options),
    'the first process must reach and interrupt the verify check',
  ).rejects.toMatchObject({ signal: 'SIGKILL' })
  await run(process.execPath, [...child, 'resume'], options).catch((error) => {
    throw new Error('the replacement process did not recover the interrupted verify check', {
      cause: error,
    })
  })
  expect(await readFile(join(directory, 'work', 'publishes'), 'utf8')).toBe('publish\n')
  const receipts = join(directory, 'run', 'command-checks.jsonl')
  expect(
    parseCommittedJsonLines<{ nodeName: string; exitCode: number }>(
      await readFile(receipts, 'utf8'),
      receipts,
    ).map(({ nodeName, exitCode }) => [nodeName, exitCode]),
  ).toEqual([
    ['publish', 0],
    ['verify', 0],
  ])
  const context = createFileRunContext(join(directory, 'run'))
  const forest = await loadSpawnForest(context.journal, 'interrupted-check')
  const routes = projectTopGraphRoutes(forest)
  expect(routes.map(({ to, sources }) => [to, sources])).toEqual([
    ['publish', []],
    ['verify', [routes[0]!.id]],
  ])
}, 125_000)

async function interruptibleCheck() {
  const directory = await mkdtemp(join(tmpdir(), 'committed-graph-check-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  await writeFile(
    join(directory, 'checks.yaml'),
    `
graph: interrupted-check
workspace: cwd
nodes:
  - id: publish
    check: { command: 'echo publish >> publishes' }
entry: [publish]
edges: []
budget: { maxIterations: 2 }
check: { node: publish, pointer: /pass, equals: true }
`,
  )
  const runner = (phase: string) =>
    run(
      process.execPath,
      [
        '--import',
        'tsx',
        'tests/integration/fixtures/interrupted-graph-check.ts',
        directory,
        phase,
      ],
      { timeout: 60_000 },
    )
  const runDir = join(directory, 'run')
  const file = join(runDir, 'command-checks.jsonl')
  return { cwd, file, runDir, runner }
}

it('resumes a committed command binding after a driver kill and refuses a changed receipt', async () => {
  const { cwd, file, runDir, runner } = await interruptibleCheck()
  for (const corrupt of [false, true]) {
    await expect(runner('after-binding')).rejects.toMatchObject({ signal: 'SIGKILL' })
    const original = await readFile(file, 'utf8')
    const receipt = JSON.parse(original)
    const events = async () =>
      (await createFileRunContext(runDir).journal.loadTree('interrupted-check'))!.filter(
        (e) => e.id === receipt.nodeId,
      )
    const before = await events()
    expect(before.at(-1)?.kind).toBe('execution-bound')
    expect(before.filter((e) => e.kind === 'materialized')).toHaveLength(1)
    if (corrupt) {
      await writeFile(file, `${JSON.stringify({ ...receipt, output: 'changed' })}\n`)
      await expect(runner('resume')).rejects.toThrow(
        /committed check receipt is missing or changed/,
      )
      expect(await readFile(join(cwd, 'publishes'), 'utf8')).toBe('publish\npublish\n')
    } else {
      await runner('resume')
      const after = await events()
      const bindings = after.filter((e) => e.kind === 'execution-bound').map((e) => e.binding)
      expect(after.filter((e) => e.kind === 'materialized')).toEqual(
        before.filter((e) => e.kind === 'materialized'),
      )
      expect(bindings).toMatchObject(
        ['executed', 'replay'].map((disposition) => ({
          status: 'known',
          descriptor: { disposition, receiptDigest: contentAddress(receipt) },
        })),
      )
      expect(bindings[0]!.attemptId).not.toBe(bindings[1]!.attemptId)
      expect(await readFile(file, 'utf8')).toBe(original)
      expect(await readFile(join(cwd, 'publishes'), 'utf8')).toBe('publish\n')
      await rm(runDir, { recursive: true })
    }
  }
}, 245_000)

it('keeps a committed check binding when the first attempt reported no profile', async () => {
  const { cwd, file, runDir, runner } = await interruptibleCheck()
  // Fail staging before the first command, leaving the node's immutable profile unknown.
  await mkdir(runDir)
  const staging = join(runDir, 'graph-evidence')
  await writeFile(staging, 'blocked')
  await expect(runner('after-failure')).rejects.toMatchObject({ signal: 'SIGKILL' })
  await rm(staging)
  await expect(runner('resume-after-binding')).rejects.toMatchObject({ signal: 'SIGKILL' })
  const receipt = JSON.parse(await readFile(file, 'utf8'))
  const events = (await createFileRunContext(runDir).journal.loadTree('interrupted-check'))!.filter(
    (event) => event.id === receipt.nodeId,
  )
  expect(events.filter((event) => event.kind === 'materialized')).toMatchObject([
    { receipt: { status: 'unknown' } },
  ])
  expect(events.at(-1)).toMatchObject({
    kind: 'execution-bound',
    binding: { status: 'known', descriptor: { receiptDigest: contentAddress(receipt) } },
  })
  await rm(file)
  await expect(runner('resume')).rejects.toThrow(/committed check receipt is missing or changed/)
  expect(await readFile(join(cwd, 'publishes'), 'utf8')).toBe('publish\n')
}, 185_000)
