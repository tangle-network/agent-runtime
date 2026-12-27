import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { RunCancellationReason } from './abortable'
import type { BridgeSeam } from './bridge-config'
import {
  type ActiveBridgeRun,
  BRIDGE_RECONNECT_BASE_BACKOFF_MS,
  bridgeModelRouteRefusal,
  reconnectBackoff,
  streamDurableBridgeRun,
} from './bridge-transport'

interface Stub {
  server: Server
  seam: BridgeSeam
  requests: string[]
}

async function startStub(
  handle: (url: string) => { status: number; delayMs?: number },
): Promise<Stub> {
  const requests: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    requests.push(url)
    const answer = handle(url)
    setTimeout(() => {
      res.statusCode = answer.status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ capabilities: {} }))
    }, answer.delayMs ?? 0)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('stub did not bind a port')
  return {
    server,
    requests,
    seam: { bridgeUrl: `http://127.0.0.1:${address.port}`, bridgeBearer: 'test' },
  }
}

describe('bridgeModelRouteRefusal', () => {
  const stubs: Stub[] = []
  afterEach(async () => {
    for (const stub of stubs.splice(0)) {
      await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    }
  })

  it('a routed model is not re-asked: the second probe makes no request', async () => {
    const stub = await startStub(() => ({ status: 200 }))
    stubs.push(stub)
    await expect(bridgeModelRouteRefusal(stub.seam, 'opencode/p/cached')).resolves.toBeUndefined()
    await expect(bridgeModelRouteRefusal(stub.seam, 'opencode/p/cached')).resolves.toBeUndefined()
    // The seam object is rebuilt per turn in bridgeExecutor, so the cache must survive a fresh seam.
    await expect(
      bridgeModelRouteRefusal({ ...stub.seam }, 'opencode/p/cached'),
    ).resolves.toBeUndefined()
    expect(stub.requests).toHaveLength(1)
  })

  it('a 503 is retryable and is never cached', async () => {
    const stub = await startStub(() => ({ status: 503 }))
    stubs.push(stub)
    expect(await bridgeModelRouteRefusal(stub.seam, 'opencode/p/busy')).toMatchObject({
      retryable: true,
      status: 503,
    })
    expect(await bridgeModelRouteRefusal(stub.seam, 'opencode/p/busy')).toMatchObject({
      retryable: true,
      status: 503,
    })
    expect(stub.requests).toHaveLength(2)
  })
})

describe('reconnectBackoff', () => {
  const elapsed = async (run: () => Promise<unknown>): Promise<number> => {
    const started = Date.now()
    await run()
    return Date.now() - started
  }

  it('waits before replaying, so a bridge that restarts in about a second is caught', async () => {
    // Without a pause the loop burned all four attempts back to back and finished inside a
    // millisecond, so a loopback bridge being redeployed was never reconnected to.
    // `bridge-run-disconnected ECONNREFUSED` is the largest remaining child-death cause in this
    // Lab's archive: 18 events across 11 runs, every one exhausting its attempts instantly.
    const live = new AbortController()
    const waited = await elapsed(() => reconnectBackoff(1, live.signal))
    // Timers fire no earlier than their delay but schedulers round down by a tick, so allow a
    // small margin rather than pinning an exact value.
    expect(waited).toBeGreaterThanOrEqual(BRIDGE_RECONNECT_BASE_BACKOFF_MS - 20)
  })

  it('returns at once when the turn is already aborted, and when it aborts mid-wait', async () => {
    // Waiting must never outlive the turn: a teardown or a steer has to take effect now.
    const already = new AbortController()
    already.abort()
    expect(await elapsed(() => reconnectBackoff(4, already.signal))).toBeLessThan(50)

    const during = new AbortController()
    const waiting = elapsed(() => reconnectBackoff(4, during.signal))
    setTimeout(() => during.abort(), 30)
    expect(await waiting).toBeLessThan(BRIDGE_RECONNECT_BASE_BACKOFF_MS * 8)
  })
})

describe('streamDurableBridgeRun abort', () => {
  it('an aborted turn carries its cancellation reason', async () => {
    // A bare "turn aborted" filed 26.42 agent-hours of turn ceilings, stall settles and operator
    // cancels as one harness failure in the Lab's reliability reader.
    let opened!: () => void
    const streaming = new Promise<void>((resolve) => {
      opened = resolve
    })
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': open\n\n')
      opened()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('peer did not bind')
      const controller = new AbortController()
      const run: ActiveBridgeRun = {
        id: 'bridge-run-ceiling',
        transportAttempts: 0,
        lastEventId: 0,
        terminal: false,
      }
      const drained = (async () => {
        for await (const _chunk of streamDurableBridgeRun({
          seam: {
            bridgeUrl: `http://127.0.0.1:${address.port}`,
            bridgeBearer: 'test',
            model: 'opencode/offline/test-model',
            providerModel: 'offline/test-model',
          },
          profile: {
            name: 'ceiling-worker',
            harness: 'opencode',
            model: { provider: 'offline', default: 'test-model' },
          },
          sessionId: 'ceiling-session',
          body: { messages: [] },
          signal: controller.signal,
          run,
          maxReconnects: 0,
          traceHeaders: {},
        })) {
        }
      })()
      await streaming
      const reason = new RunCancellationReason('turn-deadline', 'turn ceiling')
      controller.abort(reason)
      const error = await drained.then(
        () => undefined,
        (thrown: unknown) => thrown,
      )
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ name: 'AbortError', cause: reason })
      expect((error as Error).message).toContain('caused by AbortError: turn ceiling')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
