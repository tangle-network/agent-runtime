import type { RecordedOrder } from '../../runtime/supervise/recorded-order'

/**
 * Replays what the journal already holds, in the order it was acted on. A step is added when the
 * walk reaches it, which says nothing about when it was first acted on: that a sibling's result is
 * read without I/O, or stands first in the graph, must not put it ahead. A step built from what the
 * flow had seen by then would otherwise get another task under the same key, and be refused.
 */
export function createJournalReplay(order: RecordedOrder | undefined, isEnded: () => boolean) {
  const rank = new Map(order?.workers.map((id, index) => [id, index]) ?? [])
  const settles = new Map<string, () => Promise<void>>()
  const decisions = new Map<number, () => Promise<void>>()
  const routed = new Set<string>()
  let last: Promise<void> = Promise.resolve()

  const nextDecision = (): (() => Promise<void>) | undefined => {
    for (const index of [...decisions.keys()].sort((a, b) => a - b)) {
      const after = order?.decisions[index]?.after
      // A result this walk cannot reach any more holds nothing back.
      if (after !== undefined && !routed.has(after) && settles.size > 0) continue
      const run = decisions.get(index)
      decisions.delete(index)
      return run
    }
    return undefined
  }
  const nextSettle = (): (() => Promise<void>) | undefined => {
    const place = (id: string): number => rank.get(id) ?? rank.size
    const [first] = [...settles.keys()].sort((a, b) => place(a) - place(b))
    if (first === undefined) return undefined
    const run = settles.get(first)
    settles.delete(first)
    routed.add(first)
    return run
  }

  const drain = async (): Promise<void> => {
    for (;;) {
      const step = isEnded() ? undefined : (nextDecision() ?? nextSettle())
      if (step === undefined) return
      await step()
    }
  }

  return {
    settle: (workerId: string, run: () => Promise<void>): void =>
      void settles.set(workerId, run),
    /** False when the journal holds no decision for this visit: it is still to be asked. */
    decision(gate: string, visit: number, run: () => Promise<void>): boolean {
      const index = order?.decisions.findIndex((d) => d.gate === gate && d.visit === visit) ?? -1
      if (index >= 0) decisions.set(index, run)
      return index >= 0
    },
    /** Act on everything added, including what that adds, until nothing is left or the flow ended. */
    run(): Promise<void> {
      const done = last.then(drain)
      last = done.catch(() => undefined)
      return done
    },
  }
}

export type JournalReplay = ReturnType<typeof createJournalReplay>
