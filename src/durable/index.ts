/**
 * `/durable` — the chat turn envelope and the records of a supervised run
 * directory. It does not own execution recovery.
 *
 * - Turn envelope: `handleChatTurn` frames one chat turn (NDJSON, `session.run.*`,
 *   persist / post-process / trace-flush hook order) and `deriveExecutionId`
 *   names it. Agent App's `/chat-routes` composes both and owns buffered turn
 *   events, replay, running-turn claims and route persistence.
 * - Run directory: `supervisePursuit` is the operator entrypoint that owns one
 *   directory for a `supervise()` run. It holds `supervise.lock`
 *   (`acquireRunDirectoryLock`), writes `result.json` or `failure.json`
 *   (`readSettleRecord`, `readFailureRecord`), and gives the run a cross-run
 *   pursuit identity, `fork` lineage and judged `versions`.
 *   `superviseGraphPursuit` owns a directory the same way for a `runGraph`
 *   run. Products do not use either for durability; they use Agent App turns.
 * - Observation: `FileObserverJournal` is the tamper-evident third-person
 *   history of one execution, and `projectPursuit` is a rebuildable read model
 *   over it. It carries identities, usage, cost provenance, timing and receipts.
 *   It owns no execution or coordination semantics.
 * - `discoverDurableSupervisionRun` and `readRootStream` read an existing
 *   directory without knowing its identities; `runEvidence` bounds what each node did.
 *
 * Execution recovery belongs to `/kernel`. That covers retained provider runs
 * (`startRetainedRun`, `recoverRetainedRun`, `reconnectRetainedRun`), the spawn
 * journal that `supervise` replays, and shared-SQL ownership
 * (`createFencedSqlRunContext`). See `docs/durability.md` for the full owner map.
 */

