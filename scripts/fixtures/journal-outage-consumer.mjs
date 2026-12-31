import assert from 'node:assert/strict'
import { execFile, fork, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import { createServer, request as proxyRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'

const [mode, directory, endpoint, fault = 'dispatch'] = process.argv.slice(2)
const kernelModule = process.env.RUNTIME_KERNEL_MODULE ?? '@tangle-network/agent-runtime/kernel'
const durableModule = process.env.RUNTIME_DURABLE_MODULE ?? '@tangle-network/agent-runtime/durable'
const kernel = await import(kernelModule)
const durable = await import(durableModule)
const profile = {
  name: 'retained-local-child',
  harness: 'opencode',
  model: { provider: 'offline', default: 'offline-process' },
}
const runId = 'journal-outage'
// A deadline that passes while no controller runs. The worker finished before the run's deadline or
// after it, only the worker's own time box passed, the worker still runs, its provider reports the
// end but cannot return the result, or an operator cancels while that result is being read. In
// `check-in` the run resumes before the time box: the worker is told at its time box, stays silent
// on connections that hang, and is stopped for that. In `root-turn` the finished turn is the root's
// own and its dispatch was never confirmed: it is not sent again, and the run's result says so. In
// `silent` that dispatch was confirmed, but the provider never answers the read. In `watched` the
// run resumes before its deadline and goes on with that turn, which never answers: a plain timeout.
const late = process.env.RUNTIME_OUTAGE_LATE
const runDeadlineMs = 30000
// The root is stopped by its deadline in these cases, so its own check decides about the result.
// The root's own turn is read back for its finalizer.
const checked =
  late !== undefined && !fault.endsWith(':root') && late !== 'time-box' && late !== 'check-in'
const operator = new AbortController()
let cancelledAt
const rootProfile = { ...profile, name: 'local-controller' }
const controllerProfile = {
  ...rootProfile,
  tools: Object.fromEntries(
    // A manager with a check ends when the check passes, so Runtime refuses it `stop`.
    (checked ? ['spawn_worker'] : ['spawn_worker', 'stop']).map((name) => [
      `agent_runtime_coordination_${name}`,
      true,
    ]),
  ),
}
// Runtime runs no manager with a check but no policy for its next turn. No case gets that far.
const continuation = {
  maxBarren: 1,
  failures: 'off',
  panel: 'off',
  bar: 'off',
  profile: {
    id: 'journal-outage',
    opening: 'The check failed.',
    plan: '',
    rules: '',
    headings: Object.fromEntries(
      ['failures', 'protected', 'changed', 'findings', 'bar', 'plan', 'rules'].map((name) => [
        name,
        '',
      ]),
    ),
  },
}
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const capabilities = {
  create: { runtimeAttachments: { mcp: true } },
  profile: {
    namedProfiles: true,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: true,
    subagents: true,
    resources: { files: true, instructions: true },
    runtimeUpdate: true,
    validation: true,
  },
  workspace: { read: false, write: false, exec: false, git: false, upload: false, download: false },
  branching: { checkpoint: false, fork: false },
  placement: false,
  usage: true,
  confidential: false,
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  sessions: { continue: true, list: true, messages: true },
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
}

if (mode === 'controller') {
  // The integration owns the hang bound. Losing its fixture must stop this controller,
  // but a slow sync during recovery must not preempt the journal's original deadline.
  if (!process.connected) process.exit(1)
  process.once('disconnect', () => process.exit(1))
  process.channel.unref()
  const phase = fault.split(':')[0]
  const faultPoint = fault.split(':')[1]
  const rootOwner = fault.split(':')[2] === 'root'
  const hangs = ['check-in', 'silent', 'watched'].includes(late) && phase === 'resume'
  let watched = false
  // A process-scoped kernel capacity limit is armed by the parent over the provider boundary.
  // Keep the controller alive to report EFBIG and release its claim after the failed write.
  process.on('SIGXFSZ', () => {})
  const rpc = async (method, input) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, input }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }
  const environment = () => ({
    id: 'local-environment',
    provider: 'local-process',
    status: async () => 'running',
    async *stream() {},
    dispatch: (input) => rpc('dispatch', input),
    session: (id, options) => ({
      id,
      controlRef: options?.controlRef,
      status: () => rpc('status'),
      async *events() {
        if (hangs) {
          watched = true
          await new Promise(() => {})
        }
        for (const event of await rpc('events')) yield event
      },
      result: () => {
        if (hangs) {
          watched = true
          return new Promise(() => {})
        }
        if (late !== 'cancelled' || phase !== 'resume') return rpc('result')
        cancelledAt ??= Date.now()
        operator.abort(new Error('an operator stopped it'))
        return new Promise(() => {})
      },
      prompt: async () => {
        throw new Error('no new prompt is authorized during recovery')
      },
      cancelRun: (request) => rpc('cancel', request),
      ...(late === 'check-in'
        ? {
            // It has ended, so it takes no message.
            steerRun: async (request) => ({
              operationId: request.operationId,
              run: request.run,
              requestDigest: canonicalCandidateDigest(request),
              status: 'not_live',
            }),
          }
        : {}),
    }),
    destroy: () => rpc('destroy'),
  })
  const provider = {
    name: 'local-process',
    capabilities: async () => capabilities,
    create: async (input) => {
      await rpc('create', input)
      return environment()
    },
    get: async (id) => ((await rpc('get', id)) ? environment() : null),
    list: () => rpc('list'),
  }
  const factory = kernel.providerAsExecutor(provider, {
    destroyOnSettle: false,
    ...(checked ? { validator: { validate: async () => ({ valid: true, score: 1 }) } } : {}),
  })
  const worker = () => ({
    name: profile.name,
    act: async () => {
      throw new Error('provider executor must own execution')
    },
    executorSpec: { profile, harness: profile.harness, executorFactory: factory },
  })
  const tool = async (url, name, args) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(10000),
    })
    const body = await response.json()
    if (!response.ok || body.error || body.result?.isError) throw new Error(JSON.stringify(body))
  }
  let outcome
  let drives = 0
  try {
    const result = await durable.supervisePursuit(
      rootOwner ? rootProfile : controllerProfile,
      'retain the exact local computation',
      {
        pursuitId: 'local-journal-outage',
        runId,
        runDir: directory,
        budget: { maxIterations: 20, maxTokens: 1000, deadlineMs: runDeadlineMs },
        ...(late === 'check-in'
          ? {
              deadlineCheckIn: { idleMs: 1000 },
              runtimeLimits: { 'finished-result-read-seconds': 3 },
            }
          : {}),
        ...(late === 'unreadable' || late === 'silent'
          ? { runtimeLimits: { 'finished-result-read-seconds': 5 } }
          : {}),
        ...(late === 'cancelled'
          ? { signal: operator.signal, runtimeLimits: { 'finished-result-read-seconds': 30 } }
          : {}),
        ...(checked
          ? {
              deliverable: { describe: 'the answer', check: (out) => out?.answer === 42 },
              continuation,
            }
          : {}),
        perWorker: { maxIterations: 2, maxTokens: 100, deadlineMs: 20000 },
        ...(rootOwner
          ? {
              backend: { backend: 'provider', provider },
              driverBackend: { backend: 'provider', provider },
              coordination: {
                authentication: {
                  signingKeys: {
                    activeKeyId: 'fixture',
                    keys: { fixture: 'offline-test-key-'.repeat(4) },
                  },
                },
                publicUrl: async (address) => {
                  await rpc('forward', address.port)
                  return `${endpoint}/mcp`
                },
              },
            }
          : { makeWorkerAgent: worker, recoverExecutor: factory }),
        driverRetry: { enabled: false },
        childSettleGraceMs: 1000,
        teardownConfirmMs: 0,
        ...(rootOwner
          ? {}
          : {
              // The first drive spawns the child (resume recovers it) and ends its turn; the wake
              // that carries its settlement stops.
              driveHarness: async ({ coordinationMcpUrl }) => {
                drives += 1
                if (drives > 1) {
                  await tool(coordinationMcpUrl, 'stop', {})
                  return
                }
                if (phase === 'interrupt')
                  await tool(coordinationMcpUrl, 'spawn_worker', {
                    profile,
                    task: 'compute 21 + 21',
                    key: 'one-computation',
                    label: 'native child',
                  })
              },
            }),
        finalizer: async () => {
          const events = await new kernel.FileSpawnJournal(
            join(directory, 'spawn-journal.jsonl'),
          ).loadTree(runId)
          return events?.some((event) => event.kind === 'execution-result')
            ? { answer: 42 }
            : undefined
        },
      },
    )
    outcome = {
      status: 'settled',
      kind: result.result.kind,
      reason: result.result.reason,
      unread: result.result.finalCheckError?.message,
      watched,
      resultAfterDeadline: result.result.resultAfterDeadline,
      ...(cancelledAt === undefined ? {} : { settledAfterCancelMs: Date.now() - cancelledAt }),
    }
  } catch (error) {
    const errorCodes = []
    const collect = (cause) => {
      if (!cause || typeof cause !== 'object') return
      if (typeof cause.code === 'string') errorCodes.push(cause.code)
      if (cause.cause) collect(cause.cause)
      if (Array.isArray(cause.errors)) cause.errors.forEach(collect)
    }
    collect(error)
    outcome = { status: 'interrupted', name: error.name, message: error.message, errorCodes }
  }
  console.log(
    JSON.stringify({
      ...outcome,
      resultExists: existsSync(join(directory, 'result.json')),
    }),
  )
} else {
  assert.equal(process.platform, 'linux', 'the bounded storage fault uses Linux resource.prlimit')
  const root = directory
    ? resolve(directory)
    : await fs.mkdtemp(join(tmpdir(), 'runtime-journal-outage-'))
  await fs.mkdir(root, { recursive: true })
  const rootOwner = mode?.startsWith('root-') ?? false
  const faultPoint = (rootOwner ? mode.slice(5) : mode) ?? 'dispatch'
  let creates = 0
  let dispatchCalls = 0
  let starts = 0
  let destroys = 0
  let alive = false
  let controlRef
  let createMaterial
  let coordinationPort
  let worker
  let nativeStartedAt
  let controllerPid
  let controllerPhase
  let injected
  let releaseResultEvents
  let resultFaultError
  const resultFaultAttempted = new Promise(resolveAttempted => { releaseResultEvents = resolveAttempted })
  const execute = promisify(execFile)
  const exhaustControllerJournal = async () => {
    if (controllerPhase !== 'interrupt' || injected) return
    const journalPath = join(root, 'spawn-journal.jsonl')
    // One byte of room produces a real short write followed by EFBIG on the next write. The
    // controller's turn unwind journals its own records while the result is being collected, so
    // an append can land between the stat and the arming: re-read after arming and re-arm at the
    // new size until the file holds still. Once armed with zero room, every later append fails
    // with EFBIG and cannot grow the file, so the size assertion below is then exact.
    for (let attempt = 0; attempt < 100; attempt++) {
      const size = (await fs.stat(journalPath)).size
      const limit = size + (faultPoint === 'partial' ? 1 : 0)
      await execute('python3', ['-c',
        'import resource,sys; pid=int(sys.argv[1]); soft,hard=resource.prlimit(pid,resource.RLIMIT_FSIZE); resource.prlimit(pid,resource.RLIMIT_FSIZE,(int(sys.argv[2]),hard))',
        String(controllerPid), String(limit)])
      if ((await fs.stat(journalPath)).size === size) {
        injected = { mechanism: 'RLIMIT_FSIZE', pid: controllerPid, size, limit, faultPoint }
        return
      }
    }
    throw new Error('controller journal never held still long enough to arm the storage limit')
  }
  let done
  const completed = new Promise((resolveDone) => {
    done = resolveDone
  })
  const server = createServer(async (request, response) => {
    if (request.url === '/mcp') {
      const target = proxyRequest(
        {
          hostname: '127.0.0.1',
          port: coordinationPort,
          path: '/mcp',
          method: request.method,
          headers: { ...request.headers, host: `127.0.0.1:${coordinationPort}` },
        },
        (upstream) => {
          response.writeHead(upstream.statusCode ?? 502, upstream.headers)
          upstream.pipe(response)
        },
      )
      target.on('error', () => response.writeHead(502).end())
      response.on('close', () => target.destroy())
      request.pipe(target)
      return
    }
    try {
      let raw = ''
      for await (const bytes of request) raw += bytes
      const { method, input } = JSON.parse(raw)
      let value
      if (method === 'forward') {
        coordinationPort = input
        value = true
      } else if (method === 'create') {
        if (createMaterial) assert.equal(input.idempotencyKey, createMaterial.idempotencyKey)
        else {
          creates++
          createMaterial = input
        }
        assert.deepEqual(input.profile, rootOwner ? rootProfile : profile)
        value = true
      } else if (method === 'get') value = creates > 0 && destroys === 0
      else if (method === 'list')
        value =
          creates > 0
            ? [
                {
                  id: 'local-environment',
                  provider: 'local-process',
                  metadata: createMaterial.metadata,
                },
              ]
            : []
      else if (method === 'dispatch') {
        dispatchCalls++
        if (controlRef) {
          assert.equal(input.executionId, controlRef.executionId)
          assert.equal(input.sessionId, controlRef.sessionId)
        } else {
          starts++
          controlRef = {
            provider: 'local-process',
            environmentId: 'local-environment',
            sessionId: input.sessionId,
            executionId: input.executionId,
            runId: `native:${input.turnId}`,
            requestDigest: canonicalCandidateDigest({ prompt: input.prompt, turnId: input.turnId }),
          }
          await fs.writeFile(join(root, 'native-control.json'), JSON.stringify(controlRef))
          const code = `const fs=require('node:fs'); const root=process.argv[1]; let ticks=0; const timer=setInterval(()=>{ fs.writeFileSync(root+'/heartbeat',String(++ticks)); if(fs.existsSync(root+'/complete')) { fs.writeFileSync(root+'/native-result.json',JSON.stringify({answer:21+21,pid:process.pid,ticks})); clearInterval(timer); } },25); setTimeout(()=>{clearInterval(timer);process.exit(2)},${late ? 120000 : 15000}).unref()`
          worker = spawn(process.execPath, ['-e', code, root], { stdio: 'ignore' })
          nativeStartedAt = new Date().toISOString()
          alive = true
          worker.once('exit', (code) => {
            alive = false
            done(code)
          })
          if (faultPoint === 'result') await fs.writeFile(join(root, 'complete'), '')
        }
        if (faultPoint !== 'result') await exhaustControllerJournal()
        value = { id: controlRef.sessionId, provider: 'local-process', controlRef }
      } else if (method === 'status') value = alive ? 'running' : 'completed'
      else if (method === 'events') {
        value = [
          {
            id: 'native-start',
            type: 'status',
            data: { sequence: 0, occurredAt: nativeStartedAt },
            normalized: { type: 'status', status: 'started' },
          },
        ]
        if (alive) await completed
        // Stream EOF can publish awaiting-result progress. Keep that write behind the result
        // endpoint's journal-size sample and kernel limit, rather than racing Python's launch.
        if (controllerPhase === 'interrupt' && faultPoint === 'result') {
          await resultFaultAttempted
          if (resultFaultError !== undefined) throw resultFaultError
        }
      } else if (method === 'result' && late === 'unreadable' && controllerPhase === 'resume') {
        throw new Error('the result store is offline')
      } else if (method === 'result') {
        // The exact result waits for native completion independently of event observation.
        if (alive) await completed
        assert.equal(alive, false)
        if (faultPoint === 'result') {
          try {
            await exhaustControllerJournal()
          } catch (error) {
            resultFaultError = error
            throw error
          } finally {
            releaseResultEvents()
          }
        }
        value = {
          success: true,
          text: '42',
          sessionId: controlRef.sessionId,
          usage: { inputTokens: 0, outputTokens: 0 },
          metadata: {
            executionId: controlRef.executionId,
            runId: controlRef.runId,
            requestDigest: controlRef.requestDigest,
          },
        }
      } else if (method === 'destroy') {
        destroys++
        if (alive) worker.kill()
        value = true
      } else throw new Error(`unexpected provider operation ${method}`)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    } catch (error) {
      response.writeHead(500).end(String(error))
    }
  })
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
  const url = `http://127.0.0.1:${server.address().port}`
  const phase = (name) =>
    new Promise((accept, reject) => {
      const child = fork(
        fileURLToPath(import.meta.url),
        ['controller', root, url, `${name}:${faultPoint}:${rootOwner ? 'root' : 'child'}`],
        { silent: true },
      )
      controllerPid = child.pid
      controllerPhase = name
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (bytes) => {
        stdout += bytes
      })
      child.stderr.on('data', (bytes) => {
        stderr += bytes
      })
      child.once('close', (code, signal) => {
        void (async () => {
          await fs.writeFile(join(root, `${name}.log`), stdout + '\n' + stderr)
          if (code !== 0) throw new Error(`controller ${name}: ${code}/${signal} ${stderr}`)
          return JSON.parse(stdout.trim().split('\n').at(-1))
        })().then(accept, reject)
      })
      child.once('error', reject)
    })
  const receipt = { faultPoint, rootOwner, root, kernelModule, durableModule }
  try {
    receipt.stage = 'interrupt-controller'
    receipt.first = await phase('interrupt')
    receipt.stage = 'verify-kernel-fault'
    receipt.firstNativeAlive = alive
    receipt.firstCreates = creates
    receipt.firstStarts = starts
    receipt.firstDestroys = destroys
    assert.ok(injected, 'the parent armed the process storage limit')
    assert.ok(receipt.first.errorCodes?.includes('EFBIG'), 'the controller reported a real kernel write refusal')
    receipt.fault = { ...injected, code: 'EFBIG' }
    await fs.writeFile(join(root, 'injected.json'), JSON.stringify(receipt.fault))
    const journal = new kernel.FileSpawnJournal(join(root, 'spawn-journal.jsonl'))
    const before = await journal.loadTree(runId)
    const originalBytes = await fs.readFile(join(root, 'spawn-journal.jsonl'))
    receipt.journalSizeAfterFault = originalBytes.length
    assert.equal(originalBytes.length, injected.limit)
    const committedPrefix = originalBytes.subarray(0, originalBytes.lastIndexOf(10) + 1)
    if (faultPoint === 'partial') assert.equal(originalBytes.length - committedPrefix.length, 1)
    await fs.writeFile(join(root, 'interrupted-journal.jsonl'), originalBytes)
    receipt.pendingAdmissions = before
      .filter((event) => event.kind === 'execution-admitted')
      .map((event) => event.admission)
    assert.equal(receipt.fault.code, 'EFBIG')
    assert.equal(receipt.first.status, 'interrupted')
    assert.equal(receipt.first.resultExists, false)
    assert.equal(destroys, 0)
    if (faultPoint !== 'result') assert.equal(alive, true)
    assert.equal(starts, 1)
    assert.equal(
      receipt.pendingAdmissions.find((entry) => entry.phase === 'environment').executionId,
      controlRef.executionId,
    )
    const finish = async () => {
      await fs.writeFile(join(root, 'complete'), '')
      assert.equal(await completed, 0)
      receipt.nativeEndedAt = new Date().toISOString()
    }
    if (late !== 'finished-after' && late !== 'running') await finish()
    if (late === 'check-in') {
      const granted = before.find((event) => event.kind === 'admission-granted')
      assert.ok(Date.now() < Date.parse(granted.deadlineAt), 'the run resumes before the time box')
    } else if (late === 'watched') {
      const { at } = before.find((event) => event.kind === 'spawned' && !event.parent)
      assert.ok(Date.now() < Date.parse(at) + runDeadlineMs, 'the run resumes before its deadline')
    } else if (late) {
      const startedAt = Date.parse(before.find((event) => event.kind === 'spawned' && !event.parent).at)
      const granted = before.find((event) => event.kind === 'admission-granted')
      const runDeadlineAt = startedAt + runDeadlineMs
      const passes = late === 'time-box' ? Date.parse(granted.deadlineAt) : runDeadlineAt
      if (['finished-before', 'unreadable', 'cancelled', 'silent'].includes(late))
        assert.ok(Date.now() < runDeadlineAt, 'the worker finished before the run deadline')
      await delay(Math.max(0, passes - Date.now()) + 100)
      receipt.deadlineAt = new Date(passes).toISOString()
      if (late === 'finished-after') await finish()
    }
    const dispatchesBeforeResume = dispatchCalls
    receipt.stage = 'resume-controller'
    receipt.second = await phase('resume')
    receipt.stage = 'verify-recovery'
    const after = await journal.loadTree(runId)
    receipt.settlements = after.filter((event) => event.kind === 'settled')
    receipt.finalCreates = creates
    receipt.finalDispatchCalls = dispatchCalls
    receipt.finalStarts = starts
    receipt.finalNativeAlive = alive
    receipt.finalDestroys = destroys
    if (late === 'watched') {
      assert.equal(receipt.second.watched, true, 'the resumed run went on with the turn')
      assert.equal(receipt.second.reason, 'deadline')
      assert.equal(receipt.second.unread, undefined, 'a plain timeout claims no finished result')
      assert.equal(creates, 1)
      assert.equal(dispatchCalls, dispatchesBeforeResume)
    } else if (
      ['running', 'unreadable', 'cancelled', 'check-in', 'root-turn', 'silent'].includes(late)
    ) {
      const deadline =
        late === 'check-in' ? 'child deadline exceeded' : 'root budget deadline exceeded'
      const reasons =
        rootOwner
          ? [receipt.second.unread ?? '']
          : after.flatMap((event) => (event.reason === undefined ? [] : [event.reason]))
      const said = reasons.filter((reason) =>
        reason.startsWith(
          `${deadline}; the provider may hold a finished result that was not read back`,
        ),
      )
      receipt.reasons = reasons
      if (late === 'silent') assert.equal(receipt.second.watched, true, 'the turn was asked for')
      if (late !== 'running') assert.ok(said.length > 0, 'the settlement names the unread result')
      else {
        assert.equal(said.length, 0)
        assert.ok(reasons.includes(deadline))
      }
      assert.equal(receipt.second.status, 'settled')
      assert.equal(creates, 1)
      assert.equal(starts, 1)
      if (late === 'running' || late === 'root-turn' || faultPoint === 'result')
        assert.equal(dispatchCalls, dispatchesBeforeResume)
      assert.equal(after.filter((event) => event.kind === 'execution-result').length, 0)
    } else {
      receipt.nativeResult = JSON.parse(await fs.readFile(join(root, 'native-result.json'), 'utf8'))
      assert.equal(receipt.second.status, 'settled')
      const results = after.filter((event) => event.kind === 'execution-result')
      assert.equal(results.length, 1, 'the finished turn is read back once')
      assert.equal(receipt.second.resultExists, true)
      assert.equal(receipt.nativeResult.answer, 42)
      assert.equal(creates, 1)
      assert.equal(starts, 1)
      // A dispatch whose reply was journaled is read back, never sent again.
      if (faultPoint === 'result') assert.equal(dispatchCalls, dispatchesBeforeResume)
      assert.equal(receipt.settlements.length, rootOwner ? 0 : 1)
      if (!rootOwner) assert.equal(receipt.settlements[0].status, 'done')
      const finalBytes = await fs.readFile(join(root, 'spawn-journal.jsonl'))
      assert.ok(finalBytes.subarray(0, committedPrefix.length).equals(committedPrefix))
      assert.deepEqual(
        after.filter((event) => event.kind === 'spawned'),
        before.filter((event) => event.kind === 'spawned'),
      )
      assert.equal(after.filter((event) => event.kind === 'execution-input').length, 1)
      receipt.originalIdentityAndDeadlinePreserved = true
      receipt.committedPrefixPreserved = true
    }
    receipt.passed = true
  } catch (error) {
    receipt.passed = false
    receipt.error = String(error)
    receipt.errorStack = error?.stack
    process.exitCode = 1
  } finally {
    if (alive) {
      worker.kill()
      await completed
    }
    server.closeAllConnections()
    await new Promise((close) => server.close(close))
    await fs.writeFile(join(root, 'receipt.json'), JSON.stringify(receipt, null, 2))
  }
  console.log(JSON.stringify(receipt))
}
