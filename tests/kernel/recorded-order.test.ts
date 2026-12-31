// The order a resume repeats, read from the rows of several processes. A unit test, because the case
// it holds needs a kill between a settlement and the spawn it causes, a window of milliseconds that
// no process test can hit on purpose.

import { expect, it } from 'vitest'
import { keyConflictReason } from '../../src/mcp/tools/coordination-budget'
import { createGateVisits } from '../../src/mcp/tools/coordination-gate-visits'
import { recordedOrder } from '../../src/runtime/supervise/recorded-order'
import type { SpawnEvent } from '../../src/runtime/supervise/types'

const at = new Date(0).toISOString()
const spawned = (id: string, seq: number) => ({ kind: 'spawned', id, label: id, seq, at })
const settled = (id: string, seq: number) => ({ kind: 'settled', id, status: 'done', seq, at })
const edge = (seq: number, id: string, sources: string[], extra: object = {}) => ({
  kind: 'edge',
  id,
  edge: { kind: 'routes', from: sources.join('+') || 'entry', to: id, sourceWorkers: sources },
  traversal: 1,
  outcome: 'delivered',
  bytes: 0,
  seq,
  at,
  ...extra,
})
const order = (events: object[]) => recordedOrder(events as unknown as SpawnEvent[])

it('repeats the latest walk that was not refused, and the cursor for what wrote no row', () => {
  const nodes = ['build', 'left', 'right', 'part', 'next', 'other']
  const first = [
    ...nodes.map(spawned),
    edge(0, 'build', []),
    settled('build', 0),
    edge(1, 'left', ['build']),
    settled('right', 1),
    edge(2, 'other', ['right']),
    settled('part', 2),
    settled('left', 3),
  ]
  // Killed before it routed `left`: the cursor alone says that `left` comes last.
  expect(order(first).workers).toEqual(['build', 'right', 'part', 'left'])

  // Runtime 17 resumed it in graph order, and started `next` from what `left` saw there.
  const resumed = [
    ...first,
    edge(0, 'build', []),
    edge(1, 'left', ['build']),
    edge(2, 'next', ['left']),
    edge(3, 'other', ['right']),
    settled('next', 4),
  ]
  expect(order(resumed).workers).toEqual(['build', 'part', 'left', 'right', 'next'])

  // A walk that a key conflict ended proves only that its order was wrong.
  const refused = [
    ...resumed,
    edge(0, 'build', []),
    edge(1, 'left', ['build']),
    edge(2, 'other', ['right']),
    edge(3, 'next', ['left'], { outcome: 'unpropagated', reason: `${keyConflictReason}; use …` }),
  ]
  expect(order(refused).workers).toEqual(order(resumed).workers)
})

it('gives the decisions of Runtime 17, which name no question, their numbers in order', () => {
  const decided = (seq: number, visit: number) =>
    edge(seq, 'step', [], {
      edge: { kind: 'routes', from: 'owner', to: 'choice:ship' },
      traversal: visit,
      gate: { by: 'owner', choice: 'ship' },
    })
  const asked = edge(2, 'owner', ['build'], { question: { visit: 3, digest: 'third' } })
  const visits = createGateVisits(order([decided(0, 1), decided(1, 2), asked]))
  const claimed = ['first', 'second', 'third', 'new'].map((digest) => visits.claim('owner', digest))
  expect(claimed).toEqual([1, 2, 3, 4])
})
