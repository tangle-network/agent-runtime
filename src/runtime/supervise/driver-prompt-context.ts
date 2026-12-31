import { budgetOverspendText } from '../../mcp/tools/coordination-budget'
import type { SettledWorker } from '../../mcp/tools/coordination-contracts'
import { chargedTokens } from '../util'
import type { PriorCoordination } from './coordination-log'
import type { BudgetViolation, NodeSnapshot, ResumedWork, TreeView } from './types'

/** The default chapter-close prompt: the brain summarizes its OWN progress for its future self before
 *  the detailed history is dropped. Emphasis on PENDING work — the part a too-eager chapter-close
 *  loses (the coding-burn counter-finding: closing after one fix leaves integration bugs uncircled). */
export const distillInstruction =
  'CONTEXT COMPACTION. Your detailed turn-by-turn history is about to be discarded to free your context window. Write a COMPLETE, compact handoff note for your future self so you can keep going without it. Cover: (1) what you have accomplished; (2) every worker you spawned and its current status/result; (3) what subtasks remain unfinished, failing, or unverified — be specific and exhaustive here, this is the part you must not lose; (4) your immediate next action. Do not call any tools; respond with the note only.'

/** Factual ground truth for the digest — the live worker roster from Scope plus the delivered-result
 *  ledger, independent of whatever the brain's prose summary captures. */
export function summarizeRoster(view: TreeView, settled: ReadonlyArray<SettledWorker>): string {
  if (view.nodes.length === 0) return 'Workers in current live scope: none yet.'
  const settledById = new Map(settled.map((w) => [w.id, w]))
  const lines = view.nodes.map((node) => formatRosterNode(node, settledById.get(node.id)))
  return `Workers in current live scope (ground truth from the run, ${view.nodes.length} total, ${view.inFlight} in flight):\n${lines.join('\n')}`
}

function formatRosterNode(node: NodeSnapshot, settled?: SettledWorker): string {
  const result =
    settled?.status === 'done'
      ? `, delivered=${settled.valid ?? false}${
          settled.score !== undefined ? `, score=${settled.score}` : ''
        }${settled.outRef ? `, outRef=${settled.outRef}` : ''}`
      : settled?.status === 'down'
        ? `, reason=${settled.reason ?? 'unknown'}`
        : node.outRef
          ? `, outRef=${node.outRef}`
          : ''
  const violation = settled?.budgetViolation ?? node.budgetViolation
  // A worker that settled done past its budget is stopped work, not finished work: say so where
  // the status is read.
  const status =
    node.status === 'done' && violation !== undefined
      ? `done (${budgetStopClause(violation)})`
      : node.status
  const overspend =
    node.status === 'done' || violation === undefined ? '' : `, ${budgetStopClause(violation)}`
  return `- ${node.id}: ${status}, label=${node.label}, runtime=${node.runtime}${result}${overspend}`
}

/** `budget stop: tokens 235,857 of 42,000`: the roster's name for a budget overspend. */
function budgetStopClause(violation: BudgetViolation): string {
  return `budget stop: ${budgetOverspendText(violation)}`
}

/**
 * Every worker the prior process hired and left unsettled, named once by id and label, with its key
 * when it has one. A lead that is not told of a worker hires it again, and the work is paid for
 * twice. Runtime starts analysts itself, so they are no lead's to hire or replace.
 */
function unsettledWorkers(resume: ResumedWork<unknown>) {
  const keys = new Map([...resume.keys].map(([key, prior]) => [prior.id, { key, ...prior }]))
  const open = new Set(resume.reentered.live)
  const replaced = new Set(resume.reentered.replaced)
  const attached: string[] = []
  const inDoubt: string[] = []
  const ended: string[] = []
  for (const node of resume.view.nodes) {
    if (!open.has(node.id)) continue
    const keyed = keys.get(node.id)
    // An unlisted key now belongs to a later worker, which is named in this one's place.
    if (keyed === undefined && /^(?:analyst|key):/.test(node.assignmentId ?? '')) continue
    // Inline work dies with its process, and a worker still in the queue never started. A manager
    // queues again after a seat pause, while its own workers run.
    const gone = keyed
      ? keyed.state === 'down'
      : node.runtime === 'inline' || (node.status === 'queued' && node.ownedTreeRoot === undefined)
    const list = replaced.has(node.id) ? attached : gone ? ended : inDoubt
    list.push(`- ${keyed === undefined ? '' : `${keyed.key} → `}${node.id} (${node.label})`)
  }
  return { attached, inDoubt, ended }
}

