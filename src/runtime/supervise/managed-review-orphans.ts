import { AgentExactRunControlRefSchema, sameAgentRunControlRef } from '@tangle-network/agent-interface'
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

const receipt = z.object({
  kind: z.literal('managed-worker-custody'),
  version: z.literal(1),
  previousRun: AgentExactRunControlRefSchema,
  sourceCreatedAt: z.string(),
  filesystemIncarnationId: z.string().min(1),
  grant: z.object({ name: z.string(), updatedAt: z.string() }).optional(),
})

/** Cold destructive settlement, under the run's coordinator lease. Only a trusted managed
 * owner's own exact terminal dispatch can establish a whole-logical-sandbox delete obligation. */
export async function releaseColdManagedReviews(opts: SupervisorOpts): Promise<UnconfirmedTeardown[]> {
  const backend = (opts as SupervisorOpts & { [managedReviewBackend]?: ProviderSeam })[managedReviewBackend]
  const forest = await loadSpawnForest(opts.journal, opts.runId)
  const transferred = new Set(forest.events.flatMap(({event}) =>
    event.kind === 'spawned' && event.continues?.handIn ? [event.continues.ofWorker] : [],
  ))
  const unconfirmed: UnconfirmedTeardown[] = []
  for (const tree of forest.trees) {
    const id = tree.ownerNodeId
    if (!id || !tree.parentTreeRoot || transferred.has(id)) continue
    const parent = forest.trees.find((t) => t.root === tree.parentTreeRoot)
    const node = parent?.view.nodes.find((n) => n.id === id && n.ownedTreeRoot === tree.root)
    if (!parent || !node || node.status !== 'done') continue
    const own = tree.events.filter((e) => e.id === id)
    const envelope = [...own].reverse().find((e) => e.kind === 'execution-evidence' && e.purpose === 'managed-worker-custody')
    if (envelope?.kind !== 'execution-evidence') continue
    const dispatched = [...own].reverse().find((e) => e.kind === 'execution-admitted' && e.admission.phase === 'dispatched')
    if (dispatched?.kind !== 'execution-admitted' || dispatched.admission.phase !== 'dispatched') continue
    const ref = dispatched.admission.controlRef
    const released = parent.events.some((e) => e.id === id && e.kind === 'environment-teardown' &&
      e.heldRelease !== undefined && e.destroyed && e.provider === ref.provider && e.environmentId === ref.environmentId)
    if (released) continue
    const signal = AbortSignal.timeout(RETAINED_RELEASE_TIMEOUT_MS)
    try {
      const stored = await opts.blobs.get(envelope.outRef)
      const data = receipt.parse(stored)
      if (contentAddress(stored) !== envelope.outRef || !sameAgentRunControlRef(ref, data.previousRun))
        throw new Error('the archived custody receipt does not match the admitted native run')
      if (!backend?.reviewSandbox) throw new Error('no dedicated sandbox client is bound to this run')
      const provider = resolveAgentEnvironmentProvider(backend.provider, backend.registry)
      if (provider.name !== ref.provider) throw new Error('the configured provider differs from the owner of this hand-in')
      const sdk = backend.reviewSandbox
      const get = () => runAbortable(() => sdk.get(ref.environmentId, {signal}), signal, 'managed hand-in lookup timed out')
      const found = await get()
      if (found) {
        if (found.id !== ref.environmentId || found.createdAt.toISOString() !== data.sourceCreatedAt ||
          found.filesystemIncarnationId !== data.filesystemIncarnationId)
          throw new Error('the original managed sandbox incarnation could not be confirmed')
        // The durable creation belongs to this run. SDK delete addresses the permanent logical
        // resource id, never a name. It does not expose an incarnation-conditioned HTTP delete.
        try {
          const ack = await runAbortable(() => found.delete({signal}), signal, 'managed hand-in deletion timed out')
          if (ack.sandboxId !== ref.environmentId || ack.outcome === 'unknown')
            throw new Error('managed hand-in deletion was not confirmed')
        } catch (error) {
          if (await get()) throw error
        }
      }
      if (data.grant)
        await runAbortable(() => releaseManagedWorkerGrant(provider, data.grant!), signal, 'managed grant release timed out')
      await appendEnvironmentTeardown(opts.journal, parent.root, id, {provider: ref.provider, environmentId: ref.environmentId, destroyed: true}, new Date().toISOString(), 'scope-join')
    } catch (error) {
      unconfirmed.push({id, label: node.label, runtime: node.runtime, status: node.status, attempts: 1,
        kept: [{provider: ref.provider, environmentId: ref.environmentId, keptFor: 'evidence'}], detail: errMessage(error)})
    }
  }
  return unconfirmed
}
