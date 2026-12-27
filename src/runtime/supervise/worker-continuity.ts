import {
  type AgentExactRunControlRef,
  AgentExactRunControlRefSchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import { z } from 'zod'
import { contentAddress } from '../../durable/content-address'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ownedTreeRootSpawn } from '../../durable/spawn-journal/spawn-forest'
import { isTerminalNodeStatus } from './node-status'
import { nestedDriverTreeRoot } from './tree-key'
import type { NodeSnapshot, ResultBlobStore, SpawnEvent, SpawnJournal } from './types'

const bridgeTurn = z.object({
  kind: z.literal('bridge-worker-turn'),
  version: z.literal(1),
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  previousWorkerId: z.string().min(1).optional(),
})
type BridgeTurn = z.infer<typeof bridgeTurn>
type Dispatch = { controlRef: AgentExactRunControlRef; previousRun?: AgentExactRunControlRef }

export type WorkerContinuity =
  | { status: 'pending' | 'unavailable' }
  | ({ status: 'fresh' | 'same'; previousWorkerId?: string } & (
      | { backend: 'provider'; provider: string; environmentId: string; sessionId: string }
      | { backend: 'bridge'; workspaceId: string; sessionId: string }
    ))

const unavailable: WorkerContinuity = Object.freeze({ status: 'unavailable' })

/** Read only the assignment's indexed rows and its attested driver tree, never its helpers' turns.
 * A physical stop can still be outstanding when the lead asks. This read never joins parking. */
export function workerContinuityReader(
  journal: SpawnJournal,
  blobs: ResultBlobStore,
  tree: string,
  owner: string,
) {
  async function round(id: string) {
    const outer = await loadNodeEvents(journal, tree, id)
    const spawn = outer.find((event) => event.kind === 'spawned')
    if (!spawn) return undefined
    if (spawn.parent !== owner) return null
    let native = outer
    if (spawn.ownedTreeRoot !== undefined) {
      if (spawn.ownedTreeRoot !== nestedDriverTreeRoot(tree, id)) return null
      native = await loadNodeEvents(journal, spawn.ownedTreeRoot, id)
      // A newly mounted tree may not have journaled its owner yet.
      if (native.length && contentAddress(native[0]) !== contentAddress(ownedTreeRootSpawn(spawn)))
        return null
    }
    const provider: Dispatch[] = []
    for (const event of native) {
      if (event.kind !== 'execution-admitted' || event.admission.phase !== 'dispatched') continue
      const { controlRef, previousRun } = event.admission
      if (!AgentExactRunControlRefSchema.safeParse(controlRef).success) return null
      if (previousRun && !AgentExactRunControlRefSchema.safeParse(previousRun).success) return null
      provider.push({ controlRef, previousRun })
    }
    const bridge = await bridgeTurns(outer, spawn.attemptId)
    if (!bridge || (provider.length && bridge.length)) return null
    return { spawn, provider, bridge }
  }
  async function bridgeTurns(events: SpawnEvent[], attemptId: string | undefined) {
    const turns: BridgeTurn[] = []
    for (const event of events) {
      if (event.kind !== 'execution-evidence' || event.purpose !== 'bridge-worker-turn') continue
      if (!attemptId || event.attemptId !== attemptId) return undefined
      const stored = await blobs.get(event.outRef)
      const parsed = bridgeTurn.safeParse(stored)
      if (!parsed.success || contentAddress(stored) !== event.outRef) return undefined
      turns.push(parsed.data)
    }
    return turns
  }
  return async (node: Pick<NodeSnapshot, 'id' | 'status'>): Promise<WorkerContinuity> => {
    const current = await round(node.id)
    const waiting: WorkerContinuity = isTerminalNodeStatus(node.status)
      ? unavailable
      : { status: 'pending' }
    if (current === null) return unavailable
    if (!current) return waiting
    const { spawn, provider, bridge } = current
    const first = provider[0]
    const turn = bridge[0]
    if (!first && !turn) return waiting
    // successorOf also describes a fresh replacement. It corroborates native return evidence
    // but never proves a continued environment by itself.
    const held = spawn.continues
    if (held && spawn.successorOf && held.ofWorker !== spawn.successorOf) return unavailable
    const previousWorkerId =
      held?.ofWorker ??
      (first?.previousRun || turn?.previousWorkerId ? spawn.successorOf : undefined)
    if (first) {
      const { provider: name, environmentId, sessionId } = first.controlRef
      const machine = { backend: 'provider' as const, provider: name, environmentId, sessionId }
      if (
        (held && held.environmentId !== environmentId) ||
        !provider.every(
          ({ controlRef: ref }) =>
            ref.provider === name &&
            ref.environmentId === environmentId &&
            ref.sessionId === sessionId,
        )
      )
        return unavailable
      if (!previousWorkerId && !first.previousRun) return { status: 'fresh', ...machine }
      if (!previousWorkerId || previousWorkerId === node.id || !first.previousRun)
        return unavailable
      const prior = await round(previousWorkerId)
      const previous = first.previousRun
      const handIn = prior?.provider.at(-1)?.controlRef
      if (
        previous.provider !== name ||
        previous.environmentId !== environmentId ||
        previous.sessionId !== sessionId ||
        previous.executionId === first.controlRef.executionId ||
        !handIn ||
        !sameAgentRunControlRef(handIn, previous)
      )
        return unavailable
      return { status: 'same', previousWorkerId, ...machine }
    }
    if (!turn) return unavailable
    const { workspaceId, sessionId } = turn
    const machine = { backend: 'bridge' as const, workspaceId, sessionId }
    if (
      !bridge.every((entry) => entry.workspaceId === workspaceId && entry.sessionId === sessionId)
    )
      return unavailable
    if (!previousWorkerId && !turn.previousWorkerId) return { status: 'fresh', ...machine }
    if (
      !previousWorkerId ||
      previousWorkerId === node.id ||
      turn.previousWorkerId !== previousWorkerId
    )
      return unavailable
    const prior = await round(previousWorkerId)
    const handIn = prior?.bridge.at(-1)
    if (handIn?.workspaceId !== workspaceId || handIn.sessionId !== sessionId) return unavailable
    return { status: 'same', previousWorkerId, ...machine }
  }
}
