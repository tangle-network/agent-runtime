import type { Settled } from '../../runtime'
import { runAbortable } from '../../runtime/supervise/abortable'
import { type BusRecord, createEventBus, type EventBus } from '../../runtime/supervise/event-bus'
import type { InboxReceipt } from '../../runtime/supervise/inbox'
import type { ParkedMessage } from '../../runtime/supervise/parked-messages'
import { createPeerMailbox, type PeerMailbox } from '../../runtime/supervise/peer-mail'
import { bindScopeParkingDrain } from '../../runtime/supervise/run-parking'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { McpToolDescriptor } from '../server'
import { createCoordinationAnalysis } from './coordination-analysis'
import { mountAnalystsTools } from './coordination-analyst-tools'
import { canonicalFindingEvent } from './coordination-analysts'
import { createAuditTools } from './coordination-audit-tools'
import type {
  CoordinationTools,
  CoordinationToolsOptions,
  SettledWorker,
} from './coordination-contracts'
import { createDownMessages } from './coordination-down-messages'
import type { CoordinationEvent, TurnNotes } from './coordination-events'
import { mountGraphsTools } from './coordination-graph-tools'
import { obj, str } from './coordination-input'
import { createJournalReader } from './coordination-journal-reader'
import { createLeadIntake } from './coordination-lead-intake'
import { managerReentryState } from './coordination-manager-reentry'
import {
  type AcknowledgementEnv,
  acknowledgeDeliveries,
  answerLeadReceipt,
  appendCheckRead,
  createManagerState,
  type ManagerState,
  notifyManagerStop,
} from './coordination-manager-state'
import { createManagerWaiting } from './coordination-manager-waiting'
import { createMapRouting } from './coordination-map-routing'
import { createOperatorOperations } from './coordination-operations'
import { createQuestionLedger } from './coordination-question-ledger'
import { createQuestionTools } from './coordination-question-tools'
import { createJournalReplay, type JournalReplay } from './coordination-replay'
import { createResultTools } from './coordination-result-tools'
import { createRouteRouting } from './coordination-route-routing'
import { createSettlementDrain } from './coordination-settlement-drain'
import { createSpawnAdmission } from './coordination-spawn-admission'
import { createWorkerActions, type WorkerActions } from './coordination-worker-actions'
import { createWorkerObservation } from './coordination-worker-observation'
import { tellWorkerReach } from './coordination-worker-reach'
import { createWorkerSettlement } from './coordination-worker-settlement'
import { cancelWorker, createWorkerTools } from './coordination-worker-tools'
import { createWorkerOutputReader } from './worker-output'

/** Build the driver's MCP tools over a live scope. */
export function createCoordinationTools(opts: CoordinationToolsOptions): CoordinationTools {
  return createCoordinationToolsForManager(opts)
}

