import { execFile, fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { type RetainedWorkspacePublication, Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { BackendTransportError } from '../../src/index'
import type { MakeWorkerAgent } from '../../src/mcp/tools/coordination-contracts'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { recordValue } from '../../src/record-value'
import {
  createFileRunContext,
  createSupervisor,
  type SuperviseOptions,
  supervise,
  withRuntimeLimits,
  workerFromBackend,
} from '../../src/runtime/index'
import type { ExecutorConfig } from '../../src/runtime/supervise/executor-config'
import type { JudgeWorker } from '../../src/runtime/supervise/judgement'
import {
  retainedExecutorContext,
  retainedExecutorSeamKey,
} from '../../src/runtime/supervise/retained-executor'
import type {
  AgentSpec,
  ExecutorFactory,
  ExecutorResult,
  SpawnEvent,
  SpawnJournal,
  UnconfirmedTeardown,
} from '../../src/runtime/supervise/types'
import type { RuntimeHookEvent } from '../../src/runtime-hooks'
import { type FakeBridgeTurn, startFakeBridge, streamTurn } from '../helpers/fake-cli-bridge'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { ProcessFixture, prepareExecutables } from './fixtures/uncertain-create-harness'

const bridgeEntry = process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY

async function bounded<T>(stage: string, action: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      action,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms: ${stage}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function exerciseRounds(
  directory: string,
  backend: ExecutorConfig,
  judgeWorker?: JudgeWorker,
  fixture?: ProcessFixture,
) {
  const runId = 'returned-hand-ins'
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const profile = {
    name: 'author',
    harness: 'codex',
    model: { provider: 'offline', default: 'fixture-model' },
  }
  const marker = 'brief-' + randomUUID()
  const faults = [
    'The header lacks a unit.',
    'The legend uses the wrong symbol.',
    'The caption omits the source.',
    'The title lacks the measurement date.',
  ].map((description) => ({ description, id: 'repair-' + randomUUID() }))
  const task = 'Review the document.'
  const rootIdentity = {
    profileDigest: canonicalCandidateDigest({ name: 'editor' }),
    taskDigest: canonicalCandidateDigest(task),
  }
  const budget = { maxIterations: 12, maxTokens: 5000 }
  const ids: string[] = []
  const references: string[] = []
  const outputs: Record<string, unknown>[] = []
  const roundMs: number[] = []
  const result = await createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: workerFromBackend(backend),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
        })
        await coordination.ready()
        const call = async (name: string, args: Record<string, unknown>) => {
          const tool = coordination.tools.find((entry) => entry.name === name)
          if (!tool) throw new Error(`Missing ${name}`)
          console.info(`${backend.backend} ${name} ${args.workerId ?? args.key}`)
          const report = recordValue(
            await bounded(`${backend.backend} ${name}`, tool.handler(args), 15_000),
          )
          if (typeof report?.workerId !== 'string')
            throw new Error(`${name} refused: ${JSON.stringify(report)}`)
          return { ...report, workerId: report.workerId }
        }
        const check = judgeWorker ? { goodWhen: { command: 'test -s *.json' } } : {}
        const awaitWorker = async (workerId: string) => {
          const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(15_000)])
          const ids = await bounded(
            `${backend.backend} settlement ${workerId}`,
            coordination.awaitSettlement([workerId], signal),
            16_000,
          )
          expect(
            ids,
            `${backend.backend} ${workerId}: ${JSON.stringify(scope.view.nodes)}`,
          ).toEqual([workerId])
        }
        const assignment = {
          ...check,
          key: 'document',
          profile,
          task: `Draft the document. Remember the review reference ${marker}.`,
        }
        let { workerId } = await call('spawn_worker', assignment)
        let start = performance.now()
        for (let version = 0; version <= faults.length; version++) {
          await awaitWorker(workerId)
          const settled = coordination.settled().find((entry) => entry.id === workerId)
          if (settled?.status !== 'done' || !settled.outRef)
            throw new Error(`No hand-in: ${JSON.stringify(settled)}`)
          if (version > 0) roundMs.push(Math.round(performance.now() - start))
          const output = recordValue(await context.blobs.get(settled.outRef))
          if (!output) throw new Error('The hand-in has no document')
          expect(output).toMatchObject({
            documentId: version === 0 ? expect.any(String) : outputs[0]!.documentId,
            fixes: faults.slice(0, version).map((fault) => fault.id),
            recalled: marker,
            previous: faults.slice(0, Math.max(0, version - 1)).map((fault) => fault.id),
          })
          if (version === 0) {
            expect(output.remembered).toBeUndefined()
            expect(output.commitment).toMatch(/^[a-f0-9]{64}$/)
          } else {
            if (typeof output.remembered !== 'string')
              throw new Error('No native conversation secret')
            expect(createHash('sha256').update(output.remembered).digest('hex')).toBe(
              outputs[0]!.commitment,
            )
            expect(output.commitment).toBe(outputs[0]!.commitment)
          }
          expect(settled.spent?.tokens).toMatchObject({ input: 3, output: 2 })
          expect(scope.workerCapacity.unconfirmed).toHaveLength(0)
          expect(scope.budget.reservedTokens).toBe(0)
          expect(scope.budget.committedTokens).toBe(5 * (version === 0 ? 1 : version + 2))
          ids.push(workerId)
          references.push(settled.outRef)
          outputs.push(output)
          if (version === 0) {
            // A later hand-in under the very same profile must not become the steer target.
            const siblingMarker = 'brief-' + randomUUID()
            const sibling = await call('spawn_worker', {
              ...check,
              profile,
              key: 'other-document',
              task: `Draft the other document. Remember ${siblingMarker}.`,
            })
            await awaitWorker(sibling.workerId)
            const other = coordination.settled().find((entry) => entry.id === sibling.workerId)
            if (!other?.outRef) throw new Error(`No sibling result: ${JSON.stringify(other)}`)
            const otherOutput = recordValue(await context.blobs.get(other.outRef))
            expect(otherOutput).toMatchObject({ recalled: siblingMarker, previous: [], fixes: [] })
            expect(otherOutput?.documentId).not.toBe(output.documentId)
            expect(otherOutput?.commitment).not.toBe(output.commitment)
            if (fixture) {
              await fixture.wait(
                'both initial hand-ins stopped',
                async () =>
                  (await fixture.state()).requests.filter((row) => row.kind === 'stop').length ===
                  2,
              )
            }
            expect(await call('cancel_worker', { workerId: sibling.workerId })).toMatchObject({
              released: true,
            })
          }
          const fault = faults[version]
          if (!fault) break
          start = performance.now()
          const instruction = `Reader finding ${fault.id}. ${fault.description} Fix this and hand in again.`
          if (version === 3) {
            const explicit = await call('spawn_worker', {
              ...check,
              profile,
              task: instruction,
              continuity: 'resume',
            })
            expect(explicit).toMatchObject({
              continuity: 'resume-pending',
              resume: { ofWorker: workerId },
            })
            workerId = explicit.workerId
            continue
          }
          if (fixture && version === 1) {
            await fixture.wait('first revision is waiting for its stop acknowledgement', async () =>
              (await fixture.state()).requests.some((row) => row.kind === 'review-stop-held'),
            )
            const observe = coordination.tools.find((tool) => tool.name === 'observe_agent')!
            expect(await observe.handler({ workerId, events: false })).toMatchObject({
              status: 'done',
              outRef: settled.outRef,
              output,
            })
            expect(scope.workerCapacity.working).toBe(1)
            const waiting = await fixture.state()
            expect(waiting.requests.filter((row) => row.kind === 'stop')).toHaveLength(2)
          }
          const steering = call('steer_agent', { workerId, instruction })
          if (fixture && version === 1) await fixture.control({ releaseRevisedHandIn: true })
          const continued = await steering
          expect(continued).toMatchObject({
            outcome: 'continuation-admitted',
            priorWorkerId: workerId,
            delivered: false,
          })
          if (version === 0) {
            const repeated = await call('steer_agent', {
              workerId,
              instruction: 'Check the same finding.',
            })
            expect(repeated).toMatchObject({
              outcome: 'continuation-refused',
              error: 'already-continued',
              workerId: continued.workerId,
            })
          }
          workerId = continued.workerId
        }
        expect(await call('spawn_worker', assignment)).toMatchObject({
          resumed: 'completed',
          workerId: ids[0],
          outRef: references[0],
        })
        expect(scope.budget.reservedTokens).toBe(0)
        expect(scope.budget.committedTokens).toBe(30)
        return 'accepted'
      },
    },
    task,
    {
      ...context,
      ...(judgeWorker ? { judgeWorker } : {}),
      runId,
      rootIdentity,
      workerSlots: 1,
      budget,
      signal: AbortSignal.timeout(60_000),
    },
  )
  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'accepted' })
  expect(new Set(ids).size).toBe(5)
  expect(new Set(references).size).toBe(5)
  const reopened = createFileRunContext(runDir)
  const events = (await reopened.journal.loadTree(runId)) ?? []
  expect(
    events.filter((event) => event.kind === 'settled' && ids.includes(event.id)),
  ).toMatchObject(
    ids.map((id, i) => ({ id, outRef: references[i], spent: { tokens: { input: 3, output: 2 } } })),
  )
  const revisions = ids.slice(1)
  expect(
    events.flatMap((event) =>
      event.kind === 'spawned' && revisions.includes(event.id)
        ? [{ id: event.id, predecessor: event.successorOf }]
        : [],
    ),
  ).toEqual(revisions.map((id, i) => ({ id, predecessor: ids[i] })))
  expect(await Promise.all(references.map((ref) => reopened.blobs.get(ref)))).toEqual(outputs)
  const replayed = await createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: reopened.blobs,
          makeWorkerAgent: workerFromBackend(backend),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
          replaySettlements: true,
        })
        await coordination.ready()
        expect(coordination.settled().map((worker) => worker.id)).toEqual(
          expect.arrayContaining(ids),
        )
        const spawn = coordination.tools.find((tool) => tool.name === 'spawn_worker')!
        const coldResume = await spawn.handler({
          profile,
          task: 'Please check the legend.',
          continuity: 'resume',
        })
        expect(coldResume).toMatchObject({
          error: 'resume-unavailable',
          handoff: { workerId: ids.at(-1), result: { outRef: references.at(-1) } },
        })
        const steer = coordination.tools.find((tool) => tool.name === 'steer_agent')!
        const report = await steer.handler({
          workerId: ids.at(-1),
          instruction: 'Please check the legend.',
        })
        const files = recordValue(recordValue(recordValue(report)?.handoff)?.files)
        if (backend.backend === 'provider') {
          const observe = coordination.tools.find((tool) => tool.name === 'observe_agent')!
          expect(files).toMatchObject({
            source: 'sandbox-publication',
            outRef: expect.any(String),
            read: {
              tool: 'observe_agent',
              arguments: { outRef: files?.outRef, outputPath: ['publication'] },
            },
          })
          const response = await observe.handler(recordValue(files?.read)?.arguments)
          expect(response).toMatchObject({ output: files?.output })
          const publication = recordValue(response)?.output as RetainedWorkspacePublication
          expect(publication.files).toHaveLength(1)
          const file = publication.files[0]!
          expect(file).toMatchObject({
            path: 'workspace/files/draft.json',
            sourcePath: 'draft.json',
            preserved: true,
          })
          const bytes = await readFile(
            join(directory, 'published', file.runId, file.sessionId, file.path),
          )
          const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
          expect(file).toMatchObject({
            storedSha256: hash,
            sourceSha256: hash,
            storedBytes: bytes.length,
            sourceBytes: bytes.length,
          })
          expect(JSON.parse(bytes.toString('utf8'))).toEqual({
            documentId: outputs[0]!.documentId,
            fixes: faults.map((fault) => fault.id),
          })
        } else {
          expect(files).toEqual({ status: 'no-archived-workspace' })
        }
        return report
      },
    },
    task,
    {
      ...reopened,
      runId,
      rootIdentity,
      workerSlots: 1,
      budget,
      signal: AbortSignal.timeout(10_000),
    },
  )
  const lastFault = faults.at(-1)!
  const originalInstruction = `Reader finding ${lastFault.id}. ${lastFault.description} Fix this and hand in again.`
  const input = events.find((event) => event.id === ids.at(-1) && event.kind === 'execution-input')
  if (input?.kind !== 'execution-input') throw new Error('Missing authorized assignment')
  expect(replayed, JSON.stringify(replayed)).toMatchObject({
    kind: 'winner',
    out: {
      delivered: false,
      outcome: 'continuation-refused',
      error: 'resume-unavailable',
      handoff: {
        workerId: ids.at(-1),
        previousWorkerId: ids.at(-2),
        assignment: { taskRef: input.taskRef, output: originalInstruction },
        result: {
          outRef: references.at(-1),
          output: outputs.at(-1),
          read: { tool: 'observe_agent', arguments: { workerId: ids.at(-1) } },
        },
      },
    },
  })
  const afterReplay = await reopened.journal.loadTree(runId)
  expect(afterReplay?.filter((event) => event.kind === 'spawned')).toEqual(
    events.filter((event) => event.kind === 'spawned'),
  )
  console.info(
    `${backend.backend} steered hand-ins (ms): ${roundMs.slice(0, 3).join(', ')}; explicit resume (ms): ${roundMs[3]}`,
  )
}

