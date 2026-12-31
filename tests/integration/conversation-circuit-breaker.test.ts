// runConversation -> a real HTTP participant whose service is down, then recovers.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, onTestFinished } from 'vitest'
import { defineConversation } from '../../src/conversation/define-conversation'
import {
  type AgentExecutionBackend,
  BackendTransportError,
  createIterableBackend,
  type RuntimeStreamEvent,
  runConversation,
} from '../../src/index'

/** A participant served over HTTP. `status(n)` answers its nth call; the count is what it was asked. */
async function participant(status: (call: number) => number) {
  let calls = 0
  const server = createServer((_request, response) => {
    calls += 1
    response.writeHead(status(calls)).end('reply')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => void server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const backend: AgentExecutionBackend = createIterableBackend({
    kind: 'http-participant',
    async *stream(_input, { task, session, signal }) {
      const response = await fetch(url, { signal, headers: { connection: 'close' } })
      const text = await response.text()
      if (!response.ok)
        throw new BackendTransportError('http-participant', 'service down', {
          status: response.status,
        })
      yield { type: 'text_delta', task, session, text } satisfies RuntimeStreamEvent
    },
  })
  return { backend, calls: () => calls }
}

it('stops calling a participant whose service is down, and calls it again once it has recovered', async () => {
  const up = await participant(() => 200)
  const talk = (backend: AgentExecutionBackend, cooldownMs: number) =>
    runConversation(
      defineConversation({
        participants: [
          { name: 'served', backend },
          { name: 'peer', backend: up.backend },
        ],
        policy: {
          maxTurns: 4,
          defaultCallPolicy: {
            maxRetries: 6,
            retryBackoffMs: 60,
            circuitBreaker: { failuresToOpen: 2, cooldownMs },
          },
        },
      }),
      { seed: 'go' },
    )

  const down = await participant(() => 503)
  const stopped = await talk(down.backend, 60_000)
  // Two of the seven allowed attempts reach the service. The breaker refuses the third.
  expect(down.calls()).toBe(2)
  expect(stopped.halted).toMatchObject({
    kind: 'participant_error',
    participant: 'served',
    message: expect.stringMatching(/circuit/i),
  })
  expect(up.calls()).toBe(0)

  // Down for two calls, then up; one more failure on its next turn does not open the breaker again.
  const recovering = await participant((call) => ([1, 2, 4].includes(call) ? 503 : 200))
  const finished = await talk(recovering.backend, 20)
  expect(finished.halted).toEqual({ kind: 'max_turns', turns: 4 })
  expect(finished.transcript.map(({ speaker, attempts }) => [speaker, attempts])).toEqual([
    ['served', 3],
    ['peer', 1],
    ['served', 2],
    ['peer', 1],
  ])
  expect(recovering.calls()).toBe(5)
}, 30_000)
