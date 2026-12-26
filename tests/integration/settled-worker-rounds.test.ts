import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { recordValue } from '../../src/record-value'
import { createFileRunContext, createSupervisor, workerFromBackend } from '../../src/runtime/index'
import type { ExecutorConfig } from '../../src/runtime/supervise/executor-config'
import { prepareExecutables, ProcessFixture } from './fixtures/uncertain-create-harness'

const bridgeEntry = process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY

async function exerciseRounds(directory: string, backend: ExecutorConfig) {
  const runId = 'returned-hand-ins'
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const marker = 'brief-' + randomUUID()
  const faults = [
    'The header lacks a unit.',
    'The legend uses the wrong symbol.',
    'The caption omits the source.',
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
          toolNames: ['spawn_worker', 'steer_agent'],
        })
        await coordination.ready()
        const call = async (name: string, args: Record<string, unknown>) => {
          const tool = coordination.tools.find((entry) => entry.name === name)
          if (!tool) throw new Error(`Missing ${name}`)
          const report = recordValue(await tool.handler(args))
          if (typeof report?.workerId !== 'string')
            throw new Error(`${name} refused: ${JSON.stringify(report)}`)
          return { ...report, workerId: report.workerId }
        }
        const profile = {
          name: 'author',
          harness: 'codex',
          model: { provider: 'offline', default: 'fixture-model' },
        }
        let { workerId } = await call('spawn_worker', {
          key: 'document',
          profile,
          task: `Draft the document. Remember the review reference ${marker}.`,
        })
        let start = performance.now()
        for (let version = 0; version <= faults.length; version++) {
          expect(await coordination.awaitSettlement([workerId], scope.signal)).toEqual([workerId])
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
          expect(settled.spent?.tokens).toMatchObject({ input: 3, output: 2 })
          expect(scope.budget.reservedTokens).toBe(0)
          expect(scope.budget.committedTokens).toBe(5 * (version === 0 ? 1 : version + 2))
          ids.push(workerId)
          references.push(settled.outRef)
          outputs.push(output)
          if (version === 0) {
            // A later hand-in under the very same profile must not become the steer target.
            const siblingMarker = 'brief-' + randomUUID()
            const sibling = await call('spawn_worker', {
              profile, key: 'other-document', task: `Draft the other document. Remember ${siblingMarker}.`,
            })
            await coordination.awaitSettlement([sibling.workerId], scope.signal)
            const other = coordination.settled().find((entry) => entry.id === sibling.workerId)
            if (!other?.outRef) throw new Error(`No sibling result: ${JSON.stringify(other)}`)
            const otherOutput = recordValue(await context.blobs.get(other.outRef))
            expect(otherOutput).toMatchObject({ recalled: siblingMarker, previous: [], fixes: [] })
            expect(otherOutput?.documentId).not.toBe(output.documentId)
          }
          const fault = faults[version]
          if (!fault) break
          start = performance.now()
          const continued = await call('steer_agent', {
            workerId,
            instruction: `Reader finding ${fault.id}. ${fault.description} Fix this and hand in again.`,
          })
          expect(continued).toMatchObject({
            outcome: 'continued',
            priorWorkerId: workerId,
            delivered: false,
          })
          workerId = continued.workerId
        }
        return 'accepted'
      },
    },
    task,
    {
      ...context,
      runId,
      rootIdentity,
      workerSlots: 1,
      budget,
      signal: AbortSignal.timeout(60_000),
    },
  )
  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'accepted' })
  expect(new Set(ids).size).toBe(4)
  expect(new Set(references).size).toBe(4)
  const reopened = createFileRunContext(runDir)
  const events = (await reopened.journal.loadTree(runId)) ?? []
  expect(events.filter((event) => event.kind === 'settled' && ids.includes(event.id))).toMatchObject(
    ids.map((id, i) => ({ id, outRef: references[i], spent: { tokens: { input: 3, output: 2 } } })),
  )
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
          toolNames: ['spawn_worker', 'steer_agent'],
          replaySettlements: true,
        })
        await coordination.ready()
        const steer = coordination.tools.find((tool) => tool.name === 'steer_agent')!
        return steer.handler({ workerId: ids.at(-1), instruction: 'Please check the legend.' })
      },
    },
    task,
    { ...reopened, runId, rootIdentity, workerSlots: 1, budget, signal: AbortSignal.timeout(10_000) },
  )
  expect(replayed, JSON.stringify(replayed)).toMatchObject({
    kind: 'winner',
    out: { delivered: false, outcome: 'already-settled' },
  })
  console.info(`${backend.backend} additional hand-ins (ms): ${roundMs.join(', ')}`)
}