it.skipIf(!bridgeEntry)(
  'returns three hand-ins through Bridge and resumes the native Codex thread',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'returned-worker-bridge-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const home = join(directory, 'home')
    const workspace = join(directory, 'workspace')
    await Promise.all([mkdir(home), mkdir(workspace)])
    const executable = join(directory, 'codex')
    await copyFile(new URL('./fixtures/returned-worker-codex.cjs', import.meta.url), executable)
    await chmod(executable, 0o700)
    const bearer = 'loopback-fixture-only'
    const child = fork(new URL('./fixtures/returned-worker-bridge.mjs', import.meta.url), [], {
      execArgv: [],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CODEX_HOME: join(home, '.codex'),
        RUNTIME_BRIDGE_PACKAGE_ENTRY: bridgeEntry,
        BRIDGE_HOST: '127.0.0.1',
        BRIDGE_BEARER: bearer,
        BRIDGE_DATA_DIR: join(directory, 'bridge'),
        BRIDGE_BACKENDS: 'codex',
        BRIDGE_TRACE: 'off',
        CODEX_BIN: executable,
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const exited = once(child, 'exit')
    try {
      const [message] = await bounded(
        'Bridge listener readiness',
        Promise.race([
          once(child, 'message'),
          exited.then(([code]) => {
            throw new Error(`Bridge exited before readiness (${code})`)
          }),
        ]),
        15_000,
      )
      if (typeof message?.url !== 'string') throw new Error('Bridge supplied no listener')
      await bounded(
        'Bridge returned hand-ins and journal replay',
        exerciseRounds(directory, {
          backend: 'bridge',
          bridgeUrl: message.url,
          bridgeBearer: bearer,
          cwd: workspace,
          outputFormat: 'json',
        }),
        45_000,
      )
    } finally {
      if (child.connected) child.disconnect()
      const terminate = setTimeout(() => child.kill('SIGTERM'), 1500)
      const kill = setTimeout(() => child.kill('SIGKILL'), 3500)
      try {
        await bounded('Bridge child exit after shutdown', exited, 6000)
      } finally {
        clearTimeout(terminate)
        clearTimeout(kill)
      }
    }
  },
  90_000,
)

async function startSandboxes(control: object) {
  const { bundle, executables } = await prepareExecutables()
  onTestFinished(() => rm(bundle, { recursive: true, force: true }))
  const fixture = await ProcessFixture.start('json-returned-worker', executables, {
    coordinator: false,
  })
  await fixture.control({ finish: true, ...control })
  const client = new Sandbox({
    apiKey: 'fixture',
    baseUrl: fixture.url,
    platformUrl: fixture.url,
    trustLocalCliAuth: false,
    directExec: false,
  })
  const backend: ExecutorConfig = {
    backend: 'provider',
    provider: createTangleProvider({
      client,
      modelCredentials: { apiKeyEnv: 'RETURNED_WORKER_FIXTURE_KEY', baseUrl: fixture.url },
    }),
    reviewSandbox: client,
    defaults: { retain: { paths: ['draft.json'] } },
    outputFormat: 'json',
  }
  return { fixture, client, backend }
}

it('returns three hand-ins through the Sandbox SDK and releases the box between reviews', async () => {
  const { fixture, client, backend } = await startSandboxes({
    holdRevisedHandIn: true,
    refuseFirstReviewResume: true,
  })
  const judged: Array<{ nodeId: string; status: string | undefined }> = []
  const journal = createFileRunContext(join(fixture.directory, 'run')).journal
  const judge: JudgeWorker = async ({ node, goodWhen, signal }) => {
    const events = (await journal.loadTree('returned-hand-ins')) ?? []
    const admission = events.find(
      (entry) =>
        entry.kind === 'execution-admitted' &&
        entry.id === node.nodeId &&
        entry.admission.phase === 'environment',
    )
    const id =
      admission?.kind === 'execution-admitted' && admission.admission.phase === 'environment'
        ? admission.admission.environmentId
        : undefined
    const box = id ? await client.get(id) : undefined
    if (id && box?.status === 'running' && goodWhen.command === 'test -s *.json') {
      await promisify(execFile)('sh', ['-c', 'test -s *.json'], {
        cwd: join(fixture.directory, id),
        signal,
      })
      judged.push({ nodeId: node.nodeId, status: box.status })
      return {
        result: 'pass',
        reason: 'the running workspace contains the draft',
        by: goodWhen.command,
      }
    }
    return {
      result: 'fail',
      reason: 'the workspace is unavailable for judgement',
      by: 'workspace check',
    }
  }
  await exerciseRounds(fixture.directory, backend, judge, fixture)
  expect(judged.map((row) => row.status)).toEqual(Array(6).fill('running'))
  expect(new Set(judged.map((row) => row.nodeId)).size).toBe(6)
  const state = await fixture.state()
  expect(state.failures).toEqual([])
  expect(state.boxes).toHaveLength(2)
  expect(state.runs).toHaveLength(6)
  expect(new Set(state.runs.map((run) => run.executionId)).size).toBe(6)
  const main = state.runs[0]!
  const sibling = state.runs[1]!
  expect(state.requests.filter((row) => row.kind === 'review-stop-hold-expired')).toEqual([])
  expect(state.requests.filter((row) => row.kind === 'resume-capacity-refused')).toMatchObject([
    { environmentId: main.environmentId, status: 503 },
  ])
  expect(
    state.requests.filter((row) => row.kind === 'resume').map((row) => row.environmentId),
  ).toEqual(Array(4).fill(main.environmentId))
  expect(sibling.environmentId).not.toBe(main.environmentId)
  expect(sibling.sessionId).not.toBe(main.sessionId)
  expect(state.runs.slice(2)).toMatchObject(
    Array.from({ length: 4 }, () => ({
      environmentId: main.environmentId,
      sessionId: main.sessionId,
    })),
  )
  expect(
    state.requests
      .filter((row) => ['dispatch', 'stop', 'resume-capacity-refused', 'resume'].includes(row.kind))
      .map((row) => row.kind),
  ).toEqual([
    'dispatch',
    'stop',
    'dispatch',
    'stop',
    'resume-capacity-refused',
    'resume',
    'dispatch',
    'stop',
    'resume',
    'dispatch',
    'stop',
    'resume',
    'dispatch',
    'stop',
    'resume',
    'dispatch',
    'stop',
  ])
  expect(state.lost.toSorted()).toEqual(state.boxes.map((box) => box.id).toSorted())
}, 90_000)

/** One cleanup write and its two retries. */
const everyTry = 3

type Coordination = ReturnType<typeof createCoordinationTools>

/** Two workers in turn on one place, each in a box of its own. `loses` picks a worker's journal
 *  writes to fail, the first `tries` of them. `after` acts once both workers have settled. */
async function settleTwoWorkers(
  control: object,
  loses?: (event: SpawnEvent) => boolean,
  tries = everyTry,
  after?: (coordination: Coordination, first: string, fixture: ProcessFixture) => Promise<void>,
) {
  const { fixture, backend } = await startSandboxes(control)
  const runId = 'worker-cleanup'
  const context = createFileRunContext(join(fixture.directory, 'run'))
  const lost: SpawnEvent[] = []
  const journal: SpawnJournal = {
    loadTree: (root, hint) => context.journal.loadTree(root, hint),
    beginTree: (root, at) => context.journal.beginTree(root, at),
    async appendEvent(root, event) {
      const { id } = lost[0] ?? event
      if (lost.length < tries && event.id === id && loses?.(event)) {
        lost.push(event)
        throw new Error('the disk refused this record')
      }
      await context.journal.appendEvent(root, event)
    },
  }
  const reported: RuntimeHookEvent[] = []
  const ids: string[] = []
  let unconfirmed: ReadonlyArray<UnconfirmedTeardown> = []
  const task = 'Collect two documents.'
  const result = await createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: workerFromBackend(backend),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
        })
        await coordination.ready()
        const spawn = coordination.tools.find((tool) => tool.name === 'spawn_worker')!
        for (const key of ['first', 'second']) {
          const report = await spawn.handler({
            key,
            profile: {
              name: 'author',
              harness: 'codex',
              model: { provider: 'offline', default: 'fixture-model' },
            },
            task: `Draft the ${key} document. Remember brief-${randomUUID()}.`,
          })
          const workerId = recordValue(report)?.workerId
          if (typeof workerId !== 'string') throw new Error(JSON.stringify(report))
          ids.push(workerId)
          const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(20_000)])
          expect(await coordination.awaitSettlement([workerId], signal)).toEqual([workerId])
          expect(coordination.settled().find((entry) => entry.id === workerId)).toMatchObject({
            status: 'done',
          })
        }
        unconfirmed = scope.workerCapacity.unconfirmed
        await after?.(coordination, ids[0]!, fixture)
        return 'collected'
      },
    },
    task,
    {
      ...context,
      journal,
      runId,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'editor' }),
        taskDigest: canonicalCandidateDigest(task),
      },
      workerSlots: 1,
      teardownConfirmMs: 2_000,
      budget: { maxIterations: 8, maxTokens: 4000 },
      hooks: {
        onEvent: (event) => {
          reported.push(event)
        },
      },
      signal: AbortSignal.timeout(60_000),
    },
  )
  // Whatever happened to a box, both results stand.
  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'collected' })
  const state = await fixture.state()
  expect(state.failures).toEqual([])
  // No box ever served two workers.
  expect(state.runs).toHaveLength(2)
  expect(new Set(state.runs.map((run) => run.environmentId)).size).toBe(2)
  const events = (await context.journal.loadTree(runId)) ?? []
  return { result, state, events, ids, unconfirmed, reported, lost }
}

