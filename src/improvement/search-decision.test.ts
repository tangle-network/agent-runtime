import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { CostLedger } from '@tangle-network/agent-eval'
import {
  type FinalEvidencePolicy,
  incumbent,
  openSearchLedger,
  type SearchClaim,
  searchClaimDecision,
  type SurfaceProposer,
  uniform,
} from '@tangle-network/agent-eval/campaign'
import type { DispatchContext, JudgeConfig, Scenario } from '@tangle-network/agent-eval/contract'
import {
  type EvaluationClaim,
  openFinalEvidenceLedger,
  verifySealedExperiment,
} from '@tangle-network/agent-eval/experiment'
import {
  type AgentProfile,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { improve } from './improve'
import type { ImproveSearchResult } from './improve-types'
import type { ReadonlyAgentProfile } from './profile-types'
import { decideSearchImprovement, improveSearchCost, runtimeShipDecision } from './search-decision'
import { routerLane, SearchEnvironmentFault } from './search-executor'
import { searchMethod } from './search-method'

interface RuleScenario extends Scenario {
  kind: 'rule-task'
}

const tasks = (prefix: string, count: number): RuleScenario[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, kind: 'rule-task' as const }))

const RULE = 'Cite the source of every figure.'
const CALL_USD = 0.0001

function jitter(key: string): number {
  const hex = canonicalCandidateDigest(key).slice('sha256:'.length, 'sha256:'.length + 8)
  return (Number.parseInt(hex, 16) / 0x1_0000_0000) * 2 - 1
}

const judge: JudgeConfig<string, RuleScenario> = {
  name: 'rule',
  dimensions: [{ key: 'quality', description: 'the rule raises every task' }],
  score: ({ artifact, scenario }) => {
    const base = 0.4 + 0.1 * jitter(`base:${scenario.id}`)
    const composite = artifact.includes(RULE) ? base + 0.3 + 0.05 * jitter(scenario.id) : base
    return { dimensions: { quality: composite }, composite, notes: '' }
  },
}

const proposer: SurfaceProposer = {
  kind: 'test-rule-proposer',
  async propose(ctx) {
    const parent = String(ctx.currentSurface)
    return parent.includes(RULE)
      ? [parent]
      : [{ surface: `${parent}\n${RULE}`, label: 'add the rule', rationale: 'it raises the score' }]
  },
}

const claim: EvaluationClaim = {
  use: 'comparison',
  population: { id: 'rule-tasks', description: 'generated rule tasks' },
  samplingFrame: 'every generated rule task',
  independentUnit: 'id',
  generalization: 'new-units',
  minimumEffect: 0.1,
}

const profile: AgentProfile = {
  name: 'search-decision-test',
  prompt: { systemPrompt: 'Answer the question from the documents.' },
}

/** A search whose agent's first call on each named task fails in transit with no
 * receipt, as `fetch failed` did; the kernel retries the cell and it passes. */
async function runSearch(
  runDir: string,
  failOnce: readonly string[],
  costCeiling: number,
  finalEvidence: FinalEvidencePolicy | undefined,
  options?: {
    proposer?: SurfaceProposer
    childrenPerProposal?: number
    memory?: NonNullable<Parameters<typeof searchMethod>[0]['memory']>
    trainScenarios?: RuleScenario[]
    testScenarios?: RuleScenario[]
  },
) {
  const failed = new Set<string>()
  const agent = async (
    candidate: ReadonlyAgentProfile,
    scenario: RuleScenario,
    ctx: DispatchContext,
  ): Promise<string> => {
    const drop = failOnce.includes(scenario.id) && !failed.has(scenario.id)
    if (drop) failed.add(scenario.id)
    const paid = await ctx.cost.runPaidCall({
      channel: 'agent',
      actor: 'search-decision-test',
      model: 'deterministic-test',
      maximumCharge: { externallyEnforcedMaximumUsd: CALL_USD },
      execute: async () => {
        if (drop) throw new Error('fetch failed')
        return candidate.prompt?.systemPrompt ?? ''
      },
      receipt: () => ({
        model: 'deterministic-test',
        inputTokens: 1,
        outputTokens: 1,
        actualCostUsd: CALL_USD,
      }),
    })
    if (!paid.succeeded)
      throw new SearchEnvironmentFault(`router unreachable: ${paid.error.message}`)
    return paid.value
  }
  return improve(profile, {
    surface: 'prompt',
    executionRef: canonicalCandidateDigest({ test: 'search-decision' }),
    method: searchMethod({
      proposer: options?.proposer ?? proposer,
      ...(options?.childrenPerProposal ? { childrenPerProposal: options.childrenPerProposal } : {}),
      ...(options?.memory ? { memory: options.memory } : {}),
      maxExpansions: 1,
      // The hill climb runs the child on every train and selection task, so it can be a finalist.
      policy: incumbent(),
      allocation: uniform(),
      lanes: [routerLane({ capacity: 8, cellUsd: CALL_USD })],
    }),
    claim,
    trainScenarios: options?.trainScenarios ?? tasks('train', 1),
    selectionScenarios: tasks('selection', 6),
    // A continuous paired test needs 20 units to resolve.
    testScenarios: options?.testScenarios ?? tasks('test', 20),
    judges: [judge],
    agent,
    costCeiling,
    runDir,
    ...(finalEvidence ? { finalEvidence } : {}),
  }) as Promise<ImproveSearchResult>
}

