import type { RuntimeFailureCause } from '../runtime/failure-cause'
import { type AskedGate, openGates } from '../runtime/supervise/graph-decisions'
import { type RunCancelRequest, readRunCancelRequest } from '../runtime/supervise/run-cancellation'
import { readRunParking } from '../runtime/supervise/run-parking'
import { runOfTree } from '../runtime/supervise/tree-key'
import type { SupervisedResult } from '../runtime/supervise/types'
import { runDirectoryHolderIsLive } from './run-lock'
import { readFailureRecord, readSettleRecord } from './settle-record'
import { readSpawnJournal } from './spawn-journal/read'

/** Runtime evidence only. Product-specific launch, checks and trace completeness belong to callers. */
export interface RunState {
  /** The run that `phase` and `holderLive` describe: the directory's latest. */
  readonly runId?: string
  /** Absent when a recorded holder cannot be verified on this host. */
  readonly phase?: 'running' | 'parked' | 'cancelling' | 'settled' | 'down'
  /** A persisted typed root failure; legacy failure messages do not establish a code. */
  readonly failureCode?: RuntimeFailureCause['code']
  readonly settle?: SupervisedResult<unknown>
  readonly cancelRequest?: RunCancelRequest
  /** Every gate visit asked in this directory that is still open, each with the run that asked it:
   *  what needs a person. One with another `runId` than this state's belongs to another run: its
   *  answer is accepted, and followed only by a process that holds or resumes that run. */
  readonly awaitingGates?: readonly AskedGate[]
  /** Absent when holder liveness is unknown. This is advisory, never ownership authorization. */
  readonly holderLive?: boolean
  /** Latest explicit Runtime timestamp observed, as ISO UTC; never a filesystem mtime. */
  readonly lastActivityAt?: string
}

/** Compose maintained record readers. Terminal settlement outranks cancellation and parking;
 * a request remains cancelling until settlement. An unheld run with evidence is down.
 * No Runtime evidence (including a missing or empty directory) returns undefined. Reads are
 * advisory snapshots across independently published files, not a transaction or a resume gate.
 */
export async function readRunState(runDir: string): Promise<RunState | undefined> {
  const [settle, failure, parking, holder, journal] = await Promise.all([
    readSettleRecord(runDir),
    readFailureRecord(runDir),
    readRunParking(runDir),
    runDirectoryHolderIsLive(runDir),
    readSpawnJournal(runDir, { tailBytes: 65_536 }),
  ])
  const cancelRequest = readRunCancelRequest(runDir)
  if (
    !settle &&
    !failure &&
    !parking &&
    !holder.holder &&
    !cancelRequest &&
    journal.records.length === 0
  ) {
    return undefined
  }
  const holderLive = holder.unknown ? undefined : holder.live
  const phase = settle
    ? 'settled'
    : cancelRequest
      ? 'cancelling'
      : parking
        ? 'parked'
        : holderLive === true
          ? 'running'
          : holderLive === false
            ? 'down'
            : undefined
  const root = settle?.tree.nodes?.find((node) => node.id === settle.tree.root)
  const failureCode =
    (settle?.kind === 'no-winner' && settle.reason === 'driver-failed'
      ? settle.error?.failure?.code
      : undefined) ?? root?.failure?.code
  let latest: number | undefined
  const observe = (at: string | number | undefined): void => {
    const timestamp = at === undefined ? undefined : new Date(at).getTime()
    if (timestamp !== undefined && Number.isFinite(timestamp)) {
      latest = latest === undefined ? timestamp : Math.max(latest, timestamp)
    }
  }
  observe(failure?.at)
  observe(parking?.since)
  observe(cancelRequest?.at)
  observe(holder.holder?.startedAt)
  for (const record of journal.records)
    observe(record.kind === 'begin' ? record.at : record.event.at)
  for (const node of settle?.tree.nodes ?? []) {
    observe(node.spawnedAt)
    observe(node.settledAt)
  }
  const awaitingGates = openGates(runDir)
  // A nested graph may have written the journal's last row, under a tree of its own.
  const lastTree = journal.records.at(-1)?.root
  const runId =
    settle?.tree.root ??
    holder.holder?.runId ??
    parking?.runId ??
    failure?.runId ??
    (lastTree === undefined ? undefined : runOfTree(lastTree))
  const lastActivityAt = latest === undefined ? undefined : new Date(latest).toISOString()
  return {
    ...(runId === undefined ? {} : { runId }),
    ...(phase === undefined ? {} : { phase }),
    ...(failureCode === undefined ? {} : { failureCode }),
    ...(settle === undefined ? {} : { settle }),
    ...(cancelRequest === undefined ? {} : { cancelRequest }),
    ...(awaitingGates.length === 0 ? {} : { awaitingGates }),
    ...(holderLive === undefined ? {} : { holderLive }),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
  }
}
