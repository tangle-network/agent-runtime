import { createHash } from 'node:crypto'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { EventBus } from '../../runtime/supervise/event-bus'
import type { NodeSnapshot } from '../../runtime/supervise/types'
import type { McpToolDescriptor } from '../server'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { createDownMessages } from './coordination-down-messages'
import type { CoordinationEvent } from './coordination-events'
import { obj, steerExpectationOf, str } from './coordination-input'
import type { DownMessageDeliveryOutcome, DownMessageEvent } from './coordination-messages'
import type { createQuestionLedger } from './coordination-question-ledger'
import type { CancelledWorker } from './coordination-worker-tools'

/**
 * What became of one operator operation. It names the request by digest and never repeats the
 * instruction or the reason, so a client may keep it as recovery evidence.
 *
 * `applied`: the effect happened. `held`: Runtime keeps the message and delivers it when the worker
 * starts; the receipt then becomes `applied`. `refused`: nothing happened. `unknown`: the effect may
 * have happened, so the same request is never sent again.
 */
export interface OperatorReceipt {
  readonly operationId: string
  readonly kind: 'steer' | 'cancel'
  readonly workerId: string
  readonly state: 'applied' | 'held' | 'refused' | 'unknown'
  readonly outcome: OperatorOutcome
  /** Epoch ms of the last change to this receipt. */
  readonly at: number
}

export type OperatorOutcome =
  | DownMessageDeliveryOutcome
  | 'held'
  | 'cancelled'
  | 'released'
  | 'not-live'
  /** The worker is no longer what the operator observed. */
  | 'revision-changed'
  /** An earlier process of this run ended between the attempt and its outcome. */
  | 'not-recorded'

interface Operation {
  readonly receipt: OperatorReceipt
  /** Absent on a receipt rebuilt from an earlier process's journal. */
  readonly requestDigest?: string
}

const OPERATION_ID = /^[\w.:@-]{1,180}$/u

const operationArgs = {
  operationId: {
    type: 'string',
    pattern: OPERATION_ID.source,
    description:
      'Your stable id for this one operation. A repeat with the same id and arguments returns the ' +
      'first receipt and has no second effect; other arguments under a used id are refused.',
  },
  ifRevision: {
    type: 'string',
    description:
      'The `revision` observe_agent showed for this worker. The operation is declined when the ' +
      'worker has changed since. Needs `operationId`.',
  },
} as const

const steerReceipt = (
  down: Pick<DownMessageEvent, 'delivered' | 'held' | 'outcome'>,
): Pick<OperatorReceipt, 'state' | 'outcome'> => {
  if (down.delivered) return { state: 'applied', outcome: 'delivered' }
  if (down.held) return { state: 'held', outcome: 'held' }
  return { state: down.outcome === 'runtime-error' ? 'unknown' : 'refused', outcome: down.outcome }
}

/**
 * Operator operations over one manager's workers: each has a caller-owned id, may carry the
 * revision the operator decided on, and leaves a receipt that a later client can look up.
 *
 * Steer receipts of earlier processes are rebuilt from the delivery evidence the coordination
 * journal already holds. A cancel needs none: the worker it ended is not live in the next process.
 */
