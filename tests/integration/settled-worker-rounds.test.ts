import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { type RetainedWorkspacePublication, Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { recordValue } from '../../src/record-value'
import { createFileRunContext, createSupervisor, workerFromBackend } from '../../src/runtime/index'
import type { ExecutorConfig } from '../../src/runtime/supervise/executor-config'
import type { JudgeWorker } from '../../src/runtime/supervise/judgement'
import { identifyProviderLookups, identifyReviewLookups } from './fixtures/observation-read-kind.mjs'
import { bridgeEntry, withReturnedWorkerBridge } from './fixtures/returned-worker-bridge-harness'
import { ProcessFixture, prepareExecutables } from './fixtures/uncertain-create-harness'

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
          const observe = coordination.tools.find((tool) => tool.name === 'observe_agent')!
          const observed = recordValue(await observe.handler({ workerId, events: false }))!
          const expected = version === 0 ? { status: 'fresh' } : { status: 'same', previousWorkerId: ids.at(-1) }
          if (fixture) {
            const runs = (await fixture.state()).runs
            const first = runs[0]!
            const actual = runs.at(-1)!
            expect(observed.continuity).toMatchObject({
              ...expected, backend: 'provider', provider: actual.runControlRef.provider,
              environmentId: actual.environmentId, sessionId: actual.sessionId,
            })
            expect([actual.environmentId, actual.sessionId]).toEqual([first.environmentId, first.sessionId])
            if (version > 0) {
              const prior = runs.filter((run) => run.environmentId === first.environmentId).at(-2)!
              const journal = await context.journal.loadTree(runId)
              expect(journal).toContainEqual(expect.objectContaining({
                kind: 'execution-admitted', id: workerId, admission: expect.objectContaining({
                  phase: 'dispatched', previousRun: prior.runControlRef, controlRef: actual.runControlRef,
                }),
              }))
            }
          } else {
            const path = join(directory, 'workspace')
            const workspace = await stat(path, { bigint: true })
            expect(output.nativeThreadId).toMatch(/^[a-f0-9-]{36}$/u)
            expect(observed.continuity).toMatchObject({
              ...expected, backend: 'bridge', workspaceId: `${workspace.dev}:${workspace.ino}:${workspace.birthtimeNs}`,
              sessionId: output.nativeThreadId,
            })
          }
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
          continuityByProfile: { author: 'resume' },
        })
        await coordination.ready()
        expect(coordination.settled().map((worker) => worker.id)).toEqual(
          expect.arrayContaining(ids),
        )
        const spawn = coordination.tools.find((tool) => tool.name === 'spawn_worker')!
        for (const request of [{}, { continuity: 'resume' }]) {
          const coldResume = await spawn.handler({
            profile,
            task: 'Please check the legend.',
            ...request,
          })
          expect(coldResume).toMatchObject({
            error: 'resume-unavailable',
            handoff: { workerId: ids.at(-1), result: { outRef: references.at(-1) } },
          })
        }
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
    await withReturnedWorkerBridge(
      directory,
      new URL('./fixtures/returned-worker-codex.cjs', import.meta.url),
      (seam) => exerciseRounds(directory, seam),
    )
  },
  90_000,
)

async function returnedSandbox(labelLookups = false) {
  const { bundle, executables } = await prepareExecutables()
  onTestFinished(() => rm(bundle, { recursive: true, force: true }))
  const fixture = await ProcessFixture.start('json-returned-worker', executables, {
    coordinator: false,
  })
  const client = new Sandbox({
    apiKey: 'fixture',
    baseUrl: fixture.url,
    platformUrl: fixture.url,
    trustLocalCliAuth: false,
    directExec: false,
  })
  const provider = createTangleProvider({
    client,
    modelCredentials: { apiKeyEnv: 'RETURNED_WORKER_FIXTURE_KEY', baseUrl: fixture.url },
  })
  const backend = {
    backend: 'provider' as const,
    provider: labelLookups ? identifyProviderLookups(provider) : provider,
    reviewSandbox: labelLookups ? identifyReviewLookups(client) : client,
    defaults: { retain: { paths: ['draft.json'] } },
    outputFormat: 'json' as const,
  }
  return { fixture, client, backend }
}

