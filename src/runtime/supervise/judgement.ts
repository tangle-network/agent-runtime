/**
 * What a run's record says about a worker's output, kept apart from completion.
 *
 * `verdict.valid` answers "did this worker complete its assignment", and selection, resume and map
 * routing act on it. A {@link WorkJudgement} answers "was the output good, and who says so". Nothing
 * in Runtime branches on one: it is journaled on the worker's `settled` record and shown to its
 * manager.
 */

import type { AgentProfile } from '@tangle-network/agent-interface'
import { signalAbortError } from './abortable'
import { errMessage } from './error-message'
import type { ExecutorNodeContext } from './types'

/** What would show that a worker's output is good, named by its manager when it starts the worker. */
export interface GoodWhen {
  /** A command whose exit code 0 means good. */
  readonly command?: string
  /** One sentence a judge can answer yes or no. */
  readonly criterion?: string
}

/** Whether a worker's output was good, why, and who or what said so. */
export interface WorkJudgement {
  /** `not-judged` never means good: nobody could or was asked to say. */
  readonly result: 'pass' | 'fail' | 'not-judged'
  readonly reason: string
  /** The command, judge or model that decided, or what left the output unjudged. */
  readonly by: string
}

/** One finished worker, before its environment is released. */
export interface WorkJudgeInput {
  readonly node: ExecutorNodeContext
  readonly label: string
  readonly profile: AgentProfile
  readonly goodWhen: GoodWhen
  readonly out: unknown
  readonly outRef: string
  /** Aborts when the worker is cancelled or the judge has used its time. */
  readonly signal: AbortSignal
}

export type JudgeWorker = (input: WorkJudgeInput) => WorkJudgement | Promise<WorkJudgement>

/** The longest a worker waits for its judge. Only a worker with a {@link GoodWhen} waits at all. */
export const WORK_JUDGE_TIMEOUT_MS = 120_000

const words = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/** Read `spawn_worker`'s `goodWhen`. Text alone is a criterion; anything unreadable is refused. */
export function goodWhenOf(raw: unknown): GoodWhen | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const criterion = words(raw)
    return criterion === undefined ? undefined : Object.freeze({ criterion })
  }
  const fields = typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const command = words(fields.command)
  const criterion = words(fields.criterion)
  if (command === undefined && criterion === undefined) {
    throw new Error(
      'coordination tools: "goodWhen" must name a command, a criterion, or both: { command?: string, criterion?: string }',
    )
  }
  return Object.freeze({
    ...(command === undefined ? {} : { command }),
    ...(criterion === undefined ? {} : { criterion }),
  })
}

const notJudged = (reason: string, by = 'runtime'): WorkJudgement =>
  Object.freeze({ result: 'not-judged', reason, by })

/** A worker whose result was committed before its judge could run. */
export const notJudgedBeforeSettlement = (goodWhen: GoodWhen | undefined) =>
  goodWhen === undefined
    ? undefined
    : notJudged('the worker was stopped or recovered before its output could be judged')

/**
 * Judge one finished worker. Never throws: a judge that fails, answers something unreadable or runs
 * out of time leaves the output `not-judged`, so it can never change how the worker settles.
 * Undefined when the run has no judge and the manager asked for none, so such a run records nothing.
 */
export async function judgeWork(
  judge: JudgeWorker | undefined,
  input: Omit<WorkJudgeInput, 'goodWhen' | 'signal'> & { readonly goodWhen: GoodWhen | undefined },
  cancelled: AbortSignal,
  timeoutMs: number = WORK_JUDGE_TIMEOUT_MS,
): Promise<WorkJudgement | undefined> {
  const { goodWhen } = input
  if (goodWhen === undefined) {
    return judge === undefined
      ? undefined
      : notJudged('its manager named nothing that would show the work is good')
  }
  if (judge === undefined) return notJudged('this run has no judge for worker output')
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`the judge did not answer within ${timeoutMs / 1000} s`)),
    timeoutMs,
  )
  const signal = AbortSignal.any([cancelled, controller.signal])
  let onAbort = (): void => {}
  try {
    signal.throwIfAborted()
    const answer = await Promise.race([
      Promise.resolve(judge({ ...input, goodWhen, signal })),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signalAbortError(signal, 'judging stopped'))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
    const { result, reason, by } = (answer ?? {}) as Partial<Record<keyof WorkJudgement, unknown>>
    if (result !== 'pass' && result !== 'fail' && result !== 'not-judged') {
      return notJudged('the judge gave no pass, fail or not-judged answer')
    }
    return Object.freeze({
      result,
      reason: words(reason) ?? 'no reason given',
      by: words(by) ?? 'unnamed judge',
    })
  } catch (error) {
    return notJudged(`the judge could not run: ${errMessage(error)}`)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}
