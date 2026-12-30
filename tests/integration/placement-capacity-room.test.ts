import { it } from 'vitest'
import { runPlacementCapacityRoot } from './fixtures/placement-capacity-root'
import { capacityTimeline } from './fixtures/uncertain-create-protocol'

// Each case starts its own service, provider and run directory; they wait out the same windows
// together rather than one after the other, each closing only its own fixture.
it.concurrent.for(['capacity', 'keyed', 'starting'] as const)(
  'waits out successive %s create refusals on one drive and completes when room returns',
  async (refusal, { expect, onTestFinished }) => {
    const { result, records, state } = await runPlacementCapacityRoot(
      'success',
      refusal,
      onTestFinished,
    )
    // The create waited inside the first drive: no attempt failed, paused or was charged.
    const timeline = JSON.stringify(capacityTimeline(state.requests))
    expect(records, timeline).toEqual([expect.objectContaining({ attempt: 1, stop: 'completed' })])
    expect(records[0]).not.toHaveProperty('error')
    expect(result.continuation).toMatchObject({
      ended: 'completed',
      attempts: 1,
      failureRetries: 0,
      unavailablePauses: 0,
    })
    expect(state.requests.filter((row) => row.kind === 'provision-admitted')).toHaveLength(1)
    expect(state.runs).toHaveLength(1)
    expect(state.runs[0]).toMatchObject({ status: 'completed', processResult: { exitCode: 0 } })
  },
  900_000,
)
