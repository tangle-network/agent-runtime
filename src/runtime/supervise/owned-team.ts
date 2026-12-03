import { once } from 'node:events'
import { contentAddress } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import { RunCancellationReason } from './abortable'
import type { Handle, ResultBlobStore } from './types'

/** One team-private publication. Sequence numbers start at one and span all writers. */
export interface OwnedTeamEntry {
  readonly writer: string
  readonly sequence: number
  readonly text: string
}

export type OwnedTeamEvent =
  | {
      readonly type: 'log_written'
      readonly member: string
      readonly sequence: number
      readonly callId: string
    }
  | { readonly type: 'idle'; readonly member: string }
  | {
      readonly type: 'meter_crossed'
      readonly member: string
      readonly previous: number
      readonly total: number
      readonly threshold: number
    }

export interface OwnedTeamOptions {
  readonly members: readonly string[]
  readonly signal?: AbortSignal
  /** Optional per-member token crossing notification. No budget is imposed. */
  readonly meterThreshold?: number
  /** Synchronous owner hook, invoked during the member operation. */
  readonly onEvent?: (event: OwnedTeamEvent) => void
}

/** Bind this capability to one node's trusted executor. Its operations take no actor argument. */
export interface OwnedTeamMember {
  readonly signal: AbortSignal
  append(callId: string, text: string): OwnedTeamEntry
  read(options?: {
    waitForAllWriters?: boolean
    signal?: AbortSignal
  }): Promise<readonly OwnedTeamEntry[]>
  /** Account the measured token delta once per native response. */
  charge(responseId: string, tokens: number): number
}

export interface OwnedTeam {
  member(id: string): OwnedTeamMember
  /** Bind the actual child admitted by Scope.spawn so acceptance reaches scope settlement. */
  attach(id: string, handle: Handle<unknown>): void
  /** Revoke the member's live operations on settlement. Its publications survive. */
  closeMember(id: string): void
  /** Commit the first verified result and cancel the other members' executor signals. */
  accept(id: string): boolean
  /** Save a point-in-time snapshot to the owner's private result store. Read it with store.get(ref). */
  archive(store: ResultBlobStore): Promise<string>
}

/**
 * Bind team coordination to an existing graph or executor. Keep this owner handle outside
 * model tools; pass a bound member and its signal to each executor. The owner controls
 * acceptance, archive access and the storage namespace.
 * @experimental
 */