function comparisonPolicy(directory: string, requestId: string): FinalEvidencePolicy {
  return {
    ledger: openFinalEvidenceLedger({ path: join(directory, 'shared-final-evidence.jsonl') }),
    requestId,
    evaluatorDigest: canonicalCandidateDigest({ test: 'search-final-evidence' }),
  }
}

const searchDirOf = (runDir: string) => {
  const [dir] = readdirSync(join(runDir, 'search'))
  return join(runDir, 'search', dir!)
}

describe('a search whose calls failed with no receipt', () => {
  it('retains a cancelled sibling receipt before reporting a failed proposal', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'search-proposal-receipt-'))
    const phase = 'search.proposal'
    const failure = 'incumbent usage is incomplete'
    await expect(
      runSearch(runDir, [], 1, comparisonPolicy(runDir, 'cancelled-sibling'), {
        proposer: {
          kind: 'cancelled-proposal-receipt',
          async propose({ costLedger }) {
            if (!costLedger) throw new Error('missing proposal cost ledger')
            const abort = new AbortController()
            let markStarted!: () => void
            const started = new Promise<void>((resolve) => {
              markStarted = resolve
            })
            const receipt = {
              model: 'deterministic-test',
              inputTokens: 0,
              outputTokens: 0,
              actualCostUsd: 0,
            }
            const sibling = costLedger.runPaidCall({
              callId: 'late-proposal',
              channel: 'driver',
              actor: 'parallel-proposal',
              phase,
              model: receipt.model,
              signal: abort.signal,
              maximumCharge: { externallyEnforcedMaximumUsd: 0 },
              async execute() {
                markStarted()
                await new Promise<void>((resolve) => {
                  abort.signal.addEventListener('abort', () => resolve(), { once: true })
                })
                // The wrapper returns as soon as it is cancelled. Native cleanup still owns
                // the outcome until the process exits and its receipt can be written.
                await wait(1000)
                throw new Error('cancelled before dispatch')
              },
              receipt: () => receipt,
              receiptFromError: () => receipt,
            })
            await started
            abort.abort(new Error(failure))
            expect((await sibling).succeeded).toBe(false)
            throw new Error(failure)
          },
        },
      }),
    ).rejects.toThrow(failure)
    const rows = readFileSync(join(searchDirOf(runDir), 'cost-ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).record)
      .filter((record) => record?.callId === 'late-proposal')
    expect(rows.map(({ status }) => status)).toEqual(['pending', 'settled'])
  }, 30_000)

  it('carries exact earlier training attempts into a fresh campaign without exposing its sealed cases', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'search-improvement-memory-'))
    const priorPolicy = comparisonPolicy(directory, 'prior-search')
    const nextPolicy = comparisonPolicy(directory, 'next-search')
    const prior = await runSearch(join(directory, 'prior'), [], 1, priorPolicy, {
      trainScenarios: tasks('prior-train', 2),
      testScenarios: tasks('prior-sealed-case', 20),
      childrenPerProposal: 2,
      proposer: {
        kind: 'memory-source',
        async propose({ currentSurface }) {
          return [
            {
              surface: `${currentSurface}\n${RULE}`,
              label: 'require evidence',
              rationale: 'Missing citations cause failure.',
            },
            {
              surface: `${currentSurface}\nWrite in bold.`,
              label: 'bold only',
              rationale: 'Formatting might improve the score.',
            },
          ]
        },
      },
    })
    expect(prior.searchHistory.complete).toBe(true)
    const memory = { receipts: [prior.searchHistory] }
    const summaries: string[] = []
    const next = await runSearch(join(directory, 'next'), [], 1, nextPolicy, {
      memory,
      proposer: {
        ...proposer,
        async propose(context) {
          summaries.push(context.summary ?? '')
          return proposer.propose(context)
        },
      },
    })
    expect(next.searchHistory.complete).toBe(true)
    expect(summaries).toHaveLength(1)
    const recall = summaries[0]!.split('\n').filter((line) => line.startsWith('{'))
    const attempts = recall.map((line) => JSON.parse(line))
    expect(attempts).toHaveLength(2)
    expect(attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hypothesis: 'Missing citations cause failure.',
          pairedTrainUnits: 2,
          pairedTrainDelta: expect.any(Number),
        }),
        expect.objectContaining({
          hypothesis: 'Formatting might improve the score.',
          pairedTrainUnits: 2,
          pairedTrainDelta: 0,
        }),
      ]),
    )
    expect(summaries[0]).not.toContain('prior-sealed-case')
    expect(summaries[0]).not.toContain('claim:')

    await expect(
      runSearch(join(directory, 'overlap'), [], 1, nextPolicy, {
        memory,
        testScenarios: tasks('prior-train', 20),
      }),
    ).rejects.toThrow('Search memory ledger overlaps the current sealed units')
    await expect(
      runSearch(join(directory, 'too-recent'), [], 1, nextPolicy, {
        memory: { ...memory, notAfter: 1 },
      }),
    ).rejects.toThrow('Search memory ledger closed after the current campaign began')
    appendFileSync(new URL(prior.searchHistory.ledger.uri), '\n')
    await expect(
      runSearch(join(directory, 'damaged'), [], 1, nextPolicy, { memory }),
    ).rejects.toThrow('search history ledger byte length mismatch')
  }, 240_000)

  it('resumes an exposed sealed claim and refuses the same evidence in a fresh search directory', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'search-final-evidence-'))
    const policy = comparisonPolicy(runDir, 'protected-search')
    const { ledger } = policy
    let interrupted = false
    const interruptedPolicy: FinalEvidencePolicy = {
      ...policy,
      ledger: {
        ...ledger,
        async expose(...args) {
          const result = await ledger.expose(...args)
          if (result.succeeded && !interrupted) {
            interrupted = true
            throw new Error('process stopped after durable final exposure')
          }
          return result
        },
      },
    }
    await expect(runSearch(runDir, [], 1, interruptedPolicy)).rejects.toThrow(
      'process stopped after durable final exposure',
    )
    const searchDir = searchDirOf(runDir)
    const opened = await openSearchLedger({
      path: join(searchDir, 'ledger.jsonl'),
      searchId: basename(searchDir),
    }).state()
    if (!opened.header) throw new Error('expected a durable search opening')
    if ('finalEvidence' in opened.header) {
      // Recorder-bound Eval refuses a fresh sealed opening without the shared policy.
      await expect(runSearch(join(runDir, 'missing-policy'), [], 1, undefined)).rejects.toThrow(
        'shared final evidence policy',
      )
    }
    const consumed = await ledger.read()
    if (!consumed.succeeded) throw new Error(consumed.error.message)
    expect(consumed.value).toHaveLength(1)
    expect(consumed.value[0]!.exposure).not.toBeNull()
    const result = await runSearch(runDir, [], 1, policy)
    expect(result.finalEvidence?.record).toEqual(consumed.value[0])
    const costLedger = join(searchDirOf(runDir), 'cost-ledger.jsonl')
    const costBefore = readFileSync(costLedger, 'utf8')
    const replay = await runSearch(runDir, [], 1, policy)
    expect(replay.finalEvidence).toEqual(result.finalEvidence)
    expect(readFileSync(costLedger, 'utf8')).toBe(costBefore)
    const freshRunDir = mkdtempSync(join(tmpdir(), 'search-final-reuse-'))
    await expect(runSearch(freshRunDir, [], 1, policy)).rejects.toThrow(/exposed|sealed|final/i)
  }, 240_000)

  it('resumes a callback-era opening against its original shared reservation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'search-legacy-final-evidence-'))
    const policy = comparisonPolicy(directory, 'callback-era-search')
    const currentRun = join(directory, 'current')
    await expect(
      runSearch(currentRun, [], 1, {
        ...policy,
        ledger: {
          ...policy.ledger,
          async expose() {
            throw new Error('process stopped before final exposure')
          },
        },
      }),
    ).rejects.toThrow('process stopped before final exposure')

    const searchDir = searchDirOf(currentRun)
    const searchId = basename(searchDir)
    const current = openSearchLedger({ searchId, path: join(searchDir, 'ledger.jsonl') })
    const opening = (await current.state()).header
    if (!opening) throw new Error('expected a persisted search opening')
    const legacyOpening = { ...opening }
    if ('finalEvidence' in legacyOpening) delete legacyOpening.finalEvidence
    const reserved = await policy.ledger.read()
    if (!reserved.succeeded) throw new Error(reserved.error.message)
    expect(reserved.value).toHaveLength(1)
    expect(reserved.value[0]).toMatchObject({
      reservationHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      reservation: { requestId: policy.requestId },
      exposure: null,
    })

    // The published callback stored the reservation in the shared ledger only.
    const legacyRun = join(directory, 'legacy')
    const legacy = openSearchLedger({
      searchId,
      path: join(legacyRun, 'search', searchId, 'ledger.jsonl'),
    })
    await legacy.append(legacyOpening)
    const result = await runSearch(legacyRun, [], 1, policy)
    const final = await policy.ledger.read()
    if (!final.succeeded) throw new Error(final.error.message)
    expect(final.value).toHaveLength(1)
    expect(final.value[0]!.reservationHash).toBe(reserved.value[0]!.reservationHash)
    expect(final.value[0]!.exposure).not.toBeNull()
    expect(result.finalEvidence?.record).toEqual(final.value[0])
    const resumed = await legacy.state()
    expect(resumed.header).toEqual(legacyOpening)
    expect(resumed.cells().some((cell) => cell.split === 'test')).toBe(true)
  }, 240_000)

  it('ships with the unknown cost counted at its declared maximum, and cites its claim as a promotion', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'search-decision-'))
    const policy = comparisonPolicy(runDir, 'unknown-cost')
    const result = await runSearch(runDir, ['selection-1', 'test-3', 'test-7'], 1, policy)

    expect(result.claim.decision, result.claim.reason).toBe('ship')
    expect(result.cost.accountingComplete).toBe(false)
    expect(result.cost.costBound).toEqual({
      unknownCalls: 3,
      unknownMaximumUsd: 3 * CALL_USD,
      totalMaximumUsd: result.cost.totalCostUsd + 3 * CALL_USD,
    })
    expect(result.decision).toBe('ship')
    expect(result.reason).toContain('3 call(s) ended with no receipt')

    // The promotion is what SuperviseRegistry.profiles accepts beside the shipped profile.
    const promotion = result.promotion!
    const digest = canonicalAgentProfileDigest(result.candidate.profile as AgentProfile)
    expect(await verifySealedExperiment(promotion.experiment)).toBe(true)
    expect(promotion.decision.promote).toBe(true)
    expect(
      promotion.experiment.spec.arms.some(
        (arm) => arm.role === 'treatment' && arm.profileDigest === digest,
      ),
    ).toBe(true)
    expect(promotion.experiment.spec.arms[0]).toMatchObject({
      role: 'control',
      profileDigest: canonicalAgentProfileDigest(profile),
    })
    const shipped = result.claim.finalists.find((entry) => entry.nodeId === result.claim.selected)!
    // A continuous Eval 3 claim reports Student-t bounds alongside the decision's paired bootstrap.
    const [low, high] = shipped.test!.interval
    expect(result.liftInterval).toEqual({ low, high })
    const searchDir = searchDirOf(runDir)
    const ledger = openSearchLedger({
      path: join(searchDir, 'ledger.jsonl'),
      searchId: basename(searchDir),
    })
    expect(promotion.decision).toEqual(searchClaimDecision(await ledger.state(), shipped.nodeId))

    // The closed directory alone gives the same decision and promotion, and spends nothing.
    const costLedger = join(searchDir, 'cost-ledger.jsonl')
    const before = readFileSync(costLedger, 'utf8')
    const again = await decideSearchImprovement({ searchDir })
    expect(again.decision).toBe('ship')
    expect(again.reason).toBe(result.reason)
    expect(again.promotion).toEqual(promotion)
    expect(canonicalAgentProfileDigest(again.candidate)).toBe(digest)
    expect(canonicalAgentProfileDigest(again.baseline)).toBe(canonicalAgentProfileDigest(profile))
    expect(readFileSync(costLedger, 'utf8')).toBe(before)

    // improve() again with the same inputs returns the closed search, decided the same way.
    const rerun = await runSearch(runDir, [], 1, policy)
    expect(rerun.decision).toBe('ship')
    expect(rerun.promotion).toEqual(promotion)
    expect(readFileSync(costLedger, 'utf8')).toBe(before)
  }, 240_000)
})