export function createOperatorOperations(deps: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly questions: ReturnType<typeof createQuestionLedger>['questions']
  readonly steerWorker: ReturnType<typeof createDownMessages>['steerWorker']
  readonly cancelWorker: (
    workerId: string,
    reason: string | undefined,
    current: () => boolean,
  ) => Promise<CancelledWorker>
  /** Records how long a call took, as every coordination tool does. */
  readonly timed: (tool: McpToolDescriptor) => McpToolDescriptor
}) {
  const { opts, bus, questions } = deps
  const operations = new Map<string, Operation>()
  const running = new Map<string, Promise<void>>()
  /** The last operation that took effect on each worker: a second operator who decided on the
   *  same observation is declined instead of adding a contradictory instruction. */
  const lastEffect = new Map<string, string>()

  const foldSteer = (event: CoordinationEvent, at: number) => {
    if (event.type !== 'steer') return
    const known = operations.get(event.down.receiptId)
    if (known === undefined) return
    operations.set(event.down.receiptId, {
      ...known,
      receipt: { ...known.receipt, ...steerReceipt(event.down), at },
    })
  }
  for (const { event, at } of opts.priorJournal ?? []) {
    if (event.type === 'delivery-attempt' && event.attempt.kind === 'steer') {
      const { receiptId: operationId, toWorker: workerId } = event.attempt
      operations.set(operationId, {
        receipt: {
          operationId,
          kind: 'steer',
          workerId,
          state: 'unknown',
          outcome: 'not-recorded',
          at,
        },
      })
    }
    foldSteer(event, at)
  }
  // A held message is delivered long after its operation returned.
  bus.subscribe((record) => foldSteer(record.event, record.at))

  const nodes = () => (opts.scope.observeTree?.() ?? opts.scope.view).nodes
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
          lastEffect.get(node.id) ?? null,
        ]),
      )
      .digest('hex')
      .slice(0, 16)

  /** Carry out one operation; undefined when its steer event already recorded the outcome. */
  async function apply(
    { operationId, kind, workerId }: Pick<OperatorReceipt, 'operationId' | 'kind' | 'workerId'>,
    args: Record<string, unknown>,
    ifRevision: string | undefined,
  ): Promise<Pick<OperatorReceipt, 'state' | 'outcome'> | undefined> {
    const prior = lastEffect.get(workerId)
    const matches = () => {
      if (ifRevision === undefined) return true
      const node = nodes().find((candidate) => candidate.id === workerId)
      return node !== undefined && revisionOf(node) === ifRevision
    }
    let decided: boolean | undefined
    // Compared again in the same synchronous step as the effect, after every durable write.
    const current = () => {
      decided = matches()
      if (decided) lastEffect.set(workerId, operationId)
      return decided
    }
    const changed = { state: 'refused', outcome: 'revision-changed' } as const
    if (!matches()) return changed
    let result: Pick<OperatorReceipt, 'state' | 'outcome'>
    if (kind === 'steer') {
      const expect = steerExpectationOf(args.expect)
      try {
        const down = await deps.steerWorker(workerId, str(args.instruction, 'instruction'), {
          interrupt: args.interrupt === true,
          ...(expect === undefined ? {} : { expect }),
          operation: { id: operationId, current },
        })
        result = steerReceipt(down)
      } catch (error) {
        // An authorizer or a journal that refuses throws before anything is sent.
        if (decided === undefined) throw error
        result = { state: 'unknown', outcome: 'runtime-error' }
      }
    } else {
      const reason = args.reason === undefined ? undefined : str(args.reason, 'reason')
      const ended = await deps.cancelWorker(workerId, reason, current)
      result =
        ended === undefined
          ? { state: 'refused', outcome: 'not-live' }
          : { state: 'applied', outcome: 'released' in ended ? 'released' : 'cancelled' }
    }
    if (decided === false) return changed
    if (result.state === 'refused' && lastEffect.get(workerId) === operationId) {
      if (prior === undefined) lastEffect.delete(workerId)
      else lastEffect.set(workerId, prior)
    }
    return kind === 'steer' ? undefined : result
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
    const receipt = () => operations.get(operationId)!.receipt
    const known = operations.get(operationId)
    if (known !== undefined) {
      if (
        known.receipt.kind !== kind ||
        known.receipt.workerId !== workerId ||
        (known.requestDigest !== undefined && known.requestDigest !== requestDigest)
      )
        throw new Error(
          `coordination tools: operation ${JSON.stringify(operationId)} already names a different request`,
        )
      await running.get(operationId)
      return receipt()
    }
    const identity = { operationId, kind, workerId }
    const record = (outcome: Pick<OperatorReceipt, 'state' | 'outcome'>) =>
      operations.set(operationId, {
        requestDigest,
        receipt: { ...identity, ...outcome, at: Date.now() },
      })
    record({ state: 'unknown', outcome: 'not-recorded' })
    const effect = (async () => {
      try {
        const outcome = await apply(identity, args, ifRevision)
        if (outcome !== undefined) record(outcome)
      } catch (error) {
        // Nothing was attempted, so the same id may be used again.
        operations.delete(operationId)
        throw error
      } finally {
        running.delete(operationId)
      }
    })()
    running.set(operationId, effect)
    await effect
    return receipt()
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
          return {
            operation: operations.get(str(args.operationId, 'operationId'))?.receipt ?? null,
          }
        const observed = obj(await tool.handler(raw))
        const live = new Map(nodes().map((node) => [node.id, node]))
        const revised = <T extends Record<string, unknown>>(row: T): T => {
          const node = typeof row.id === 'string' ? live.get(row.id) : undefined
          return node === undefined ? row : { ...row, revision: revisionOf(node) }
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
  return { operatorTool }
}