it('gives the next worker the only place and names a box it could not stop or delete', async () => {
  const run = await settleTwoWorkers({ refuseFirstBoxCleanup: ['stop', 'delete'] })
  const box = run.state.boxes[0]!.id
  const left = [{ id: run.ids[0], environments: [{ environmentId: box }] }]
  expect(run.unconfirmed).toMatchObject(left)
  expect(run.result.teardownUnconfirmed).toMatchObject(left)
  expect(run.state.lost).toEqual([run.state.boxes[1]!.id])
  // "Confirmed" is only ever written about a box that is gone.
  expect(
    run.events.flatMap((event) => (event.kind === 'teardown-confirmed' ? [event.id] : [])),
  ).not.toContain(run.ids[0])

  const control = await settleTwoWorkers({})
  expect(control.unconfirmed).toEqual([])
  expect(control.result.teardownUnconfirmed ?? []).toEqual([])
  expect(control.state.lost.toSorted()).toEqual(control.state.boxes.map((row) => row.id).toSorted())
}, 120_000)

it.each<[string, object, (event: SpawnEvent) => boolean]>([
  [
    'a deleted box',
    { refuseFirstBoxCleanup: ['stop'] },
    (event) => event.kind === 'teardown-confirmed',
  ],
  [
    'a stopped box released at the end',
    {},
    (event) => event.kind === 'environment-teardown' && event.destroyed,
  ],
])('keeps a finished run and reports it when the record of %s is lost', async (_, control, loses) => {
  const run = await settleTwoWorkers(control, loses)
  const { id, kind } = run.lost[0]!
  expect(run.lost).toHaveLength(everyTry)
  expect(run.lost).toEqual(Array(everyTry).fill(expect.objectContaining({ id, kind })))
  expect(
    run.events.filter((event) => event.kind === 'teardown-pending' && event.id === id),
  ).toMatchObject([{ detail: expect.stringContaining('the disk refused this record') }])
  expect(run.reported.filter((event) => event.target === 'agent.record')).toMatchObject([
    { phase: 'error', payload: { childId: id, record: kind } },
  ])
  // The join saved what it knew, so nothing is left to name.
  expect(
    run.events.filter((event) => event.kind === 'teardown-confirmed' && event.id === id),
  ).toHaveLength(1)
  expect(run.result.teardownUnconfirmed ?? []).toEqual([])
  expect(run.state.lost.toSorted()).toEqual(run.state.boxes.map((box) => box.id).toSorted())
}, 120_000)

