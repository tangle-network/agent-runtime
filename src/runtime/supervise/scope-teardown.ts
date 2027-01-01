import { closesCursorSlot } from '../../durable/spawn-journal/event-index'
import { loadSpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { ValidationError } from '../../errors'
import { notifyRuntimeHookEvent } from '../../runtime-hooks'
import { NATIVE_STOP_UNCONFIRMED } from '../environment-close-answer'
import { awaitAbortable } from '../retained-run-binding'
import { limitTimeoutSignal } from '../runtime-limits'
import { errMessage } from './error-message'
import { journaledCustody } from './journaled-custody'
import { isTerminalNodeStatus } from './node-status'
import { releaseDestroyMs } from './retained-owner-release'
import { owners, releaseTimeLeft } from './retained-owner-state'
import {
  closeRetainedSlots,
  hasRetriableTeardowns,
  NestedScopeNeverMountedError,
  nestedManagerScopeReaders,
  RETAINED_RELEASE_TIMEOUT_MS,
  releasingScopes,
  retainedReleasers,
  retainedSlotClosers,
  retryUnconfirmedTeardowns,
  teardownRetriable,
  teardownRetriers,
  unconfirmedTeardowns,
} from './scope-capabilities'
import type { LiveChild, ScopeArgs } from './scope-contract'
import { appendEnvironmentTeardown, recordUnprovenCloses } from './scope-settlement'
import { releasedChildPayload, terminalDownEvent } from './terminal-record'
import type {
  EnvironmentTeardownReceipt,
  HeldRelease,
  NodeId,
  RetainedExecutionState,
  Scope,
  SpawnEvent,
  SpawnJournal,
} from './types'

/** Close a manager that never mounted its scope as unconfirmed, and name what its journal knows. */
async function nameUnreachedMachines(
  child: LiveChild,
  journal: SpawnJournal,
  cause: NestedScopeNeverMountedError,
): Promise<void> {
  // Nothing in this process can reach those machines, now or on another sweep.
  child.teardownPermanent = true
  let gap = ''
  try {
    const custody = journaledCustody(await loadSpawnForest(journal, child.ownedTreeRoot!))
    child.unaskedEnvironments = [...custody.held.values()].flat()
    if (custody.unknown.size > 0)
      gap = `; the journal cannot name the machine of ${[...custody.unknown].join(', ')}`
  } catch (error) {
    gap = `; its machines cannot be named, because its journal could not be read: ${errMessage(error)}`
  }
  child.teardownDetail = `${cause.message}; ${NATIVE_STOP_UNCONFIRMED}${gap}`
}

/** Release settled child environments and close their retained journal slots. */
export function createHeldChildRelease(args: ScopeArgs, now: () => number) {
  // In flight, so the join barrier waits for a ceiling or cancel release that already started.
  const heldReleases = new Set<Promise<boolean>>()
  /** The finished children whose environment the provider did not delete. */
  const unreleased = new Map<LiveChild, { provider: string; environmentId: string }>()
  /** Release the environment a settled child holds, once, and journal why. */
  function releaseHeld(child: LiveChild, reason: HeldRelease): Promise<boolean> {
    const held = child.held
    if (held === undefined) return Promise.resolve(false)
    child.held = undefined
    held.clearCeiling?.()
    const release = (async () => {
      const answer = await held.continuation
        .release(limitTimeoutSignal(releaseDestroyMs()))
        .catch((error: unknown) => ({ destroyed: false, detail: errMessage(error) }))
      if (answer.destroyed) child.cleanupConfirmed = true
      else {
        const { provider, environmentId } = held.continuation
        unreleased.set(child, { provider, environmentId })
        if (answer.detail !== undefined) child.teardownDetail = answer.detail
      }
      await appendEnvironmentTeardown(
        args.journal,
        args.root,
        child.id,
        {
          provider: held.continuation.provider,
          environmentId: held.continuation.environmentId,
          destroyed: answer.destroyed,
          ...(answer.detail === undefined ? {} : { detail: answer.detail }),
        },
        new Date(now()).toISOString(),
        reason,
      ).catch(() => undefined)
      return true
    })()
    heldReleases.add(release)
    void release.finally(() => heldReleases.delete(release))
    return release
  }

  /** Ask once more for what the provider did not delete before, and journal what is gone now. */
  async function releaseAgain(scope: object): Promise<void> {
    const left = new Set(unreleased.keys())
    if (left.size === 0) return
    const asked = Promise.resolve(teardownRetriers.get(scope)?.(left))
    const bound = Math.min(releaseDestroyMs(), RETAINED_RELEASE_TIMEOUT_MS)
    await awaitAbortable(asked, limitTimeoutSignal(bound)).catch(() => undefined)
    for (const child of left) {
      const at = unreleased.get(child)
      if (at === undefined || !child.cleanupConfirmed) continue
      unreleased.delete(child)
      await appendEnvironmentTeardown(
        args.journal,
        args.root,
        child.id,
        { ...at, destroyed: true },
        new Date(now()).toISOString(),
        'scope-join',
      ).catch(() => undefined)
    }
  }

  return { releaseHeld, heldReleases, unreleased, releaseAgain }
}

export function bindChildTeardown<Out>(
  scope: Scope<Out>,
  args: ScopeArgs,
  children: Map<NodeId, LiveChild>,
  now: () => number,
  /** Runs once this sweep closed its workers' slots. */
  closed: () => Promise<void>,
): void {
  // A pending child still needs its release once its teardown confirmed: a manager after its
  // descendants, and a worker that held nothing, whose slot only the release closes.
  const retainedHeld = (): LiveChild[] =>
    [...children.values()].filter(
      (child) =>
        isTerminalNodeStatus(child.status) &&
        (!child.cleanupConfirmed || child.recoveryPending === true) &&
        child.retainedExecution !== 'released' &&
        (child.recoveryPending === true || child.ownedTreeRoot !== undefined) &&
        child.teardownPermanent !== true &&
        child.releaseRetained !== undefined &&
        child.confirmTeardown !== undefined,
    )
  // Ordinary cleanup retries skip retained executions; their continuation owns release.
  const retriableTeardowns = (): LiveChild[] =>
    [...children.values()].filter((child) => {
      if (
        !isTerminalNodeStatus(child.status) ||
        child.cleanupConfirmed ||
        child.held?.returnable ||
        child.teardownPermanent === true ||
        child.askTeardown === undefined
      ) {
        return false
      }
      const nested = child.readNestedScope?.()
      // A resume goes back into a manager that broke off, but not into the finished ones below it.
      if (child.recoveryPending === true)
        return (
          nested !== undefined &&
          !releasingScopes.has(nested) &&
          hasRetriableTeardowns(nested, false)
        )
      return (
        nested === undefined ||
        unconfirmedTeardowns(nested).length === 0 ||
        hasRetriableTeardowns(nested, false)
      )
    })
  // Permanent refusals cannot change on another sweep.
  const releasable = (): LiveChild[] =>
    retainedHeld().filter((child) => {
      const nested = child.readNestedScope?.()
      return (
        child.ownedTreeRoot === undefined ||
        nested === undefined ||
        hasRetriableTeardowns(nested, true)
      )
    })
  teardownRetriable.set(
    scope,
    (release) => retriableTeardowns().length > 0 || (release && releasable().length > 0),
  )
  nestedManagerScopeReaders.set(scope, () =>
    [...children.values()].flatMap((child) => {
      const nested = child.readNestedScope?.()
      return nested === undefined ? [] : [nested]
    }),
  )
  teardownRetriers.set(scope, async (only) => {
    const asked = retriableTeardowns().filter((child) => only?.has(child) ?? true)
    await Promise.all(
      asked.map((child) => {
        child.teardownRetry ??= (async () => {
          try {
            // Descendants first: a manager's teardown confirms only once its own tree has.
            const nested = child.readNestedScope?.()
            if (nested !== undefined) await retryUnconfirmedTeardowns(nested)
            // A settlement request that missed its acknowledgement window is still this child's
            // request in flight; the asker hands it back rather than sending another beside it.
            const receipt = await child.askTeardown!('brutalKill')
            if (receipt.destroyed) {
              child.cleanupConfirmed = true
              child.teardownDetail = undefined
            } else {
              child.teardownDetail = `executor teardown reported destroyed=false${
                receipt.detail ? `: ${receipt.detail}` : ''
              }`
              if (receipt.permanent === true) child.teardownPermanent = true
              child.stopUnproven = receipt.stopUnproven === true
            }
            if (nested === undefined)
              await recordUnprovenCloses(args, child, new Date(now()).toISOString())
          } catch (error) {
            child.teardownDetail = errMessage(error)
          } finally {
            child.teardownRetry = undefined
          }
        })()
        return child.teardownRetry
      }),
    )
  })
  // One sweep at a time: the run's release and a nested manager's own release reach the same
  // children, and a second sweep beside the first would close their slots twice. A sweep of `only`
  // one child covers no other.
  let sweeping: { readonly only: LiveChild | undefined; readonly done: Promise<void> } | undefined
  retainedReleasers.set(scope, async (only) => {
    while (sweeping !== undefined) {
      const { only: swept, done } = sweeping
      await done
      if (swept === undefined || swept === only) return
    }
    const done = sweepRetained(only).finally(() => {
      sweeping = undefined
    })
    sweeping = { only, done }
    await done
  })
  async function sweepRetained(only: LiveChild | undefined): Promise<void> {
    // Any other unconfirmed child (a destroy that failed on the ordinary path) is retried by
    // `teardownRetriers`, not here.
    const held = retainedHeld().filter((child) => only === undefined || child === only)
    const released = await Promise.all(
      held.map(
        async (
          child,
        ): Promise<{ child: LiveChild; receipts: ReadonlyArray<EnvironmentTeardownReceipt> }> => {
          child.cleanupConfirmed = false
          const bound = new AbortController()
          const waitMs = Math.min(RETAINED_RELEASE_TIMEOUT_MS, releaseTimeLeft(owners.get(scope)))
          const timer = setTimeout(
            () =>
              bound.abort(
                new ValidationError(`retained release did not acknowledge within ${waitMs}ms`),
              ),
            waitMs,
          )
          timer.unref?.()
          try {
            const receipts = await child.releaseRetained!(bound.signal)
            // An environment the executor keeps on purpose, or cannot destroy, is not released by
            // asking again.
            if (receipts.some((receipt) => !receipt.destroyed && receipt.permanent === true)) {
              child.teardownPermanent = true
            }
            if (receipts.every((receipt) => receipt.destroyed)) {
              try {
                await child.confirmTeardown!()
                child.cleanupConfirmed = true
              } catch {
                // Still unconfirmed; the barrier names the node as it did before. A leaf that
                // named no environment to release has nothing a later release could destroy.
                if (receipts.length === 0 && child.ownedTreeRoot === undefined) {
                  child.teardownPermanent = true
                }
              }
            }
            return { child, receipts }
          } catch (error) {
            if (error instanceof NestedScopeNeverMountedError)
              await nameUnreachedMachines(child, args.journal, error)
            // The executor answered with no receipt at all. Nothing can be named, so the node
            // stays unconfirmed rather than being receipted as released.
            return { child, receipts: [] }
          } finally {
            clearTimeout(timer)
          }
        },
      ),
    )
    // Snapshot duplicate guards once for the whole sweep.
    const prior = released.length > 0 ? ((await args.journal.loadTree(args.root)) ?? []) : []
    for (const { child, receipts } of released) {
      for (const receipt of receipts) {
        await appendEnvironmentTeardown(
          args.journal,
          args.root,
          child.id,
          receipt,
          new Date(now()).toISOString(),
        )
      }
      // Only acknowledged native receipts may reduce a paused child's remaining backing.
      await child.admission.prepareAccounting?.()
      // Close only after this pass's release and confirmation acknowledgements. A manager
      // journals its native receipts inside its own tree and may return []; confirmation
      // must still find no owner or descendant debt. Refusals remain unconfirmed.
      // The durable floor retains the original settlement and cursor seq for crash healing.
      if (child.cleanupConfirmed) await closeRetainedSlot(child, 'released', prior)
    }
    await closed()
  }
  // One writer for the record that closes a retained child's slot, in either state, so the
  // released record and the unconfirmed one can never disagree on a field.
  const closeRetainedSlot = async (
    child: LiveChild,
    state: Exclude<RetainedExecutionState, 'pending'>,
    prior: ReadonlyArray<SpawnEvent>,
  ): Promise<void> => {
    if (
      child.recoveryPending !== true ||
      child.resolved?.kind !== 'down' ||
      child.settledSeq === undefined ||
      child.settledAt === undefined ||
      child.retainedExecution === 'released' ||
      child.retainedExecution === 'release-unconfirmed' ||
      prior.some((event) => event.id === child.id && closesCursorSlot(event))
    ) {
      return
    }
    child.budgetViolation = child.retainedViolation
    const settledAt = child.settledAt
    // The record restates the driver's settlement, with one exception: a session the release read
    // after the failure path could not, or could not read whole. Only an available receipt replaces
    // a missing one, and only a whole one replaces an incomplete one.
    let settlement = child.resolved
    const earlier = settlement.harnessTranscript
    const missing = earlier?.status !== 'available'
    if ((missing || earlier.coverageComplete === false) && child.readTranscriptAtRelease) {
      const atRelease = await child.readTranscriptAtRelease()
      if (atRelease.status === 'available' && (missing || atRelease.coverageComplete === true))
        settlement = { ...settlement, harnessTranscript: atRelease }
    }
    await args.journal.appendEvent(
      args.root,
      terminalDownEvent(
        child,
        settlement,
        child.settledSeq,
        new Date(settledAt).toISOString(),
        state,
      ),
    )
    child.retainedExecution = state
    const closedAt = now()
    // Restate the settlement in hook order without metering inference twice.
    notifyRuntimeHookEvent(
      args.hooks,
      {
        id: `${child.id}:${state}`,
        runId: args.root,
        target: 'agent.child',
        phase: 'after',
        timestamp: closedAt,
        stepIndex: child.settledSeq,
        parentId: args.parentId,
        payload: releasedChildPayload(child, settlement, settledAt, closedAt, state),
      },
      { signal: args.signal },
    )
  }
  retainedSlotClosers.set(scope, async () => {
    // Descendants first, in their own trees: a nested manager's retained children close where its
    // scope journals them, whether the manager itself settled or is retained too.
    for (const child of children.values()) {
      const nested = child.readNestedScope?.()
      if (nested !== undefined) await closeRetainedSlots(nested)
    }
    // The sweep (or crash healing) owns confirmed release. Close remaining cursor slots
    // as unconfirmed, independently of a stale descendant-only cleanup flag.
    const open = [...children.values()].filter(
      (child) =>
        child.recoveryPending === true &&
        isTerminalNodeStatus(child.status) &&
        child.retainedExecution !== 'released' &&
        child.retainedExecution !== 'release-unconfirmed',
    )
    if (open.length === 0) return
    const prior = (await args.journal.loadTree(args.root)) ?? []
    for (const child of open) await closeRetainedSlot(child, 'release-unconfirmed', prior)
  })
}