it('returns three hand-ins through the Sandbox SDK and releases the box between reviews', async () => {
  const { fixture, client, backend } = await returnedSandbox()
  await fixture.control({ finish: true, holdRevisedHandIn: true, refuseFirstReviewResume: true })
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

it.each(['region-full', 'cancel-next', 'first-host-full'] as const)(
  'rotates the shared provider probe across two returned workers (%s)',
  async (scenario) => {
    const cancelProbe = scenario === 'cancel-next'
    const oneHostFull = scenario === 'first-host-full'
    const { fixture, backend } = await returnedSandbox()
    await fixture.control({ finish: true })
    const context = createFileRunContext(join(fixture.directory, 'run'))
    const runId = 'shared-region'
    const signal = AbortSignal.timeout(45_000)
    const result = await createSupervisor().run(
      {
        name: 'editor',
        async act(_input, scope) {
          const coordination = createCoordinationTools({
            scope,
            blobs: context.blobs,
            makeWorkerAgent: workerFromBackend(backend),
            perWorker: { maxIterations: 2, maxTokens: 100 },
          })
          await coordination.ready()
          const call = async (name: string, args: Record<string, unknown>) => {
            const tool = coordination.tools.find((entry) => entry.name === name)!
            return recordValue(await tool.handler(args)) ?? {}
          }
          const wait = (id: string) => coordination.awaitSettlement([id], signal)
          const ids: string[] = []
          for (const name of ['editorial', 'citations']) {
            const admitted = await call('spawn_worker', {
              key: name,
              profile: { name, harness: 'codex', model: { provider: 'offline', default: 'fixture-model' } },
              task: 'Draft your document. Remember brief-' + randomUUID(),
            })
            const id = String(admitted.workerId)
            await wait(id)
            expect(coordination.settled().find((row) => row.id === id)).toMatchObject({ status: 'done' })
            ids.push(id)
          }
          const revise = async (id: string) => {
            const result = await call('steer_agent', { workerId: id, instruction: 'Add the source for repair-' + randomUUID() })
            expect(result).toMatchObject({ outcome: 'continuation-admitted', priorWorkerId: id })
            return String(result.workerId)
          }
          const refusals = (state: Awaited<ReturnType<typeof fixture.state>>) =>
            state.requests.filter((row) => row.kind === 'resume-capacity-refused')
          const source = (await fixture.state()).runs[0]!
          await fixture.control({
            refuseReviewWakes: oneHostFull ? 2 : 3,
            holdFirstRegionRefusal: true,
            ...(oneHostFull && { fullReviewHost: source.environmentId }),
          })
          const first = await revise(ids[0]!)
          await fixture.wait('first physical wake is in flight', async () =>
            (await fixture.state()).requests.some((row) => row.kind === 'first-region-probe-held'))
          let second: string
          try {
            second = await revise(ids[1]!)
            await fixture.wait('the second returned worker has reached provider admission', async () =>
              (await context.journal.loadTree(runId))?.some((row) =>
                row.kind === 'execution-admitted' && row.id === second && row.admission.phase === 'intent') ?? false)
          } finally {
            await fixture.control({ releaseFirstRegionRefusal: true })
          }
          for (const workerId of [first, second]) {
            await expect.poll(async () => (await call('observe_agent', { workerId })).waitingForMachine)
              .toMatchObject({ refusals: expect.any(Number), nextAttemptAt: expect.any(String) })
          }
          if (cancelProbe) {
            await fixture.wait('the other host reports the second region refusal', async () => refusals(await fixture.state()).length >= 2)
            await call('cancel_worker', { workerId: first })
          }
          await wait(second)
          if (!cancelProbe) await wait(first)
          const accepted = coordination.settled().filter((row) => row.status === 'done').map((row) => row.id)
          expect(accepted).toContain(second)
          if (cancelProbe) expect(accepted).not.toContain(first)
          else expect(accepted).toContain(first)
          return 'done'
        },
      },
      'Edit both paragraphs.',
      {
        ...context,
        runId,
        workerSlots: 2,
        budget: { maxIterations: 12, maxTokens: 1000 },
        rootIdentity: { profileDigest: canonicalCandidateDigest({ name: 'editor' }), taskDigest: canonicalCandidateDigest('Edit both paragraphs.') },
        signal,
      },
    )
    expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'done' })
    const state = await fixture.state()
    expect(state.failures).toEqual([])
    expect(state.boxes).toHaveLength(2)
    const [first, second] = state.runs.map((run) => run.environmentId)
    const wakes = state.requests.filter((row) => row.kind === 'resume-capacity-refused' || row.kind === 'resume')
    const expected = oneHostFull
      ? [first, second, first, first]
      : cancelProbe ? [first, second, second, second] : [first, second, first, second, first]
    expect(wakes.map((row) => row.environmentId)).toEqual(expected)
    expect(wakes.filter((row) => row.kind === 'resume-capacity-refused')).toHaveLength(oneHostFull ? 2 : 3)
    if (oneHostFull) expect(wakes[1]).toMatchObject({ kind: 'resume', environmentId: second })
    const times = wakes.map((row) => Date.parse(String(row.at)))
    for (const [i, minimum] of (oneHostFull ? [1000, 0, 1000] : [1000, 2000, 4000]).entries()) {
      expect(times[i + 1]! - times[i]!).toBeGreaterThanOrEqual(minimum)
    }
    expect(state.runs.filter((run) => run.environmentId === first)).toHaveLength(cancelProbe ? 1 : 2)
    expect(state.runs.filter((run) => run.environmentId === second)).toHaveLength(2)
    expect(state.runs).toHaveLength(cancelProbe ? 3 : 4)
  },
  90_000,
)

