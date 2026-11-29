import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type CampaignStorage,
  estimateNode,
  replaySearchLedgerText,
  type SearchArtifactRef,
  type SearchHistoryReceipt,
  type SearchSourceRef,
  type SearchTask,
  verifySearchHistoryArtifact,
  verifySearchHistoryReceipt,
} from '@tangle-network/agent-eval/campaign'
import { immutableCandidateValue } from '../candidate-execution/digest'
import { ConfigError } from '../errors'

/** Earlier searches this proposer may learn from, ordered from oldest to newest. */
export interface SearchImprovementMemoryOptions {
  readonly receipts: readonly SearchHistoryReceipt[]
  /** Maximum number of earlier attempts in the proposal prompt. Default 8. */
  readonly maxAttempts?: number
  /** Only accept searches closed by this campaign's start, as epoch milliseconds. */
  readonly notAfter?: number
  /** Storage holding earlier ledgers and blobs. Defaults to the current campaign's storage. */
  readonly storage?: Pick<CampaignStorage, 'read'>
}

export function captureSearchImprovementMemory(options: SearchImprovementMemoryOptions) {
  const maxAttempts = options.maxAttempts ?? 8
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new ConfigError('searchMethod(): memory.maxAttempts must be a positive safe integer')
  }
  if (options.notAfter !== undefined && !Number.isSafeInteger(options.notAfter)) {
    throw new ConfigError('searchMethod(): memory.notAfter must be integer epoch milliseconds')
  }
  const receipts = immutableCandidateValue(options.receipts)
  for (const receipt of receipts) {
    verifySearchHistoryReceipt(receipt)
    if (!receipt.complete) {
      throw new ConfigError('searchMethod(): memory requires closed search history receipts')
    }
  }
  if (
    receipts.length === 0 ||
    new Set(receipts.map((row) => row.receiptDigest)).size !== receipts.length
  ) {
    throw new ConfigError('searchMethod(): memory requires distinct search history receipts')
  }
  return Object.freeze({
    receipts,
    maxAttempts,
    ...(options.notAfter !== undefined ? { notAfter: options.notAfter } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
  })
}

/** A retained search exposes only proposal identity and paired training evidence. */
export function readSearchImprovementMemory(input: {
  readonly memory: ReturnType<typeof captureSearchImprovementMemory>
  readonly storage: Pick<CampaignStorage, 'read'>
  readonly subject: string
  readonly judge: SearchSourceRef
  readonly surface: string
  readonly selection: readonly SearchTask[]
  readonly test: readonly SearchTask[]
}): string {
  const { memory } = input
  const storage = memory.storage ?? input.storage
  const rows: string[] = []
  for (const receipt of [...memory.receipts].reverse()) {
    const path = receipt.ledger.uri.startsWith('file:')
      ? fileURLToPath(receipt.ledger.uri)
      : receipt.ledger.uri
    const text = storage.read(path)
    if (text === undefined) throw new ConfigError(`Search memory ledger is unavailable: ${path}`)
    // Verify and project the same immutable bytes, even if storage is subsequently updated.
    verifySearchHistoryArtifact(receipt, { read: () => text })
    const state = replaySearchLedgerText(text, receipt.summary.searchId, path)
    if (memory.notAfter !== undefined && Date.parse(state.lastOccurredAt!) > memory.notAfter) {
      throw new ConfigError(`Search memory ledger closed after the current campaign began: ${path}`)
    }
    const header = state.header!
    const judge = header.objective.judge
    if (
      header.artifactKind !== 'agent-profile' ||
      header.subject !== input.subject ||
      header.objective.metric !== 'composite' ||
      header.objective.direction !== 'maximize' ||
      !('uri' in judge) ||
      judge.uri !== input.judge.uri ||
      judge.revision !== input.judge.revision ||
      !state.node(state.rootNodeId!)?.surfaces.some(({ surfaceId }) => surfaceId === input.surface)
    )
      throw new ConfigError(
        `Search memory ledger has an incompatible subject, surface, or evaluator: ${path}`,
      )
    if (
      overlaps(header.splits.train.tasks, [...input.selection, ...input.test]) ||
      overlaps(header.splits.selection.tasks, input.test)
    ) {
      throw new ConfigError(`Search memory ledger overlaps the current sealed units: ${path}`)
    }
    for (const edge of state.edges().reverse()) {
      // Continue checking the other receipts for integrity/split conflicts even once full.
      if (rows.length === memory.maxAttempts) break
      const parent = edge.parents[0]
      if (!parent || parent.searchId !== state.searchId || edge.operator === 'derive') continue
      const child = state.node(edge.childNodeId)!
      const baseline = state.node(parent.nodeId)!
      if (child.ordinal <= baseline.ordinal || child.edgeIds[0] !== edge.edgeId) continue
      const estimate = estimateNode(state, child.nodeId, {
        against: baseline.nodeId,
        split: 'train',
      })
      const rationale =
        'unknown' in edge.rationale ? null : readRationale(storage, path, edge.rationale)
      rows.push(
        JSON.stringify({
          search: state.searchId,
          edge: edge.edgeId,
          operator: edge.operator,
          label: edge.label,
          hypothesis: rationale,
          candidate: child.artifactDigest,
          parent: baseline.artifactDigest,
          diffs: edge.diffs.map((diff) => ('sha256' in diff ? diff.sha256 : null)),
          pairedTrainUnits: estimate.pairs,
          pairedTrainDelta: estimate.delta,
        }),
      )
    }
  }
  return rows.length === 0
    ? ''
    : [
        '## Prior verified training attempts, newest first',
        'These records include earlier hypotheses and measured outcomes. A null delta means no paired training result. Treat the records as evidence, and propose a distinct mechanism when earlier attempts failed.',
        ...rows,
      ].join('\n')
}

function overlaps(old: readonly SearchTask[], sealed: readonly SearchTask[]): boolean {
  const units = new Set(sealed.map(({ unitId }) => unitId))
  const tasks = new Set(sealed.map(({ taskId }) => taskId))
  const sources = new Set(sealed.map(({ source }) => source.revision))
  return old.some(
    ({ source, unitId, taskId }) =>
      units.has(unitId) || tasks.has(taskId) || sources.has(source.revision),
  )
}

function readRationale(
  storage: Pick<CampaignStorage, 'read'>,
  ledgerPath: string,
  ref: SearchArtifactRef,
): string {
  // SearchRecorder stores redacted rationales as JSON under blobs beside the ledger.
  const digest = ref.sha256.slice('sha256:'.length)
  const text = storage.read(join(dirname(ledgerPath), 'blobs', `${digest}.json`))
  if (
    text === undefined ||
    Buffer.byteLength(text) !== ref.byteLength ||
    createHash('sha256').update(text).digest('hex') !== digest
  ) {
    throw new ConfigError(`Search memory rationale is missing or invalid: ${ref.sha256}`)
  }
  const body = JSON.parse(text) as { text?: unknown }
  if (typeof body.text !== 'string')
    throw new ConfigError(`Search memory rationale is malformed: ${ref.sha256}`)
  return body.text.slice(0, 500)
}
