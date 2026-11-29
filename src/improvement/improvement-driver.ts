/**
 * Code-only candidate driver for Runtime-owned git worktrees.
 *
 * A `CandidateGenerator` edits an isolated checkout. This driver finalizes each
 * accepted edit as a `CodeSurface` and disposes rejected worktrees.
 *
 * @stable
 */

import { spawnSync } from 'node:child_process'
import type { CostLedgerHandle, ProposalFinding } from '@tangle-network/agent-eval'
import {
  type CodeSurface,
  type ProposeContext,
  type ProposedCandidate,
  type SurfaceProposer,
  verifyCodeSurface,
  type Worktree,
  type WorktreeAdapter,
} from '@tangle-network/agent-eval/campaign'
import { ConfigError } from '../errors'
import { runTaskQueue } from '../runtime/task-queue'
import { rethrowAfterCleanup } from './cleanup'

/** The byte-producing path that differs between the cheap
 *  reflective path and the full agentic path. A generator makes (uncommitted)
 *  changes inside `worktreePath`; the driver commits them via the worktree
 *  adapter's `finalize`. */
export interface CandidateGenerator {
  kind: string
  /** Whether this generator can produce a candidate from an empty findings set
   *  because it draws its change signal from the repo and raw traces on disk.
   *  An agentic coder (`agenticGenerator`) sets this so it still runs the full
   *  `populationSize` when the distiller yielded nothing. A patch-applier
   *  (`reflectiveGenerator`) leaves it unset — with no findings there is no
   *  patch to draft, so the driver short-circuits rather than spin up worktrees
   *  for a guaranteed no-op. Default `false`. */
  proposesWithoutFindings?: boolean
  /** Parallel calls receive distinct worktrees and share the campaign cost account. */
  generate(args: {
    /** The candidate worktree — a clean checkout of the current incumbent. */
    worktreePath: string
    /** Search or production findings explicitly admitted for proposal use. */
    findings: ReadonlyArray<ProposalFinding>
    /** DEPTH: max iterations the generator may take (agentic uses this; the
     *  reflective generator ignores it). */
    maxShots: number
    signal: AbortSignal
    /** Generation coordinates supplied by Runtime's internal code candidate driver. */
    generation?: number
    candidateIndex?: number
    /** Shared run-wide paid-call account supplied by agent-eval 0.117+. */
    costLedger?: CostLedgerHandle
    /** Receipt attribution phase supplied alongside `costLedger`. */
    costPhase?: string
  }): Promise<{
    applied: boolean
    summary: string
    /** Short slug for the candidate. When present (with `rationale`), the
     *  driver returns a `ProposedCandidate` wrapper so the label survives to
     *  `GenerationRecord` and the emitted provenance. */
    label?: string
    /** Why this change was proposed — bounded, derived from the findings the
     *  shot addressed. Paired with `label`. */
    rationale?: string
  }>
}

interface ImprovementDriverOptions {
  worktree: WorktreeAdapter
  generator: CandidateGenerator
  /** Root ref for first-generation/direct callers. Default `main`.
   *  Later code generations retain the incumbent's original root. */
  baseRef?: string
  /** Candidate worktrees whose generators can run concurrently. Defaults to one. */
  candidateConcurrency?: number
}

export interface ManagedImprovementDriver extends SurfaceProposer<ProposalFinding> {
  /** Remove every owned candidate except explicitly retained finalized winners. */
  cleanup(retainWorktreeRefs?: readonly string[]): Promise<void>
}

