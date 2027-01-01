import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentProfile, canonicalCandidateDigest } from '@tangle-network/agent-interface'
import {
  type AgentEnvironment,
  type AgentEnvironmentProvider,
  type AgentTurnInput,
  EnvironmentProviderError,
} from '@tangle-network/agent-interface/environment-provider'
import type { SleepingEnvironment } from '../../src/runtime/environment-provider/kept-computer'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Scope, SupervisorOpts } from '../../src/runtime/supervise/types'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { durableRetainedProvider } from './durable-retained-provider'

export interface Turn {
  readonly name: string
  readonly prompt: unknown
  readonly environmentId: string
  readonly sessionId: string | undefined
  readonly executionId: string | undefined
  /** The turn that must be the last one in the conversation. */
  readonly after: string | undefined
}

interface StubComputer {
  readonly name: string
  state: 'running' | 'asleep'
  files: string
}
type Computers = Record<string, StubComputer>

/** A provider whose computers stop and start again with their files. Its whole state is on disk, so
 *  that a second process finds what a killed one left. `patienceMs` is how long a worker without a
 *  deadline asks again for a computer that does not start. */
export function sleepingComputers(directory: string, patienceMs?: number) {
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const file = join(directory, 'computers.json')
  const turnsFile = join(directory, 'turns.jsonl')
  const computers = (): Computers =>
    existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Computers) : {}
  const change = (edit: (all: Computers) => void): void => {
    const all = computers()
    edit(all)
    writeFileSync(file, JSON.stringify(all))
    const running = Object.values(all).filter(({ state }) => state === 'running').length
    service.mostRunning = Math.max(service.mostRunning, running)
  }
  const service = {
    /** Whether a computer can stop and start again. */
    pair: true,
    /** What the provider does before it stops a computer, starts one, or takes a turn. */
    beforeSleep: (_name: string): unknown => undefined,
    beforeWake: (_name: string): unknown => undefined,
    beforeTurn: (_name: string): unknown => undefined,
    beforeDestroy: (_name: string): unknown => undefined,
    /** How far the clock of the run is ahead. */
    aheadMs: 0,
    /** What a start finds instead of the files that the computer had. */
    comesBack: (): 'backup' | 'empty disk' | undefined => undefined,
    /** The files that each start had to find. */
    wanted: [] as string[],
    asked: [] as string[],
    mostRunning: 0,
    computers,
    turns: (): Turn[] =>
      existsSync(turnsFile)
        ? readFileSync(turnsFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Turn)
        : [],
  }
  const wrap = async (environment: AgentEnvironment): Promise<AgentEnvironment> => {
    const { id } = environment
    const { name } = computers()[id]!
    const declared = await base.capabilities()
    const pair: Pick<SleepingEnvironment, 'sleep' | 'wake'> = {
      sleep: async () => {
        service.asked.push(`sleep ${name}`)
        await service.beforeSleep(name)
        change((all) => {
          if (all[id] !== undefined) all[id].state = 'asleep'
        })
        return { filesystemId: computers()[id]?.files ?? '' }
      },
      wake: async ({ filesystemId }) => {
        service.asked.push(`wake ${name}`)
        service.wanted.push(filesystemId)
        await service.beforeWake(name)
        const found = service.comesBack()
        change((all) => {
          all[id]!.state = 'running'
          all[id]!.files = found ?? all[id]!.files
        })
        const { files } = computers()[id]!
        if (files === filesystemId) return { files: 'same', filesystemId }
        if (files === 'backup') return { files: 'restored', filesystemId: files }
        throw new EnvironmentProviderError('conflict', `it came back with an ${files}`)
      },
    }
    return {
      ...environment,
      ...(service.pair ? pair : {}),
      capabilities: {
        ...declared,
        retainedControl: { ...declared.retainedControl!, previousRun: true },
      },
      dispatch: async (turn: AgentTurnInput) => {
        if (computers()[id]?.state !== 'running')
          throw new Error('a turn was sent to a sleeping computer')
        const { prompt, sessionId, executionId, previousRun } = turn
        const after = previousRun?.executionId
        const row: Turn = { name, prompt, environmentId: id, sessionId, executionId, after }
        appendFileSync(turnsFile, `${JSON.stringify(row)}\n`)
        await service.beforeTurn(name)
        return await environment.dispatch!(turn)
      },
      session: (...args: Parameters<NonNullable<AgentEnvironment['session']>>) => {
        const session = environment.session!(...args)
        return {
          ...session,
          async *events(...options: Parameters<typeof session.events>) {
            yield* session.events(...options)
            yield {
              id: 'bill',
              type: 'usage',
              data: { usageMode: 'delta', costProvenance: 'provider-receipt' },
              usage: { inputTokens: 3, outputTokens: 2, cost: 0.01 },
            }
          },
          result: async () => ({
            ...(await session.result()),
            usage: { inputTokens: 3, outputTokens: 2 },
          }),
        }
      },
      destroy: async () => {
        service.asked.push(`destroy ${name}`)
        await service.beforeDestroy(name)
        await environment.destroy!()
        change((all) => {
          delete all[id]
        })
      },
    } as AgentEnvironment
  }
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      const environment = await base.create(input)
      const name = typeof input.profile === 'string' ? '' : input.profile.name!
      change((all) => {
        all[environment.id] ??= { name, state: 'running', files: 'first files' }
      })
      return await wrap(environment)
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && (await wrap(environment))
    },
  }
  const factory = providerAsExecutor(provider, {
    unavailablePause: { unavailablePauseMs: 5, maxUnavailablePauseMs: 20 },
    ...(patienceMs !== undefined && { capacityRetryWindowMs: patienceMs }),
  })
  const makeWorkerAgent = (profile: AgentProfile): Agent<unknown, unknown> =>
    Object.assign(
      { name: profile.name!, act: async () => 'unused' },
      { executorSpec: { profile, harness: null, executorFactory: factory } },
    )
  const context = createFileRunContext(join(directory, 'run'))
  const run = (
    act: (scope: Scope<unknown>) => Promise<unknown>,
    options: Partial<SupervisorOpts> = {},
  ) =>
    createSupervisor<unknown, unknown>().run(
      { name: 'root', act: (_task, scope) => act(scope) },
      'task',
      {
        ...context,
        runId: 'root',
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest('task'),
        },
        budget: { maxIterations: 99, maxTokens: 1_000 },
        now: () => Date.now() + service.aheadMs,
        signal: AbortSignal.timeout(20_000),
        recoverExecutor: factory,
        ...options,
      },
    )
  return { service, provider, context, makeWorkerAgent, run }
}

/** The payer's provider refuses to start a computer without money. */
export const noMoney = () =>
  Object.assign(new Error('no money to start it'), { status: 402, code: 'INSUFFICIENT_BALANCE' })

export const workerProfile = (name: string): AgentProfile => testAgentProfile(name)
export const perWorker = { maxIterations: 1, maxTokens: 50 }
