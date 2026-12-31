import { isRecord } from '@tangle-network/agent-core'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { budgetAdmissionStop } from '../../runtime/supervise/driver-budget-guards'
import { errMessage } from '../../runtime/supervise/error-message'
import type { EventBus } from '../../runtime/supervise/event-bus'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import { workerTraceAnalysisStore } from '../../runtime/supervise/trace-evidence'
import { analystRunContext } from './coordination-analysis'
import { type AnalystFindingEvent, canonicalFindingEvent } from './coordination-analysts'
import type { CoordinationToolsOptions, SettledWorker } from './coordination-contracts'
import type { CoordinationEvent } from './coordination-events'
import type { RouteFlowEvent } from './coordination-route-contracts'

type Attempt = Extract<RouteFlowEvent, { kind: 'analysis-attempt' }>
type Outcome =
  | { readonly analysis: AnalystFindingEvent & { readonly traceRef: string } }
  | { readonly reason: string; readonly code?: string }

/** A committed finding can be reused. A committed dispatch intent cannot authorize another call. */
export function createFlowAnalysis(
  opts: CoordinationToolsOptions,
  bus: EventBus<CoordinationEvent>,
) {
  const attempts = new Map<string, Attempt>()
  const findings = new Map<string, AnalystFindingEvent>()
  for (const { event } of opts.priorJournal ?? []) {
    if (event.type === 'route' && event.route.kind === 'analysis-attempt') {
      recordExact(attempts, event.route.assignmentId, event.route)
    } else if (event.type === 'finding' && event.finding.assignmentId?.startsWith('flow-lens:')) {
      recordExact(findings, event.finding.assignmentId, event.finding)
    }
  }
  return async (edge: string, analyst: string, worker: SettledWorker): Promise<Outcome> => {
    const assignmentId = `flow-lens:${canonicalCandidateDigest({ edge, worker: worker.id })}`
    const attempt = attempts.get(assignmentId)
    const prior = findings.get(assignmentId)
    // A committed source on a resumed flow must have a preceding entry/route publication.
    // Without prior coordination the absent attempt cannot distinguish unstarted from dispatched.
    if (worker.resumed && opts.priorJournal === undefined) {
      return {
        code: 'analysis-in-doubt',
        reason: 'analysis attempt cannot be recovered without the prior coordination journal',
      }
    }
    if (worker.trace.status !== 'available') {
      return { reason: `analysis source trace unavailable: ${worker.trace.reason}` }
    }
    const { traceRef } = worker.trace
    if (
      (attempt && (attempt.edge !== edge || attempt.traceRef !== traceRef)) ||
      (prior && (!attempt || prior.analyst !== analyst || prior.fromWorker !== worker.id))
    ) {
      return { reason: `analysis receipt conflicts with exact source ${traceRef}` }
    }
    if (attempt && !prior) {
      return {
        code: 'analysis-in-doubt',
        reason: `analysis attempt ${assignmentId} has an unknown outcome`,
      }
    }

    const trace = await workerTraceAnalysisStore(worker.trace, opts.blobs).catch((error) => ({
      reason: errMessage(error),
    }))
    if ('reason' in trace) return { reason: trace.reason }
    if (prior) return outcome(prior, traceRef)

    const registry = opts.analysts
    if (!registry) return { reason: `analyst registry unavailable for ${analyst}` }
    const stop = budgetAdmissionStop(opts.scope.budget, Date.now())
    if (stop) {
      const usdStop = opts.scope.budget?.usdStop
      const limit = usdStop === undefined ? '' : ` (${usdStop})`
      return { code: stop, reason: `${stop}: analysis '${analyst}' could not start${limit}` }
    }
    if (opts.scope.signal.aborted) return { reason: `analysis '${analyst}' was aborted` }
    const started = detachedFrozen<Attempt>({
      kind: 'analysis-attempt',
      edge,
      traceRef,
      assignmentId,
    })
    // The file/SQL coordination subscriber commits before any observer may see this attempt.
    await bus.publish({ type: 'route', route: started }, { queue: false })
    attempts.set(assignmentId, started)
    if (opts.scope.signal.aborted) return { reason: `analysis '${analyst}' was aborted` }

    let output: unknown
    try {
      output = await registry.run(analyst, trace, analystRunContext(opts, analyst, worker.id))
    } catch (error) {
      output = { analystRunFailed: errMessage(error) }
    }
    const finding = detachedFrozen(
      canonicalFindingEvent({ assignmentId, fromWorker: worker.id, analyst, findings: output }),
    )
    await bus.publish({ type: 'finding', finding }, { queue: false })
    findings.set(assignmentId, finding)
    return outcome(finding, traceRef)
  }
}

function outcome(finding: AnalystFindingEvent, traceRef: string): Outcome {
  const result = finding.findings
  if (Array.isArray(result) || (isRecord(result) && typeof result.summary === 'string')) {
    return { analysis: { ...finding, traceRef } }
  }
  return {
    reason:
      isRecord(result) && typeof result.analystRunFailed === 'string'
        ? `analysis '${finding.analyst}' failed: ${result.analystRunFailed}`
        : `analysis '${finding.analyst}' did not return usable findings`,
  }
}

function recordExact<T>(rows: Map<string, T>, id: string, row: T): void {
  const prior = rows.get(id)
  if (prior && canonicalCandidateDigest(prior) !== canonicalCandidateDigest(row)) {
    throw new Error(`coordination: conflicting flow analysis record '${id}'`)
  }
  rows.set(id, row)
}