it('writes a cleanup record again before calling it lost', async () => {
  const run = await settleTwoWorkers(
    { refuseFirstBoxCleanup: ['stop'] },
    (event) => event.kind === 'teardown-confirmed',
    1,
  )
  expect(run.lost).toHaveLength(1)
  expect(run.events).toContainEqual(run.lost[0])
  expect(run.reported.filter((event) => event.target === 'agent.record')).toEqual([])
  expect(run.events.filter((event) => event.kind === 'teardown-pending')).toEqual([])
}, 120_000)

it('keeps a finished run and names its box when the join cannot record that either', async () => {
  const run = await settleTwoWorkers(
    { refuseFirstBoxCleanup: ['stop', 'delete'] },
    (event) => event.kind === 'teardown-pending' || event.kind === 'teardown-unconfirmed',
    2 * everyTry,
  )
  expect(run.lost.map((event) => event.kind)).toEqual([
    ...Array(everyTry).fill('teardown-pending'),
    ...Array(everyTry).fill('teardown-unconfirmed'),
  ])
  expect(run.result.teardownUnconfirmed).toMatchObject([
    {
      id: run.ids[0],
      environments: [{ environmentId: run.state.boxes[0]!.id }],
      detail: expect.stringContaining('the disk refused this record'),
    },
  ])
  expect(
    run.reported.flatMap((event) => (event.target === 'agent.record' ? [event.payload] : [])),
  ).toMatchObject([{ record: 'teardown-pending' }, { record: 'teardown-unconfirmed' }])
}, 120_000)

