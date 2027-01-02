import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import type { CoordinationTools, MakeWorkerAgent } from '../../src/mcp/tools/coordination-contracts'
import { runSettledCommand } from '../../src/mcp/worktree-harness'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import type { CoordinationHttpAudit } from '../../src/runtime/supervise/coordination-http'
import {
  type CoordinationControlAccess,
  type CoordinationMcpHandle,
  serveCoordinationMcpForManager,
} from '../../src/runtime/supervise/coordination-mcp'
import { driverChild, withDriverExecutor } from '../../src/runtime/supervise/driver-executor'
import { executorObservation } from '../../src/runtime/supervise/executor-observation'
import { connectRemoteSupervisorControl } from '../../src/runtime/supervise/remote-supervisor'
import {
  bindScopeRetainedOwnerProvider,
  prepareScopeRetainedOwnerTask,
  scopeRetainedOwnerContext,
} from '../../src/runtime/supervise/retained-scope-owner'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  Executor,
  ExecutorFactory,
  ExecutorResult,
  Scope,
} from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

async function rpc(
  url: string,
  headers: Readonly<Record<string, string>>,
  method = 'tools/list',
  params?: unknown,
) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    signal: AbortSignal.timeout(5000),
  })
  return { status: response.status, body: await response.json() }
}

/** Keeps a worker without a machine until `placed`, and its teardown open until `ended`. */
interface WorkerHold {
  readonly placed: Promise<void>
  readonly ended: Promise<void>
  /** The worker's process exits by itself, instead of running until it is stopped. A `failed`
   *  worker is lost with its machine, and nothing confirms that it stopped. */
  readonly ends?: 'done' | 'failed'
}

/** An actual OS process admitted through the public custom worker seam. No model or native
 * profile-materialization claim is made. Without `inbox` it honestly has no steering inbox. */
function processWorker(directory: string, inbox = false, hold?: WorkerHold): MakeWorkerAgent {
  return (profile) => {
    const stop = new AbortController()
    let pending: Promise<ExecutorResult<unknown>> | undefined
    let artifact: ExecutorResult<unknown> | undefined
    let executionSignal: AbortSignal | undefined
    let started: number | undefined
    const executor: Executor<unknown> = {
      runtime: 'control-http-process',
      ...(inbox
        ? {
            deliver(message: unknown) {
              appendFileSync(join(directory, 'inbox.ndjson'), `${JSON.stringify(message)}\n`)
              return true
            },
          }
        : {}),
      execute(_task, signal) {
        started = performance.now()
        executionSignal = AbortSignal.any([signal, stop.signal])
        pending = runSettledCommand({
          command: process.execPath,
          args: [
            '-e',
            `require('node:fs').writeFileSync('worker.pid',String(process.pid));${hold?.ends ? '' : 'setInterval(()=>{},100)'}`,
          ],
          cwd: directory,
          timeoutMs: 10000,
          signal: executionSignal,
        }).then((child) => {
          const out = { content: child.stdout }
          artifact = {
            out,
            outRef: contentAddress(out),
            verdict: { valid: child.exitCode === 0, score: child.exitCode === 0 ? 1 : 0 },
            spent: {
              iterations: 1,
              tokens: { input: 0, output: 0 },
              tokensKnown: true,
              usd: 0,
              usdKnown: true,
              ms: performance.now() - started!,
            },
          }
          return artifact
        })
        return pending
      },
      async teardown() {
        stop.abort('control process fixture teardown')
        await pending?.catch((error) => {
          // The maintained runner throws the caller's abort reason only AFTER process-tree
          // termination is confirmed. A different failure must not become destroyed:true.
          const reason = executionSignal?.reason
          const aborted =
            executionSignal?.aborted &&
            (error === reason ||
              (!(reason instanceof Error) &&
                error instanceof Error &&
                error.message === String(reason)))
          if (!aborted) throw error
        })
        return { destroyed: true }
      },
      accounting() {
        const spent = artifact?.spent ?? {
          iterations: started === undefined ? 0 : 1,
          tokens: { input: 0, output: 0 },
          tokensKnown: true,
          usd: 0,
          usdKnown: true,
          ms: started === undefined ? 0 : performance.now() - started,
        }
        return { reported: spent, reservation: spent }
      },
      resultArtifact() {
        if (!artifact) throw new Error('process has not produced an artifact')
        return artifact
      },
    }
    const heldWorker: ExecutorFactory<unknown> = (_spec, context) => ({
      ...executor,
      async execute(task, signal) {
        const observation = executorObservation(context)
        observation?.machine({
          state: 'refused',
          refusal: new Error('No host has room for this worker now.'),
          nextAttemptAt: Date.now() + 60_000,
        })
        await hold?.placed
        signal.throwIfAborted()
        observation?.machine({ state: 'ready' })
        const result = (await executor.execute(task, signal)) as ExecutorResult<unknown>
        if (hold?.ends === 'failed') throw new Error('the machine was lost')
        return result
      },
      ...(hold?.ends === 'failed' ? { teardownTimeoutMs: 10_000 } : {}),
      async teardown(grace) {
        await hold?.ended
        if (hold?.ends === 'failed')
          return { destroyed: false, detail: 'the machine did not answer', permanent: true }
        return await executor.teardown(grace)
      },
    })
    const executorSpec: AgentSpec = {
      profile,
      harness: null,
      ...(hold === undefined ? { executor } : { executorFactory: heldWorker }),
    }
    return {
      name: profile.name,
      act: async () => {
        throw new Error('executor owns this process')
      },
      executorSpec,
    } as Agent<unknown, unknown> & { executorSpec: AgentSpec }
  }
}