export type { AnalyzeOnSettleRoute } from '../mcp/tools/coordination-analysts'
export type { WorkerWatchOptions } from '../mcp/tools/coordination-events'
export type { MapOnSettleRoute } from '../mcp/tools/coordination-map-contracts'
export type {
  AuthorizedDownMessage,
  ContinuityMode,
  DownMessageAuthorizationInput,
} from '../mcp/tools/coordination-messages'
export type {
  EscalateQuestion,
  QuestionEscalationOutcome,
} from '../mcp/tools/coordination-questions'
export type {
  CoordinationHttpAudit,
  CoordinationRejectReason,
} from '../runtime/supervise/coordination-http'
export type {
  CoordinationAuthentication,
  CoordinationPublicAddress,
  CoordinationReadAccess,
  CoordinationTransportOptions,
} from '../runtime/supervise/coordination-mcp'
export type { DeadlineCheckIn } from '../runtime/supervise/deadline'
export type { RetainedPendingCause } from '../runtime/supervise/retained-executor'
export {
  type RootStreamRecord,
  readRootStream,
  readRootStreamReceipt,
} from '../runtime/supervise/root-stream'
export type {
  ParkedRun,
  RunParkingPolicy,
  RunParkingRecord,
} from '../runtime/supervise/run-parking'
export { RunParkedError, readRunParking } from '../runtime/supervise/run-parking'
export type {
  SeatSelection,
  SeatSelectionInput,
  SelectSeat,
  UseProfilePrimarySeat,
} from '../runtime/supervise/seat-chain'
export type {
  AuthorizedSpawn,
  AuthorizedSpawnContext,
} from '../runtime/supervise/supervise-options'
export type {
  DriveHarnessOwnerContext,
  ResolveDriveHarness,
} from '../runtime/supervise/supervisor-agent-contracts'
export type { ManagerWakePolicy } from '../runtime/supervise/wake'
export type { WorkerSlots } from '../runtime/supervise/worker-slots'
export type { ToolLoopCompactionOptions } from '../runtime/tool-loop'
export type {
  RuntimeDecisionEvidenceRef,
  RuntimeDecisionKind,
  RuntimeDecisionPoint,
} from '../runtime-hooks'
export type {
  ChatStreamEvent,
  ChatTurnHooks,
  ChatTurnIdentity,
  ChatTurnProducer,
  ChatTurnResult,
  RunChatTurnInput,
} from './chat-engine'
export { handleChatTurn } from './chat-engine'
export {
  type DerivationBudgetRefused,
  type DerivationCallOptions,
  type DerivationClaimOutcome,
  type DerivationDone,
  type DerivationFailed,
  DerivationFailure,
  type DerivationFailureKind,
  type DerivationFailureRecord,
  type DerivationHeldClaim,
  type DerivationInput,
  type DerivationJson,
  type DerivationLedger,
  type DerivationLedgerOptions,
  type DerivationLineage,
  type DerivationObject,
  type DerivationOutcome,
  type DerivationPending,
  type DerivationRecord,
  type DerivationRequest,
  type DerivationRetryPolicy,
  type DerivationRun,
  type DerivationRunContext,
  type DerivationRunResult,
  type DerivationSuperseded,
  type DerivationTransform,
  type DerivationTransformKind,
  DerivationValidationError,
  derivationKey,
  openDerivationLedger,
} from './derive'
export {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
  type DerivationClaimRow,
  type DerivationClosureOptions,
  type DerivationEdge,
  type DerivationFencedWrite,
  type DerivationInputRole,
  type DerivationOutputRow,
  type DerivationState,
  type DerivationStore,
  type PostgresDerivationStoreOptions,
  type PostgresListen,
  type SqlDerivationStoreOptions,
  type StoredDerivation,
} from './derive-store'
export { deriveExecutionId } from './execution-handle'
export {
  FileObserverJournal,
  type ObserverJournal,
  type ObserverRecord,
  type ObserverRecordKind,
  observerRecordDigest,
} from './observer-journal'
export {
  type PursuitCostProvenance,
  type PursuitNodeCost,
  type PursuitNodePlatform,
  type PursuitNodeProjection,
  type PursuitNodeTiming,
  type PursuitNodeUsage,
  type PursuitProjection,
  type PursuitRunProjection,
  type PursuitRunTotals,
  type PursuitStatus,
  projectPursuit,
  pursuitRunTotals,
} from './observer-projection'
export type { PursuitObserverDelivery } from './pursuit-observer-delivery'
export {
  assertPursuitVersions,
  type JudgedPursuitVersion,
  type NextPursuitVersion,
  type NextPursuitVersionInput,
  type PursuitVersionChain,
  type PursuitVersionStop,
  type PursuitVersions,
  type SettledPursuitVersion,
  type VersionJudge,
  type VersionVerdict,
} from './pursuit-versions'
export {
  type EnvironmentDeletion,
  type EnvironmentPresence,
  type EnvironmentTarget,
  NoSettleRecordError,
  type ReconciledEnvironment,
  reconcileUnconfirmedTeardowns,
  type UnconfirmedEnvironmentPort,
  type UnconfirmedTeardownReconcile,
  type UnreconciledEnvironment,
} from './reconcile-unconfirmed-teardowns'
export { type RunCancelWithdrawal, withdrawRunCancel } from './run-cancel-withdrawal'
export { type RunEvidence, type RunEvidenceBounds, runEvidence } from './run-evidence'
export { type PursuitFork, RUN_FORK_CORRELATION_KEYS } from './run-fork'
export {
  acquireRunDirectoryLock,
  type RunDirectoryHolderLiveness,
  type RunDirectoryLock,
  RunDirectoryLockedError,
  type RunDirectoryLockHolder,
  readRunDirectoryLock,
  runDirectoryHolderIsLive,
} from './run-lock'
export type { RunReopen } from './run-reopen'
export { type RunState, readRunState } from './run-state'
export { durableRunToolSpans } from './run-tool-spans'
export {
  type DurableFailureRecord,
  readFailureRecord,
  readSettleRecord,
  SettledRunDirectoryError,
} from './settle-record'
export {
  readSpawnJournal,
  type SpawnJournalCursor,
  type SpawnJournalReadOptions,
  type SpawnJournalReadRecord,
  type SpawnJournalReadResult,
} from './spawn-journal/read'
export {
  type SupervisedPursuitResult,
  type SuperviseGraphPursuitOptions,
  SupervisePursuitError,
  type SupervisePursuitOptions,
  superviseGraphPursuit,
  supervisePursuit,
} from './supervise-pursuit'
export {
  type DurableCoordinationStreamIdentity,
  type DurableSupervisionDiscovery,
  discoverDurableSupervisionRun,
} from './supervision-discovery'