/** Build the code-only proposer used internally by `improve({ surface: 'code' })`. */
export function improvementDriver(opts: ImprovementDriverOptions): ManagedImprovementDriver {
  const baseRef = opts.baseRef ?? 'main'
  const concurrency = opts.candidateConcurrency ?? 1
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new ConfigError('improve(): candidateConcurrency must be a positive safe integer')
  }
  const owned = new Map<Worktree, string>()

  async function discardWhere(predicate: (worktree: Worktree, ref: string) => boolean) {
    const errors: unknown[] = []
    for (const [worktree, ref] of owned) {
      if (!predicate(worktree, ref)) continue
      try {
        await opts.worktree.discard(worktree)
        owned.delete(worktree)
      } catch (cause) {
        errors.push(cause)
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'improvementDriver: failed to discard candidate worktrees')
    }
  }

  return {
    kind: `improvement:${opts.generator.kind}`,
    async propose(ctx: ProposeContext<ProposalFinding>) {
      const findings = ctx.findings
      // No findings and a generator that can only act on findings (the
      // reflective patch-applier): propose nothing rather than spin up
      // worktrees for a guaranteed no-op. An agentic coder draws its signal from
      // the repo + raw traces on disk, so it opts in via `proposesWithoutFindings`
      // and still runs the full populationSize even on an empty findings set —
      // otherwise the FIRST generation (whose seed findings are empty and whose
      // rawTraceDistiller has not run yet) would always generate ZERO candidates.
      if (
        ctx.signal.aborted ||
        (findings.length === 0 && !opts.generator.proposesWithoutFindings)
      ) {
        return []
      }

      const surfaces: Array<CodeSurface | ProposedCandidate> = []
      const incumbent = verifiedCodeIncumbent(ctx.currentSurface)
      const proposalBaseRef = incumbent?.baseCommit ?? baseRef
      const batch = new Set<Worktree>()
      const stop = new AbortController()
      const signal = AbortSignal.any([ctx.signal, stop.signal])
      let next = 0

      try {
        for await (const result of runTaskQueue({
          concurrency,
          take() {
            if (signal.aborted || next >= ctx.populationSize) return undefined
            const index = next++
            return { id: String(index), value: index }
          },
          async execute({ value: index }) {
            signal.throwIfAborted()
            const worktree = await opts.worktree.create({
              baseRef: proposalBaseRef,
              label: `${opts.generator.kind}-gen${ctx.generation}-cand${index}`,
            })
            batch.add(worktree)
            owned.set(worktree, worktree.path)
            signal.throwIfAborted()
            if (incumbent) advanceToIncumbent(worktree, incumbent)
            const { applied, summary, label, rationale } = await opts.generator.generate({
              worktreePath: worktree.path,
              findings,
              maxShots: ctx.maxImprovementShots ?? 1,
              signal,
              generation: ctx.generation,
              candidateIndex: index,
              ...(ctx.costLedger ? { costLedger: ctx.costLedger } : {}),
              ...(ctx.costPhase ? { costPhase: ctx.costPhase } : {}),
            })
            signal.throwIfAborted()
            if (!applied) {
              await opts.worktree.discard(worktree)
              owned.delete(worktree)
              return undefined
            }
            const surface = await opts.worktree.finalize(worktree, summary)
            owned.set(worktree, surface.worktreeRef)
            return label || rationale
              ? { surface, label: label ?? '', rationale: rationale ?? '' }
              : surface
          },
        })) {
          if (result.status === 'rejected') {
            stop.abort(result.reason)
            throw result.reason
          }
          if (result.value) surfaces[result.task.value] = result.value
        }
        ctx.signal.throwIfAborted()
        return surfaces.filter(Boolean)
      } catch (cause) {
        // The queue has joined every started generator before we remove any of
        // this generation's worktrees. Earlier candidates can still be measured.
        const failure = cause instanceof Error ? cause.message : String(cause)
        return rethrowAfterCleanup(
          cause,
          () => discardWhere((worktree) => batch.has(worktree)),
          `improvementDriver: ${failure}`,
        )
      }
    },
    async cleanup(retainWorktreeRefs = []) {
      const retained = new Set(retainWorktreeRefs)
      await discardWhere((_worktree, ref) => !retained.has(ref))
    },
  }
}

/** A code incumbent must still match the immutable identity that was measured. */
function verifiedCodeIncumbent(surface: ProposeContext['currentSurface']): CodeSurface | undefined {
  if (typeof surface !== 'object' || surface.kind !== 'code') return undefined
  verifyCodeSurface(surface)
  return surface
}

/** Start at the root commit recorded by the incumbent, then fast-forward the
 *  fresh branch to the incumbent commit. The worktree stays clean for the
 *  generator while `finalize()` still emits one cumulative root-to-candidate
 *  patch that can be applied or rolled back independently of prior branches. */
function advanceToIncumbent(worktree: Worktree, incumbent: CodeSurface): void {
  if (worktree.baseCommit !== incumbent.baseCommit || worktree.baseTree !== incumbent.baseTree) {
    throw new Error('improvementDriver: candidate worktree does not match incumbent base identity')
  }
  if (worktree.baseCommit === incumbent.candidateCommit) return

  const merge = spawnSync('git', ['merge', '--ff-only', incumbent.candidateCommit], {
    cwd: worktree.path,
    encoding: 'utf8',
  })
  if (merge.error) {
    throw new Error(
      `improvementDriver: failed to start candidate from incumbent: ${merge.error.message}`,
    )
  }
  if (merge.status !== 0) {
    throw new Error(
      `improvementDriver: could not fast-forward candidate to incumbent ${incumbent.candidateCommit}: ${merge.stderr.trim()}`,
    )
  }

  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: worktree.path,
    encoding: 'utf8',
  })
  if (head.error || head.status !== 0 || head.stdout.trim() !== incumbent.candidateCommit) {
    throw new Error('improvementDriver: candidate worktree did not reach the incumbent commit')
  }
}