/** MCP permits object structuredContent and JSON text content; refuse JSON-RPC errors first. */
function toolOutput(response: Awaited<ReturnType<typeof rpc>>): Record<string, unknown> {
  expect(response.status).toBe(200)
  expect(response.body.error, JSON.stringify(response.body)).toBeUndefined()
  const result = response.body.result
  expect(result?.isError, JSON.stringify(response.body)).not.toBe(true)
  const output = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? 'null')
  expect(output, JSON.stringify(response.body)).toBeTruthy()
  expect(typeof output).toBe('object')
  return output
}

async function withControl(
  body: (input: {
    mcp: CoordinationMcpHandle
    controls: CoordinationTools
    access: CoordinationControlAccess
    scope: Scope<unknown>
    stopScope(): void
    directory: string
    journal: InMemorySpawnJournal
    audits: CoordinationHttpAudit[]
  }) => Promise<void>,
  options: {
    signed?: boolean
    ttlMs?: number
    lifetime?: AbortSignal
    inbox?: boolean
    hold?: WorkerHold
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'coordination-control-http-'))
  const blobs = new InMemoryResultBlobStore()
  const journal = new InMemorySpawnJournal()
  const audits: CoordinationHttpAudit[] = []
  const scopeStop = new AbortController()
  let checked = false
  let exercise: Promise<void> | undefined
  const root: Agent<unknown, unknown> = {
    name: 'control-http-owner',
    async act(_task, scope) {
      let access: CoordinationControlAccess | undefined
      const { handle: mcp, controls } = await serveCoordinationMcpForManager(
        {
          scope,
          blobs,
          makeWorkerAgent: processWorker(directory, options.inbox, options.hold),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
          toolNames: ['spawn_worker', 'read_journal'],
          authentication: {
            ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
            ...(options.signed
              ? {
                  signingKeys: {
                    activeKeyId: 'test',
                    keys: { test: 'synthetic-integration-signing-key-'.repeat(2) },
                  },
                }
              : {}),
          },
          ...(options.signed ? { publicUrl: ({ port }) => `http://127.0.0.1:${port}/mcp` } : {}),
          identity: { runId: 'control-http', actorId: scope.view.root },
          onControlReady: (published) => {
            access = published
          },
          onAudit: (event) => {
            audits.push(event)
          },
        },
        options.lifetime,
      )
      try {
        if (!access) throw new Error('operator capability was not published')
        exercise = body({
          mcp,
          controls,
          access,
          scope,
          stopScope: () => scopeStop.abort('scope integration stopped'),
          directory,
          journal,
          audits,
        }).then(() => {
          checked = true
        })
        await exercise
        return { checked }
      } finally {
        await mcp.close()
      }
    },
  }
  try {
    const result = await createSupervisor().run(
      root,
      {},
      {
        budget: { maxIterations: 20, maxTokens: 10000, deadlineMs: 15000 },
        runId: 'control-http',
        journal,
        blobs,
        executors: withDriverExecutor(createExecutorRegistry()),
        signal: scopeStop.signal,
      },
    )
    // Scope cancellation may settle the root before its async body resumes. The independent
    // HTTP assertions must complete (and propagate failures) before temporary files are removed.
    await exercise
    expect(checked, JSON.stringify(result)).toBe(true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function workerPid(directory: string): Promise<number> {
  const until = Date.now() + 5000
  while (Date.now() < until) {
    try {
      const pid = Number(await readFile(join(directory, 'worker.pid'), 'utf8'))
      if (Number.isSafeInteger(pid) && pid > 0) return pid
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    }
    await sleep(20)
  }
  throw new Error('real worker process did not start')
}

it.each([false, true])(
  'separates operator HTTP authority and controls the same live process (signed manager=%s)',
  async (signed) => {
    const lifetime = new AbortController()
    await withControl(
      async ({ mcp, controls, access, scope, directory, journal, audits }) => {
        expect(access).toMatchObject({ runId: 'control-http', actorId: scope.view.root })
        const listed = await rpc(access.url, access.headers)
        expect(listed.status).toBe(200)
        expect(listed.body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
          'cancel_worker',
          'observe_agent',
          'read_journal',
          'steer_agent',
        ])
        for (const [url, headers] of [
          [access.url, mcp.readOnly.headers],
          [access.url, mcp.headers],
          [mcp.url, access.headers],
          [mcp.readOnly.url, access.headers],
        ] as const)
          expect((await rpc(url, headers)).status).toBe(401)
        expect(
          (
            await rpc(access.url, access.headers, 'tools/call', {
              name: 'spawn_worker',
              arguments: {},
            })
          ).body.error.code,
        ).toBe(-32601)
        expect(
          (
            await rpc(mcp.readOnly.url, mcp.readOnly.headers, 'tools/call', {
              name: 'cancel_worker',
              arguments: { workerId: 'unknown' },
            })
          ).body.error.code,
        ).toBe(-32601)
        const instruction = 'Use the revised acceptance document for the next step.'
        const receipts: unknown[] = []
        const queued = controls.awaitLeadMessage(AbortSignal.timeout(5000))
        expect(
          controls.receiveLeadMessage({
            steer: instruction,
            messageId: 'acceptance-update',
            receipt: (receipt: unknown) => receipts.push(receipt),
          }),
        ).toBe(true)
        await queued
        expect(receipts).toEqual([])
        // Other authenticated readers can inspect the same event while the recipient still owns it.
        for (const observer of [mcp.readOnly, access]) {
          const journal = await rpc(observer.url, observer.headers, 'tools/call', {
            name: 'read_journal',
            arguments: { kinds: ['lead-message'] },
          })
          expect(JSON.stringify(toolOutput(journal).entries)).toContain(instruction)
          expect(receipts).toEqual([])
          expect(controls.queuedLeadMessages()).toHaveLength(1)
        }
        const spawned = await rpc(mcp.url, mcp.headers, 'tools/call', {
          name: 'spawn_worker',
          arguments: {
            profile: {
              name: 'real-process',
              harness: 'cli-base',
              model: { provider: 'offline', default: 'offline/local-process' },
            },
            task: 'Remain live until the operator cancels this process.',
          },
        })
        expect(spawned.body.result.content.slice(1)).toEqual([
          {
            type: 'text',
            text: `[SUPERVISOR OPERATION] "acceptance-update"\n[SUPERVISOR] ${instruction}`,
            annotations: { audience: ['assistant'] },
          },
        ])
        expect(receipts).toEqual([
          expect.objectContaining({ status: 'offered', messageId: 'acceptance-update' }),
        ])
        expect(controls.queuedLeadMessages()).toEqual([])
        const nextInstruction = 'Revise the page before repeating the read.'
        const nextQueued = controls.awaitLeadMessage(AbortSignal.timeout(5000))
        expect(
          controls.receiveLeadMessage({
            steer: nextInstruction,
            messageId: 'page-update',
            receipt: (receipt: unknown) => receipts.push(receipt),
          }),
        ).toBe(true)
        await nextQueued
        const invalidRead = () =>
          rpc(mcp.url, mcp.headers, 'tools/call', {
            name: 'read_journal',
            arguments: { sinceRow: -1 },
          })
        const refused = await invalidRead()
        const normalRefusal = await invalidRead()
        expect(refused.body.error).toEqual({
          ...normalRefusal.body.error,
          message: `${normalRefusal.body.error.message}\n\n[SUPERVISOR OPERATION] "page-update"\n[SUPERVISOR] ${nextInstruction}`,
        })
        expect(normalRefusal.body.error.code).toBe(-32000)
        expect(receipts.at(-1)).toMatchObject({ status: 'offered', messageId: 'page-update' })
        expect(controls.queuedLeadMessages()).toEqual([])
        const { workerId } = toolOutput(spawned)
        expect(typeof workerId).toBe('string')
        if (typeof workerId !== 'string') throw new Error('spawn_worker did not return workerId')
        const pid = await workerPid(directory)
        process.kill(pid, 0)
        const operator = await connectRemoteSupervisorControl(access)
        try {
          expect((await operator.tree()).nodes.some((node) => node.id === workerId)).toBe(true)
          expect((await operator.observe(workerId)).agent.id).toBe(workerId)
          // Raw processes have no inbox; truthful refusal is required, never a fabricated delivery.
          expect(
            await operator.steer(workerId, 'keep the existing task', { interrupt: true }),
          ).toMatchObject({
            delivered: false,
            outcome: 'runtime-has-no-inbox',
          })
          expect(await operator.cancel('not-owned')).toMatchObject({ error: 'not-live' })
          expect(await operator.cancel(workerId, 'operator integration finished')).toMatchObject({
            cancelled: true,
            workerId,
          })
          await controls.awaitSettlement([workerId], AbortSignal.timeout(5000))
          expect(() => process.kill(pid, 0)).toThrow()
          const oldManager = mcp.headers
          const oldReader = mcp.readOnly
          mcp.rotateCredential()
          expect((await rpc(access.url, access.headers)).status).toBe(401)
          expect((await rpc(mcp.url, oldManager)).status).toBe(401)
          expect((await rpc(oldReader.url, oldReader.headers)).status).toBe(401)
          expect((await rpc(mcp.url, mcp.headers)).status).toBe(200)
          const current = mcp.control
          expect((await rpc(current.url, current.headers)).status).toBe(200)
          lifetime.abort('operator ownership ended')
          expect((await rpc(current.url, current.headers)).status).toBe(401)
          expect((await rpc(mcp.readOnly.url, mcp.readOnly.headers)).status).toBe(401)
          expect((await rpc(mcp.url, mcp.headers)).status).toBe(200)
          const evidence = JSON.stringify({
            audits,
            bus: mcp.history(),
            journal: await journal.loadTree('control-http'),
          })
          for (const headers of [
            access.headers,
            current.headers,
            oldManager,
            mcp.headers,
            oldReader.headers,
          ]) {
            expect(evidence).not.toContain(headers.Authorization!.slice('Bearer '.length))
          }
          expect(
            audits.some(
              (event) => event.action === 'cancel_worker' && event.outcome === 'completed',
            ),
          ).toBe(true)
        } finally {
          await operator.close()
        }
      },
      { signed, lifetime: lifetime.signal },
    )
  },
)

it('expires the separate operator capability at its actual TTL and revokes on scope stop', async () => {
  await withControl(
    async ({ mcp, access, stopScope }) => {
      expect((await rpc(access.url, access.headers)).status).toBe(200)
      await sleep(Math.max(0, mcp.credentialExpiresAt! - Date.now() + 1))
      expect((await rpc(access.url, access.headers)).status).toBe(401)
      mcp.rotateCredential()
      const current = mcp.control
      expect((await rpc(current.url, current.headers)).status).toBe(200)
      stopScope()
      expect((await rpc(current.url, current.headers)).status).toBe(401)
    },
    { ttlMs: 1000 },
  )
})

/** The messages the worker's inbox accepted, one JSON line each. */
async function inboxOf(directory: string): Promise<string[]> {
  const text = await readFile(join(directory, 'inbox.ndjson'), 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean)
}

async function spawnProcess(mcp: CoordinationMcpHandle): Promise<string> {
  const spawned = await rpc(mcp.url, mcp.headers, 'tools/call', {
    name: 'spawn_worker',
    arguments: {
      profile: {
        name: 'real-process',
        harness: 'cli-base',
        model: { provider: 'offline', default: 'offline/local-process' },
      },
      task: 'Remain live until the operator cancels this process.',
    },
  })
  return String(toolOutput(spawned).workerId)
}

async function connectOperator(access: CoordinationControlAccess, workerId: string) {
  const operator = await connectRemoteSupervisorControl(access)
  if (operator.operations === undefined) throw new Error('operations were not offered')
  const { operations } = operator
  const revision = async () => {
    const node = (await operator.tree()).nodes.find(({ id }) => id === workerId)
    expect((await operator.observe(workerId)).agent.revision).toBe(node?.revision)
    if (node?.revision === undefined) throw new Error('the worker has no revision')
    return node.revision
  }
  return { operator, operations, revision, close: () => operator.close() }
}

/** A Runtime process that reopens the run holds only what the journal recorded. */
async function reopenRuntime(
  {
    mcp,
    scope,
    directory,
  }: { mcp: CoordinationMcpHandle; scope: Scope<unknown>; directory: string },
  workerId: string,
) {
  const { handle } = await serveCoordinationMcpForManager({
    scope,
    blobs: new InMemoryResultBlobStore(),
    makeWorkerAgent: processWorker(directory, true),
    perWorker: { maxIterations: 2, maxTokens: 1000 },
    toolNames: ['read_journal'],
    authentication: true,
    identity: { runId: 'control-http', actorId: scope.view.root },
    priorJournal: JSON.parse(JSON.stringify(mcp.history())),
  })
  const client = await connectOperator(handle.control, workerId)
  return {
    ...client,
    async close() {
      await client.close()
      await handle.close()
    },
  }
}

it('applies an operator operation once across lost answers, clients and Runtime restarts', async () => {
  await withControl(
    async ({ mcp, access, scope, directory }) => {
      const inbox = () => inboxOf(directory)
      const workerId = await spawnProcess(mcp)
      const pid = await workerPid(directory)
      const connect = () => connectOperator(access, workerId)

      const first = await connect()
      const observed = await first.revision()
      expect(observed).toMatch(/^[0-9a-f]{16}$/)
      const instruction = 'Prefer the smaller of the two fixes.'
      const steer = {
        kind: 'steer',
        operationId: 'console-1',
        workerId,
        ifRevision: observed,
        instruction,
      } as const
      // Two copies of one request in flight at once, then a console that never read its answer.
      const [applied, copy] = await Promise.all([
        first.operations.apply(steer),
        first.operations.apply(steer),
      ])
      expect(applied).toMatchObject({ state: 'applied', outcome: 'delivered', workerId })
      expect(copy).toEqual(applied)
      await first.close()

      const second = await connect()
      try {
        expect(await second.operations.receipt('console-1')).toEqual(applied)
        expect(await second.operations.receipt('never-sent')).toBeUndefined()
        expect(await second.operations.apply(steer)).toEqual(applied)
        await expect(
          second.operations.apply({ ...steer, instruction: 'Do something else.' }),
        ).rejects.toThrow('already names a different request')
        expect(await inbox()).toHaveLength(1)
        expect(JSON.stringify(await second.operations.receipt('console-1'))).not.toContain(
          instruction,
        )

        // The first instruction changed what a second operator would decide on.
        expect(await second.operations.apply({ ...steer, operationId: 'console-2' })).toMatchObject(
          { state: 'refused', outcome: 'revision-changed' },
        )
        const now = await second.revision()
        expect(now).not.toBe(observed)
        // A refusal changes nothing, so the observation it was refused against still holds.
        expect(await second.revision()).toBe(now)
        const rivals = await Promise.all(
          ['rival-a', 'rival-b'].map((operationId) =>
            second.operations.apply({ ...steer, operationId, ifRevision: now }),
          ),
        )
        expect(rivals.map(({ outcome }) => outcome).sort()).toEqual([
          'delivered',
          'revision-changed',
        ])
        expect(await inbox()).toHaveLength(2)

        const reopen = () => reopenRuntime({ mcp, scope, directory }, workerId)
        const latest = await second.revision()
        const third = await reopen()
        try {
          expect(await third.operations.receipt('console-1')).toEqual(applied)
          expect(await third.operations.apply(steer)).toEqual(applied)
          await expect(
            third.operations.apply({ ...steer, instruction: 'Do something else.' }),
          ).rejects.toThrow('already names a different request')
          // The restart moves no revision, so an observation from before it is judged as before it.
          expect(await third.revision()).toBe(latest)
          for (const ifRevision of [observed, now])
            expect(
              await third.operations.apply({
                ...steer,
                operationId: `late-${ifRevision}`,
                ifRevision,
              }),
            ).toMatchObject({ state: 'refused', outcome: 'revision-changed' })
          expect(await inbox()).toHaveLength(2)
        } finally {
          await third.close()
        }

        const cancel = { kind: 'cancel', workerId, reason: 'operator is done' } as const
        expect(
          await second.operations.apply({ ...cancel, operationId: 'stop-1', ifRevision: observed }),
        ).toMatchObject({ state: 'refused', outcome: 'revision-changed' })
        process.kill(pid, 0)
        const stop = { ...cancel, operationId: 'stop-2', ifRevision: latest }
        const asked = await second.operations.apply(stop)
        expect(asked).toMatchObject({ state: 'requested', outcome: 'cancel-requested' })
        await expect
          .poll(() => second.operations.receipt('stop-2'), { timeout: 5000 })
          .toMatchObject({ state: 'applied', outcome: 'cancelled' })
        expect(() => process.kill(pid, 0)).toThrow()
        const stopped = await second.operations.apply(stop)
        const fourth = await reopen()
        try {
          expect(await fourth.operations.receipt('stop-2')).toEqual(stopped)
          expect(await fourth.operations.apply(stop)).toEqual(stopped)
        } finally {
          await fourth.close()
        }
        const recorded = mcp.history().filter(({ event }) => event.type === 'operation')
        expect(JSON.stringify([stopped, recorded])).not.toMatch(
          /operator is done|smaller of the two/,
        )
      } finally {
        await second.close()
      }
    },
    { inbox: true },
  )
})

it('stores that a cancelled manager stopped, although nobody reads the receipt again', async () => {
  await withControl(async ({ mcp, controls, access, scope, directory, journal }) => {
    const base = durableRetainedProvider(join(directory, 'provider.json'))
    const atWork = Promise.withResolvers<void>()
    const answers = Promise.withResolvers<void>()
    let silent = false
    const provider: typeof base = {
      ...base,
      get: async (...args) => {
        if (silent) await answers.promise
        return base.get!(...args)
      },
    }
    const profile = testAgentProfile('lead')
    const lead = scope.spawn(
      driverChild(
        profile,
        {
          name: 'lead',
          async act(task, own) {
            bindScopeRetainedOwnerProvider(own, provider)
            await prepareScopeRetainedOwnerTask(own, task)
            const owner = scopeRetainedOwnerContext(own)!
            await startRetainedRun({
              provider,
              environment: { profile, idempotencyKey: owner.executionId },
              turn: { prompt: 'Lead until stopped.', turnId: 'lead-turn' },
              identity: { executionId: owner.executionId, sessionId: 'lead-session' },
              journalRoot: directory,
              onAdmission: owner.onAdmission,
            })
            atWork.resolve()
            return await new Promise<never>(() => {})
          },
        },
        journal,
      ),
      'Lead until stopped.',
      { budget: { maxIterations: 6, maxTokens: 1000 }, label: 'lead' },
    )
    if (!lead.ok) throw new Error(lead.reason)
    await atWork.promise
    silent = true
    const workerId = lead.handle.id
    const { operations, close } = await connectOperator(access, workerId)
    await operations.apply({ kind: 'cancel', operationId: 'stop-1', workerId })
    await close()
    const stored = () =>
      mcp
        .history()
        .flatMap(({ event }) => (event.type === 'operation' ? [event.operation.state] : []))
        .at(-1)
    const settled = async () => {
      await controls.drainResolved()
      return controls.settled().length
    }
    await expect.poll(settled, { timeout: 5_000 }).toBe(1)
    expect(stored()).toBe('requested')
    answers.resolve()
    await expect.poll(stored, { timeout: 5_000 }).toBe('applied')
    const reopened = await reopenRuntime({ mcp, scope, directory }, workerId)
    try {
      const receipt = await reopened.operations.receipt('stop-1')
      expect(receipt).toMatchObject({ state: 'applied', outcome: 'cancelled' })
    } finally {
      await reopened.close()
    }
  })
})

it.each([
  ['a steer with no operation id', 'steer'],
  ['a steer from the process that hosts the run', 'host'],
  ['a steer held until the worker has a machine', 'held'],
  ['a cancel with no operation id', 'cancel'],
] as const)('declines an operation decided before %s', async (_name, action) => {
  const placed = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  if (action !== 'held') placed.resolve()
  // The cancelled worker is still listed as running while it ends: only the cancel has changed.
  if (action !== 'cancel') ended.resolve()
  await withControl(
    async ({ mcp, controls, access, scope, directory }) => {
      const workerId = await spawnProcess(mcp)
      const worker = () => scope.view.nodes.find(({ id }) => id === workerId)
      if (action === 'held') await expect.poll(() => worker()?.machineWait?.refusals).toBe(1)
      else await workerPid(directory)
      const client = await connectOperator(access, workerId)
      try {
        const observed = await client.revision()
        const status = worker()?.status
        const instruction = 'Stop after the second table.'
        if (action === 'steer')
          expect(await client.operator.steer(workerId, instruction)).toMatchObject({
            delivered: true,
          })
        if (action === 'host')
          expect(await controls.steerWorker(workerId, instruction)).toMatchObject({
            delivered: true,
          })
        if (action === 'held')
          expect(await client.operator.steer(workerId, instruction)).toMatchObject({
            delivered: false,
            outcome: 'not-started',
          })
        if (action === 'cancel')
          expect(await client.operator.cancel(workerId)).toMatchObject({ cancelled: true })
        expect(worker()?.status).toBe(status)

        const stale = {
          kind: 'steer',
          workerId,
          ifRevision: observed,
          instruction: 'Finish all four tables.',
        } as const
        const declined = { state: 'refused', outcome: 'revision-changed' }
        expect(
          await client.operations.apply({ ...stale, operationId: 'stale-steer' }),
        ).toMatchObject(declined)
        expect(
          await client.operations.apply({
            kind: 'cancel',
            operationId: 'stale-cancel',
            workerId,
            ifRevision: observed,
          }),
        ).toMatchObject(declined)
        expect((await inboxOf(directory)).join()).not.toContain(stale.instruction)
        const now = await client.revision()
        expect(now).not.toBe(observed)
        if (action === 'cancel') return

        // The journal carries the message, so a restart neither forgets it nor counts it twice.
        const reopened = await reopenRuntime({ mcp, scope, directory }, workerId)
        try {
          expect(await reopened.revision()).toBe(now)
          expect(
            await reopened.operations.apply({ ...stale, operationId: 'late-steer' }),
          ).toMatchObject(declined)
        } finally {
          await reopened.close()
        }
        // An operator who has seen it is not declined.
        expect(
          await client.operations.apply({
            kind: 'cancel',
            operationId: 'informed-cancel',
            workerId,
            ifRevision: now,
          }),
        ).toMatchObject({ state: 'requested', outcome: 'cancel-requested' })
      } finally {
        placed.resolve()
        ended.resolve()
        await client.close()
      }
    },
    { inbox: true, hold: { placed: placed.promise, ended: ended.promise } },
  )
})

/** The last tool answer that crossed the socket, as the server sent it. */
function lastAnswer(): () => Record<string, unknown> {
  const send = globalThis.fetch
  let last: Record<string, unknown> = {}
  const recorded = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...request) => {
    const response = await send(...request)
    const body = await response
      .clone()
      .json()
      .catch(() => undefined)
    const text: unknown = body?.result?.content?.[0]?.text
    if (typeof text === 'string') last = JSON.parse(text)
    return response
  })
  onTestFinished(() => recorded.mockRestore())
  return () => last
}