it('keeps a finished run and says so when the record of its hand-in files is lost', async () => {
  let refused: Record<string, unknown> | undefined
  const run = await settleTwoWorkers(
    {},
    (event) => event.kind === 'execution-evidence' && event.purpose === 'hand-in-files',
    1,
    async (coordination, workerId) => {
      const call = (name: string, args: object) =>
        coordination.tools.find((tool) => tool.name === name)!.handler(args)
      await call('cancel_worker', { workerId })
      refused = recordValue(await call('steer_agent', { workerId, instruction: 'Add a legend.' }))
    },
  )
  expect(refused).toMatchObject({
    error: 'resume-unavailable',
    handoff: { files: { status: 'record-lost', reason: 'the disk refused this record' } },
  })
  expect(run.reported.filter((event) => event.target === 'agent.record')).toMatchObject([
    {
      phase: 'error',
      payload: {
        childId: run.lost[0]!.id,
        record: 'hand-in-files',
        error: 'the disk refused this record',
      },
    },
  ])
}, 120_000)

const offlineAuthor = {
  name: 'author',
  harness: 'codex',
  model: { provider: 'offline', default: 'fixture-model' },
}

type CallTool = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>

/** A supervised root that delegates one document and fails once its box is stopped for a return.
 *  `run` starts a process of that run, whose later drives do what `next` says. */
