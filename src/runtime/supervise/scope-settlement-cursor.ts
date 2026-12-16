import type { LiveChild, PreSeqSettled, ScopeArgs } from './scope-contract'
import { finalizeSettlement } from './scope-settlement'
import type { NodeId, Settled } from './types'

/** Commit completed children eagerly; deliver their acknowledged results exactly once. */
export class ScopeSettlementCursor<Out> {
  readonly writes = new Set<Promise<Settled<Out>>>()
  private readonly publications = new Map<
    NodeId,
    { child: LiveChild; result: Promise<Settled<Out>> }
  >()
  private readonly ordered = this.publications.values()
  private readonly readers: Array<() => void> = []
  private failed?: { error: unknown }
  private consumed = 0
  private cursorSeq: number

  constructor(
    private readonly args: ScopeArgs,
    private readonly children: Map<NodeId, LiveChild>,
    private readonly now: () => number,
    private readonly recordKeyedSettlement: (key: string, settled: Settled<Out>) => void,
  ) {
    this.cursorSeq = args.resumeFrom ? args.resumeFrom.maxCursorSeq + 1 : 0
  }

  readonly next = () => this.advance(true)
  readonly nextResolved = () => this.advance(false)

  // One subscription per spawn. Racing every remaining child for every read
  // strands a quadratic number of listeners behind slow workers.
  watch(child: LiveChild): void {
    void child.settled.then(this.notify, (error: unknown) => {
      // A published failure already travels on its ordered result. A failure
      // before publication has no result slot, so keep it for future readers.
      if (!this.publications.has(child.id)) this.failed ??= { error }
      this.notify()
    })
  }

  private readonly notify = (): void => {
    for (const resume of this.readers) resume()
    this.readers.length = 0
  }

  private async advance(wait: boolean): Promise<Settled<Out> | null> {
    // Publications are append-only in cursor sequence order. Advancing an empty
    // iterator would end it permanently, even if more workers publish later.
    while (this.consumed === this.publications.size) {
      if (this.failed) throw this.failed.error
      if (this.consumed === this.children.size) break
      if (!wait) {
        const done = this.completedChild()
        if (!done) break
        await done.settled
      } else {
        await new Promise<void>((resume) => {
          this.readers.push(resume)
        })
      }
    }
    if (this.consumed === this.publications.size) {
      await Promise.all(this.writes)
      return null
    }
    const { child, result } = this.ordered.next().value!
    this.consumed++
    child.delivered = true
    return result
  }

  private completedChild(): LiveChild | undefined {
    for (const child of this.children.values()) {
      if (child.executorDone && !child.delivered) return child
    }
  }

  readonly publish = (child: LiveChild, settlement: PreSeqSettled): Promise<Settled<Out>> => {
    const prior = this.publications.get(child.id)
    if (prior) return prior.result
    const seq = this.cursorSeq++
    const pending = finalizeSettlement<Out>(child, settlement, seq, this.args, this.now).then(
      (delivered) => {
        if (child.key !== undefined) this.recordKeyedSettlement(child.key, delivered)
        return delivered
      },
    )
    this.publications.set(child.id, { child, result: pending })
    this.writes.add(pending)
    void pending.then(
      () => this.writes.delete(pending),
      () => this.writes.delete(pending),
    )
    return pending
  }
}
