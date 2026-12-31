import type { RecordedOrder } from '../../runtime/supervise/recorded-order'

interface Visit {
  readonly visit: number
  /** What was asked. Absent on a decision of Runtime 17, which asked one question at a time. */
  readonly digest?: string
  claimed: boolean
}

/**
 * Numbers the visits to each gate. A number is bound to what was asked, never to how many visits
 * came before: a resume may reach the same questions with an earlier one missing, and a person's
 * answer must not pass to the next. A question the journal holds keeps its number; any other gets
 * one that no question ever had.
 */
export function createGateVisits(order: RecordedOrder | undefined) {
  const visits = new Map<string, Visit[]>()
  const visitsOf = (gate: string): Visit[] => {
    const known = visits.get(gate) ?? []
    visits.set(gate, known)
    return known
  }
  for (const { gate, ...question } of order?.questions ?? [])
    visitsOf(gate).push({ ...question, claimed: false })
  return {
    claim(gate: string, digest: string): number {
      const known = visitsOf(gate)
      const open = known.filter(({ claimed }) => !claimed)
      const next = known.length - open.length + 1
      const same =
        open.find((asked) => asked.digest === digest) ??
        open.find((asked) => asked.digest === undefined && asked.visit === next)
      if (same !== undefined) {
        same.claimed = true
        return same.visit
      }
      const visit = Math.max(0, ...known.map((asked) => asked.visit)) + 1
      known.push({ visit, digest, claimed: true })
      return visit
    },
    /** Questions of an earlier process that this one has not reached as they were asked. */
    unclaimed: (): ReadonlyArray<{ readonly gate: string } & Omit<Visit, 'claimed'>> =>
      [...visits].flatMap(([gate, known]) =>
        known.flatMap(({ claimed, ...asked }) => (claimed ? [] : { gate, ...asked })),
      ),
  }
}

export type GateVisits = ReturnType<typeof createGateVisits>