/**
 * The client reads each answer through a schema of its own, which drops a field it does not list.
 * `held` was dropped so, and an operator could not tell a message that will arrive from one to send
 * again. Every answer is compared whole with what the server sent: the fields need no list here.
 */
it('hands an operator every field the control server sends', async () => {
  const sent = lastAnswer()
  const placed = Promise.withResolvers<void>()
  await withControl(
    async ({ mcp, access, scope, directory }) => {
      const workerId = await spawnProcess(mcp)
      const refusals = () =>
        scope.view.nodes.find(({ id }) => id === workerId)?.machineWait?.refusals
      await expect.poll(refusals).toBe(1)
      const { operator, operations, close } = await connectOperator(access, workerId)
      const observed = async () => {
        expect(await operator.tree()).toEqual(sent().tree)
        const { agent, events } = await operator.observe(workerId)
        expect({ ...agent, events }).toEqual(sent())
      }
      try {
        await observed()
        const held = await operator.steer(workerId, 'Read the second table first.')
        expect(sent()).toMatchObject({ outcome: 'not-started', held: true })
        expect(held).toEqual(sent())

        placed.resolve()
        await expect.poll(() => inboxOf(directory), { timeout: 5000 }).toHaveLength(1)
        await observed()
        const delivered = await operator.steer(workerId, 'Stop after it.')
        expect(sent()).toMatchObject({ delivered: true })
        expect(delivered).toEqual(sent())

        const cancel = { kind: 'cancel', operationId: 'stop-1', workerId } as const
        expect({ operation: await operations.apply(cancel) }).toEqual(sent())
        await expect
          .poll(() => operations.receipt('stop-1'), { timeout: 5000 })
          .toMatchObject({ state: 'applied' })
        expect({ operation: await operations.receipt('stop-1') }).toEqual(sent())
        const late = await operator.cancel(workerId)
        expect(sent()).toMatchObject({ error: 'not-live' })
        expect(late).toEqual(sent())
        await observed()

        const another = await spawnProcess(mcp)
        const cancelled = await operator.cancel(another)
        expect(sent()).toMatchObject({ cancelled: true })
        expect(cancelled).toEqual(sent())
      } finally {
        placed.resolve()
        await close()
      }
    },
    { inbox: true, hold: { placed: placed.promise, ended: Promise.resolve() } },
  )
})

