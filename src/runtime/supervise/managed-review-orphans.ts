import {
  AgentExactRunControlRefSchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import { z } from 'zod'
import { contentAddress } from '../../durable/content-address'
import { loadSpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { resolveAgentEnvironmentProvider } from '../environment-provider/provider-registry'
import { runAbortable } from './abortable'
import { errMessage } from './error-message'
import type { ExecutorConfig } from './runtime'
import { dedicatedReviewSandbox, type ProviderSeam } from './runtime-seams'
import { RETAINED_RELEASE_TIMEOUT_MS } from './scope-capabilities'
import type { SupervisorOpts, UnconfirmedTeardown } from './types'

const managedReviewBackend = Symbol('managed worker cleanup backend')

/** Only a dedicated automatic backend may stop computers from its own prior managed rounds. */
export function managedReviewCleanupBinding(backend: ExecutorConfig | undefined) {
  return backend?.backend === 'provider' && dedicatedReviewSandbox(backend)
    ? { [managedReviewBackend]: backend }
    : {}
}

const custody = z.object({
  version: z.literal(1),
  rootCleanup: z.boolean(),
  previousRun: AgentExactRunControlRefSchema,
  grant: z.object({ name: z.string(), updatedAt: z.string() }).optional(),
})
const receipt = z.discriminatedUnion('kind', [
  custody.extend({ kind: z.literal('managed-worker-custody-intent') }),
  custody.extend({
    kind: z.literal('managed-worker-custody'),
    sourceCreatedAt: z.string(),
    filesystemIncarnationId: z.string().min(1),
  }),
])

/** Under the coordinator lease, stop the exact logical sandbox of a settled managed worker.
 * Only its original dedicated backend and durably admitted execution authorize this operation. */
export async function stopColdManagedReviews(opts: SupervisorOpts): Promise<UnconfirmedTeardown[]> {
  const backend = (opts as SupervisorOpts & { [managedReviewBackend]?: ProviderSeam })[
    managedReviewBackend
  ]
  const forest = await loadSpawnForest(opts.journal, opts.runId)
  const byRoot = new Map(forest.trees.map((tree) => [tree.root, tree]))
  const settled = await Promise.all(
    forest.trees.map(async (tree): Promise<UnconfirmedTeardown | undefined> => {
      const id = tree.ownerNodeId
      if (!id || !tree.parentTreeRoot) return
      const parent = byRoot.get(tree.parentTreeRoot)
      const node = parent?.view.nodes.find((n) => n.id === id && n.ownedTreeRoot === tree.root)
      if (!parent || !node) return
      const own = tree.events.filter((e) => e.id === id)
      const envelope = [...own]
        .reverse()
        .find((e) => e.kind === 'execution-evidence' && e.purpose === 'managed-worker-custody')
      if (envelope?.kind !== 'execution-evidence') return
      const dispatched = [...own]
        .reverse()
        .find((e) => e.kind === 'execution-admitted' && e.admission.phase === 'dispatched')
      if (
        dispatched?.kind !== 'execution-admitted' ||
        dispatched.admission.phase !== 'dispatched'
      ) {
        const admitted = [...own]
          .reverse()
          .find((e) => e.kind === 'execution-admitted' && e.admission.phase === 'environment')
        let known =
          admitted?.kind === 'execution-admitted' && admitted.admission.phase === 'environment'
            ? {
                provider: admitted.admission.provider,
                environmentId: admitted.admission.environmentId,
              }
            : undefined
        if (!known) {
          const stored = await opts.blobs.get(envelope.outRef).catch(() => undefined)
          const parsed = receipt.safeParse(stored)
          if (parsed.success && contentAddress(stored) === envelope.outRef) {
            const { provider, environmentId } = parsed.data.previousRun
            known = { provider, environmentId }
          }
        }
        return {
          id,
          label: node.label,
          runtime: node.runtime,
          status: node.status,
          attempts: 0,
          ...(known && { kept: [{ ...known, keptFor: 'evidence' }] }),
          detail: 'managed hand-in intent has no matching committed native dispatch',
        }
      }
      const ref = dispatched.admission.controlRef
      const released = parent.events.some(
        (e) =>
          e.id === id &&
          ((e.kind === 'environment-teardown' && e.heldRelease !== undefined && e.destroyed) ||
            (e.kind === 'managed-worker-stop' && e.custodyRef === envelope.outRef)) &&
          e.provider === ref.provider &&
          e.environmentId === ref.environmentId,
      )
      if (released) return
      const successor = parent.events.find(
        (e) => e.kind === 'spawned' && e.continues?.handIn && e.continues.ofWorker === id,
      )
      if (
        successor?.kind === 'spawned' &&
        successor.ownedTreeRoot &&
        successor.continues?.environmentId === ref.environmentId
      ) {
        const nextTree = byRoot.get(successor.ownedTreeRoot)
        // A later trusted custody receipt supersedes this one. If the transfer stopped
        // before that receipt, the original remains a liability until absence is confirmed.
        const nextAdmission =
          nextTree &&
          [...nextTree.events]
            .reverse()
            .find(
              (e) =>
                e.id === successor.id &&
                e.kind === 'execution-admitted' &&
                e.admission.phase === 'dispatched',
            )
        if (
          nextAdmission?.kind === 'execution-admitted' &&
          nextAdmission.admission.phase === 'dispatched' &&
          nextAdmission.admission.controlRef.provider === ref.provider &&
          nextAdmission.admission.controlRef.environmentId === ref.environmentId &&
          nextTree?.events.some(
            (e) =>
              e.id === successor.id &&
              e.kind === 'execution-evidence' &&
              e.purpose === 'managed-worker-custody',
          )
        )
          return
      }
      const signal = AbortSignal.timeout(RETAINED_RELEASE_TIMEOUT_MS)
      try {
        const stored = await opts.blobs.get(envelope.outRef)
        const data = receipt.parse(stored)
        if (
          contentAddress(stored) !== envelope.outRef ||
          !sameAgentRunControlRef(ref, data.previousRun)
        )
          throw new Error('the archived custody receipt does not match the admitted native run')
        if (!data.rootCleanup)
          throw new Error('the managed hand-in belongs to a different selected backend')
        if (!backend?.reviewSandbox)
          throw new Error('no dedicated sandbox client is bound to this run')
        const provider = resolveAgentEnvironmentProvider(backend.provider, backend.registry)
        if (provider.name !== ref.provider)
          throw new Error('the configured provider differs from the owner of this hand-in')
        if (successor || node.status !== 'done')
          throw new Error(
            'managed hand-in ownership is unconfirmed after an interrupted settlement or transfer',
          )
        const sdk = backend.reviewSandbox
        const lookup = async () => {
          const box = await runAbortable(
            () => sdk.get(ref.environmentId, { signal }),
            signal,
            'managed hand-in lookup timed out',
          )
          if (
            box &&
            (box.id !== ref.environmentId ||
              (data.kind === 'managed-worker-custody' &&
                (box.createdAt.toISOString() !== data.sourceCreatedAt ||
                  box.filesystemIncarnationId !== data.filesystemIncarnationId)))
          )
            throw new Error('the original managed sandbox identity could not be confirmed')
          return box
        }
        let found = await lookup()
        if (found && found.status !== 'stopped') {
          if (found.status !== 'running')
            throw new Error(`managed hand-in stop is unconfirmed in provider state ${found.status}`)
          // SDK stop addresses the permanent logical ID. Re-read state even on a lost reply.
          const box = found
          let stopFailure: unknown
          try {
            await runAbortable(
              () => box.stop({ wait: true, signal }),
              signal,
              'managed hand-in stop timed out',
            )
          } catch (error) {
            if (signal.aborted)
              throw new Error('managed hand-in stop was not confirmed before the deadline', {
                cause: error,
              })
            stopFailure = error
          }
          found = await lookup()
          if (found && found.status !== 'stopped')
            throw new Error('the original managed sandbox did not reach stopped state', {
              cause: stopFailure,
            })
        }
        await opts.journal.appendEvent(parent.root, {
          kind: 'managed-worker-stop',
          id,
          provider: ref.provider,
          environmentId: ref.environmentId,
          custodyRef: envelope.outRef,
          status: found ? 'stopped' : 'absent',
          seq: envelope.seq,
          at: new Date().toISOString(),
        })
      } catch (error) {
        return {
          id,
          label: node.label,
          runtime: node.runtime,
          status: node.status,
          attempts: 1,
          kept: [{ provider: ref.provider, environmentId: ref.environmentId, keptFor: 'evidence' }],
          detail: errMessage(error),
        }
      }
    }),
  )
  return settled.filter((item) => item !== undefined)
}