describe('runtimeShipDecision', () => {
  const shipped = {
    decision: 'ship',
    reason: 'finalist n1 beat the root',
  } as unknown as SearchClaim
  const decide = (cost: Parameters<typeof runtimeShipDecision>[0]['cost'], costCeiling?: number) =>
    runtimeShipDecision({
      claim: shipped,
      verified: true,
      cost,
      costCeiling,
      lowerBound: 0.1,
      minimumLift: 0,
    })
  const bound = { unknownCalls: 3, unknownMaximumUsd: 0.026, totalMaximumUsd: 1.63 }

  it('ships a bounded accounting within the ceiling and discloses the bound', () => {
    const ruled = decide({ accountingComplete: false, costBound: bound }, 18)
    expect(ruled.decision).toBe('ship')
    expect(ruled.reason).toBe(
      'finalist n1 beat the root; 3 call(s) ended with no receipt and count at their declared maximum, $0.0260, so the search cost at most $1.63 of its $18.00 ceiling',
    )
  })

  it('holds a bounded accounting above the ceiling', () => {
    expect(decide({ accountingComplete: false, costBound: bound }, 1.5).decision).toBe('hold')
  })

  it('holds an accounting with an unbounded gap', () => {
    expect(decide({ accountingComplete: false }, 18)).toEqual({
      decision: 'hold',
      reason: 'the claim shipped, but the search cost accounting is incomplete',
    })
  })

  it('ships complete accounting with the claim reason alone', () => {
    expect(decide({ accountingComplete: true }, 18)).toEqual({
      decision: 'ship',
      reason: 'finalist n1 beat the root',
    })
  })
})