const workerSection = (heading: string, workers: ReadonlyArray<string>): string[] =>
  workers.length === 0 ? [] : ['', heading, ...workers]

/** The unsettled workers that may still run elsewhere. Their lead needs them for as long as it runs. */
export function doubtfulWorkerLines(resume: ResumedWork<unknown>): string[] {
  return workerSection(
    'Workers IN DOUBT — a prior process recorded them as started but never recorded a terminal receipt, and this process cannot reach them. They may still run. Do NOT spawn a replacement while one may still run; the same key is refused in any case. Look first for what the worker left, because its work may be done and paid for. Only with evidence that it stopped, and for work you still need, spawn_worker again without that key:',
    unsettledWorkers(resume).inDoubt,
  )
}

/** The unsettled workers that ended. Only a lead's first input names them: later, it may have hired
 *  for their work. */
export function endedWorkerLines(resume: ResumedWork<unknown>): string[] {
  return workerSection(
    'Workers that ended with the prior process, without a result. For work you still need, and that no later worker took over, spawn_worker again, with the same key if one is named:',
    unsettledWorkers(resume).ended,
  )
}

/**
 * The factual context a resumed driver starts from — everything the durable stores prove about
 * the prior process(es): committed settlements, per-key states (completed / in-doubt / failed),
 * re-armed waits, carried-over questions/findings/continuation receipts, and spend already paid.
 * Injected as the brain's first user-context on a resumed run so it continues from unresolved work;
 * old continuation receipts are evidence and are never auto-delivered.
 */
export function resumeBrief(resume: ResumedWork<unknown>, prior?: PriorCoordination): string {
  const lines: string[] = [
    'RESUME: this run continues a prior coordinator process. Its committed work is restored',
    'below and already counts toward the deliverable — do NOT redo it. Continue from the',
    'unresolved work only.',
    '',
    `Committed workers (${resume.settled.length}):`,
  ]
  if (resume.settled.length === 0) lines.push('- none')
  for (const s of resume.settled) {
    lines.push(
      s.kind === 'done'
        ? `- ${s.handle.id} (${s.handle.label}): ${
            s.budgetViolation === undefined
              ? 'done'
              : `done (${budgetStopClause(s.budgetViolation)})`
          }, score=${s.verdict?.score ?? 0}, valid=${s.verdict?.valid ?? false}, outRef=${s.outRef}`
        : `- ${s.handle.id} (${s.handle.label}): down, reason=${s.reason}${
            s.budgetViolation === undefined ? '' : `, ${budgetStopClause(s.budgetViolation)}`
          }`,
    )
  }
  const byState = (state: 'completed' | 'down') =>
    [...resume.keys].filter(([, v]) => v.state === state)
  const completed = byState('completed')
  // A key whose worker left no settlement is named with the workers that ended.
  const failed = byState('down').filter(([, v]) => v.settled !== undefined)
  if (completed.length > 0) {
    lines.push(
      '',
      'COMPLETED keys — spawn_worker with the same key returns the finished result, spending nothing:',
      ...completed.map(([k, v]) => `- ${k} → ${v.id} (${v.label})`),
    )
  }
  lines.push(
    ...workerSection(
      'Recovered workers are attached to this scope. Their results arrive when you are woken; until then message or inspect the original workers, and do NOT spawn replacements:',
      unsettledWorkers(resume).attached,
    ),
    ...endedWorkerLines(resume),
  )
  if (failed.length > 0) {
    lines.push(
      '',
      'Keys whose prior attempt FAILED (settled down) — spawn_worker with the same key retries:',
      ...failed.map(([k, v]) => `- ${k} (prior attempt ${v.id}, ${v.label})`),
    )
  }
  appendPriorCoordination(lines, prior)
  const spent = resume.priorSpend
  lines.push(
    '',
    'Budget the run ALREADY spent before this process (it counts toward the run total):',
    // `charged` is what the token cap debited: newly-presented tokens, not the rolled-up prompt
    // total, which counts a cached prefix again on every turn that reads it. A driver told the
    // rolled-up number would read a cache-heavy resume as near-exhaustion of a cap it has barely
    // touched.
    `- child work: tokens charged=${chargedTokens(spent.childWork.tokens)} (in=${spent.childWork.tokens.input} out=${spent.childWork.tokens.output}), usd=${spent.childWork.usd}, iterations=${spent.childWork.iterations}`,
    `- driver inference: tokens charged=${chargedTokens(spent.driverInference.tokens)} (in=${spent.driverInference.tokens.input} out=${spent.driverInference.tokens.output}), usd=${spent.driverInference.usd}`,
  )
  return lines.join('\n')
}

