import { createServer } from 'node:http'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { createInMemoryRunContext, createSupervisor } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import type { Agent, Scope, Settled } from '../../src/runtime/supervise/types'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { registry } from './fixtures/uncertain-create-protocol'

/** One answer of the local Sandbox to `POST /v1/sandboxes`. */
interface Refusal {
  code: 'THIN_POOL_HEADROOM' | 'CAPACITY_EXHAUSTED'
  /** The header by which Sandbox's API attests that this create made nothing. */
  proven?: true
  retryAfterSeconds?: number
}

/** The real Sandbox client and Tangle provider, over HTTP to a server that refuses every create:
 *  each of `answers` once, then the last one again. `proofs` lists what each create call threw. */
async function refusingProvider(answers: readonly Refusal[]) {
  const proofs: unknown[] = []
  let posts = 0
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request before answering it.
    }
    const path = new URL(request.url ?? '/', 'http://fixture').pathname
    if (request.method !== 'POST' || path !== '/v1/sandboxes') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(path === '/v1/backends' ? registry : {}))
      return
    }
    const answer = answers[Math.min(posts, answers.length - 1)]!
    posts += 1
    response.writeHead(503, {
      'content-type': 'application/json',
      ...(answer.proven && { 'x-sandbox-create-disposition': 'never-created' }),
      ...(answer.retryAfterSeconds && { 'retry-after': String(answer.retryAfterSeconds) }),
    })
    response.end(
      JSON.stringify({
        error: {
          code: answer.code,
          message: 'No host can take this sandbox',
          retryable: answer.code === 'CAPACITY_EXHAUSTED',
        },
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing HTTP boundary')
  const url = `http://127.0.0.1:${address.port}`
  const tangle = createTangleProvider({
    client: new Sandbox({
      apiKey: 'offline-not-a-secret',
      baseUrl: url,
      platformUrl: url,
      trustLocalCliAuth: false,
      directExec: false,
    }),
    readyTimeoutMs: 2_000,
  })
  const provider: AgentEnvironmentProvider = {
    ...tangle,
    create: async (input) => {
      try {
        return await tangle.create(input)
      } catch (error) {
        proofs.push(Reflect.get(Object(error), 'createFailureDisposition'))
        throw error
      }
    },
  }
  return { provider, proofs }
}

it.each([
  {
    name: 'a refusal Sandbox proves made nothing costs a known zero, and the next worker starts',
    answers: [{ code: 'THIN_POOL_HEADROOM', proven: true }],
    proofs: ['never-created'],
    cause: 'request-rejected',
    nextStarts: true,
  },
  {
    name: 'the same refusal without the proof stays unknown, and closes the dollar budget',
    answers: [{ code: 'THIN_POOL_HEADROOM' }],
    proofs: [undefined],
    cause: 'transport',
    nextStarts: false,
  },
  {
    // The client proves its own call only. The first create of this key ended without a proof.
    name: 'a proof after an unproven create of the same request stays unknown',
    answers: [
      { code: 'CAPACITY_EXHAUSTED', retryAfterSeconds: 3 },
      { code: 'THIN_POOL_HEADROOM', proven: true },
    ],
    proofs: [undefined, 'never-created'],
    cause: 'transport',
    nextStarts: false,
  },
] satisfies Array<{
  name: string
  answers: Refusal[]
  proofs: unknown[]
  cause: string
  nextStarts: boolean
}>)(
  '$name',
  async (scenario) => {
    const { provider, proofs } = await refusingProvider(scenario.answers)
    const worker = (name: string): Agent<unknown, unknown> =>
      Object.assign(
        { name, act: async () => 'unused' },
        {
          executorSpec: {
            profile: testAgentProfile(name),
            harness: null,
            executorFactory: providerAsExecutor(provider),
          },
        },
      )
    const spawn = (scope: Scope<unknown>, name: string) =>
      scope.spawn(worker(name), 'child task', {
        key: name,
        budget: { maxIterations: 1, maxTokens: 10 },
      })
    let first: Settled<unknown> | null = null
    let proofsOfFirst: unknown[] = []
    let next: ReturnType<typeof spawn> | undefined
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(spawn(scope, 'first').ok).toBe(true)
          first = await scope.next()
          proofsOfFirst = [...proofs]
          next = spawn(scope, 'next')
          if (next.ok) await scope.next()
          return 'finished'
        },
      },
      'task',
      {
        ...createInMemoryRunContext(),
        runId: 'refused-create',
        budget: { maxIterations: 4, maxTokens: 4_000, maxUsd: 10 },
      },
    )
    expect(proofsOfFirst).toEqual(scenario.proofs)
    expect(first).toMatchObject({
      kind: 'down',
      retainedPendingCause: scenario.cause,
      failure: {
        code: scenario.cause,
        owner: 'platform',
        providerCode: 'THIN_POOL_HEADROOM',
        providerStatus: 503,
      },
    })
    if (scenario.nextStarts) expect(next).toMatchObject({ ok: true })
    else
      expect(next).toMatchObject({
        ok: false,
        reason: 'budget-exhausted',
        shortfalls: [{ channel: 'usd', closedByUnknownSpend: true }],
      })
  },
  30_000,
)