async function delegateOneDocument(
  control: object,
  policy: Pick<SuperviseOptions, 'parking' | 'driverRetry'>,
) {
  const { fixture, backend } = await startSandboxes(control)
  const runId = 'parked-hand-in'
  const runDir = join(fixture.directory, 'run')
  const events = async () => (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
  let workerId: string | undefined
  const run = (next: (call: CallTool, workerId: string) => Promise<void>, laterMs = 0) =>
    supervise(
      testAgentProfile('editor', { tools: runtimeToolDeclarations('spawn_worker', 'steer_agent') }),
      'Collect a document.',
      {
        ...policy,
        runId,
        runDir,
        now: () => Date.now() + laterMs,
        budget: { maxIterations: 8, maxTokens: 4000, deadlineMs: 3_600_000 },
        perWorker: { maxIterations: 2, maxTokens: 1000 },
        makeWorkerAgent: workerFromBackend(backend),
        finalizer: () => 'done',
        driveHarness: async ({ coordinationMcpUrl, coordinationMcpHeaders }) => {
          const call: CallTool = async (name, args) => {
            const response = await fetch(coordinationMcpUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...coordinationMcpHeaders },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: name,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            })
            const reply = recordValue(await response.json())
            const output = recordValue(recordValue(reply?.result)?.structuredContent)
            if (!output) throw new Error(JSON.stringify(reply))
            return output
          }
          if (workerId !== undefined) return await next(call, workerId)
          const spawned = await call('spawn_worker', {
            profile: offlineAuthor,
            task: `Draft the document. Remember brief-${randomUUID()}.`,
          })
          workerId = String(spawned.workerId)
          await fixture.wait('the journal says the box was stopped', async () =>
            (await events()).some(
              (event) => event.kind === 'environment-teardown' && event.stopped,
            ),
          )
          throw new BackendTransportError('editor', 'transient failure', { status: 500 })
        },
        signal: AbortSignal.timeout(60_000),
      },
    )
  return { fixture, events, run }
}

/** The root waits five minutes after its first failure, so a run that parks this soon does. */
const parkAtOnce = {
  parking: { afterMs: 30 },
  driverRetry: { pauseRootStops: true, maxAttempts: 1, transientOutageMs: 0 },
}

it('deletes a sandbox it holds for a return before the run parks', async () => {
  const { fixture, events: read, run } = await delegateOneDocument({}, parkAtOnce)
  await expect(run(async () => {})).rejects.toMatchObject({ name: 'RunParkedError' })
  const state = await fixture.state()
  expect(state.failures).toEqual([])
  expect(state.boxes).toHaveLength(1)
  // The parked process is gone, so only a box it deleted itself is sure to go.
  expect(state.lost).toEqual([state.boxes[0]!.id])
  const events = await read()
  const settled = events.findIndex((event) => event.kind === 'settled' && event.status === 'done')
  const released = events.findIndex(
    (event) => event.kind === 'environment-teardown' && event.destroyed,
  )
  expect(settled).toBeGreaterThanOrEqual(0)
  expect(released).toBeGreaterThan(settled)
  expect(events[released]).toMatchObject({ heldRelease: 'run-park' })
  expect(events.findIndex((event) => event.kind === 'run-parked')).toBeGreaterThan(released)
}, 120_000)

it('still returns a worker after a root pause that was too short to park', async () => {
  // The jittered pause is always between one and two thresholds: long enough to look idle, and
  // too short once it does.
  const { fixture, events, run } = await delegateOneDocument(
    {},
    { parking: { afterMs: 2_000 }, driverRetry: { initialBackoffMs: 4_000, maxBackoffMs: 4_000 } },
  )
  let returned: Record<string, unknown> | undefined
  await run(async (call, workerId) => {
    if (returned !== undefined) return
    returned = await call('steer_agent', {
      workerId,
      instruction: `Reader finding repair-${randomUUID()}. The legend uses the wrong symbol.`,
    })
    if (returned.outcome !== 'continuation-admitted') return
    await fixture.wait(
      'the returned round settled',
      async () => (await events()).filter((event) => event.kind === 'settled').length > 1,
    )
  })
  expect(returned).toMatchObject({ outcome: 'continuation-admitted' })
  const state = await fixture.state()
  expect(state.failures).toEqual([])
  expect(state.boxes).toHaveLength(1)
  expect(state.runs).toHaveLength(2)
  expect((await events()).filter((event) => event.kind === 'run-parked')).toEqual([])
}, 120_000)

