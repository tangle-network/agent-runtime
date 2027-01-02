import { createHash, randomUUID } from 'node:crypto'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { EventBus } from '../../runtime/supervise/event-bus'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import { cancelOutcome, scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import type { NodeSnapshot } from '../../runtime/supervise/types'
import type { McpToolDescriptor } from '../server'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { createDownMessages } from './coordination-down-messages'
import type { CoordinationEvent } from './coordination-events'
import { obj, steerExpectationOf, str } from './coordination-input'
import type { DownMessageDeliveryOutcome, DownMessageEvent } from './coordination-messages'
import type { createQuestionLedger } from './coordination-question-ledger'
import type { WorkerActions } from './coordination-worker-actions'
import type { CancelledWorker } from './coordination-worker-tools'

/**
 * What became of one operator operation. It names the request by digest and never repeats the
 * instruction or the reason, so a client may keep it as recovery evidence.
 *
 * `applied`: the effect happened; a cancelled worker is confirmed to have stopped. `held`: Runtime
 * keeps the message in memory and delivers it when the worker starts; the receipt then becomes
 * `applied`, or `unknown` if Runtime restarts first. `requested`: the worker was told to stop and
 * may still run and spend. It becomes `applied` once its stop is confirmed, or `refused` when the
 * worker ended by itself first. After a restart Runtime tells a recovered worker to stop again, and
 * answers `unknown` for one that left no proof of its end. `refused`: nothing happened. `unknown`:
 * the effect may have happened, so the same request is never sent again; a cancel may be sent again
 * under a new id.
 */
export interface OperatorReceipt {
  readonly operationId: string
  readonly kind: 'steer' | 'cancel'
  readonly workerId: string
  readonly state: 'applied' | 'held' | 'requested' | 'refused' | 'unknown'
  readonly outcome: OperatorOutcome
  /** Nothing has confirmed that the ended worker's machine was released. A cloud machine is
   *  normally kept until the run ends, and can cost money until then. */
  readonly machineMayRemain?: true
  /** Epoch ms of the last change to this receipt. */
  readonly at: number
}

export type OperatorOutcome =
  | DownMessageDeliveryOutcome
  | 'held'
  /** The worker was told to stop; its end is not confirmed. */
  | 'cancel-requested'
  | 'cancelled'
  | 'released'
  /** The worker had already ended, or finished its work before the cancel reached it. */
  | 'not-live'
  /** The Runtime process that admitted it ended before it recorded what happened. */
  | 'not-recorded'

/** The journal row of one operator operation: written when it is admitted, and again with what came
 *  of it. A steer that was sent has its outcome in its own `steer` row instead. The end of a
 *  requested cancel is written before it is first shown. */
export interface OperatorOperationRecord extends OperatorReceipt {
  /** Tells a repeat of the request from another request under the same id. */
  readonly requestDigest: string
}

const OPERATION_ID = /^[\w.:@-]{1,180}$/u

const operationArgs = {
  operationId: {
    type: 'string',
    pattern: OPERATION_ID.source,
    description:
      'Your stable id for this one operation. A repeat with the same id and arguments returns its ' +
      'receipt and has no second effect; other arguments under a used id are refused.',
  },
  ifRevision: {
    type: 'string',
    description:
      'The `revision` observe_agent showed for this worker. The operation is declined when the ' +
      'worker has changed since, or anyone has steered or cancelled it. Needs `operationId`.',
  },
} as const

const steerReceipt = (
  down: Pick<DownMessageEvent, 'delivered' | 'held' | 'outcome'>,
): Pick<OperatorReceipt, 'state' | 'outcome'> => {
  if (down.delivered) return { state: 'applied', outcome: 'delivered' }
  if (down.held) return { state: 'held', outcome: 'held' }
  return { state: down.outcome === 'runtime-error' ? 'unknown' : 'refused', outcome: down.outcome }
}

const notRecorded = { state: 'unknown', outcome: 'not-recorded' } as const

/**
 * Operator operations over one manager's workers: each has a caller-owned id, may carry the
 * revision the operator decided on, and leaves a receipt that a later client can look up. The
 * coordination journal holds every receipt, so they outlive the Runtime process.
 */
export function createOperatorOperations(deps: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly actions: WorkerActions
  readonly questions: ReturnType<typeof createQuestionLedger>['questions']
  readonly steerWorker: ReturnType<typeof createDownMessages>['steerWorker']
  readonly cancelWorker: (
    workerId: string,
    reason: string | undefined,
    operation?: { readonly id: string; readonly current: () => boolean },
  ) => Promise<CancelledWorker>
  /** Records how long a call took, as every coordination tool does. */
  readonly timed: (tool: McpToolDescriptor) => McpToolDescriptor
}) {
  const { opts, bus, actions, questions } = deps
  const operations = new Map<string, OperatorOperationRecord>()
  const running = new Map<string, Promise<void>>()
  /** A steer's own row is its receipt: it is stored before the steer is answered. */
  const noteSteer = (at: number, down: DownMessageEvent): void => {
    const known = operations.get(down.receiptId)
    if (known !== undefined) operations.set(down.receiptId, { ...known, ...steerReceipt(down), at })
  }
  for (const { at, event } of opts.priorJournal ?? []) {
    if (event.type === 'operation') operations.set(event.operation.operationId, event.operation)
    else if (event.type === 'steer') noteSteer(at, event.down)
  }
  const workers = scopeNodeReaders.get(opts.scope)
  /** How a requested cancel ended, once the worker's stop is confirmed. */
  const cancelEnd = (workerId: string): Pick<OperatorReceipt, 'state' | 'outcome'> | undefined => {
    const outcome = cancelOutcome(workers?.ended(workerId))
    if (outcome === undefined || outcome === 'stopping') return undefined
    return { state: outcome === 'cancelled' ? 'applied' : 'refused', outcome }
  }
  for (const operation of operations.values()) {
    const { state, workerId } = operation
    if (state === 'requested') {
      workers?.abort(workerId, 'cancelled before Runtime restarted')
      // This process holds the worker and will learn its end, or the journal already proves it.
      if (workers?.read(workerId) !== undefined || cancelEnd(workerId) !== undefined) continue
    } else if (state !== 'held') continue
    // A message held for a worker that had not started was lost with the process that held it, or
    // was sent just before that process ended.
    operations.set(operation.operationId, { ...operation, ...notRecorded })
  }

  const publish = (operation: OperatorOperationRecord) =>
    bus.publish({ type: 'operation', operation }, { queue: false })
  /** Settle a receipt once it is stored. If the journal cannot take it, it stays as it was. */
  const settle = async (
    operationId: string,
    outcome: Pick<OperatorReceipt, 'state' | 'outcome'>,
  ): Promise<void> => {
    const record = { ...operations.get(operationId)!, ...outcome, at: Date.now() }
    await publish(record).then(
      () => operations.set(operationId, record),
      () => undefined,
    )
  }
  /** The receipt as it is now. The end of a cancel is stored before anyone is told of it. */
  const receiptOf = async (operationId: string): Promise<OperatorReceipt | undefined> => {
    const known = operations.get(operationId)
    if (known === undefined) return undefined
    const end = known.state === 'requested' ? cancelEnd(known.workerId) : undefined
    if (end !== undefined) {
      if (!running.has(operationId))
        running.set(
          operationId,
          settle(operationId, end).finally(() => running.delete(operationId)),
        )
      await running.get(operationId)
    }
    const { requestDigest: _digest, ...receipt } = operations.get(operationId)!
    const ended = workers?.ended(receipt.workerId)
    const machineMayRemain =
      receipt.outcome === 'cancelled'
        ? ended?.released !== true
        : receipt.outcome === 'not-live' && ended?.released === false
    return { ...receipt, ...(machineMayRemain ? { machineMayRemain } : {}) }
  }
  // A held message is delivered, or dropped, at any time after its first steer event.
  bus.subscribe(({ at, event }) => {
    if (event.type === 'steer') noteSteer(at, event.down)
    if (event.type !== 'settled') return
    // Most stops are confirmed by now, and a manager's once its own release is over. The receipts
    // are stored then, even if nobody asks for them.
    for (const { state, workerId, operationId } of operations.values()) {
      if (state !== 'requested' || workerId !== event.worker.id) continue
      const store = () => void receiptOf(operationId)
      queueMicrotask(store)
      void workers?.releaseEnded(workerId).then(store)
    }
  })

  // The workers this endpoint can act on. A nested manager keeps its own workers' actions and
  // questions, so a revision for one of them would miss what that manager did.
  const nodes = () => opts.scope.view.nodes
  const revisionOf = (
    node: Pick<
      NodeSnapshot,
      'id' | 'status' | 'gate' | 'machineWait' | 'failure' | 'settlementPending'
    >,
  ): string =>
    createHash('sha256')
      .update(
        JSON.stringify([
          node.id,
          node.status,
          node.gate ?? null,
          node.machineWait !== undefined,
          node.failure?.code ?? null,
          node.settlementPending?.kind ?? null,
          questions
            .filter((question) => question.from === node.id)
            .map(({ id, status }) => [id, status]),
          actions.of(node.id),
        ]),
      )
      .digest('hex')
      .slice(0, 16)

  /** Carry out one admitted operation. Throws only when nothing was attempted. */
  async function apply(
    { operationId, kind, workerId }: OperatorOperationRecord,
    args: Record<string, unknown>,
    ifRevision: string | undefined,
  ): Promise<Pick<OperatorReceipt, 'state' | 'outcome'>> {
    const matches = () => {
      if (ifRevision === undefined) return true
      const node = nodes().find((candidate) => candidate.id === workerId)
      return node !== undefined && revisionOf(node) === ifRevision
    }
    let decided: boolean | undefined
    // Compared again in the same synchronous step as the effect, after every durable write.
    const current = () => {
      decided = matches()
      return decided
    }
    const operation = { id: operationId, current }
    const changed = { state: 'refused', outcome: 'revision-changed' } as const
    if (!matches()) return changed
    try {
      if (kind === 'steer') {
        const expect = steerExpectationOf(args.expect)
        return steerReceipt(
          await deps.steerWorker(workerId, str(args.instruction, 'instruction'), {
            interrupt: args.interrupt === true,
            ...(expect === undefined ? {} : { expect }),
            operation,
          }),
        )
      }
      const reason = args.reason === undefined ? undefined : str(args.reason, 'reason')
      const ended = await deps.cancelWorker(workerId, reason, operation)
      if (ended !== undefined)
        return 'released' in ended
          ? { state: 'applied', outcome: 'released' }
          : { state: 'requested', outcome: 'cancel-requested' }
      if (decided === false) return changed
      const earlier = workers?.read(workerId) && workers.ended(workerId)
      if (earlier?.status !== 'cancelled' || earlier.stopped)
        return { state: 'refused', outcome: 'not-live' }
      // It was told to stop before, and its stop is not confirmed yet.
      actions.record(workerId, operationId)
      return { state: 'requested', outcome: 'cancel-requested' }
    } catch (error) {
      // An authorizer or a journal that refuses throws before the last comparison.
      if (decided !== true) throw error
      actions.record(workerId, operationId)
      return { state: 'unknown', outcome: 'runtime-error' }
    }
  }

  async function operate(
    kind: OperatorReceipt['kind'],
    raw: Record<string, unknown>,
  ): Promise<OperatorReceipt> {
    const { operationId: id, ifRevision: revision, ...args } = raw
    const operationId = str(id, 'operationId')
    if (!OPERATION_ID.test(operationId))
      throw new Error(
        'coordination tools: "operationId" may hold 1 to 180 of A-Z a-z 0-9 _ . : @ -',
      )
    const ifRevision = revision === undefined ? undefined : str(revision, 'ifRevision')
    const workerId = str(args.workerId, 'workerId')
    const requestDigest = canonicalCandidateDigest([kind, ifRevision ?? null, args])
    const known = operations.get(operationId)
    if (known !== undefined) {
      if (known.requestDigest !== requestDigest)
        throw new Error(
          `coordination tools: operation ${JSON.stringify(operationId)} already names a different request`,
        )
      await running.get(operationId)
      return (await receiptOf(operationId))!
    }
    const record: OperatorOperationRecord = {
      operationId,
      kind,
      workerId,
      requestDigest,
      ...notRecorded,
      at: Date.now(),
    }
    operations.set(operationId, record)
    const effect = (async () => {
      try {
        await publish(record)
        const outcome = await apply(record, args, ifRevision)
        // A steer that was sent has recorded its outcome, and a held one may be past it by now.
        if (operations.get(operationId)!.outcome === 'not-recorded')
          await settle(operationId, outcome)
      } catch (error) {
        // Nothing was attempted, so this process lets the same id be used again.
        operations.delete(operationId)
        await publish({
          ...record,
          state: 'refused',
          outcome: 'runtime-error',
          at: Date.now(),
        }).catch(() => undefined)
        throw error
      } finally {
        running.delete(operationId)
      }
    })()
    running.set(operationId, effect)
    await effect
    return (await receiptOf(operationId))!
  }

  /**
   * A cancel that came without an operation id, as a manager's does. It is stored before it acts,
   * so that a restart tells the worker to stop again: until its end is recorded, nothing else says
   * that it was cancelled.
   */
  const cancel = async (workerId: string, reason?: string): Promise<CancelledWorker> => {
    const node = workers?.read(workerId)
    if (node === undefined || !isLiveNodeStatus(node.status))
      return await deps.cancelWorker(workerId, reason)
    const operationId = randomUUID()
    const requested: OperatorOperationRecord = {
      operationId,
      kind: 'cancel',
      workerId,
      requestDigest: canonicalCandidateDigest([
        'cancel',
        null,
        { workerId, ...(reason && { reason }) },
      ]),
      state: 'requested',
      outcome: 'cancel-requested',
      at: Date.now(),
    }
    await publish(requested)
    operations.set(operationId, requested)
    const ended = await deps.cancelWorker(workerId, reason, {
      id: operationId,
      current: () => true,
    })
    // It ended by itself while the request was stored.
    if (ended === undefined) await settle(operationId, { state: 'refused', outcome: 'not-live' })
    else if ('released' in ended)
      await settle(operationId, { state: 'applied', outcome: 'released' })
    return ended
  }

  /** The operator and reader face of the worker tools: revisions, receipts and safe repeats. */
  const operatorTool = (tool: McpToolDescriptor): McpToolDescriptor => {
    const extend = (
      properties: Record<string, unknown>,
      handler: McpToolDescriptor['handler'],
    ): McpToolDescriptor => ({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...obj(tool.inputSchema.properties), ...properties },
      },
      handler,
    })
    if (tool.name === 'steer_agent' || tool.name === 'cancel_worker') {
      const kind = tool.name === 'steer_agent' ? 'steer' : 'cancel'
      const operated = deps.timed({
        ...tool,
        handler: async (raw) => ({ operation: await operate(kind, obj(raw)) }),
      })
      return extend(operationArgs, async (raw) => {
        const args = obj(raw)
        if (args.operationId !== undefined) return operated.handler(raw)
        if (args.ifRevision !== undefined)
          throw new Error('coordination tools: "ifRevision" needs "operationId"')
        return tool.handler(raw)
      })
    }
    if (tool.name !== 'observe_agent') return tool
    return extend(
      {
        operationId: {
          type: 'string',
          description: 'Instead of workerId: read the receipt of one operator operation.',
        },
      },
      async (raw) => {
        const args = obj(raw)
        if (args.operationId !== undefined)
          return { operation: (await receiptOf(str(args.operationId, 'operationId'))) ?? null }
        // Read before the observation: a change during it leaves an outdated revision, never a
        // current revision beside outdated evidence.
        const all = nodes()
        const named = args.tree === true ? [] : all.filter((node) => node.id === args.workerId)
        const revisions = new Map(
          (named.length > 0 ? named : all).map((node) => [node.id, revisionOf(node)]),
        )
        const observed = obj(await tool.handler(raw))
        const revised = <T extends Record<string, unknown>>(row: T): T => {
          const revision = typeof row.id === 'string' ? revisions.get(row.id) : undefined
          return revision === undefined ? row : { ...row, revision }
        }
        if (args.tree !== true) return revised(observed)
        const tree = obj(observed.tree)
        return {
          ...observed,
          tree: { ...tree, nodes: (tree.nodes as Array<Record<string, unknown>>).map(revised) },
        }
      },
    )
  }
  return { operatorTool, cancel }
}
