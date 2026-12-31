/**
 * One answer to "is the payer's money gone, or only held by another call?" for every agent of a run.
 *
 * A router refuses a call when what is left, less what the calls in progress hold, cannot cover it.
 * The refusal reads the same either way. The run knows more: while another of its agents is at work,
 * that agent's call can hold the money, and what it does not spend comes back when it ends. So a
 * refused agent waits while another one works. The money is gone once the provider refuses again and
 * again with nobody else at work.
 */

import type { WorkerSlots } from './worker-slots'

export class RunMoney {
  private readonly agents = new Set<() => boolean>()
  private readonly waiting = new Set<() => void>()
  private ended = 0

  /** How often an agent stopped working. Read it with `held()`, and `returned` misses none since. */
  get ends(): number {
    return this.ended
  }

  /** Add an agent; `works` reads whether it can be making a call now. An agent the provider refuses
   *  for money makes none. The returned function removes it, and wakes the refused agents when the
   *  one that left `worked`: a refused agent gives nothing back, and two would wake each other. */
  join(works: () => boolean): (worked?: boolean) => void {
    this.agents.add(works)
    return (worked = true) => {
      if (!this.agents.delete(works) || !worked) return
      this.ended += 1
      for (const wake of [...this.waiting]) wake()
    }
  }

  /** Whether an agent of the run is at work, so its call can hold the money. */
  held(): boolean {
    return [...this.agents].some((works) => works())
  }

  /** Resolves when an agent has stopped working after the read of `ends` that gave `since`, or once
   *  `signal` aborts. */
  async returned(signal: AbortSignal, since: number): Promise<void> {
    if (signal.aborted || this.ended !== since) return
    await new Promise<void>((resolve) => {
      const done = () => {
        this.waiting.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.waiting.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}

/** One turn refused for money, as the worker that waits for the money reads it. */
export interface MoneyRefusal {
  /** `gone`: the provider refused again and again with nobody else of the run at work. */
  readonly answer: 'held' | 'gone'
  /** Refusals in a row, this one included. */
  readonly inARow: number
  /** What a short pause doubles over. */
  readonly streak: number
  /** When the wait began, on the run's clock. A restart keeps it. */
  readonly since: number
  /** Resolves when another agent of the run gave money back since the last read, or on abort. */
  returned(signal: AbortSignal): Promise<void>
}

/** One agent's refusals for money in a row: the one rule for a lead and a worker. */
export class MoneyRefusals {
  private total = 0
  private alone = 0

  /** Count one more. `gone` says that `limit` of them came with nobody else of the run at work. */
  count(progressed: boolean, money: RunMoney | undefined, limit: number): 'held' | 'gone' {
    this.total = progressed ? 1 : this.total + 1
    this.alone = money?.held() === true ? 0 : progressed ? 1 : this.alone + 1
    // The provider can give an ended call's money back a moment late, so one refusal is no answer.
    return this.alone >= Math.max(2, limit) ? 'gone' : 'held'
  }

  clear(): void {
    this.total = this.alone = 0
  }

  get any(): boolean {
    return this.total > 0
  }

  get inARow(): number {
    return this.total
  }

  /** What the pause doubles over. With nobody else at work it waits for a late refund, so it
   *  starts short again. */
  get streak(): number {
    return this.alone || this.total
  }
}

/** Every scope of one tree draws from one allocator, so it names the tree. A host that gives several
 *  trees one allocator runs them side by side, and a refused agent of one waits for all of them. */
const byTree = new WeakMap<WorkerSlots, RunMoney>()
const byScope = new WeakMap<object, RunMoney>()

/** Bind `scope` to its tree's register. */
export function bindRunMoney(scope: object, tree: WorkerSlots): void {
  byScope.set(scope, treeMoney(tree))
}

export function treeMoney(tree: WorkerSlots): RunMoney {
  const money = byTree.get(tree) ?? new RunMoney()
  byTree.set(tree, money)
  return money
}

export const scopeMoney = (scope: object): RunMoney | undefined => byScope.get(scope)