describe('improveSearchCost', () => {
  const failedCall = async (ledger: CostLedger, maximum: number | undefined) => {
    await ledger.runPaidCall({
      channel: 'agent',
      phase: 'search.screen',
      actor: 'test',
      model: 'deterministic-test',
      ...(maximum === undefined
        ? {}
        : { maximumCharge: { externallyEnforcedMaximumUsd: maximum } }),
      execute: async () => {
        throw new Error('fetch failed')
      },
      receipt: () => ({ model: 'deterministic-test', inputTokens: 0, outputTokens: 0 }),
    })
  }
  const pricedCall = (ledger: CostLedger) =>
    ledger.runPaidCall({
      channel: 'agent',
      phase: 'search.screen',
      actor: 'test',
      model: 'deterministic-test',
      maximumCharge: { externallyEnforcedMaximumUsd: 1 },
      execute: async () => 'ok',
      receipt: () => ({
        model: 'deterministic-test',
        inputTokens: 1,
        outputTokens: 1,
        actualCostUsd: 0.5,
      }),
    })

  it('bounds calls that failed with no receipt by their declared maximum', async () => {
    const ledger = new CostLedger()
    await pricedCall(ledger)
    await failedCall(ledger, 0.01)
    await failedCall(ledger, 0.02)
    const cost = improveSearchCost(ledger)
    expect(cost.accountingComplete).toBe(false)
    expect(cost.totalCostUsd).toBe(0.5)
    expect(cost.costBound?.unknownCalls).toBe(2)
    expect(cost.costBound?.unknownMaximumUsd).toBeCloseTo(0.03, 12)
    expect(cost.costBound?.totalMaximumUsd).toBeCloseTo(0.53, 12)
  })

  it('gives no bound when a call of unknown cost declared no maximum', async () => {
    const ledger = new CostLedger()
    await failedCall(ledger, 0.01)
    await failedCall(ledger, undefined)
    expect(improveSearchCost(ledger).costBound).toBeUndefined()
  })

  it('gives no bound for complete accounting', async () => {
    const ledger = new CostLedger()
    await pricedCall(ledger)
    expect(improveSearchCost(ledger)).toEqual({
      totalCostUsd: 0.5,
      accountingComplete: true,
      incompleteReasons: [],
    })
  })
})