it.each(['preflight', 'provider-get', 'dispatch'] as const)(
  'keeps the original hand-in when %s returns another real worker’s identity',
  async (stage) => {
    const { fixture, backend } = await returnedSandbox(true)
    await fixture.control({ finish: true })
    const runId = 'switched-return'
    const task = 'Review the two documents independently.'
    const context = createFileRunContext(join(fixture.directory, 'run'))
    const signal = AbortSignal.timeout(40_000)
    let successor: string | undefined
    let inspected = false
    const result = await createSupervisor().run({
      name: 'editor',
      async act(_input, scope) {
        const coordination = createCoordinationTools({
          scope, blobs: context.blobs, makeWorkerAgent: workerFromBackend(backend),
          perWorker: { maxIterations: 2, maxTokens: 100 },
        })
        await coordination.ready()
        const call = async (name: string, args: Record<string, unknown>) =>
          recordValue(await coordination.tools.find((tool) => tool.name === name)!.handler(args)) ?? {}
        const ids: string[] = []
        for (const name of ['author', 'reviewer']) {
          const admitted = await call('spawn_worker', {
            key: name,
            profile: { name, harness: 'codex', model: { provider: 'offline', default: 'fixture-model' } },
            task: 'Remember brief-' + randomUUID() + ' and write the document.',
          })
          const id = String(admitted.workerId)
          await coordination.awaitSettlement([id], signal)
          expect(coordination.settled().find((item) => item.id === id)).toMatchObject({ status: 'done' })
          ids.push(id)
        }
        await fixture.wait('both stopped boxes have been read back', async () => {
          const { boxes, requests } = await fixture.state()
          return boxes.length === 2 && boxes.every((box) => {
            const stop = requests.findIndex((row) => row.kind === 'stop' && row.environmentId === box.id)
            return stop >= 0 && requests.slice(stop + 1).some((row) =>
              row.kind === 'managed-review-lookup' && row.environmentId === box.id)
          })
        })
        const [source, other] = (await fixture.state()).runs
        expect(source!.environmentId).not.toBe(other!.environmentId)
        expect(source!.sessionId).not.toBe(other!.sessionId)
        const prior = await call('observe_agent', { workerId: ids[0], events: false })
        expect(prior.continuity).toMatchObject({
          status: 'fresh', environmentId: source!.environmentId, sessionId: source!.sessionId,
        })
        await fixture.control({ switchReturnedIdentity: { stage, source: source!.environmentId, reported: other!.environmentId } })
        const steer = await call('steer_agent', { workerId: ids[0], instruction: 'Correct the reference repair-' + randomUUID() })
        if (stage === 'preflight') {
          expect(steer).toMatchObject({
            outcome: 'continuation-refused', error: 'resume-unavailable',
            handoff: { workerId: ids[0], result: { outRef: prior.outRef, output: prior.output } },
          })
        } else {
          expect(steer).toMatchObject({ outcome: 'continuation-admitted', priorWorkerId: ids[0] })
          successor = String(steer.workerId)
          try {
            await fixture.wait('the provider holds its mismatched identity reply', async () =>
              (await fixture.state()).requests.some((row) => row.kind === 'return-identity-switched' && row.stage === stage))
            const live = await call('observe_agent', { workerId: successor, events: false })
            expect(live.continuity).toMatchObject({ status: 'pending' })
            expect(live.continuity).not.toHaveProperty('environmentId')
            expect(live.continuity).not.toHaveProperty('sessionId')
          } finally {
            await fixture.control({ releaseIdentityReply: true })
          }
          await coordination.awaitSettlement([successor], signal)
          const observed = await call('observe_agent', { workerId: successor, events: false })
          const continuity = recordValue(observed.continuity)
          expect(continuity?.status).toBe('unavailable')
          expect(continuity).not.toHaveProperty('environmentId')
          expect(continuity).not.toHaveProperty('sessionId')
          expect(observed.status).not.toBe('done')
        }
        expect(await call('observe_agent', { workerId: ids[0], events: false }))
          .toMatchObject({ outRef: prior.outRef, output: prior.output, continuity: prior.continuity })
        inspected = true
        return 'observed'
      },
    }, task, {
      ...context, runId, workerSlots: 2, budget: { maxIterations: 12, maxTokens: 1000 },
      rootIdentity: { profileDigest: canonicalCandidateDigest({ name: 'editor' }), taskDigest: canonicalCandidateDigest(task) },
      signal,
    })
    expect(inspected, JSON.stringify(result)).toBe(true)
    const state = await fixture.state()
    expect(state.failures).toEqual([])
    expect(state.boxes).toHaveLength(2)
    expect(state.runs).toHaveLength(2)
    const [source, other] = state.runs
    expect(state.requests).toContainEqual(expect.objectContaining({
      kind: 'return-identity-switched', stage, requested: source!.environmentId, reported: other!.environmentId,
      ...(stage === 'dispatch' && { requestedSessionId: source!.sessionId, reportedSessionId: other!.sessionId }),
    }))
    expect(state.requests.filter((row) => row.kind === 'resume').map((row) => row.environmentId))
      .toEqual(stage === 'preflight' ? [] : [source!.environmentId])
    const events = (await context.journal.loadTree(runId)) ?? []
    expect(events.filter((row) => row.kind === 'spawned' && row.parent === runId)).toHaveLength(stage === 'preflight' ? 2 : 3)
    if (successor) {
      const admissions = events.flatMap((row) => row.kind === 'execution-admitted' && row.id === successor ? [row.admission] : [])
      expect(admissions.filter((row) => row.phase === 'dispatched')).toEqual([])
      if (stage === 'dispatch') expect(admissions).toContainEqual(expect.objectContaining({
        phase: 'environment', environmentId: source!.environmentId, sessionId: source!.sessionId,
      }))
    }
  }, 90_000,
)

