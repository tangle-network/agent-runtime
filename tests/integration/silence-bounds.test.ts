import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { CreateSandboxOptions, SandboxInstance } from '@tangle-network/sandbox'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { acquireSandbox, withRuntimeLimits } from '../../src/runtime/index'
import type { BridgeSeam } from '../../src/runtime/supervise/bridge-config'
import { bridgeModelRouteRefusal } from '../../src/runtime/supervise/bridge-transport'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { testContinuation } from '../helpers/continuation'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

const OPTS = { name: 'sbx-silence', environment: 'universal' } as CreateSandboxOptions

/** A sandbox whose status the test drives; `refresh()` reads the next status. */
function sandbox(next: () => string) {
  let status = next()
  let deleted = false
  const box = {
    id: 'sbx-silence',
    name: 'sbx-silence',
    refresh: async () => {
      status = next()
    },
    delete: async () => {
      deleted = true
    },
  }
  Object.defineProperty(box, 'status', { get: () => status })
  return { box: box as unknown as SandboxInstance, deleted: () => deleted }
}

describe('sandbox-ready-silence-seconds', () => {
  it('acquires a cold start that keeps changing status past the old total budget', async () => {
    const statuses = ['pending', 'scheduled', 'pulling', 'starting', 'booting', 'provisioning']
    let polls = 0
    // A new status on every 100 ms poll for about 1.2 s, then running.
    const { box } = sandbox(() => {
      polls += 1
      return polls <= 12 ? `${statuses[polls % statuses.length]}-${polls}` : 'running'
    })
    const startedAt = Date.now()
    const got = await acquireSandbox({ create: async () => box }, OPTS, {
      readyTimeoutMs: 300,
      pollIntervalMs: 100,
    })
    expect((got as unknown as { status: string }).status).toBe('running')
    // Four times the 300 ms bound, never 300 ms without a status change.
    expect(Date.now() - startedAt).toBeGreaterThan(900)
  })

  it('cuts a box whose status stays silent at the run limit, and destroys it', async () => {
    const { box, deleted } = sandbox(() => 'pending')
    const startedAt = Date.now()
    await expect(
      withRuntimeLimits({ 'sandbox-ready-silence-seconds': 0.3 }, () =>
        acquireSandbox({ create: async () => box }, OPTS, { pollIntervalMs: 50 }),
      ),
    ).rejects.toThrow(/made no progress toward running for 300 ms \(last status: pending\)/)
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(290)
    expect(elapsed).toBeLessThan(1_500)
    expect(deleted()).toBe(true)
  })
})

describe('bridge-route-probe-silence-seconds', () => {
  const servers: Server[] = []
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections()
            server.close(() => resolve())
          }),
      ),
    )
  })

  /** A bridge whose first `silentProbes` route probes never answer, and whose later ones route. */
  async function bridge(silentProbes: number): Promise<{ seam: BridgeSeam; probes: () => number }> {
    let probes = 0
    const held: ServerResponse[] = []
    const server = createServer((req, res) => {
      if (!req.url?.startsWith('/v1/capabilities')) {
        res.writeHead(404).end()
        return
      }
      probes += 1
      if (probes <= silentProbes) {
        held.push(res)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ toolCallSpans: true }))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const seam = {
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-bearer',
    } as unknown as BridgeSeam
    return { seam, probes: () => probes }
  }

  it('a driver turn whose probe goes silent asks again and is routed, instead of being refused', async () => {
    // A refused driver turn is a failed driver attempt; three in a row used to end the run.
    const { seam, probes } = await bridge(1)
    const turn = new AbortController()
    const refusal = await withRuntimeLimits({ 'bridge-route-probe-silence-seconds': 0.2 }, () =>
      bridgeModelRouteRefusal(seam, 'model-slow-bridge', turn.signal),
    )
    expect(refusal).toBeUndefined()
    expect(probes()).toBe(2)
  })

  it('a spawn pre-flight, which has no turn to stop it, still reads a retryable refusal', async () => {
    const { seam } = await bridge(1)
    const refusal = await withRuntimeLimits({ 'bridge-route-probe-silence-seconds': 0.2 }, () =>
      bridgeModelRouteRefusal(seam, 'model-preflight'),
    )
    expect(refusal).toMatchObject({ retryable: true })
    expect(refusal?.detail).toMatch(/timed out/)
  })
})

async function callTool(
  url: string,
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
}

describe('accepted-result-silence-seconds at the root', () => {
  /**
   * The root submits an accepted result, then keeps its turn open for `workMs` past the run's own
   * 400 ms deadline, reporting activity every 100 ms when `active`. The accepted-result bound is
   * 0.3 s of silence.
   */
  async function rootPastDeadline(active: boolean, workMs: number) {
    let lastActivityAt = Date.now()
    let finishedWork = false
    let abortedAfterMs: number | undefined
    const drive: DriveHarness = async ({ scope, coordinationMcpUrl, coordinationMcpHeaders }) => {
      if (finishedWork || abortedAfterMs !== undefined) return
      const startedAt = Date.now()
      // Read the abort when it lands: the run can settle before this loop's next tick.
      scope.signal.addEventListener('abort', () => {
        abortedAfterMs ??= Date.now() - startedAt
      })
      await callTool(coordinationMcpUrl, coordinationMcpHeaders, 'submit_result', {
        result: { done: true },
      })
      const end = startedAt + workMs
      while (Date.now() < end && !scope.signal.aborted) {
        if (active) lastActivityAt = Date.now()
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (!scope.signal.aborted) finishedWork = true
    }
    const resolveDriveHarness = (): DriveHarness => {
      const harness: DriveHarness = (input) => drive(input)
      harness.progress = () => ({
        recentActivity: [{ at: lastActivityAt, kind: 'tool', label: 'still working' }],
      })
      return harness
    }
    await Promise.resolve(
      superviseForTest(
        testAgentProfile('root', { tools: runtimeToolDeclarations('submit_result') }),
        'finish past the deadline',
        {
          budget: { maxTokens: 20_000, maxIterations: 4, deadlineMs: 400 },
          perWorker: { maxTokens: 1000, maxIterations: 2 },
          makeLeafAgent: () => ({ name: 'unused', act: async () => undefined }),
          resolveDriveHarness,
          coordination: { authentication: true },
          driverRetry: { enabled: false },
          wake: { debounceMs: 0 },
          journal: new InMemorySpawnJournal(),
          runId: `accepted-silence-${active ? 'active' : 'silent'}`,
          deliverable: { check: () => true },
          continuation: testContinuation({ deadline: 1 }),
          runtimeLimits: { 'accepted-result-silence-seconds': 0.3 },
        },
      ),
    ).catch(() => undefined)
    return { finishedWork, abortedAfterMs }
  }

  it('lets a root that keeps reporting activity finish its accepted turn past the old total grace', async () => {
    // Deadline at 400 ms; the old 300 ms total grace would have cut the turn at about 700 ms.
    const { finishedWork, abortedAfterMs } = await rootPastDeadline(true, 1_500)
    expect({ finishedWork, abortedAfterMs }).toEqual({
      finishedWork: true,
      abortedAfterMs: undefined,
    })
  })

  it('stops a root that goes silent after its accepted result, at the silence bound past the deadline', async () => {
    const { finishedWork, abortedAfterMs } = await rootPastDeadline(false, 3_000)
    expect(finishedWork).toBe(false)
    // The run's own 400 ms deadline, then 300 ms without activity.
    expect(abortedAfterMs).toBeGreaterThanOrEqual(600)
    expect(abortedAfterMs).toBeLessThan(1_500)
  })
})
