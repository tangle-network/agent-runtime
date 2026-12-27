import { handInFilePaths, parkReviewSandbox } from '../environment-provider/review-sandbox'
import { runAbortable } from './abortable'
import { errMessage } from './error-message'
import type { ManagedWorkerReview } from './managed-worker-review'
import { type RetainedExecutorContext, WorkerHandInUnavailableError } from './retained-executor'
import { releaseScopeRetainedOwnerEnvironment } from './retained-owner-release'
import { owners } from './retained-owner-state'
import { settleManagerWork, unconfirmedTeardowns } from './scope-capabilities'
import type { HeldForContinuation, Scope } from './types'

/** The parent owns a settled manager's physical hand-in. Its nested owner keeps the journal,
 * checkpoint and native-stop obligations of the round that created them. */
export class ManagedReviewCustody {
  private scope?: Scope<unknown>
  private held?: HeldForContinuation
  private transferred = false
  private cleanupUnconfirmed = false
  private releaseInFlight?: ReturnType<HeldForContinuation['release']>

  constructor(
    private readonly review: ManagedWorkerReview,
    private readonly retention: RetainedExecutorContext | undefined,
    private readonly workerId: string,
  ) {
    review.bridgeTurnEvidence = retention?.onEvidence
    if (review.previousWorkerId && review.reviewSandbox && !retention?.handIn?.priorSession)
      throw new WorkerHandInUnavailableError(
        'the original managed workspace has no retained admission',
      )
  }

  mount(scope: Scope<unknown>): void {
    this.scope = scope
    const state = owners.get(scope)
    if (!state || !this.review.reviewSandbox) return
    state.reviewSandbox = this.review.reviewSandbox
    const prior = this.retention?.handIn
    if (prior) {
      state.priorSession = prior.priorSession
      state.workerReturn = prior
      state.reviewSource = prior.source
    }
  }

  async offer(): Promise<void> {
    const { scope, review, retention } = this
    if (!scope || scope.signal.aborted) return
    if (review.verifyBridge) {
      await settleManagerWork(scope)
      if (!unconfirmedTeardowns(scope).length) review.register(this.workerId, review.verifyBridge)
      return
    }
    const state = owners.get(scope)
    const sdk = review.reviewSandbox
    const park = retention?.onHandInReady
    const source = state?.reviewSource
    const previous = state?.admissions.find((a) => a.phase === 'dispatched')?.controlRef
    const priorSession = state?.admissions.find((a) => a.phase === 'environment')
    if (
      !review.coordinationReturnable ||
      !park ||
      !state?.acceptedRef ||
      state.acceptedRef.outcome?.success === false ||
      !sdk ||
      !previous ||
      !source ||
      !priorSession ||
      source.capabilities?.retainedControl?.previousRun !== true ||
      !source.destroy ||
      previous.environmentId !== source.id ||
      previous.provider !== source.provider ||
      priorSession.environmentId !== source.id ||
      priorSession.provider !== source.provider ||
      previous.executionId !== priorSession.executionId ||
      previous.sessionId !== priorSession.sessionId
    )
      return
    // Finalization may ask the nested owner to release as soon as the judged result is public.
    // Reserve the exact current environment before returning. Every other liability is still its own.
    const cleanupBackend = review.rootCleanupBackend
    const rootCleanup =
      cleanupBackend?.sandbox === sdk && cleanupBackend.provider === state.provider
    const record = state.context.onEvidence
    if (!record) throw new Error('managed custody has no durable evidence writer')
    const grant = review.coordinationGrant?.()
    const custody = { version: 1, previousRun: previous, rootCleanup, ...(grant ? { grant } : {}) }
    // The parent can read the result before the first SDK lookup. Cold join must already
    // know who owns the live box, even if this process never learns its incarnation.
    state.reviewEnvironment = { id: source.id }
    state.reviewSandbox = sdk
    try {
      await record({ kind: 'managed-worker-custody-intent', ...custody }, 'managed-worker-custody')
    } catch (error) {
      delete state.reviewEnvironment
      throw error
    }
    const check = park(async (signal) => {
      try {
        await settleManagerWork(scope)
        if (unconfirmedTeardowns(scope).length)
          throw new Error('a managed descendant still has unconfirmed cleanup')
        const remaining = await releaseScopeRetainedOwnerEnvironment(scope)
        if (remaining.length)
          throw new Error('the managed workspace has unresolved native or checkpoint custody')
        const stopped = await parkReviewSandbox(
          sdk,
          source,
          previous,
          signal,
          handInFilePaths(review.paths),
          async (publication) => {
            await retention?.onEvidence?.(
              { kind: 'worker-hand-in-files', version: 1, controlRef: previous, publication },
              'hand-in-files',
            )
          },
          (identity) =>
            record(
              { kind: 'managed-worker-custody', ...custody, ...identity },
              'managed-worker-custody',
            ),
        )
        const handIn = {
          ...stopped,
          priorSession,
          abandon: (signal?: AbortSignal) => this.release(signal),
        }
        this.held = {
          provider: source.provider,
          environmentId: source.id,
          handIn,
          handOver: () => {
            this.transferred = true
            this.held = undefined
          },
          release: (signal) => this.release(signal),
        }
      } catch (error) {
        await retention
          ?.onEvidence?.({ kind: 'hand-in-unavailable', reason: errMessage(error) })
          .catch(() => undefined)
      }
    })
    review.register(this.workerId, check)
  }

  get continuation(): HeldForContinuation | undefined {
    return this.held
  }

  get unconfirmedSource() {
    const source =
      (this.scope && owners.get(this.scope)?.reviewSource) ?? this.retention?.handIn?.source
    return this.cleanupUnconfirmed && source
      ? [{ provider: source.provider, environmentId: source.id }]
      : []
  }

  async teardown(): Promise<{ destroyed: boolean; detail?: string }> {
    if (this.transferred) return { destroyed: true }
    return this.release()
  }

  private release(signal?: AbortSignal): ReturnType<HeldForContinuation['release']> {
    if (this.releaseInFlight) return this.releaseInFlight
    const cleanup = async () => {
      this.held = undefined
      const state = this.scope && owners.get(this.scope)
      if (!state?.provider && this.retention?.handIn?.abandon) {
        const inherited = await this.retention.handIn.abandon(signal)
        if (!inherited.destroyed) return inherited
      } else if (this.scope && state?.reviewSource) {
        // Join an earlier preparation first; its release intentionally skipped the held source.
        await state.releasing
        delete state.reviewEnvironment
        const remaining = await releaseScopeRetainedOwnerEnvironment(this.scope)
        if (remaining.length)
          return {
            destroyed: false,
            detail: remaining.map((item) => item.detail ?? item.id).join('; '),
          }
      }
      await this.review.releaseCredential?.()
      return { destroyed: true }
    }
    const work = cleanup().catch((error: unknown) => ({
      destroyed: false,
      detail: errMessage(error),
    }))
    const answer = work.then((result) => {
      this.cleanupUnconfirmed = !result.destroyed
      if (!result.destroyed) this.releaseInFlight = undefined
      return result
    })
    this.releaseInFlight = answer
    return signal
      ? runAbortable(() => answer, signal, 'managed workspace release timed out')
      : answer
  }
}