/** Internal manager binding; its lifetime fences delivery without cancelling the worker scope. */
export function createCoordinationToolsForManager(
  opts: CoordinationToolsOptions,
  lifetime?: AbortSignal,
): CoordinationTools & {
  readonly externalTools: ReadonlyArray<McpToolDescriptor>
  /** What a running turn hears about its workers before its next wake. */
  readonly turnNotes: TurnNotes
  reserveManagerInput(
    recover: Parameters<ReturnType<typeof createJournalReader>['reserveManagerInput']>[0],
  ): Promise<Array<{ id: string; text: string }>>
  offerManagerInput(id: string, executionId: string): boolean
  attachLeadMessages(append: (text: string) => void): ((written: boolean) => void) | undefined
  /** The lead messages no reader holds, leased until each is answered or released. */
  leaseLeadMessages(): ReadonlyArray<ParkedMessage>
} {
  // The one child→parent pipe. Keep the event-first callback and also pass its exact stamp, so a
  // durable subscriber retains causal sequence, original timestamp, and priority.
  const bus = createEventBus<CoordinationEvent>()
  const questionLedger = createQuestionLedger({ opts, bus })
  const profileTable =
    opts.profiles !== undefined && opts.profiles.size > 0 ? opts.profiles : undefined
  // The manager owns one bounded reader so adjacent/concurrent pages share the immutable
  // content-addressed selection without allowing a caller-supplied blob reference to bypass the
  // worker lookup below.
  const readWorkerOutput = createWorkerOutputReader(opts.blobs)
  const state = createManagerState(opts)
  const ledger: SettledWorker[] = []

  const actions = createWorkerActions(opts.priorJournal)
  const spawnAdmission = createSpawnAdmission({
    opts,
    actions,
    ledger,
    liveWorkerCount: () => liveWorkerCount(),
    freeWorkerSlots: () => freeWorkerSlots(),
    queuedWorkerCount: () => queuedWorkerCount(),
    watchWorker: (id) => watchWorker(id),
    peerMail: () => peerMail,
    projectSettled: (settled, resumed) => projectSettled(settled, resumed),
  })
  const { profileNameByWorker, workerByAssignment, nodeForWorker, workerRouteNames } =
    spawnAdmission
  const { descendantOutRefs, projectSettled } = createWorkerSettlement({ opts, nodeForWorker })

  const leadReceipts = new Map<string, (receipt: InboxReceipt) => void>()
  const intake = createLeadIntake({ opts, bus, leadReceipts })
  const analysis = createCoordinationAnalysis({
    leadReceipts,
    opts,
    ledger,
    bus,
    profileNameByWorker,
    watchWorker: (id) => watchWorker(id),
    liveWorkerIdNamed: spawnAdmission.liveWorkerIdNamed,
    messages: () => messages,
    ready: () => ready(),
    ensureDrain: () => waiting.ensureDrain(),
  })
  const repeatQuestions = createQuestionRepeats(opts, bus, lifetime)
  const replayResumeEvents = createResumeReplay({ opts, bus, ledger, analysis, projectSettled })
  const listQuestion = ({ event }: BusRecord<CoordinationEvent>): void => {
    if (event.type === 'question') questionLedger.listQuestion(event.question)
  }
  // A question is listed before the product's hook, which may answer while it is being called, and
  // after the log. A caller with `onEvent` alone may answer there.
  if (!opts.observeQuestion) bus.subscribe(listQuestion)
  if (opts.onEvent) {
    const cb = opts.onEvent
    bus.subscribe((rec) => cb(rec.event, rec))
  }
  if (opts.observeQuestion) {
    const cb = opts.observeQuestion
    bus.subscribe(listQuestion)
    bus.subscribe((rec) => (rec.event.type === 'question' ? cb(rec.event, rec) : undefined))
  }
  // The flow start hook: a flow's entries are spawned once, when the coordination opens and
  // before the manager's first turn, after any replayed settlements are published.
  const ready = async (): Promise<void> => {
    repeatQuestions()
    await replayResumeEvents()
    await intake.retryToolOutcomes()
    if (opts.routeFlow !== undefined) await routes.start()
  }
  // A steer the manager read in its journal is delivered to this attempt, as a wake delivers it,
  // and its sender hears so now: us-legal-exploits-20261103d's root was refused submit_result for
  // six steers it had read, and agent-learning-notes-20261109a's root read eight in one 4 h turn
  // that ended by time limit, so the turn-end acknowledgement told every sender not_live.
  const journal = createJournalReader({
    opts,
    bus,
    readSteer: (seq, stage, inputExecutionId) => {
      const record = bus.take?.(seq)
      if (record === undefined) return
      const delivery = { record, attempt: state.driverAttempt, acknowledged: false }
      state.deliveries.push(delivery)
      answerLeadReceipt({ opts, state, leadReceipts }, delivery, stage, inputExecutionId)
    },
    answerSteer: (seq, receipt) => {
      const record = bus.take?.(seq)
      if (record === undefined) return
      // A failed receipt proves no delivery, so this turn's log does not claim one.
      if (receipt.status !== 'failed')
        state.deliveries.push({ record, attempt: state.driverAttempt, acknowledged: false })
      const { event } = record
      const messageId = event.type === 'lead-message' ? event.message.messageId : undefined
      if (messageId === undefined) return
      const sender = leadReceipts.get(messageId)
      leadReceipts.delete(messageId)
      try {
        sender?.(receipt)
      } catch {
        // A sender's receipt handler cannot change what this manager processed.
      }
    },
  })
  const ackEnv: AcknowledgementEnv = { opts, bus, state, leadReceipts }

  const replay = createJournalReplay(opts.scope.resume?.order, () => routes.isEnded())
  const { maps, routes } = createFlowRouting({
    opts,
    bus,
    spawnAdmission,
    replay,
    settleCommitted: (id) => settlements.settleCommitted(id),
    stop: (why) => {
      state.stopped = true
      state.reason = why
      notifyManagerStop(state, opts)
    },
  })
  const settlements = createSettlementDrain({
    opts,
    ledger,
    unwatchWorker: (id) => unwatchWorker(id),
    bus,
    analysis,
    maps,
    routes,
    replay,
    workerRouteNames,
    projectSettled,
  })
  const messages = createDownMessages({ opts, bus, actions, lifetime })
  const peerMail = createPeerMail(opts, bus)
  registerChildQuestionInbox(opts, questionLedger, workerByAssignment, nodeForWorker)
  const workers = createWorkerObservation({
    opts,
    ledger,
    flushedAnalystRuns: analysis.flushedAnalystRuns,
    bus,
    deadlineNoticeDelivered: () => state.deadlineNoticeDelivered,
    leadPublishing: () => intake.leadPublishing(),
  })
  const { liveWorkerCount, queuedWorkerCount, freeWorkerSlots, watchWorker, unwatchWorker } =
    workers
  tellWorkerReach({ opts, bus, messages, lifetime })
  const waiting = createManagerWaiting({
    opts,
    bus,
    state,
    ledger,
    workers,
    settlements,
    routes,
    ready,
    nodeForWorker,
    leadPublishing: () => intake.leadPublishing(),
    openReceiptCount: () => intake.openReceiptCount(),
  })
  // A driver awaiting its wake still owns settlement handling (analysts, maps, route gates), tool
  // receipts and lead publishes; parking waits for them. A harness manager binds its own later.
  bindScopeParkingDrain(
    opts.scope,
    intake.retryToolOutcomes,
    () =>
      !settlements.isBusy() &&
      !routes.isDeciding() &&
      intake.openReceiptCount() === 0 &&
      bus.pending(['tool-outcome']) === 0 &&
      intake.leadPublishing() === 0,
  )

  const { operatorTool, cancel } = createOperatorOperations({
    opts,
    bus,
    actions,
    questions: questionLedger.questions,
    steerWorker: messages.steerWorker,
    cancelWorker: (workerId, reason, operation) =>
      cancelWorker({ opts, spawn: spawnAdmission, actions }, workerId, reason, operation),
    timed: (tool) => timeCoordinationTool(bus, tool),
  })

  const parts: ManagerParts = {
    opts,
    bus,
    actions,
    state,
    ledger,
    questionLedger,
    spawnAdmission,
    analysis,
    settlements,
    messages,
    workers,
    waiting,
    intake,
    journal,
    peerMail,
    ackEnv,
    profileTable,
    readWorkerOutput,
    descendantOutRefs,
    cancel,
    ready,
  }
  const tools = assembleTools(parts)
  const inspectJournal = async (raw: unknown) => journal.readJournal(raw, false)
  const externalTools = tools.map((tool) =>
    tool.name === 'read_journal'
      ? timeCoordinationTool(bus, {
          ...tool,
          handler: opts.peerAudit
            ? withPeerRead(opts.peerAudit, 'read_journal', inspectJournal)
            : inspectJournal,
        })
      : operatorTool(tool),
  )
  return {
    ...managerSurface(parts, tools),
    externalTools,
    turnNotes: waiting.turnNotes,
    async reserveManagerInput(recover) {
      await intake.published()
      return journal.reserveManagerInput(recover)
    },
    offerManagerInput: journal.offerManagerInput,
    attachLeadMessages: journal.attachLeadMessages,
    leaseLeadMessages: journal.leaseLeadMessages,
  }
}

