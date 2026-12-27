import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  assertNoSymlinkDescendant,
  publishExclusiveDurableFile,
  syncDurableDirectory,
} from '../runtime/supervise/durable-file'
import {
  type RunCancelRequest,
  readRunCancellation,
  readRunCancelRequest,
  runCancelRequestFile,
} from '../runtime/supervise/run-cancellation'
import { workerCancellationsDir } from '../runtime/supervise/run-layout'
import { runFenced } from './durable-writer'
import { fenceRunWrite } from './run-fence'
import { acquireRunDirectoryLock } from './run-lock'
import { readSettleRecord } from './settle-record'

/*
 * Taking back a run cancel that nobody applied.
 *
 * A cancel request outlives the supervisor it was written for. When that supervisor is already gone,
 * the request waits, and the next start of the run applies it: the start meant to continue the run
 * ends it. An operator who wants the run to go on withdraws the request first.
 */

/** Who withdrew a run cancel, why, and the request as it was written. */
export interface RunCancelWithdrawal {
  readonly operator: string
  readonly reason: string
  /** ISO timestamp of the withdrawal. */
  readonly at: string
  readonly request: RunCancelRequest
}

/**
 * Withdraw the pending run cancel `operationId`, so the run's next start continues it.
 *
 * Refuses while a supervisor may hold the run (`RunDirectoryLockedError`), when another cancel or none
 * is pending, once any supervisor answered the request, and for a settled run, which `reopen`
 * continues. The request is kept beside the withdrawal under `cancellations/withdrawn/`. Calling
 * again after a crash finishes the withdrawal; calling again after it finished returns it.
 * @stable
 */
export async function withdrawRunCancel(
  runDir: string,
  operationId: string,
  options: { readonly operator: string; readonly reason: string; readonly now?: () => number },
): Promise<RunCancelWithdrawal> {
  const id = operationId.trim()
  if (id.length === 0) throw new TypeError('withdrawRunCancel: operationId must be non-empty')
  if (options.operator.trim().length === 0)
    throw new TypeError('withdrawRunCancel: operator must be non-empty')
  if (options.reason.trim().length === 0)
    throw new TypeError('withdrawRunCancel: reason must be non-empty')
  const now = options.now ?? Date.now
  const lock = await acquireRunDirectoryLock(runDir, `withdraw:${id}`, now)
  try {
    return await lock.run(async () => {
      const request = readRunCancelRequest(runDir)
      if (request === undefined) {
        const done = withdrawalsOf(runDir, id).at(-1)
        if (done !== undefined) return done
        throw new Error(`withdrawRunCancel: ${runDir} holds no pending run cancel`)
      }
      if (request.operationId !== id) {
        throw new Error(
          `withdrawRunCancel: the pending run cancel is '${request.operationId}', not '${id}'`,
        )
      }
      if ((await readSettleRecord(runDir)) !== undefined) {
        throw new Error(`withdrawRunCancel: ${runDir} has settled; reopen it to continue`)
      }
      const answer = readRunCancellation(runDir, id)
      if (answer !== undefined) {
        throw new Error(
          `withdrawRunCancel: a supervisor already answered run cancel '${id}': ${answer.effect}`,
        )
      }
      const withdrawal: RunCancelWithdrawal = {
        operator: options.operator.trim(),
        reason: options.reason.trim(),
        at: new Date(now()).toISOString(),
        request,
      }
      return runFenced('withdrawRunCancel', withdrawRunCancelFenced, runDir, withdrawal)
    })
  } finally {
    await lock.release()
  }
}

/** Record the withdrawal, then move its request aside, under the fence. @internal */
export function withdrawRunCancelFenced(
  runDir: string,
  withdrawal: RunCancelWithdrawal,
): RunCancelWithdrawal {
  return fenceRunWrite(() => {
    const { request } = withdrawal
    const dir = withdrawnDir(runDir, request.operationId)
    // One operation id can be requested again after it was withdrawn, so each request has its own directory.
    const aside = join(dir, encodeURIComponent(request.at))
    assertNoSymlinkDescendant(runDir, aside, 'withdrawn run cancel')
    mkdirSync(aside, { recursive: true })
    const file = join(aside, 'withdrawal.json')
    publishExclusiveDurableFile(file, `${JSON.stringify(withdrawal, null, 2)}\n`)
    renameSync(runCancelRequestFile(runDir), join(aside, 'run.request.json'))
    for (const path of [aside, dir, resolve(dir, '..'), workerCancellationsDir(runDir)])
      syncDurableDirectory(path)
    return readWithdrawal(file)
  })
}

const withdrawnDir = (runDir: string, operationId: string): string =>
  join(workerCancellationsDir(runDir), 'withdrawn', encodeURIComponent(operationId))

const readWithdrawal = (file: string): RunCancelWithdrawal =>
  JSON.parse(readFileSync(file, 'utf8')) as RunCancelWithdrawal

/** The finished withdrawals of one operation id, oldest request first. */
function withdrawalsOf(runDir: string, operationId: string): RunCancelWithdrawal[] {
  const dir = withdrawnDir(runDir, operationId)
  assertNoSymlinkDescendant(runDir, dir, 'withdrawn run cancel')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => join(dir, name, 'withdrawal.json'))
    .filter((file) => existsSync(file))
    .map(readWithdrawal)
    .sort((a, b) => Date.parse(a.request.at) - Date.parse(b.request.at))
}
