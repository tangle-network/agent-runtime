import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'
import { createSupervisor } from '../../src/runtime'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { scopeOwnerMeter } from '../../src/runtime/supervise/scope-capabilities'
import type { Scope, Spend } from '../../src/runtime/supervise/types'
import { chargedTokens, zeroSpend } from '../../src/runtime/util'
import { testAgentProfile } from '../kernel/test-agent-profile'

// Three redacted terminal counters from one capped run, replayed at different depths.
// Keep the partial attribution and the late receipt. The earlier rows repeat in the
// parent journal when a driver returns; those are not additional model calls.
it('stops a nested team at measured spend and reconciles late usage exactly once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'live-team-grant-'))
  const context = createFileRunContext(root, { withDriver: true })
  const snapshots: unknown[] = []
  const record = (scope: Scope<unknown>, tokens: Spend['tokens']) =>
    scope.meter({ ...zeroSpend(), tokens, tokensKnown: false })
  const stops = [new AbortController(), new AbortController(), new AbortController()]
  const watch = (scope: Scope<unknown>, index: number) =>
    scopeOwnerMeter(scope).guardDriver(stops[index]!)
  try {
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'lead',
        async act(_task, lead) {
          const unwatch = watch(lead, 0)
          const capture = () => {
            const {
              tokensLeft,
              reservedTokens,
              committedTokens = 0,
              pendingTokens = 0,
              tokensKnown,
              cacheBreakdownKnown,
            } = lead.budget
            snapshots.push([
              tokensLeft,
              reservedTokens,
              committedTokens + pendingTokens,
              tokensKnown,
              cacheBreakdownKnown,
              ...stops.map((stop) => stop.signal.aborted),
            ])
          }
          const explore = async (manager: Scope<unknown>, worker: Scope<unknown>) => {
            const release = watch(worker, 2)
            try {
              capture()
              await record(lead, {
                input: 36670135,
                freshInput: 981233,
                cacheRead: 35688902,
                cacheWrite: 0,
                output: 192060,
              })
              capture()
              await record(manager, {
                input: 174542,
                freshInput: 29788,
                cacheRead: 144754,
                cacheWrite: 0,
                output: 2795,
              })
              capture()
              await record(worker, { input: 22075426, cacheRead: 21808316, output: 123390 })
              capture()
              return 'late evidence'
            } finally {
              release?.()
            }
          }
          const descend = async (_: unknown, manager: Scope<unknown>) => {
            const release = watch(manager, 1)
            try {
              const worker = driverChild(
                testAgentProfile('worker'),
                {
                  name: 'worker',
                  act: (_, scope) => explore(manager, scope),
                },
                context.journal,
              )
              const child = manager.spawn(worker, null, { budget: { maxTokens: 24000 } })
              if (!child.ok) throw new Error(child.reason)
              await manager.next()
              capture()
              return 'manager'
            } finally {
              release?.()
            }
          }
          try {
            const manager = driverChild(
              testAgentProfile('manager'),
              {
                name: 'manager',
                act: descend,
              },
              context.journal,
            )
            const child = lead.spawn(manager, null, { budget: { maxTokens: 48000 } })
            if (!child.ok) throw new Error(child.reason)
            await lead.next()
            capture()
            return 'lead'
          } finally {
            unwatch?.()
          }
        },
      },
      'team replay',
      {
        ...context,
        runId: 'team',
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'lead' }),
          taskDigest: canonicalCandidateDigest('team replay'),
        },
        budget: { maxTokens: 1200000 },
        workerSlots: 2,
        maxDepth: 3,
      },
    )
    // The free balance goes negative before actual exhaustion. Only the next measured
    // charge crosses the shared cap. A local stop alone would leave two drivers running.
    const late = [-396376, 423083, 1596376, false, false, true, true, true]
    expect(snapshots).toEqual([
      [1152000, 48000, 0, true, true, false, false, false],
      [-21293, 48000, 1173293, false, true, false, false, false],
      [-21293, 48000, 1205876, false, true, true, true, true],
      late,
      late,
      [-396376, 0, 1596376, false, false, true, true, true],
    ])
    expect(chargedTokens(result.spentTotal.tokens)).toBe(1596376)
    expect(result.spentTotal.tokensKnown).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