/** Everything the wiring of one manager built; the tool list and the surface read from it. */
type ManagerParts = {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly actions: WorkerActions
  readonly state: ManagerState
  readonly ledger: SettledWorker[]
  readonly questionLedger: ReturnType<typeof createQuestionLedger>
  readonly spawnAdmission: ReturnType<typeof createSpawnAdmission>
  readonly analysis: ReturnType<typeof createCoordinationAnalysis>
  readonly settlements: ReturnType<typeof createSettlementDrain>
  readonly messages: ReturnType<typeof createDownMessages>
  readonly workers: ReturnType<typeof createWorkerObservation>
  readonly waiting: ReturnType<typeof createManagerWaiting>
  readonly intake: ReturnType<typeof createLeadIntake>
  readonly journal: ReturnType<typeof createJournalReader>
  readonly peerMail: PeerMailbox | undefined
  readonly ackEnv: AcknowledgementEnv
  readonly profileTable: CoordinationToolsOptions['profiles']
  readonly readWorkerOutput: ReturnType<typeof createWorkerOutputReader>
  readonly descendantOutRefs: ReadonlySet<string>
  readonly cancel: ReturnType<typeof createOperatorOperations>['cancel']
  readonly ready: () => Promise<void>
}

/** The manager's tools in registration order, with peer audit and the graph and analyst mounts. */
function assembleTools(parts: ManagerParts): McpToolDescriptor[] {
  const {
    opts,
    bus,
    actions,
    state,
    ledger,
    questionLedger,
    spawnAdmission,
    analysis,
    messages,
    workers,
    journal,
    ackEnv,
    profileTable,
    readWorkerOutput,
    descendantOutRefs,
    cancel,
  } = parts
  const { admitSpawn, nodeForWorker } = spawnAdmission
  const tools: McpToolDescriptor[] = [
    ...createWorkerTools({
      opts,
      profileTable,
      spawn: spawnAdmission,
      actions,
      workers,
      descendantOutRefs,
      readWorkerOutput,
      redactJournalEvent: journal.redactJournalEvent,
      steerWorker: messages.steerWorker,
      cancel,
    }),
    ...createQuestionTools({ questionLedger, messages }),
    ...createResultTools({
      opts,
      bus,
      state,
      workers,
      questionLedger,
      acknowledge: (targets, by) => acknowledgeDeliveries(ackEnv, targets, by),
    }),
    ...createAuditTools({
      opts,
      blockedReports: state.blockedReports,
      readJournal: journal.readJournal,
    }),
  ]

  if (opts.peerAudit) {
    mountPeerAudit({
      opts: { ...opts, peerAudit: opts.peerAudit },
      tools,
      readJournal: journal.readJournal,
    })
  }
  mountGraphsTools({ opts, tools, admitSpawn })
  mountAnalystsTools({
    opts,
    tools,
    ledger,
    nodeForWorker,
    analystMenu: analysis.analystMenu,
    analystRunContext: analysis.analystRunContext,
    defineAnalyst: analysis.defineAnalyst,
  })
  return tools.map((tool) => timeCoordinationTool(bus, tool))
}