it.each([
  ['done', { state: 'refused', outcome: 'not-live' }],
  // It may still run on the lost machine, so nobody may read that it had ended.
  ['failed', { state: 'requested', outcome: 'cancel-requested' }],
] as const)('answers a cancel that came after the worker was %s', async (ends, after) => {
  const ended = Promise.withResolvers<void>()
  await withControl(
    async ({ mcp, access, scope, directory }) => {
      const workerId = await spawnProcess(mcp)
      await workerPid(directory)
      // Its work is over, and its machine is still being released.
      await expect.poll(() => scope.progress(workerId)?.steerable, { timeout: 5000 }).toBe(false)
      const client = await connectOperator(access, workerId)
      try {
        const cancel = { kind: 'cancel', operationId: 'too-late', workerId } as const
        const asked = await client.operations.apply(cancel)
        ended.resolve()
        await expect
          .poll(() => scope.view.nodes.find(({ id }) => id === workerId)?.status, { timeout: 5000 })
          .toBe(ends)
        expect({ asked, after: await client.operations.apply(cancel) }).toMatchObject({
          asked: { state: 'requested', outcome: 'cancel-requested' },
          after,
        })
      } finally {
        ended.resolve()
        await client.close()
      }
    },
    { inbox: true, hold: { placed: Promise.resolve(), ended: ended.promise, ends } },
  )
})