export function hasPriorCoordination(prior?: PriorCoordination): boolean {
  return (
    prior !== undefined &&
    (prior.questions.length > 0 ||
      prior.findings.length > 0 ||
      prior.continuations.length > 0 ||
      prior.deliveryEvidence.length > 0 ||
      prior.records.length > 0)
  )
}

export function priorCoordinationBrief(prior: PriorCoordination): string {
  const lines = [
    'PRIOR COORDINATION EVIDENCE: this logical supervisor ran in an earlier process.',
    'Use the evidence below as context. Never auto-deliver an old continuation; issue a new',
    'authorized instruction only when current live state still warrants it.',
  ]
  appendPriorCoordination(lines, prior)
  return lines.join('\n')
}

function appendPriorCoordination(lines: string[], prior?: PriorCoordination): void {
  const openQuestions = (prior?.questions ?? []).filter(
    (q) => q.status === 'open' || q.status === 'escalated',
  )
  if (openQuestions.length > 0) {
    lines.push(
      '',
      'Questions carried over, still undecided (answer_question decides them; list_questions shows all):',
      ...openQuestions.map(
        (q) => `- [${q.id}] from=${q.from}, urgency=${q.urgency}: ${q.question}`,
      ),
    )
  }
  if ((prior?.findings.length ?? 0) > 0) {
    lines.push(
      '',
      'Analyst findings from the prior process:',
      ...(prior?.findings ?? []).map(
        (f) => `- ${f.analyst} on ${f.fromWorker}: ${safeJson(f.findings)}`,
      ),
    )
  }
  if ((prior?.continuations.length ?? 0) > 0) {
    const attempts = new Set(
      (prior?.deliveryEvidence ?? [])
        .filter((event) => event.type === 'delivery-attempt')
        .map((event) => event.attempt.receiptId),
    )
    const outcomes = new Map(
      (prior?.deliveryEvidence ?? [])
        .filter((event) => event.type === 'steer' || event.type === 'answer')
        .map(
          (event) =>
            [
              event.down.receiptId,
              event.down.held
                ? 'held-until-start, lost with that process: send it again if it still applies'
                : event.down.outcome,
            ] as const,
        ),
    )
    lines.push(
      '',
      'Authorized continuations committed by the prior process (evidence only; never replayed automatically):',
      ...(prior?.continuations ?? []).map((continuation) => {
        const outcome = outcomes.get(continuation.receiptId)
        const delivery =
          outcome ??
          (attempts.has(continuation.receiptId)
            ? 'unknown-after-crash'
            : 'not-attempted-before-crash')
        return `- receipt=${continuation.receiptId}, ${continuation.kind} → ${continuation.toWorker}, instruction=${continuation.instructionDigest}, delivery=${delivery}`
      }),
    )
  }
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}
