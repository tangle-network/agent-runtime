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
import { releaseManagedWorkerGrant } from './managed-worker-grant'
import type { ExecutorConfig } from './runtime'
import { dedicatedReviewSandbox, type ProviderSeam } from './runtime-seams'
import { RETAINED_RELEASE_TIMEOUT_MS } from './scope-capabilities'
import { appendEnvironmentTeardown } from './scope-settlement'
import type { SupervisorOpts, UnconfirmedTeardown } from './types'

const managedReviewBackend = Symbol('managed worker cleanup backend')

/** Only a dedicated automatic backend may release computers from its own prior managed rounds. */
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

/** Cold destructive settlement, under the run's coordinator lease. Only a trusted managed
 * owner's own exact terminal dispatch can establish a whole-logical-sandbox delete obligation. */
export async function releaseColdManagedReviews(
  opts: SupervisorOpts,
): Promise<UnconfirmedTeardown[]> {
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
      if (dispatched?.kind !== 'execution-admitted' || dispatched.admission.phase !== 'dispatched')
        return
      const ref = dispatched.admission.controlRef
      const released = parent.events.some(
        (e) =>
          e.id === id &&
          e.kind === 'environment-teardown' &&
          e.heldRelease !== undefined &&
          e.destroyed &&
          e.provider === ref.provider &&
          e.environmentId === ref.environmentId,
      )
      if (released) return
      const successor = parent.events.find(
        (e) =>
          e.kind === 'spawned' &&
          e.continues?.handIn &&
          e.continues.ofWorker === id &&
          e.continues.environmentId === ref.environmentId,
      )
      if (successor?.kind === 'spawned' && successor.ownedTreeRoot) {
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
        const sdk = backend.reviewSandbox
        const get = () =>
          runAbortable(
            () => sdk.get(ref.environmentId, { signal }),
            signal,
            'managed hand-in lookup timed out',
          )
        const found = await get()
        if (found) {
          if (data.kind === 'managed-worker-custody-intent')
            throw new Error(
              'managed workspace is still present, but its filesystem incarnation was never recorded',
            )
          if (successor || node.status !== 'done')
            throw new Error(
              'managed hand-in cleanup is unconfirmed after an interrupted settlement or transfer',
            )
          if (
            found.id !== ref.environmentId ||
            found.createdAt.toISOString() !== data.sourceCreatedAt ||
            found.filesystemIncarnationId !== data.filesystemIncarnationId
          )
            throw new Error('the original managed sandbox incarnation could not be confirmed')
          // The durable creation belongs to this run. SDK delete addresses the permanent logical
          // resource id, never a name. It does not expose an incarnation-conditioned HTTP delete.
          try {
            const ack = await runAbortable(
              () => found.delete({ signal }),
              signal,
              'managed hand-in deletion timed out',
            )
            if (ack.sandboxId !== ref.environmentId || ack.outcome === 'unknown')
              throw new Error('managed hand-in deletion was not confirmed')
          } catch (error) {
            if (await get()) throw error
          }
        }
        if (data.grant)
          await runAbortable(
            () => releaseManagedWorkerGrant(provider, data.grant!),
            signal,
            'managed grant release timed out',
          )
        await appendEnvironmentTeardown(
          opts.journal,
          parent.root,
          id,
          { provider: ref.provider, environmentId: ref.environmentId, destroyed: true },
          new Date().toISOString(),
          'scope-join',
        )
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