it('shows a revision only for the workers an operator can act on', async () => {
  await withControl(async ({ mcp, access, scope, directory, journal }) => {
    const budget = { maxIterations: 2, maxTokens: 100 }
    const led = Promise.withResolvers<string>()
    const lead = scope.spawn(
      driverChild(
        testAgentProfile('lead'),
        {
          name: 'lead',
          async act(_task, own) {
            const worker = processWorker(directory)(testAgentProfile('nested'))
            const spawned = own.spawn(worker, 'Stay live.', { budget, label: 'nested' })
            led.resolve(spawned.ok ? spawned.handle.id : spawned.reason)
            await once(own.signal, 'abort')
          },
        },
        journal,
      ),
      'Lead one worker.',
      { budget: { maxIterations: 6, maxTokens: 1000 }, label: 'lead' },
    )
    if (!lead.ok) throw new Error(lead.reason)
    const nested = await led.promise
    const workerId = await spawnProcess(mcp)
    const operator = await connectRemoteSupervisorControl(access)
    try {
      const { nodes } = await operator.tree()
      expect(
        Object.fromEntries(nodes.map(({ id, revision }) => [id, revision !== undefined])),
      ).toMatchObject({ [workerId]: true, [lead.handle.id]: true, [nested]: false })
      // It is not refused in silence: the operator reads that this endpoint does not reach it.
      expect(
        await operator.operations?.apply({
          kind: 'cancel',
          operationId: 'not-mine',
          workerId: nested,
        }),
      ).toMatchObject({ state: 'refused', outcome: 'not-live' })
      await operator.cancel(workerId)
      await operator.cancel(lead.handle.id)
    } finally {
      await operator.close()
    }
  })
})