/** Record handler duration for every coordination tool call without changing its result. */
function timeCoordinationTool(
  bus: EventBus<CoordinationEvent>,
  tool: McpToolDescriptor,
): McpToolDescriptor {
  return {
    ...tool,
    handler: async (raw) => {
      const receivedAt = Date.now()
      try {
        const value = await tool.handler(raw)
        await recordToolTiming(bus, tool.name, receivedAt, { value })
        return value
      } catch (error) {
        await recordToolTiming(bus, tool.name, receivedAt, { error })
        throw error
      }
    },
  }
}

/**
 * The code of a refusal a tool returned as its result, or `undefined`. Coordination tools state a
 * refusal they can explain as a value whose top-level `error` is a string code (`invalid-profile`,
 * `budget-exhausted`, `preflight-refused`, …), so the call succeeded as transport and failed as a
 * request; its timing record says so instead of recording it as a success.
 */
function refusalCode(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const error = (value as { readonly error?: unknown }).error
  return typeof error === 'string' && error.length > 0 ? error : undefined
}

async function recordToolTiming(
  bus: EventBus<CoordinationEvent>,
  tool: string,
  receivedAt: number,
  outcome: { readonly value: unknown } | { readonly error: unknown },
): Promise<void> {
  const refused = 'value' in outcome ? refusalCode(outcome.value) : undefined
  try {
    await bus.publish(
      {
        type: 'tool-timing',
        call: {
          tool,
          receivedAt,
          elapsedMs: Math.max(0, Date.now() - receivedAt),
          responseBytes: responseUtf8Bytes(
            'value' in outcome ? outcome.value : errorText(outcome.error),
          ),
          ok: 'value' in outcome && refused === undefined,
          ...(refused === undefined ? {} : { refused }),
        },
      },
      { queue: false },
    )
  } catch (error) {
    console.error('Runtime could not record coordination tool timing', {
      tool,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function responseUtf8Bytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value)
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? 'null')
  } catch {
    return Buffer.byteLength(String(value))
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function managerSurface(parts: ManagerParts, tools: McpToolDescriptor[]): CoordinationTools {
  const {
    opts,
    bus,
    state,
    ledger,
    questionLedger,
    spawnAdmission,
    analysis,
    settlements,
    messages,
    workers,
    waiting,
    intake,
    journal,
    peerMail,
    ackEnv,
    ready,
  } = parts
  return {
    tools,
    ready,
    history: () => bus.history(),
    raiseFinding: (finding) =>
      bus
        .publish({ type: 'finding', finding: canonicalFindingEvent(finding) })
        .then(() => undefined),
    steerWorker: messages.steerWorker,
    stats: () =>
      opts.preflightSpawn === undefined
        ? bus.stats()
        : { ...bus.stats(), preflight: { ...spawnAdmission.preflightCounts } },
    isStopped: () => state.stopped,
    stopReason: () => state.reason,
    submittedResult: () => state.submitted,
    settled: () => ledger,
    questions: () => questionLedger.questions,
    escalations: () => questionLedger.escalations,
    definedAnalysts: () => analysis.definedAnalysts,
    drainResolved: async () => {
      await intake.retryToolOutcomes()
      return settlements.drainResolved()
    },
    finishAnalysis: analysis.finishAnalysis,
    abortWorker: spawnAdmission.abortWorker,
    beginDriverAttempt: (attempt) => {
      state.driverAttempt = attempt
    },
    endDriverAttempt: async (outcome) => {
      const attempt = state.driverAttempt
      if (outcome === 'completed') {
        await acknowledgeDeliveries(
          ackEnv,
          state.deliveries.filter((delivery) => delivery.attempt === attempt),
          'turn-completed',
        )
      }
    },
    hasOpenWork: waiting.hasOpenWork,
    awaitWake: waiting.awaitWake,
    awaitSettlement: waiting.awaitSettlement,
    receiveLeadMessage: intake.receiveLeadMessage,
    queuedLeadMessages: () => bus.queued(['lead-message']).map((record) => record.seq),
    awaitLeadMessage: (signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        const done = (): void => {
          unsubscribe()
          signal.removeEventListener('abort', done)
          resolve()
        }
        const unsubscribe = bus.onQueued((record) => {
          if (record.event.type === 'lead-message') done()
        })
        signal.addEventListener('abort', done, { once: true })
      }),
    openToolReceipt: intake.openToolReceipt,
    settleToolReceipt: intake.settleToolReceipt,
    reentryState: () =>
      managerReentryState({
        opts,
        ledger,
        deliveries: state.deliveries,
        priorJournal: journal.priorJournal,
        bus,
        journal,
        openWork: workers.openWork,
        driverAttempt: state.driverAttempt,
        lastRejection: state.lastRejection,
      }),
    blocked: () => [...state.blockedReports],
    checkReads: () => state.checkReads,
    recordCheckRead: (read) => appendCheckRead(state, read),
    ...(peerMail ? { peerMail } : {}),
  }
}

/** The map and route schedulers of one manager, which share the nodes of a prior process's spawns. */
function createFlowRouting({
  opts,
  bus,
  spawnAdmission,
  replay,
  settleCommitted,
  stop,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly spawnAdmission: ReturnType<typeof createSpawnAdmission>
  readonly replay: JournalReplay
  readonly settleCommitted: (id: string) => void
  readonly stop: (reason: string) => void
}) {
  const { profileNameByWorker, resolveContinuity, admitSpawn } = spawnAdmission
  // Committed runtime spawns of a prior process, by node. They stay out of `profileNameByWorker`,
  // so they are never resume targets, but their replayed settles route and expand as live ones do.
  const committedNodes = new Map<string, string>()
  const nodeOf = (id: string) => profileNameByWorker.get(id) ?? committedNodes.get(id)
  const settleNode = (id: string, node: string): void => {
    committedNodes.set(id, node)
    settleCommitted(id)
  }
  const maps = createMapRouting({
    opts,
    bus,
    admitSpawn: (input) => admitSpawn(input),
    nodeOf,
    settleCommitted: settleNode,
    endInDoubt: (node, source) => routes.endInDoubt(node, source),
  })
  const routes = createRouteRouting({
    opts,
    bus,
    admitSpawn: (input) => admitSpawn(input),
    resolveContinuity,
    nodeOf,
    settleCommitted: settleNode,
    replay,
    stop,
  })
  return { maps, routes }
}

// The sibling channel, when this run enabled it. Publishing is record-only (`queue: false`) for
// the same reason a steer is: the parent audits and can stop a thread, but peer traffic must not
// enter the queue a wake delivers — a busy channel would otherwise bury the settlements and
// questions a wake exists to deliver.
function createPeerMail(
  opts: CoordinationToolsOptions,
  bus: ReturnType<typeof createEventBus<CoordinationEvent>>,
): PeerMailbox | undefined {
  return opts.peerMail
    ? createPeerMailbox({
        scope: opts.scope,
        publish: (mail) =>
          bus.publish({ type: 'mail', mail }, { queue: false }).then(() => undefined),
        ...(opts.peerMail.limits ? { limits: opts.peerMail.limits } : {}),
      })
    : undefined
}

// magnetar-rust-20261017c dropped 8 escalations from nested leads with 'no parent inbox': no path
// carried a child manager's question to the manager that spawned it.
function registerChildQuestionInbox(
  opts: CoordinationToolsOptions,
  { raiseQuestion }: ReturnType<typeof createQuestionLedger>,
  workerByAssignment: ReadonlyMap<string, string>,
  nodeForWorker: (id: string) => unknown,
): void {
  opts.onChildQuestionInbox?.(async (assignmentId, asked) => {
    const workerId = workerByAssignment.get(assignmentId)
    if (workerId === undefined || nodeForWorker(workerId) === undefined) {
      return {
        delivered: false,
        reason: `the parent manager has no worker for assignment ${JSON.stringify(assignmentId)}`,
      }
    }
    const record = await raiseQuestion({
      from: workerId,
      askedAs: asked.id,
      level: asked.level,
      question: asked.question,
      reason: asked.reason,
      ...(asked.options ? { options: asked.options } : {}),
      urgency: asked.urgency,
    })
    return { delivered: true, to: `parent manager question ${record.id}` }
  })
}

/**
 * Let `observe_agent` and `read_journal` read a peer root's own record when the run enables peer
 * audit, then register this manager's tools with the peer registry. Mutates the two tools in place.
 */
function mountPeerAudit({
  opts,
  tools,
  readJournal,
}: {
  readonly opts: CoordinationToolsOptions & {
    readonly peerAudit: NonNullable<CoordinationToolsOptions['peerAudit']>
  }
  readonly tools: McpToolDescriptor[]
  readonly readJournal: (raw: unknown, trackOwnRead?: boolean) => unknown
}): void {
  for (const tool of tools) {
    if (tool.name !== 'observe_agent' && tool.name !== 'read_journal') continue
    const ownHandler = tool.handler
    const name = tool.name
    const schema = tool.inputSchema as { properties?: Record<string, unknown> }
    schema.properties = {
      ...schema.properties,
      peerId: {
        type: 'string',
        description:
          "Read a peer root's own record, using its workerId from read_mail.peers. Read-only; omit for your own tree.",
      },
    }
    tool.handler = withPeerRead(opts.peerAudit, name, ownHandler)
  }
  // A peer read must not claim that this manager has consumed its own journal.
  opts.peerAudit.register(
    opts.scope.view.root,
    tools.map((tool) =>
      tool.name === 'read_journal'
        ? { ...tool, handler: async (raw) => readJournal(raw, false) }
        : tool,
    ),
  )
}

function withPeerRead(
  peerAudit: NonNullable<CoordinationToolsOptions['peerAudit']>,
  name: 'observe_agent' | 'read_journal',
  ownHandler: McpToolDescriptor['handler'],
): McpToolDescriptor['handler'] {
  return async (raw) => {
    const args = obj(raw)
    if (args.peerId === undefined) return ownHandler(raw)
    const { peerId, ...readArgs } = args
    return peerAudit.read(str(peerId, 'peerId'), name, readArgs)
  }
}

/**
 * Seed the settled ledger from a resumed scope and own the replay of its events onto the bus.
 * Replayed reviews remain findings. They cannot enter the completion pool or recursively
 * trigger another analyst, even when the resumed configuration changes its analyst routes.
 */
function createResumeReplay({
  opts,
  bus,
  ledger,
  analysis,
  projectSettled,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly ledger: SettledWorker[]
  readonly analysis: ReturnType<typeof createCoordinationAnalysis>
  readonly projectSettled: (settled: Settled<unknown>, resumed?: boolean) => SettledWorker
}): () => Promise<void> {
  const { analystRuns, flushedAnalystRuns, analystRunFinding } = analysis
  const resumedWorkers: SettledWorker[] = []
  const resumedFindings: CoordinationEvent[] = []
  for (const s of opts.scope.resume?.settled ?? []) {
    const analyst = analystRuns.get(s.handle.id)
    if (analyst) {
      resumedFindings.push(analystRunFinding(analyst, s))
      analystRuns.delete(s.handle.id)
      flushedAnalystRuns.add(s.handle.id)
      continue
    }
    const worker = projectSettled(s, true)
    resumedWorkers.push(worker)
    ledger.push(worker)
  }
  // A settlement can be durable in the spawn journal while the process dies before the product
  // observer acknowledges it. Opted-in high-level callers replay those events at least once. Keep
  // each frozen event object across an in-process retry so EventBus reuses its exact BusRecord.
  const resumeEvents = opts.replaySettlements
    ? [
        ...resumedWorkers.map((worker) =>
          detachedFrozen<CoordinationEvent>({ type: 'settled', worker }),
        ),
        ...resumedFindings,
      ]
    : []
  let resumeEventIndex = 0
  let readyInFlight: Promise<void> | undefined
  return (): Promise<void> => {
    if (resumeEventIndex >= resumeEvents.length) return Promise.resolve()
    if (readyInFlight) return readyInFlight
    readyInFlight = (async () => {
      while (resumeEventIndex < resumeEvents.length) {
        const event = resumeEvents[resumeEventIndex]
        if (!event) break
        await bus.publish(event)
        resumeEventIndex += 1
      }
    })().finally(() => {
      readyInFlight = undefined
    })
    return readyInFlight
  }
}

/**
 * Call the product's hook again, once per process, for every undecided question a prior process
 * logged: it may have died before the hook saw the question. The calls start in log order, and
 * nothing waits for one or fails with it, because a hook may hold its call until a person answers.
 * One that throws leaves its question undecided, and the next resume calls it again. One still open
 * when the manager ends is left alone: the run may be settled, and its directory gone.
 */
function createQuestionRepeats(
  opts: CoordinationToolsOptions,
  bus: EventBus<CoordinationEvent>,
  lifetime: AbortSignal | undefined,
): () => void {
  const { observeQuestion } = opts
  const repeat = async (row: QuestionRow): Promise<void> => {
    const ended = lifetime ?? opts.scope.signal
    try {
      await runAbortable(async () => observeQuestion?.(row.event, row), ended, 'the manager ended')
    } catch (error) {
      if (ended.aborted) return
      const { id, from, urgency } = row.event.question
      const reason = `the product's hook failed when a resumed run showed the question again: ${errorText(error)}`
      const escalation = { questionId: id, from, urgency, delivered: false, reason, at: Date.now() }
      await bus.publish({ type: 'escalation', escalation }, { queue: false }).catch(() => {
        console.error('Runtime could not show a question again', { questionId: id, reason })
      })
    }
  }
  let rows = observeQuestion === undefined ? [] : undecidedQuestions(opts)
  return () => {
    const due = rows
    rows = []
    for (const row of due) void repeat(row)
  }
}

type QuestionRow = BusRecord<Extract<CoordinationEvent, { type: 'question' }>>

const isQuestionRow = (row: BusRecord<CoordinationEvent>): row is QuestionRow =>
  row.event.type === 'question'

/** The logged row of every question still undecided, with the event id its first call had. */
function undecidedQuestions({
  priorQuestions,
  priorJournal,
}: CoordinationToolsOptions): QuestionRow[] {
  const undecided = new Set(
    priorQuestions
      ?.filter(({ status }) => status === 'open' || status === 'escalated')
      .map(({ id }) => id),
  )
  const rows = new Map<string, QuestionRow>()
  for (const row of priorJournal ?? [])
    if (isQuestionRow(row) && undecided.has(row.event.question.id))
      rows.set(row.event.question.id, row)
  return [...rows.values()]
}