it.skipIf(!bridgeEntry)('returns three hand-ins through Bridge and resumes the native Codex thread', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'returned-worker-bridge-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const home = join(directory, 'home')
  const workspace = join(directory, 'workspace')
  await Promise.all([mkdir(home), mkdir(workspace)])
  const executable = join(directory, 'codex')
  await copyFile(new URL('./fixtures/returned-worker-codex.cjs', import.meta.url), executable)
  await chmod(executable, 0o700)
  const child = fork(new URL('./fixtures/returned-worker-bridge.mjs', import.meta.url), [], {
    execArgv: [],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: join(home, '.codex'),
      RUNTIME_BRIDGE_PACKAGE_ENTRY: bridgeEntry,
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_DATA_DIR: join(directory, 'bridge'),
      BRIDGE_BACKENDS: 'codex',
      BRIDGE_TRACE: 'off',
      CODEX_BIN: executable,
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const closed = once(child, 'close')
  try {
    const [message] = await Promise.race([
      once(child, 'message'),
      closed.then(([code]) => { throw new Error(`Bridge exited before readiness (${code})`) }),
    ])
    if (typeof message?.url !== 'string') throw new Error('Bridge supplied no listener')
    await exerciseRounds(directory, {
      backend: 'bridge',
      bridgeUrl: message.url,
      cwd: workspace,
      outputFormat: 'json',
    })
  } finally {
    if (child.connected) child.disconnect()
    await closed
  }
}, 90_000)

it('returns three hand-ins through the Sandbox SDK and releases the box between reviews', async () => {
  const { bundle, executables } = await prepareExecutables()
  onTestFinished(() => rm(bundle, { recursive: true, force: true }))
  const fixture = await ProcessFixture.start('json-returned-worker', executables, {
    coordinator: false,
  })
  await fixture.control({ finish: true })
  const client = new Sandbox({
    apiKey: 'fixture',
    baseUrl: fixture.url,
    platformUrl: fixture.url,
    trustLocalCliAuth: false,
    directExec: false,
  })
  await exerciseRounds(fixture.directory, {
    backend: 'provider',
    provider: createTangleProvider({ client }),
    reviewSandbox: client,
    outputFormat: 'json',
  })
  const state = await fixture.state()
  expect(state.failures).toEqual([])
  expect(state.boxes).toHaveLength(2)
  expect(state.runs).toHaveLength(5)
  expect(new Set(state.runs.map((run) => run.executionId)).size).toBe(5)
  const main = state.runs[0]!
  const sibling = state.runs[1]!
  expect(sibling.environmentId).not.toBe(main.environmentId)
  expect(sibling.sessionId).not.toBe(main.sessionId)
  expect(state.runs.slice(2)).toMatchObject(Array.from({ length: 3 }, () => ({
    environmentId: main.environmentId, sessionId: main.sessionId,
  })))
  expect(state.requests.filter((row) => ['dispatch', 'stop', 'resume'].includes(row.kind))
    .map((row) => row.kind)).toEqual([
    'dispatch', 'stop', 'dispatch', 'stop', 'resume', 'dispatch', 'stop', 'resume', 'dispatch', 'stop',
    'resume', 'dispatch', 'stop',
  ])
  expect(state.lost.toSorted()).toEqual(state.boxes.map((box) => box.id).toSorted())
}, 90_000)