it('tells a manager that resumes a parked run why the declared files were not published', async () => {
  const { fixture, run } = await delegateOneDocument(
    { refuseFirstBoxCleanup: ['publish'] },
    parkAtOnce,
  )
  await expect(run(async () => {})).rejects.toMatchObject({ name: 'RunParkedError' })
  expect((await fixture.state()).lost).toHaveLength(1)
  let refused: Record<string, unknown> | undefined
  await run(async (call) => {
    refused ??= await call('spawn_worker', {
      profile: offlineAuthor,
      task: 'Add a legend.',
      continuity: 'resume',
    })
  }, 600_000)
  expect(refused).toMatchObject({
    error: 'resume-unavailable',
    reason: expect.stringContaining('deleted the sandbox it held so that the run could park'),
    handoff: {
      files: {
        status: 'not-published',
        reason: expect.stringContaining('draft.json does not exist'),
        detail: expect.stringContaining('Runtime deleted the sandbox.'),
      },
    },
  })
}, 120_000)

it('stores files that take longer than the place waits, while the next worker runs', async () => {
  let refused: Record<string, unknown> | undefined
  const run = await withRuntimeLimits({ 'hand-in-stop-seconds': 0.5 }, () =>
    settleTwoWorkers(
      { holdFirstPublication: true },
      undefined,
      0,
      async (coordination, workerId, fixture) => {
        const call = async (name: string, args: object) =>
          recordValue(await coordination.tools.find((tool) => tool.name === name)!.handler(args))
        // Both workers have settled on the only place, and the first box is still publishing. Even
        // a cancel waits for that before the box goes.
        const cancelled = call('cancel_worker', { workerId })
        expect((await fixture.state()).lost).toEqual([])
        await fixture.control({ releaseFirstPublication: true })
        expect(await cancelled).toMatchObject({ released: true })
        refused = await call('steer_agent', { workerId, instruction: 'Add a legend.' })
      },
    ),
  )
  const box = run.state.boxes[0]!.id
  expect(run.unconfirmed).toMatchObject([
    {
      id: run.ids[0],
      kept: [{ environmentId: box, keptFor: 'evidence' }],
      detail: expect.stringContaining('still stopping or storing its files'),
    },
  ])
  expect(refused).toMatchObject({
    error: 'resume-unavailable',
    handoff: { files: { source: 'sandbox-publication' } },
  })
  expect(run.result.teardownUnconfirmed ?? []).toEqual([])
  expect(run.state.lost.toSorted()).toEqual(run.state.boxes.map((row) => row.id).toSorted())
}, 120_000)

/** A Bridge worker that finished one round, then what `next` does with it. `row` answers a read of
 *  the session table after that many turns; without an answer the read stays open. */
async function afterBridgeRound(
  row: (turns: number) => { internalId: string } | undefined,
  next: (call: CallTool, workerId: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'returned-worker-stand-in-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const turns: FakeBridgeTurn[] = []
  const bridge = await startFakeBridge(
    (body, res) => {
      turns.push(body)
      streamTurn(res, body, `answer ${turns.length}`)
    },
    (query, res) => {
      const known = row(turns.length)
      if (known === undefined) return
      res.writeHead(200, { 'content-type': 'application/json' })
      const session = {
        externalId: query.get('session_id'),
        backend: query.get('backend'),
        cwd: directory,
        createdAt: 1,
        turns: turns.length,
      }
      res.end(JSON.stringify({ data: [{ ...session, ...known }] }))
    },
  )
  onTestFinished(() => bridge.close())
  const context = createFileRunContext(join(directory, 'run'))
  const task = 'Collect an answer.'
  const outputs: unknown[] = []
  const result = await createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: workerFromBackend({
            backend: 'bridge',
            bridgeUrl: bridge.url,
            bridgeBearer: 'test',
            cwd: directory,
          }),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
        })
        await coordination.ready()
        /** Call a tool. When it started a worker, wait for that worker and keep its result. */
        const call: CallTool = async (name, args) => {
          const tool = coordination.tools.find((entry) => entry.name === name)!
          const report = recordValue(await tool.handler(args)) ?? {}
          if (typeof report.workerId === 'string' && report.error === undefined) {
            const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(20_000)])
            await coordination.awaitSettlement([report.workerId], signal)
            const settled = coordination.settled().find((entry) => entry.id === report.workerId)
            expect(settled, JSON.stringify(settled)).toMatchObject({ status: 'done' })
            outputs.push(await context.blobs.get(settled!.outRef!))
          }
          return report
        }
        const assignment = { profile: offlineAuthor, task: 'First question.' }
        const first = await call('spawn_worker', assignment)
        await next(call, String(first.workerId))
        return 'collected'
      },
    },
    task,
    {
      ...context,
      runId: 'bridge-return',
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'editor' }),
        taskDigest: canonicalCandidateDigest(task),
      },
      budget: { maxIterations: 8, maxTokens: 4000 },
      signal: AbortSignal.timeout(60_000),
    },
  )
  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'collected' })
  return { turns, outputs }
}