export function createOwnedTeam(options: OwnedTeamOptions): OwnedTeam {
  const { members, meterThreshold, onEvent } = options
  if (
    !members.length ||
    new Set(members).size !== members.length ||
    members.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    throw new ValidationError('Owned team needs distinct nonempty member IDs')
  }
  if (
    meterThreshold !== undefined &&
    (!Number.isSafeInteger(meterThreshold) || meterThreshold <= 0)
  ) {
    throw new ValidationError('Owned team meter threshold must be a positive safe integer')
  }

  const entries: OwnedTeamEntry[] = []
  const writers = new Set<string>()
  const barrier = new EventTarget()
  const lifetime = new AbortController()
  const teamSignal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal
  let missingWriter: string | undefined
  let accepted: string | null = null

  function notify(event: OwnedTeamEvent): void {
    try {
      onEvent?.(event)
    } catch (error) {
      lifetime.abort(error)
      throw error
    }
  }

  function bind(id: string) {
    const controller = new AbortController()
    const signal = AbortSignal.any([teamSignal, controller.signal])
    const writes = new Map<string, OwnedTeamEntry>()
    const responses = new Map<string, number>()
    let total = 0
    const member: OwnedTeamMember = {
      signal,
      append(callId, text) {
        signal.throwIfAborted()
        if (typeof callId !== 'string' || !callId || typeof text !== 'string') {
          throw new ValidationError('A team publication needs a call ID and text')
        }
        const prior = writes.get(callId)
        if (prior) {
          if (prior.text !== text)
            throw new ValidationError('Team publication replay changed its text')
          return prior
        }
        const entry = Object.freeze({ writer: id, sequence: entries.length + 1, text })
        entries.push(entry)
        writes.set(callId, entry)
        writers.add(id)
        notify({ type: 'log_written', member: id, sequence: entry.sequence, callId })
        if (writers.size === roster.size) barrier.dispatchEvent(new Event('ready'))
        return entry
      },
      async read({ waitForAllWriters = false, signal: callSignal } = {}) {
        const active = callSignal ? AbortSignal.any([signal, callSignal]) : signal
        active.throwIfAborted()
        if (waitForAllWriters && writers.size !== roster.size) {
          if (!writers.has(id))
            throw new ValidationError('Publish before waiting for all team writers')
          if (missingWriter === undefined) {
            notify({ type: 'idle', member: id })
            // A live owner rule can publish, settle a member or cancel synchronously.
            active.throwIfAborted()
            if (writers.size !== roster.size && missingWriter === undefined) {
              await once(barrier, 'ready', { signal: active })
            }
          }
          active.throwIfAborted()
          if (missingWriter !== undefined)
            throw new ValidationError(`Team member ${missingWriter} closed without publishing`)
        }
        return Object.freeze(entries.slice())
      },
      charge(responseId, tokens) {
        // A completed native request can deliver its usage after a sibling wins.
        if (
          typeof responseId !== 'string' ||
          !responseId ||
          !Number.isSafeInteger(tokens) ||
          tokens < 0
        ) {
          throw new ValidationError(
            'A team charge needs a response ID and a nonnegative token count',
          )
        }
        const prior = responses.get(responseId)
        if (prior !== undefined) {
          if (prior !== tokens)
            throw new ValidationError('Team response replay changed its token usage')
          return total
        }
        const previous = total
        if (!Number.isSafeInteger(previous + tokens))
          throw new ValidationError('Team token total exceeds safe integer range')
        total += tokens
        responses.set(responseId, tokens)
        if (
          !signal.aborted &&
          meterThreshold !== undefined &&
          previous < meterThreshold &&
          total >= meterThreshold
        ) {
          notify({ type: 'meter_crossed', member: id, previous, total, threshold: meterThreshold })
        }
        return total
      },
    }
    return { member: Object.freeze(member), controller, total: () => total }
  }

  const handles = new Map<string, Handle<unknown>>()
  const roster = new Map(members.map((id) => [id, bind(id)] as const))
  function state(id: string) {
    const bound = roster.get(id)
    if (!bound) throw new ValidationError('Unknown team member')
    return bound
  }

  function close(id: string, reason: RunCancellationReason): void {
    const { controller } = state(id)
    controller.abort(reason)
    if (!writers.has(id) && missingWriter === undefined) {
      missingWriter = id
      barrier.dispatchEvent(new Event('ready'))
    }
  }

  return {
    member: (id) => state(id).member,
    attach(id, handle) {
      state(id)
      const prior = handles.get(id)
      if (prior === handle) return
      if (prior || Array.from(handles.values()).some((other) => other.id === handle.id)) {
        throw new ValidationError('A team member and scope child must have a unique binding')
      }
      handles.set(id, handle)
      if (accepted !== null && accepted !== id)
        handle.abort(`Team accepted result from ${accepted}`)
    },
    closeMember: (id) => close(id, new RunCancellationReason('owned-team', 'Team member settled')),
    accept(id) {
      const { member } = state(id)
      if (accepted !== null) return false
      teamSignal.throwIfAborted()
      // The owner may grade a member's result after that node settles.
      accepted = id
      const reason = new RunCancellationReason('owned-team', `Team accepted result from ${id}`)
      for (const [peer, bound] of roster) {
        if (bound.member === member || bound.member.signal.aborted) continue
        handles.get(peer)?.abort(reason.message)
        close(peer, reason)
      }
      return true
    },
    async archive(store) {
      const snapshot = {
        members: Array.from(roster, ([id, bound]) => ({ id, tokens: bound.total() })),
        accepted,
        entries: entries.slice(),
      }
      const ref = contentAddress(snapshot)
      await store.put(ref, snapshot)
      return ref
    },
  }
}