it('keeps a stopped hand-in steerable on its original worker after a capacity wait expires', async () => {
  const { fixture, client, backend } = await returnedSandbox()
  await fixture.control({ finish: true })
  const context = createFileRunContext(join(fixture.directory, 'run'))
  const runId = 'capacity-expired-hand-in'
  const capacityRetryWindowMs = 4_500
  const signal = AbortSignal.timeout(45_000)
  const brief = 'brief-' + randomUUID()
  const fault = 'repair-' + randomUUID()
  const task = 'Review the document.'
  const result = await createSupervisor().run(
    {
      name: 'editor',
      async act(_task, scope) {
        const coordination = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: workerFromBackend({ ...backend, defaults: {}, capacityRetryWindowMs }),
          perWorker: { maxIterations: 2, maxTokens: 100 },
        })
        await coordination.ready()
        const call = async (name: string, args: Record<string, unknown>) => {
          const tool = coordination.tools.find((entry) => entry.name === name)!
          return recordValue(await tool.handler(args)) ?? {}
        }
        const original = await call('spawn_worker', {
          key: 'document',
          profile: { name: 'author', harness: 'codex', model: { provider: 'offline', default: 'fixture-model' } },
          task: `Draft the document. Remember ${brief}.`,
        })
        if (typeof original.workerId !== 'string') throw new Error('Original assignment was refused')
        const author = original.workerId
        await coordination.awaitSettlement([author], signal)
        const observe = (workerId: string) => call('observe_agent', { workerId, events: false })
        const prior = await observe(author)
        const output = recordValue(prior.output)
        expect(prior).toMatchObject({ status: 'done', outRef: expect.any(String) })
        expect(output).toMatchObject({ documentId: expect.any(String), commitment: expect.any(String), fixes: [] })
        const source = (await fixture.state()).runs[0]!
        await fixture.wait('the original sandbox stops', async () =>
          (await client.get(source.environmentId)).status === 'stopped')
        const incarnation = (await client.get(source.environmentId)).filesystemIncarnationId
        expect(incarnation).toEqual(expect.any(String))
        const draft = join(fixture.directory, source.environmentId, 'draft.json')
        const before = await readFile(draft, 'utf8')
        // A published revision would be recoverable even if the original workspace had been deleted.
        await expect(stat(join(fixture.directory, 'published'))).rejects.toMatchObject({ code: 'ENOENT' })

        await fixture.control({ refuseReviewWakes: 100, fullReviewHost: source.environmentId })
        const steer = () => call('steer_agent', {
          workerId: author,
          instruction: `Supply the missing source for ${fault}.`,
        })
        const attempted = await steer()
        expect(attempted).toMatchObject({ outcome: 'continuation-admitted', priorWorkerId: author })
        const failedId = String(attempted.workerId)
        await coordination.awaitSettlement([failedId], signal)
        const expired = await fixture.state()
        const refusals = expired.requests.filter((row) => row.kind === 'resume-capacity-refused')
        expect(refusals.length).toBeGreaterThan(0)
        expect(refusals.every((row) => row.environmentId === source.environmentId && row.status === 503)).toBe(true)
        expect(Date.now() - Date.parse(String(refusals[0]!.at))).toBeGreaterThanOrEqual(capacityRetryWindowMs)
        expect(expired.runs).toHaveLength(1)
        const failed = await observe(failedId)
        expect(failed.status).not.toBe('done')
        expect(scope.budget.committedTokens).toBe(5)
        expect(scope.budget.reservedTokens).toBe(0)
        expect(await observe(author)).toMatchObject({ status: 'done', outRef: prior.outRef, output: prior.output })
        expect(expired.lost, 'the waiting successor relinquishes the stopped hand-in to its author').not.toContain(source.environmentId)
        expect(await client.get(source.environmentId)).toMatchObject({
          id: source.environmentId, status: 'stopped', filesystemIncarnationId: incarnation,
        })
        expect(await readFile(draft, 'utf8')).toBe(before)

        await fixture.control({ refuseReviewWakes: 0 })
        const retried = await steer()
        expect(retried).toMatchObject({ outcome: 'continuation-admitted', priorWorkerId: author })
        const retryId = String(retried.workerId)
        expect(retryId).not.toBe(failedId)
        await coordination.awaitSettlement([retryId], signal)
        const revision = await observe(retryId)
        expect(revision).toMatchObject({
          status: 'done',
          continuity: {
            status: 'same', previousWorkerId: author,
            environmentId: source.environmentId, sessionId: source.sessionId,
          },
          output: { documentId: output!.documentId, recalled: brief, fixes: [fault], previous: [] },
        })
        const remembered = recordValue(revision.output)?.remembered
        if (typeof remembered !== 'string') throw new Error('No secret from the original native conversation')
        expect(createHash('sha256').update(remembered).digest('hex')).toBe(output!.commitment)
        expect(JSON.parse(await readFile(draft, 'utf8'))).toMatchObject({ documentId: output!.documentId, fixes: [fault] })
        await expect(stat(join(fixture.directory, 'published'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(scope.budget.committedTokens).toBe(10)
        const history = (await context.journal.loadTree(runId)) ?? []
        expect(history.some((event) => event.kind === 'execution-admitted' && event.id === failedId &&
          event.admission.phase === 'dispatched')).toBe(false)
        expect(history).toContainEqual(expect.objectContaining({
          kind: 'execution-admitted', id: retryId,
          admission: expect.objectContaining({ phase: 'dispatched', previousRun: source.runControlRef }),
        }))
        return 'revised'
      },
    },
    task,
    {
      ...context, runId, workerSlots: 1, budget: { maxIterations: 12, maxTokens: 1000 },
      rootIdentity: { profileDigest: canonicalCandidateDigest({ name: 'editor' }), taskDigest: canonicalCandidateDigest(task) },
      signal,
    },
  )
  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'revised' })
  const final = await fixture.state()
  expect(final.failures).toEqual([])
  expect(final.boxes).toHaveLength(1)
  expect(final.runs).toHaveLength(2)
  expect(final.requests.filter((row) => row.kind === 'delete').map((row) => row.environmentId)).toEqual([final.boxes[0]!.id])
}, 60_000)