/** One Runtime process over the run's directory. It lives until it is killed. */
async function runtimeProcess(
  directory: string,
  phase: 'first' | 'restarted',
  ...kind: ('unconfirmed' | 'second-turn' | 'lead-cancels')[]
) {
  const script = new URL('../helpers/operator-restart-child.ts', import.meta.url).pathname
  const runtime = spawn(process.execPath, ['--import', 'tsx', script, directory, phase, ...kind], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const kill = async () => {
    if (runtime.exitCode !== null || runtime.signalCode !== null) return
    runtime.kill('SIGKILL')
    await once(runtime, 'exit')
  }
  onTestFinished(kill)
  const [line] = await once(createInterface({ input: runtime.stdout }), 'line', {
    signal: AbortSignal.timeout(30_000),
  })
  const { access, workerId, recorded } = JSON.parse(line) as {
    access: CoordinationControlAccess
    workerId: string
    recorded?: boolean
  }
  const client = await connectOperator(access, workerId)
  const status = async () =>
    (await client.operator.tree()).nodes.find(({ id }) => id === workerId)?.status
  return { ...client, workerId, recorded, status, kill }
}

/** What `read` answers once it is `wanted`, or whatever it still answers after 10 seconds. */
async function eventually<T>(read: () => T | Promise<T>, wanted: T): Promise<T | undefined> {
  let value: T | undefined
  for (const until = Date.now() + 10_000; Date.now() < until; await sleep(50)) {
    try {
      value = await read()
    } catch {
      value = undefined
    }
    if (value === wanted) break
  }
  return value
}

/** The directory of a run whose worker outlives its Runtime processes. */
async function restartDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'operator-restart-'))
  onTestFinished(async () => {
    const pid = Number(await readFile(join(directory, 'worker.pid'), 'utf8').catch(() => ''))
    try {
      if (pid > 0 && !existsSync(join(directory, 'worker.ended'))) process.kill(pid, 'SIGKILL')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  return directory
}

it('keeps what it answered a lead through a kill: the worker it started, and the one it cancelled', async () => {
  const directory = await restartDirectory()
  const workerEnded = () => existsSync(join(directory, 'worker.ended'))
  const first = await runtimeProcess(directory, 'first', 'lead-cancels')
  expect(first.recorded).toBe(true)
  // The lead has its answer, and the worker still runs when its Runtime dies.
  await first.kill()
  expect(workerEnded()).toBe(false)
  const second = await runtimeProcess(directory, 'restarted', 'lead-cancels')
  expect(await eventually(workerEnded, true)).toBe(true)
  expect(await eventually(second.status, 'cancelled')).toBe('cancelled')
}, 90_000)

it.each(['cancelled before', 'cancelled after'] as const)(
  'stops a worker %s its Runtime was killed',
  async (when) => {
    const directory = await restartDirectory()
    const workerEnded = () => existsSync(join(directory, 'worker.ended'))
    const first = await runtimeProcess(directory, 'first')
    const { workerId } = first
    const steer = {
      kind: 'steer',
      operationId: 'steer-1',
      workerId,
      instruction: 'Use the smaller mesh.',
    } as const
    const steered = await first.operations.apply(steer)
    expect(steered).toMatchObject({ state: 'applied', outcome: 'delivered' })
    const revision = await first.revision()
    const cancel = { kind: 'cancel', operationId: 'stop-1', workerId } as const

    if (when === 'cancelled before') {
      const asked = await first.operations.apply(cancel)
      // The worker has been told to stop and still runs when its Runtime dies.
      await first.kill()
      expect(workerEnded()).toBe(false)
      const second = await runtimeProcess(directory, 'restarted')
      const ended = await eventually(workerEnded, true)
      const receipt = () => second.operations.receipt('stop-1')
      await eventually(async () => (await receipt())?.state, 'applied')
      const after = await receipt()
      // The provider confirmed the stop while the run goes on and keeps the machine.
      expect({ asked, ended, after }).toMatchObject({
        asked: { state: 'requested', outcome: 'cancel-requested' },
        ended: true,
        after: { state: 'applied', outcome: 'cancelled', machineMayRemain: true },
      })
      await second.kill()
      const third = await runtimeProcess(directory, 'restarted')
      expect(await third.operations.receipt('stop-1')).toMatchObject({
        state: 'applied',
        outcome: 'cancelled',
        at: after?.at,
      })
      // The machine is still there, and the worker is taken back only to be stopped: a worker that
      // went on would hear the same refusal, wait, and be sent another paid turn.
      const status = await eventually(third.status, 'cancelled')
      const turns = (await readFile(join(directory, 'turns'), 'utf8')).trim().split('\n').length
      expect({ status, turns }).toEqual({ status: 'cancelled', turns: 1 })
      return
    }

    await first.kill()
    const second = await runtimeProcess(directory, 'restarted')
    const receipt = await second.operations.apply(steer)
    // Neither the restart nor the question deferred before it makes this another worker.
    const seen = await eventually(second.revision, revision)
    const asked = await second.operations.apply(cancel)
    const ended = await eventually(workerEnded, true)
    expect({ receipt, seen, asked, ended }).toMatchObject({
      receipt: steered,
      seen: revision,
      asked: { state: 'requested', outcome: 'cancel-requested' },
      ended: true,
    })
    expect(await inboxOf(directory)).toHaveLength(1)
    // The deferral came back with the restart, and was never logged as another question: whoever
    // prompts a person on `question` would have asked twice.
    const log = await readFile(join(directory, 'run', 'coordination-log.jsonl'), 'utf8')
    const kinds = log
      .split('\n')
      .filter(Boolean)
      .map((line) => String(JSON.parse(line).event?.type))
    expect(kinds.filter((kind) => kind.startsWith('question'))).toEqual([
      'question',
      'question-decision',
    ])
  },
  90_000,
)

it('stops the turn that was being sent when the cancel came', async () => {
  const directory = await restartDirectory()
  // Its first turn has ended. The second one is at work, and Runtime has no answer about it yet.
  const { workerId, operations } = await runtimeProcess(directory, 'first', 'second-turn')
  const cancel = { kind: 'cancel', operationId: 'stop-1', workerId } as const
  const asked = await operations.apply(cancel)
  await writeFile(join(directory, 'dispatch.answered'), '')
  const state = await eventually(async () => (await operations.receipt('stop-1'))?.state, 'applied')
  const ended = existsSync(join(directory, 'worker.ended'))
  // Both runs are on record, although the cancel refused the second: a later process can stop it.
  const journal = await readFile(join(directory, 'run', 'spawn-journal.jsonl'), 'utf8')
  const runs = journal.split('"phase":"dispatched"').length - 1
  expect({ asked: asked.state, state, ended, runs }).toEqual({
    asked: 'requested',
    state: 'applied',
    ended: true,
    runs: 2,
  })
}, 90_000)

it('needs proof of the stop after a restart as before it', async () => {
  const directory = await restartDirectory()
  const first = await runtimeProcess(directory, 'first', 'unconfirmed')
  const { workerId } = first
  const cancel = { kind: 'cancel', operationId: 'stop-1', workerId } as const
  await first.operations.apply(cancel)
  expect(await eventually(first.status, 'cancelled')).toBe('cancelled')
  const before = await first.operations.receipt('stop-1')
  await first.kill()
  const second = await runtimeProcess(directory, 'restarted', 'unconfirmed')
  // The worker still runs: no Runtime process may say that it was cancelled.
  expect({
    before,
    after: await second.operations.receipt('stop-1'),
    ended: existsSync(join(directory, 'worker.ended')),
  }).toMatchObject({
    before: { state: 'requested', outcome: 'cancel-requested' },
    after: { state: 'unknown', outcome: 'not-recorded' },
    ended: false,
  })
}, 90_000)

it('offers no operations to a client of a Runtime that ignores operation ids', async () => {
  await withControl(async ({ access }) => {
    // The same server with the tool schemas an earlier release publishes.
    const older = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const answer = await fetch(access.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...access.headers },
        body: Buffer.concat(chunks),
      })
      const text = (await answer.text()).replaceAll('"operationId"', '"laterArgument"')
      response.writeHead(answer.status, { 'content-type': 'application/json' }).end(text)
    })
    await new Promise<void>((resolve) => older.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = older.address() as AddressInfo
      const operator = await connectRemoteSupervisorControl({
        ...access,
        url: `http://127.0.0.1:${port}/`,
      })
      expect(operator.operations).toBeUndefined()
      expect(await operator.cancel('not-owned')).toMatchObject({ error: 'not-live' })
      await operator.close()
    } finally {
      await new Promise((resolve) => older.close(resolve))
    }
  })
})
