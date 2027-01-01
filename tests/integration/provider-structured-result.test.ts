/**
 * A provider's native result past the contract bounds of `value` (a list of more than 1,024
 * entries) arrives as `value_json`. Kept as a direct test of the reader: a Bridge that sends the
 * text form is newer than the one the Bridge tests pin.
 */
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import { expect, it } from 'vitest'
import { jsonResultFromEvents } from '../../src/runtime/environment-provider/provider-event-projection'

const schema = { type: 'object' as const }
const run = {
  environmentId: 'environment',
  sessionId: 'session',
  executionId: 'execution',
  runId: 'run',
}
const value = { rows: Array.from({ length: 2_000 }, (_, index) => index) }
const result = (receipt: object) => {
  const event = {
    type: 'raw',
    data: { runId: run.runId, executionId: run.executionId, sessionId: run.sessionId },
    normalized: {
      type: 'raw',
      backend: 'claude-code',
      event: {
        type: 'structured_output',
        data: { schemaDigest: canonicalCandidateDigest(schema), ...receipt },
      },
    },
  } as AgentEnvironmentEvent
  return jsonResultFromEvents([event], { schema, run } as never)
}

it('returns a 2,000-entry list whole', () => {
  expect(result({ value_json: JSON.stringify(value) })).toEqual({ out: value })
})

it.each([
  ['both forms', { value: {}, value_json: '{}' }],
  ['neither form', {}],
  ['a text that was cut', { value_json: JSON.stringify(value).slice(0, -2) }],
])('refuses a result with %s', (_case, receipt) => {
  expect(result(receipt).outcome).toBeDefined()
})
