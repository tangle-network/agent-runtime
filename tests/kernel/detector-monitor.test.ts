import type { DetectorSignal } from '@tangle-network/agent-eval'
import { describe, expect, it } from 'vitest'
import { createPushTraceSource, watchTrace } from '../../src/runtime'

describe('watchTrace (online analyst over a TraceSource)', () => {
  it('raises a stuck-loop signal when a worker repeats the same tool call', () => {
    const signals: DetectorSignal[] = []
    const { source, record } = createPushTraceSource({ runId: 'r' })
    watchTrace(source, { onSignal: (s) => signals.push(s) })
    record({ toolName: 'run_tests', args: { path: 'src/' } })
    record({ toolName: 'run_tests', args: { path: 'src/' } })
    record({ toolName: 'run_tests', args: { path: 'src/' } }) // 3rd → trip
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({
      detector: 'repeated-action',
      streak: 3,
      failureClass: 'tool_recovery_failure',
      evidence: { action: 'run_tests' },
    })
  })

  it('never throws on unhashable (circular) args — observability must not crash the worker', () => {
    const { source, record } = createPushTraceSource()
    watchTrace(source)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => record({ toolName: 'x', args: circular })).not.toThrow()
  })
})
