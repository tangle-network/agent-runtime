/**
 * One Runtime process of a run that an operator controls, over the run's own directory. Its cloud
 * worker is a separate process that outlives it, as a provider's machine does.
 *
 * `first` starts the worker, defers a question from it and never stops it: its provider does not
 * answer a cancel. `restarted` is the process that comes after the first one was killed.
 * An `unconfirmed` worker is no cloud worker: Runtime stops waiting for it when it is cancelled,
 * and nothing ever confirms that it stopped. With `second-turn` the first turn of the cloud worker
 * is refused for capacity, and its second one is at work before the dispatch call returns: that
 * waits for the file `dispatch.answered`. With `lead-cancels` the lead itself cancels the cloud
 * worker, with its own tool, before the line is printed.
 *
 * Every turn that ends reports the same refusal, so a worker that goes on is sent another turn.
 * `turns` holds one line for each.
 *
 * Usage: `operator-restart-child.ts <directory> <first|restarted> [unconfirmed|second-turn|lead-cancels]`
 * Prints one JSON line with the operator's access, the worker's id and whether its spawn was in the
 * journal when `spawn_worker` answered, then lives until killed.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  type CoordinationControlAccess,
  serveCoordinationMcpForManager,
} from '../../src/runtime/supervise/coordination-mcp'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, AgentSpec, ExecutorFactory, Scope } from '../../src/runtime/supervise/types'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { durableRetainedProvider } from './durable-retained-provider'

const [directory, phase, kind] = process.argv.slice(2)
if (directory === undefined || (phase !== 'first' && phase !== 'restarted'))
  throw new Error('usage: operator-restart-child.ts <directory> <first|restarted>')
// A test that dies leaves nothing behind.
setTimeout(() => process.exit(1), 120_000).unref()

const runId = 'operator-restart'
const workerProgram = `
const fs = require('node:fs')
process.on('SIGTERM', () => { fs.writeFileSync('worker.ended', ''); process.exit() })
fs.writeFileSync('worker.pid', String(process.pid))
setTimeout(() => process.exit(), 120000)
`
const startWorker = (): void =>
  spawn(process.execPath, ['-e', workerProgram], {
    cwd: directory,
    detached: true,
    stdio: 'ignore',
  }).unref()
const exists = (name: string): boolean => existsSync(join(directory, name))
const fileAppears = async (name: string, signal?: AbortSignal): Promise<void> => {
  while (!exists(name)) {
    signal?.throwIfAborted()
    await sleep(20)
  }
}

const workerEnds = (signal?: AbortSignal) => fileAppears('worker.ended', signal)
const turns = (): string[] =>
  exists('turns') ? readFileSync(join(directory, 'turns'), 'utf8').trim().split('\n') : []
/** The turn that was refused before any work, and has ended. */
const refused = (executionId: string | undefined): boolean =>
  kind === 'second-turn' && turns()[0] === executionId

const base = durableRetainedProvider(join(directory, 'provider.json'))
const machine = (environment: AgentEnvironment): AgentEnvironment => ({
  ...environment,
  async dispatch(turn) {
    appendFileSync(join(directory, 'turns'), `${turn.executionId}\n`)
    if (refused(turn.executionId)) return await environment.dispatch!(turn)
    if (!exists('worker.pid')) startWorker()
    if (kind === 'second-turn') await fileAppears('dispatch.answered')
    return await environment.dispatch!(turn)
  },
  session(id, options) {
    const session = environment.session!(id, options)
    const over = refused(session.controlRef?.executionId)
    return {
      ...session,
      async *events(read) {
        if (!over) await workerEnds(read?.signal)
        yield* session.events!(read)
      },
      async result(read) {
        if (!over) await workerEnds(read?.signal)
        return {
          ...(await session.result(read)),
          success: false,
          error: 'No provider served the model (provider_quota_exhausted).',
          usage: { inputTokens: 0, outputTokens: 0 },
        }
      },
      async cancelRun(request) {
        if (over)
          return {
            operationId: request.operationId,
            requestDigest: request.requestDigest,
            run: request.run,
            status: 'accepted',
            effect: 'not_live',
          }
        if (phase === 'first' && (kind === undefined || kind === 'lead-cancels'))
          await new Promise<never>(() => {})
        if (!exists('worker.ended'))
          process.kill(Number(readFileSync(join(directory, 'worker.pid'), 'utf8')), 'SIGTERM')
        await workerEnds()
        return await session.cancelRun!(request)
      },
    }
  },
})
const provider: AgentEnvironmentProvider = {
  ...base,
  create: async (input) => machine(await base.create(input)),
  get: async (id) => {
    const environment = await base.get!(id)
    return environment === null ? null : machine(environment)
  },
}
const cloudOptions = { destroyOnSettle: false, unavailablePause: { unavailablePauseMs: 100 } }
const cloudWorker: ExecutorFactory<unknown> = (spec, context) =>
  Object.assign(providerAsExecutor(provider, cloudOptions)(spec, context), {
    deliver(message: unknown) {
      appendFileSync(join(directory, 'inbox.ndjson'), `${JSON.stringify(message)}\n`)
      return true
    },
  })

