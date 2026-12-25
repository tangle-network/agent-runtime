import type { CreateSandboxOptions, SandboxInstance } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import { acquireSandbox, withRuntimeLimits } from '../../src/runtime'

// Deterministic clock: time only advances when the code sleeps.
function clock() {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
  }
}

function box(
  over: Partial<{ id: string; name: string; status: string; error: string }> & {
    refresh?: () => Promise<void>
  },
): SandboxInstance {
  return { id: 'sbx', name: 'n', ...over } as unknown as SandboxInstance
}

const OPTS: CreateSandboxOptions = {
  name: 'sbx-1',
  environment: 'universal',
} as CreateSandboxOptions

describe('acquireSandbox — cold-start resilience', () => {
  it('returns immediately when create yields a statusless instance (fake-compat)', async () => {
    const b = box({ name: 'sbx-1' })
    const got = await acquireSandbox({ create: async () => b }, OPTS, clock())
    expect(got).toBe(b)
  })

  it('waits through provisioning until running via refresh()', async () => {
    let status = 'provisioning'
    const b = box({
      name: 'sbx-1',
      status,
      refresh: async () => {
        status = 'running'
      },
    })
    Object.defineProperty(b, 'status', { get: () => status })
    const got = await acquireSandbox({ create: async () => b }, OPTS, clock())
    expect((got as unknown as { status: string }).status).toBe('running')
  })

  it('RECOVERS a gateway-timed-out create by finding the named sandbox (the 522 case)', async () => {
    let createCalls = 0
    const ready = box({ id: 'sbx-9', name: 'sbx-1', status: 'running' })
    const client = {
      create: async () => {
        createCalls += 1
        throw Object.assign(new Error('Failed to create sandbox'), {
          name: 'ServerError',
          status: 522,
        })
      },
      list: async () => [box({ id: 'other', name: 'zzz', status: 'running' }), ready],
    }
    const got = await acquireSandbox(client, OPTS, clock())
    expect(createCalls).toBe(1) // did NOT blindly retry create
    expect(got).toBe(ready) // attached the provisioning sandbox by name
  })

  it('RETRIES a create-thrown provision failure onto a fresh host (edge data plane / provision failed)', async () => {
    let createCalls = 0
    const ready = box({ id: 'sbx-9', name: 'sbx-1', status: 'running' })
    const client = {
      create: async () => {
        createCalls += 1
        if (createCalls === 1) throw new Error('Edge data plane not reachable: provision failed')
        return ready
      },
      list: async () => [],
    }
    const got = await acquireSandbox(client, OPTS, clock())
    expect(createCalls).toBe(2) // first create threw a transient provision error, second succeeded
    expect(got).toBe(ready)
  })

  it('fails loud on HTTP 400 even when the message matches a transient signature (#808)', async () => {
    // A permanent provisioning rejection (400 CONFIG_ERROR wrapping a 403) carries
    // "provision failed" in its message; the explicit status must win over the
    // message match, or the caller spins for the whole 600s budget.
    let createCalls = 0
    let listed = false
    const client = {
      create: async () => {
        createCalls += 1
        throw Object.assign(new Error('CONFIG_ERROR: model key provision failed'), {
          status: 400,
        })
      },
      list: async () => {
        listed = true
        return []
      },
    }
    await expect(acquireSandbox(client, OPTS, clock())).rejects.toThrow(/provision failed/)
    expect(createCalls).toBe(1)
    expect(listed).toBe(false)
  })

  it('fails loud on HTTP 403 even when the message matches a transient signature (#808)', async () => {
    let createCalls = 0
    const client = {
      create: async () => {
        createCalls += 1
        throw Object.assign(new Error('Service "sandbox" is not authorized: provision failed'), {
          statusCode: 403,
        })
      },
      list: async () => [],
    }
    await expect(acquireSandbox(client, OPTS, clock())).rejects.toThrow(/not authorized/)
    expect(createCalls).toBe(1)
  })

  it('still retries HTTP 429 (request-level transient)', async () => {
    let createCalls = 0
    const ready = box({ id: 'sbx-9', name: 'sbx-1', status: 'running' })
    const client = {
      create: async () => {
        createCalls += 1
        if (createCalls === 1) throw Object.assign(new Error('too many requests'), { status: 429 })
        return ready
      },
      list: async () => [],
    }
    const got = await acquireSandbox(client, OPTS, clock())
    expect(createCalls).toBe(2)
    expect(got).toBe(ready)
  })

  it('still retries HTTP 502 (gateway transient)', async () => {
    let createCalls = 0
    const ready = box({ id: 'sbx-9', name: 'sbx-1', status: 'running' })
    const client = {
      create: async () => {
        createCalls += 1
        if (createCalls === 1) throw Object.assign(new Error('bad gateway'), { status: 502 })
        return ready
      },
      list: async () => [],
    }
    const got = await acquireSandbox(client, OPTS, clock())
    expect(createCalls).toBe(2)
    expect(got).toBe(ready)
  })

  it('retries a server-side 500 provisioning fault (status >= 500 is transient)', async () => {
    let createCalls = 0
    const ready = box({ id: 'sbx-9', name: 'sbx-1', status: 'running' })
    const client = {
      create: async () => {
        createCalls += 1
        if (createCalls === 1)
          throw Object.assign(new Error('internal provisioning error'), { status: 500 })
        return ready
      },
      list: async () => [],
    }
    const got = await acquireSandbox(client, OPTS, clock())
    expect(createCalls).toBe(2)
    expect(got).toBe(ready)
  })

  it('fails loud on a non-retryable error (auth) — no polling', async () => {
    let listed = false
    const client = {
      create: async () => {
        throw Object.assign(new Error('unauthorized'), { name: 'AuthError', status: 401 })
      },
      list: async () => {
        listed = true
        return []
      },
    }
    await expect(acquireSandbox(client, OPTS, clock())).rejects.toThrow(/unauthorized/)
    expect(listed).toBe(false)
  })

  it('throws when the sandbox reaches a terminal status', async () => {
    const b = box({ name: 'sbx-1', status: 'failed', error: 'boom' })
    await expect(acquireSandbox({ create: async () => b }, OPTS, clock())).rejects.toThrow(
      /failed.*boom/,
    )
  })

  it('retries create on gateway failure and times out loud if no host ever comes up', async () => {
    let creates = 0
    const client = {
      create: async () => {
        creates += 1
        throw Object.assign(new Error('522 gateway'), { status: 522 })
      },
      list: async () => [], // orchestrator rolled back — nothing to attach to
    }
    // Budget spans several create→appear-scan→re-create cycles (fake clock, so
    // instant): each cold create fails, list() never shows the box (true
    // rollback), so after scanning it re-creates — proving it doesn't give up
    // after one attempt and still times out loud when no host ever comes up.
    await expect(
      acquireSandbox(client, OPTS, { ...clock(), readyTimeoutMs: 120_000, pollIntervalMs: 3000 }),
    ).rejects.toThrow(/could not acquire a running sandbox "sbx-1"/)
    expect(creates).toBeGreaterThan(1) // retried create, not a single wait-then-fail
  })

  it('honors an aborted signal', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(
      acquireSandbox({ create: async () => box({ name: 'sbx-1' }) }, OPTS, {
        ...clock(),
        signal: ctrl.signal,
      }),
    ).rejects.toThrow(/aborted/)
  })

  it('passes the acquisition signal to client.create and a pending create rejects promptly on abort', async () => {
    // A create request that stays pending until the request signal it received
    // fires. Without the request signal the acquire could only notice the abort
    // after the transport timeout; with it the pending create itself rejects.
    const ctrl = new AbortController()
    let createStarted!: () => void
    const started = new Promise<void>((resolve) => {
      createStarted = resolve
    })
    let receivedSignal: AbortSignal | undefined
    let settledByRequestSignal = false
    const client = {
      create: (_opts: CreateSandboxOptions, requestOptions?: { signal?: AbortSignal }) => {
        receivedSignal = requestOptions?.signal
        createStarted()
        return new Promise<SandboxInstance>((_resolve, reject) => {
          requestOptions?.signal?.addEventListener(
            'abort',
            () => {
              settledByRequestSignal = true
              reject(Object.assign(new Error('request aborted'), { name: 'AbortError' }))
            },
            { once: true },
          )
        })
      },
    }
    const pending = acquireSandbox(client, OPTS, { ...clock(), signal: ctrl.signal })
    await started
    ctrl.abort()
    await expect(pending).rejects.toThrow(/aborted/)
    expect(receivedSignal).toBe(ctrl.signal)
    expect(settledByRequestSignal).toBe(true)
  })

  it('tears down a created box that never reaches running on abort (no leak)', async () => {
    // Regression: an abort firing while waiting for `running` must delete the
    // already-created box, or the loop leaks a live sandbox per aborted acquire.
    const ctrl = new AbortController()
    let deleted = false
    let polls = 0
    const provisioning = box({
      id: 'sbx-9',
      name: 'sbx-1',
      status: 'provisioning',
      refresh: async () => {},
    })
    Object.defineProperty(provisioning, 'status', { get: () => 'provisioning' })
    ;(provisioning as unknown as { delete: () => Promise<void> }).delete = async () => {
      deleted = true
    }
    const c = clock()
    await expect(
      acquireSandbox({ create: async () => provisioning }, OPTS, {
        ...c,
        signal: ctrl.signal,
        // Abort mid-wait: the second poll throwIfAborted must tear the box down.
        sleep: async (ms: number) => {
          polls += 1
          if (polls === 1) ctrl.abort()
          await c.sleep(ms)
        },
      }),
    ).rejects.toThrow(/aborted/)
    expect(deleted).toBe(true)
  })

  it('tears down a list()-recovered box that never reaches running on abort (no leak)', async () => {
    const ctrl = new AbortController()
    let deleted = false
    const recovered = box({ id: 'sbx-r', name: 'sbx-1', status: 'provisioning' })
    Object.defineProperty(recovered, 'status', { get: () => 'provisioning' })
    ;(
      recovered as unknown as { delete: () => Promise<void>; refresh: () => Promise<void> }
    ).delete = async () => {
      deleted = true
    }
    ;(recovered as unknown as { refresh: () => Promise<void> }).refresh = async () => {}
    const c = clock()
    let polls = 0
    const client = {
      create: async () => {
        throw Object.assign(new Error('522 gateway'), { status: 522 })
      },
      list: async () => [recovered],
    }
    await expect(
      acquireSandbox(client, OPTS, {
        ...c,
        signal: ctrl.signal,
        sleep: async (ms: number) => {
          polls += 1
          if (polls === 1) ctrl.abort()
          await c.sleep(ms)
        },
      }),
    ).rejects.toThrow(/aborted/)
    expect(deleted).toBe(true)
  })

  describe('payer debt (HTTP 402 with retryAfterSeconds)', () => {
    const debt = (retryAfterSeconds?: number) =>
      Object.assign(new Error('Compute already used on this account could not be charged'), {
        name: 'QuotaError',
        status: 402,
        code: 'INSUFFICIENT_BALANCE',
        retryable: false,
        ...(retryAfterSeconds === undefined ? {} : { debtUsd: 4.2, retryAfterSeconds }),
      })

    it('waits the named retry time and creates again, past the ready silence bound', async () => {
      const ready = box({ name: 'sbx-1', status: 'running' })
      let creates = 0
      const waits: number[] = []
      const t = clock()
      const got = await acquireSandbox(
        {
          create: async () => {
            creates += 1
            if (creates <= 3) throw debt(900)
            return ready
          },
        },
        OPTS,
        { ...t, readyTimeoutMs: 60_000, onFundsHold: ({ waitMs }) => waits.push(waitMs) },
      )
      expect(got).toBe(ready)
      expect(creates).toBe(4)
      // Three 15-minute waits: 45 minutes held, far past the 60 s ready bound, with no failure.
      expect(waits).toEqual([900_000, 900_000, 900_000])
      expect(t.now()).toBe(2_700_000)
    })

    it('fails with the 402 once funds-hold-seconds is spent', async () => {
      let creates = 0
      const t = clock()
      const run = withRuntimeLimits({ 'funds-hold-seconds': 1_800 }, () =>
        acquireSandbox(
          {
            create: async () => {
              creates += 1
              throw debt(1_200)
            },
          },
          OPTS,
          t,
        ),
      )
      const warnings: string[] = []
      const listen = (warning: Error & { code?: string }) => {
        if (warning.code === 'AGENT_RUNTIME_FUNDS_HOLD') warnings.push(warning.message)
      }
      process.on('warning', listen)
      try {
        await expect(run).rejects.toMatchObject({ status: 402, retryAfterSeconds: 1_200 })
        await new Promise((resolve) => setImmediate(resolve))
      } finally {
        process.off('warning', listen)
      }
      expect(warnings).toHaveLength(2)
      // 20 min, then the 10 min left of the 30 min hold, then the refusal.
      expect(creates).toBe(3)
      expect(t.now()).toBe(1_800_000)
    })

    it('fails at once on a 402 that names no retry time', async () => {
      let creates = 0
      const t = clock()
      await expect(
        acquireSandbox(
          {
            create: async () => {
              creates += 1
              throw debt()
            },
          },
          OPTS,
          t,
        ),
      ).rejects.toMatchObject({ status: 402 })
      expect(creates).toBe(1)
      expect(t.now()).toBe(0)
    })
  })
})