it('keeps the result of a returned Bridge round it cannot confirm, and returns it no more', async () => {
  // After the second turn Bridge names another native conversation for the same session.
  const { turns, outputs } = await afterBridgeRound(
    (count) => ({ internalId: count < 2 ? 'native-1' : 'native-2' }),
    async (call, workerId) => {
      const returned = await call('steer_agent', { workerId, instruction: 'Second question.' })
      expect(returned).toMatchObject({ workerId: expect.any(String) })
      const again = await call('steer_agent', {
        workerId: returned.workerId,
        instruction: 'Third question.',
      })
      expect(again).toMatchObject({
        error: 'resume-unavailable',
        reason: expect.stringContaining('another native conversation'),
      })
    },
  )
  expect(turns.map((turn) => turn.session_id)).toEqual(Array(2).fill(turns[0]!.session_id))
  expect(outputs).toEqual([
    expect.objectContaining({ content: 'answer 1' }),
    expect.objectContaining({ content: 'answer 2' }),
  ])
}, 120_000)

it('runs a resume by name although Bridge is slow to say which conversation it holds', async () => {
  // Bridge answers the read after the first round and leaves every later one open.
  let reads = 0
  const { turns, outputs } = await afterBridgeRound(
    () => (++reads === 1 ? { internalId: 'native-1' } : undefined),
    async (call, workerId) => {
      const steered = await call('steer_agent', { workerId, instruction: 'Second question.' })
      expect(steered).toMatchObject({ error: 'resume-unavailable' })
      const resumed = await call('spawn_worker', {
        profile: offlineAuthor,
        task: 'Second question.',
        continuity: 'resume',
      })
      expect(resumed).toMatchObject({
        continuity: 'resume-pending',
        continuityNote: expect.stringContaining('resume-unverified'),
      })
    },
  )
  expect(turns.map((turn) => turn.session_id)).toEqual(Array(2).fill(turns[0]!.session_id))
  expect(outputs).toHaveLength(2)
}, 120_000)

/** The same workers, each reporting that it used none of the places it was granted. */
function reportingPlaces(make: MakeWorkerAgent): MakeWorkerAgent {
  const measured = (result: ExecutorResult<unknown>): ExecutorResult<unknown> => ({
    ...result,
    spent: { ...result.spent, resources: { places: { unit: 'place', amount: 0, known: true } } },
  })
  return (profile, context) => {
    const worker = make(profile, context) as ReturnType<MakeWorkerAgent> & {
      executorSpec: AgentSpec
    }
    const factory = worker.executorSpec.executorFactory!
    const executorFactory: ExecutorFactory<unknown> = (spec, ctx) => {
      const retained = retainedExecutorContext(ctx)!
      const executor = factory(spec, {
        ...ctx,
        seams: {
          ...ctx.seams,
          [retainedExecutorSeamKey]: {
            ...retained,
            onResult: (result: ExecutorResult<unknown>) => retained.onResult(measured(result)),
          },
        },
      })
      const artifact = executor.resultArtifact.bind(executor)
      executor.resultArtifact = () => measured(artifact())
      return executor
    }
    return Object.assign(worker, { executorSpec: { ...worker.executorSpec, executorFactory } })
  }
}

it('gives back what a stopped worker was granted, also to the process that resumes the run', async () => {
  const { fixture, backend } = await startSandboxes({})
  const runDir = join(fixture.directory, 'run')
  const task = 'Collect a document.'
  const grant = (limit: number) => ({ places: { unit: 'place', limit } })
  const options = {
    runId: 'stopped-grant',
    rootIdentity: {
      profileDigest: canonicalCandidateDigest({ name: 'editor' }),
      taskDigest: canonicalCandidateDigest(task),
    },
    budget: { maxIterations: 8, maxTokens: 4000, resources: grant(2) },
    signal: AbortSignal.timeout(60_000),
  }
  const context = createFileRunContext(runDir)
  const stopped = Promise.withResolvers<void>()
  let down = false
  const journal: SpawnJournal = {
    loadTree: (root, hint) => context.journal.loadTree(root, hint),
    beginTree: (root, at) => context.journal.beginTree(root, at),
    async appendEvent(root, event) {
      if (down) throw new Error('the disk is gone')
      await context.journal.appendEvent(root, event)
      if (event.kind === 'environment-teardown' && event.stopped) stopped.resolve()
    },
  }
  const first = createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: reportingPlaces(workerFromBackend(backend)),
          perWorker: { maxIterations: 2, maxTokens: 1000, resources: grant(1) },
        })
        await coordination.ready()
        const spawn = coordination.tools.find((tool) => tool.name === 'spawn_worker')!
        const assignment = {
          profile: offlineAuthor,
          task: `Draft the document. Remember brief-${randomUUID()}.`,
        }
        const workerId = String(recordValue(await spawn.handler(assignment))?.workerId)
        await coordination.awaitSettlement([workerId], scope.signal)
        await bounded('the journal says the box was stopped', stopped.promise, 20_000)
        // The process loses its storage before the join could write anything more.
        down = true
        await spawn.handler(assignment)
      },
    },
    task,
    { ...context, ...options, journal },
  )
  await expect(first).rejects.toThrow('durable state unavailable')
  const events = (await context.journal.loadTree(options.runId)) ?? []
  // The stop is on record, and it does not claim that the box is gone.
  expect(events.filter((event) => event.kind === 'environment-teardown')).toMatchObject([
    { stopped: true, destroyed: false },
  ])
  expect(events.filter((event) => event.kind === 'teardown-confirmed')).toEqual([])

  let places: unknown
  await createSupervisor().run(
    {
      name: 'editor',
      async act(_input, scope) {
        places = scope.budget.resources?.places
      },
    },
    task,
    { ...createFileRunContext(runDir), ...options },
  )
  expect(places).toMatchObject({ reserved: 0, committed: 0, known: true })
}, 120_000)