const unconfirmedWorker: ExecutorFactory<unknown> = () => ({
  runtime: 'unconfirmed-machine',
  async execute(_task, signal) {
    startWorker()
    if (!signal.aborted) await once(signal, 'abort')
    throw signal.reason
  },
  teardown: async () => ({
    destroyed: false,
    detail: 'the machine did not answer',
    permanent: true,
  }),
  resultArtifact() {
    throw new Error('the worker made no result')
  },
})

const context = createFileRunContext(join(directory, 'run'))
const log = context.coordinationLog!

const operate = async (scope: Scope<unknown>): Promise<never> => {
  const prior = await log.load(runId)
  let access: CoordinationControlAccess | undefined
  const { controls } = await serveCoordinationMcpForManager({
    scope,
    blobs: context.blobs,
    makeWorkerAgent: (profile) => {
      const executorSpec: AgentSpec = {
        profile,
        harness: null,
        executorFactory: kind === 'unconfirmed' ? unconfirmedWorker : cloudWorker,
      }
      return {
        name: 'worker',
        act: async () => {
          throw new Error('the provider runs this worker')
        },
        executorSpec,
      } as Agent<unknown, unknown> & { executorSpec: AgentSpec }
    },
    perWorker: { maxIterations: 2, maxTokens: 1000 },
    toolNames: ['spawn_worker', 'cancel_worker', 'read_journal'],
    authentication: true,
    identity: { runId, actorId: scope.view.root },
    priorJournal: prior.records,
    priorQuestions: prior.questions,
    onEvent: async (event, record) => {
      // The process dies before it can store a second row for a steer it has already answered.
      if (
        event.type === 'operation' &&
        event.operation.kind === 'steer' &&
        event.operation.state === 'applied'
      )
        await new Promise<never>(() => {})
      await log.append(runId, record)
    },
    onControlReady: (published) => {
      access = published
    },
  })
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const tool = controls.tools.find((candidate) => candidate.name === name)
    if (tool === undefined) throw new Error(`no tool ${name}`)
    return await tool.handler(args)
  }
  // A worker that had settled before the restart is only in the recorded tree.
  let workerId = [...scope.view.nodes, ...(scope.resume?.view.nodes ?? [])].find(
    (node) => node.parent === scope.view.root,
  )?.id
  let recorded: boolean | undefined
  if (phase === 'first') {
    const spawned = await call('spawn_worker', {
      profile: testAgentProfile('worker'),
      task: 'Stay at work until told to stop.',
    })
    workerId = spawned.workerId
    if (workerId === undefined) throw new Error(JSON.stringify(spawned))
    recorded = ((await context.journal.loadTree(runId)) ?? []).some(
      (event) => event.kind === 'spawned' && event.id === workerId,
    )
    const atWork = async () => {
      const node = scope.view.nodes.find(({ id }) => id === workerId)
      const events = (await context.journal.loadTree(runId)) ?? []
      return (
        node?.status === 'running' &&
        node.machineWait === undefined &&
        exists('worker.pid') &&
        (kind === 'unconfirmed' ||
          events.some(
            (event) =>
              event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
          ))
      )
    }
    while (!(await atWork())) await sleep(20)
    const { question } = await call('ask_parent', {
      from: workerId,
      level: 'worker',
      question: 'Which mesh?',
      reason: 'Both fit.',
      urgency: 'continue-without',
    })
    await call('answer_question', { questionId: question.id, deferReason: 'Not needed yet.' })
    if (kind === 'lead-cancels') {
      const answer = await call('cancel_worker', { workerId })
      if (answer.cancelled !== true) throw new Error(JSON.stringify(answer))
    }
  }
  process.stdout.write(`${JSON.stringify({ access, workerId, recorded })}\n`)
  return await new Promise<never>(() => {})
}

await createSupervisor<unknown, unknown>().run(
  { name: 'root', act: (_task, scope) => operate(scope) },
  'Lead one worker.',
  {
    ...context,
    runId,
    budget: { maxIterations: 20, maxTokens: 10_000 },
    rootIdentity: {
      profileDigest: canonicalCandidateDigest({ name: 'root' }),
      taskDigest: canonicalCandidateDigest('Lead one worker.'),
    },
    recoverExecutor: cloudWorker,
  },
)
