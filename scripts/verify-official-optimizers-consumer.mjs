import { rejects } from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  externalSurface,
  gepaOptimizationMethod,
  readGepaCandidatePopulationArtifact,
  replaySearchLedgerText,
  surfaceContentHash,
} from '@tangle-network/agent-eval/campaign'
import {
  externalTextOptimizer,
  improve,
  officialGepa,
  officialSkillOpt,
} from '@tangle-network/agent-runtime'
import { profileOptimizerModelCall } from '@tangle-network/agent-runtime/kernel'
import {
  createOptimizationActivationReceipt,
  optimizationActivationReceiptFromMetadata,
} from '@tangle-network/agent-runtime/intelligence'
import { canonicalAgentProfileDigest } from '@tangle-network/agent-interface'

const python = process.env.AGENT_EVAL_TEST_PYTHON?.trim()
if (!python) throw new Error('AGENT_EVAL_TEST_PYTHON is required')
const expectedBridgeVersion = requiredEnv('AGENT_EVAL_EXPECTED_BRIDGE_VERSION')
const expectedGepaVersion = requiredEnv('AGENT_EVAL_EXPECTED_GEPA_VERSION')
const expectedGepaRevision = requiredEnv('AGENT_EVAL_EXPECTED_GEPA_REVISION')
const expectedSkillOptRevision = requiredEnv('AGENT_EVAL_EXPECTED_SKILLOPT_REVISION')

async function main() {
  const mode = process.argv[2]
  if (mode === 'wheel') {
    await runWheelVerification()
    return
  }
  if (mode === 'omni') {
    await runOmniVerification()
    return
  }
  throw new Error(`expected verification mode "wheel" or "omni", found ${String(mode)}`)
}

async function runWheelVerification() {
  const gepaRunDir = await mkdtemp(join(tmpdir(), 'packed-runtime-gepa-'))
  const concurrentGepaRunDir = await mkdtemp(join(tmpdir(), 'packed-runtime-gepa-concurrent-'))
  const skillOptRunDir = await mkdtemp(join(tmpdir(), 'packed-runtime-skillopt-'))
  const guardedArtifactRunDir = await mkdtemp(join(tmpdir(), 'packed-runtime-redaction-'))
  const gepaModel = await startModelServer('```\n{"k":2}\n```')
  const trainStarted = Promise.withResolvers()
  const finishTrain = Promise.withResolvers()
  const concurrentGepaModel = await startModelServer('```\n{"k":2}\n```')
  const skillOptModel = await startModelServer(
    JSON.stringify({
      batch_size: 1,
      failure_summary: [
        {
          count: 1,
          description: 'The required response rule is absent.',
          failure_type: 'missing_rule',
        },
      ],
      patch: {
        edits: [
          {
            content: '\n\n## Required Rule\nALWAYS_RETURN_READY\n',
            op: 'append',
          },
        ],
        reasoning: 'Add the missing response rule.',
      },
    }),
  )

  try {
    const firstGepa = await runGepa({
      runDir: gepaRunDir,
      modelUrl: gepaModel.baseUrl,
      resume: 'if-compatible',
    })
    assert(firstGepa.provenance?.resumed === false, 'first GEPA run must be fresh')
    assert(
      firstGepa.provenance?.source.version === expectedGepaVersion,
      'GEPA version was not observed',
    )
    assert(
      firstGepa.provenance?.bridge?.version === expectedBridgeVersion,
      'agent-eval-rpc version was not observed',
    )
    assert(
      firstGepa.provenance?.optimizerModel === 'local-model',
      'GEPA optimizer model was not observed',
    )
    assertShipped(firstGepa, 'GEPA')
    const firstGepaLedger = assertSearchLedger(firstGepa, 'fresh GEPA')
    assert(firstGepaLedger.populationNodes > 0, 'fresh GEPA ledger holds no population node')
    assert(
      JSON.parse(String(firstGepa.candidate.value)).k === 2,
      'GEPA did not produce the expected candidate',
    )
    const firstGepaModelRequests = gepaModel.requests.length
    const firstGepaOptimizationCostUsd = firstGepa.raw.optimizationCost.totalCostUsd
    assert(firstGepaModelRequests > 0, 'fresh GEPA run did not call the optimizer model')
    assert(
      firstGepa.raw.optimizationCost.accountingComplete,
      'fresh GEPA run has incomplete optimizer cost accounting',
    )
    assert(
      approximatelyEqual(
        firstGepaOptimizationCostUsd,
        localModelCostUsd(firstGepaModelRequests),
      ),
      `fresh GEPA cost ${firstGepaOptimizationCostUsd} did not match ${firstGepaModelRequests} optimizer requests`,
    )
    const activationReceipt = createOptimizationActivationReceipt(firstGepa)
    assert(activationReceipt, 'GEPA result did not produce an activation receipt')
    assert(
      activationReceipt.models?.optimizer === 'local-model',
      'activation receipt omitted the optimizer model',
    )
    assert(
      approximatelyEqual(
        activationReceipt.cost.optimization.totalUsd,
        firstGepaOptimizationCostUsd,
      ),
      'activation receipt changed optimizer cost',
    )
    const parsedReceipt = optimizationActivationReceiptFromMetadata({
      optimizationReceipt: activationReceipt,
    })
    assert(
      parsedReceipt?.digest === activationReceipt.digest,
      'activation receipt did not survive public parsing',
    )

    const resumedGepa = await runGepa({
      runDir: gepaRunDir,
      modelUrl: gepaModel.baseUrl,
      resume: 'required',
    })
    assert(resumedGepa.provenance?.resumed === true, 'second GEPA run did not restore state')
    const resumedGepaLedger = assertSearchLedger(resumedGepa, 'resumed GEPA')
    assert(
      resumedGepa.provenance?.optimizerModel === 'local-model',
      'resumed GEPA run omitted the optimizer model',
    )
    assert(
      resumedGepa.provenance?.compatibleRunId === firstGepa.provenance?.compatibleRunId,
      'resumed GEPA run changed compatible identity',
    )
    const resumedGepaModelRequests = gepaModel.requests.length
    const resumedGepaOptimizationCostUsd = resumedGepa.raw.optimizationCost.totalCostUsd
    assert(
      resumedGepa.raw.optimizationCost.accountingComplete,
      'resumed GEPA run has incomplete optimizer cost accounting',
    )
    assert(
      resumedGepaOptimizationCostUsd >= firstGepaOptimizationCostUsd,
      `resumed GEPA cost reset from ${firstGepaOptimizationCostUsd} to ${resumedGepaOptimizationCostUsd}`,
    )
    assert(
      approximatelyEqual(
        resumedGepaOptimizationCostUsd,
        localModelCostUsd(resumedGepaModelRequests),
      ),
      `resumed GEPA cost ${resumedGepaOptimizationCostUsd} did not preserve all ${resumedGepaModelRequests} optimizer requests`,
    )

    let incompatibleError
    try {
      await runGepa({
        runDir: gepaRunDir,
        modelUrl: gepaModel.baseUrl,
        objective: 'Return a different configuration.',
        resume: 'required',
      })
    } catch (error) {
      incompatibleError = error
    }
    assert(incompatibleError instanceof Error, 'incompatible GEPA state was accepted')
    assert(
      /no compatible run|does not exist/i.test(incompatibleError.message),
      `unexpected incompatible-state error: ${incompatibleError.message}`,
    )

    const concurrentOptions = {
      runDir: concurrentGepaRunDir,
      modelUrl: concurrentGepaModel.baseUrl,
      resume: 'if-compatible',
    }
    const running = runGepa({
      ...concurrentOptions,
      async beforeTurn(scenario) {
        if (scenario.id !== 'train') return
        trainStarted.resolve()
        await finishTrain.promise
      },
    })
    let concurrentError
    let completedGepa
    try {
      // GEPA owns the run during its training callback, before it opens a model receipt.
      await Promise.race([
        trainStarted.promise,
        running.then(() => {
          throw new Error('GEPA finished before its first training callback was observed')
        }),
      ])
      try {
        await runGepa(concurrentOptions)
      } catch (error) {
        concurrentError = error
      }
    } finally {
      finishTrain.resolve()
      completedGepa = await running
    }
    assert(concurrentError instanceof Error, 'concurrent GEPA rejection was not an Error')
    assert(
      /GEPA run '[0-9a-f]{64}' is already active|\.method-comparison\.lock\).*refusing a concurrent run/.test(
        concurrentError.message,
      ),
      `concurrent GEPA run was not refused by its run lock: ${concurrentError.message}`,
    )
    assertShipped(completedGepa, 'Completed concurrent GEPA')
    assert(
      JSON.parse(String(completedGepa.candidate.value)).k === 2,
      'completed concurrent GEPA run produced the wrong candidate',
    )

    const privateArtifactRefused = await verifyExternalStringArtifact(guardedArtifactRunDir, gepaModel)
    const skillOpt = await runSkillOpt(skillOptRunDir, skillOptModel.baseUrl)
    assert(skillOpt.provenance?.source.package === 'skillopt', 'SkillOpt source was not observed')
    assert(
      skillOpt.provenance?.source.revision === expectedSkillOptRevision,
      'SkillOpt revision was not observed',
    )
    assertShipped(skillOpt, 'SkillOpt')
    const skillOptLedger = assertSearchLedger(skillOpt, 'SkillOpt')
    assert(
      skillOptLedger.edges.correlated === 0 && skillOptLedger.edges.unknown > 0,
      'SkillOpt reports no parents, so its ledger edges must be unknown',
    )
    assert(
      String(skillOpt.candidate.value).includes('ALWAYS_RETURN_READY'),
      'SkillOpt did not produce the expected candidate',
    )

    process.stdout.write(
      `${JSON.stringify({
        runtimeImport: '@tangle-network/agent-runtime',
        privateArtifactRefused,
        gepa: {
          bridge: firstGepa.provenance.bridge.version,
          optimizerModel: firstGepa.provenance.optimizerModel,
          receipt: activationReceipt.digest,
          evaluations: firstGepa.provenance.evaluationCount,
          resumed: resumedGepa.provenance.resumed,
          optimizationCostUsd: {
            fresh: firstGepaOptimizationCostUsd,
            resumed: resumedGepaOptimizationCostUsd,
          },
          source: firstGepa.provenance.source.version,
          searchLedger: { fresh: firstGepaLedger, resumed: resumedGepaLedger },
          concurrent: {
            completed: Number(completedGepa !== undefined),
            rejectedByUpstreamLock: Number(concurrentError instanceof Error),
          },
        },
        skillopt: {
          evaluations: skillOpt.provenance.evaluationCount,
          revision: skillOpt.provenance.source.revision,
          searchLedger: skillOptLedger,
        },
      })}\n`,
    )
  } finally {
    await Promise.all([gepaModel.close(), concurrentGepaModel.close(), skillOptModel.close()])
    await Promise.all([
      rm(gepaRunDir, { recursive: true, force: true }),
      rm(concurrentGepaRunDir, { recursive: true, force: true }),
      rm(skillOptRunDir, { recursive: true, force: true }),
      rm(guardedArtifactRunDir, { recursive: true, force: true }),
    ])
  }
}

async function runOmniVerification() {
  const runDir = await mkdtemp(join(tmpdir(), 'packed-runtime-gepa-omni-'))
  const model = await startModelServer(`\`\`\`\n${JSON.stringify({ prompt: '{"k":2}', tools: '{"search":true}' })}\n\`\`\``)
  const profile = {
    name: 'packed-official-gepa-omni',
    prompt: { systemPrompt: '{"k":1}' },
    tools: { search: false },
  }

  try {
    const result = await improve(profile, {
      surface: 'agent-profile',
      profileComponents: {
        encoding: 'json',
        read: (candidate) => ({
          prompt: candidate.prompt.systemPrompt,
          tools: JSON.stringify(candidate.tools),
        }),
        apply: (candidate, components) => ({
          ...candidate,
          prompt: { ...candidate.prompt, systemPrompt: components.prompt },
          tools: JSON.parse(components.tools),
        }),
      },
      executionRef: digest({ fixture: 'packed-official-gepa-omni' }),
      method: officialGepa({
        objective: 'Return a JSON component map with prompt containing k=2 and tools enabling search.',
        authorizeSensitiveCandidate: () => true,
        recipe: {
          kind: 'omni',
          explore: [gepaEngineRun(4), gepaEngineRun(4)],
          continueWith: gepaEngineRun(4),
          maxWorkers: 1,
        },
        optimizer: optimizerModel(model.baseUrl, 2_000),
        runner: {
          command: python,
          args: ['-m', 'agent_eval_rpc.gepa_bridge'],
        },
      }),
      trainScenarios: [{ id: 'train', kind: 'official', prompt: 'Set k to 2.' }],
      selectionScenarios: [{ id: 'selection', kind: 'official', prompt: 'Set k to 2.' }],
      testScenarios: [
        { id: 'test-1', kind: 'official', prompt: 'Set k to 2.' },
        { id: 'test-2', kind: 'official', prompt: 'Set k to 2 again.' },
        { id: 'test-3', kind: 'official', prompt: 'Set k to 2 for case 3.' },
        { id: 'test-4', kind: 'official', prompt: 'Set k to 2 for case 4.' },
        { id: 'test-5', kind: 'official', prompt: 'Set k to 2 for case 5.' },
        { id: 'test-6', kind: 'official', prompt: 'Set k to 2 for case 6.' },
      ],
      agent: async (candidate, _scenario, context) => executeFreeFixtureAgent(context, () => ({
        text: candidate.tools?.search === true ? candidate.prompt?.systemPrompt ?? '' : '{}',
      })),
      judges: [kEqualsTwoJudge],
      runDir,
      costCeiling: 1,
      seed: 7,
      resamples: 40,
      expectUsage: 'assert',
      optimizationRunOptions: { expectUsage: 'assert' },
    })

    assert(result.method === 'gepa:omni:gepa', `unexpected Omni method: ${result.method}`)
    assert(
      result.provenance?.source.version === expectedGepaVersion,
      'source GEPA version was not observed',
    )
    assert(
      result.provenance?.source.revision === expectedGepaRevision,
      'source GEPA revision was not observed',
    )
    assert(
      result.provenance?.bridge?.version === expectedBridgeVersion,
      'Omni agent-eval-rpc version was not observed',
    )
    assertShipped(result, 'Omni')
    assert(profile.tools.search === false, 'Omni mutated the baseline profile')
    assert(
      JSON.parse(result.candidate.profile.prompt.systemPrompt).k === 2 && result.candidate.profile.tools.search === true,
      'Omni did not produce the expected candidate',
    )
    assert(
      Number(result.provenance?.evaluationCount) > 0 &&
        Number(result.provenance?.evaluationCount) <= 12,
      `Omni evaluation count must be between 1 and 12, found ${String(result.provenance?.evaluationCount)}`,
    )
    assert(
      model.requests.length > 0 && model.requests.length <= 3,
      `Omni model requests must be between 1 and 3, found ${model.requests.length}`,
    )
    const omniLedger = assertSearchLedger(result, 'Omni GEPA')

    process.stdout.write(
      `${JSON.stringify({
        runtimeImport: '@tangle-network/agent-runtime',
        omni: {
          bridge: result.provenance.bridge.version,
          continuationEngines: 1,
          evaluations: result.provenance.evaluationCount,
          exploreEngines: 2,
          modelRequests: model.requests.length,
          revision: result.provenance.source.revision,
          source: result.provenance.source.version,
          searchLedger: omniLedger,
        },
      })}\n`,
    )
  } finally {
    await model.close()
    await rm(runDir, { recursive: true, force: true })
  }
}

function runGepa({
  runDir,
  modelUrl,
  objective = 'Return a JSON configuration whose k value is 2.',
  resume,
  beforeTurn,
  overrides,
}) {
  const profile = {
    name: 'packed-official-gepa',
    prompt: { systemPrompt: '{"k":1}' },
  }
  return improve(profile, {
    surface: 'prompt',
    executionRef: digest({ fixture: 'packed-official-gepa' }),
    method: officialGepa({
      objective,
      recipe: {
        kind: 'engine',
        run: gepaEngineRun(5),
      },
      optimizer: optimizerModel(modelUrl, 2_000),
      resume,
      trustResumeState: true,
      runner: {
        command: python,
        args: ['-m', 'agent_eval_rpc.gepa_bridge'],
      },
    }),
    trainScenarios: [{ id: 'train', kind: 'official', prompt: 'Set k to 2.' }],
    selectionScenarios: [{ id: 'selection', kind: 'official', prompt: 'Set k to 2.' }],
    testScenarios: [
      { id: 'test-1', kind: 'official', prompt: 'Set k to 2.' },
      { id: 'test-2', kind: 'official', prompt: 'Set k to 2 again.' },
      { id: 'test-3', kind: 'official', prompt: 'Set k to 2 for case 3.' },
      { id: 'test-4', kind: 'official', prompt: 'Set k to 2 for case 4.' },
      { id: 'test-5', kind: 'official', prompt: 'Set k to 2 for case 5.' },
      { id: 'test-6', kind: 'official', prompt: 'Set k to 2 for case 6.' },
    ],
    agent: async (candidate, scenario, context) => {
      await beforeTurn?.(scenario)
      return executeFreeFixtureAgent(context, () => ({
        text: candidate.prompt?.systemPrompt ?? '',
      }))
    },
    judges: [kEqualsTwoJudge],
    runDir,
    costCeiling: 1,
    seed: 7,
    resamples: 40,
    expectUsage: 'assert',
    optimizationRunOptions: { expectUsage: 'assert' },
    ...overrides,
  })
}

async function verifyExternalStringArtifact(runDir, model) {
  const marker = 'private-packed-consumer-artifact-marker'
  const optimizer = optimizerModel(model.baseUrl, 2_000)
  const recipe = { kind: 'engine', run: gepaEngineRun(5) }
  const runner = { command: python, args: ['-m', 'agent_eval_rpc.gepa_bridge'] }
  const initialRequests = model.requests.length
  let dispatched = 0
  const method = externalTextOptimizer({
    name: 'gepa',
    objective: 'Return a JSON configuration whose k value is 2.',
    optimizer: { model: optimizer.model, callRef: optimizer.callRef },
    settings: { recipe },
    describeArtifact: () => 'redacted evidence',
    create: (context) => gepaOptimizationMethod({ ...context, optimizer, recipe, runner }),
  })
  // This invokes the installed Runtime and Eval packages and the real GEPA
  // Python callback. Old Eval takes string evidence before its descriptor.
  await rejects(
    runGepa({
      runDir,
      modelUrl: model.baseUrl,
      overrides: {
        method,
        agent: async (_candidate, _scenario, context) => executeFreeFixtureAgent(context, () => {
          dispatched += 1
          return marker
        }),
      },
    }),
    /protected string artifacts are unsupported/,
  )
  assert(dispatched > 0, 'GEPA did not reach the evaluated artifact')
  assert(
    !JSON.stringify(model.requests.slice(initialRequests)).includes(marker),
    'raw artifact reached the optimizer model',
  )
  return true
}

// The run seed owns `engine.seed`: Eval refuses a caller-supplied one on both
// sides of the wire and the bridge forwards the comparison seed itself.
function gepaEngineRun(maxEvaluations) {
  return {
    engine: 'gepa',
    maxEvaluations,
    maxProposerCostUsd: 1,
    maxConcurrency: 1,
    stopAtScore: 1,
    engineConfig: {
      engine: {
        capture_stdio: false,
        max_workers: 1,
        parallel: false,
        raise_on_exception: true,
        use_cloudpickle: false,
      },
      reflection: {
        reflection_minibatch_size: 1,
        skip_perfect_score: false,
      },
    },
  }
}

function runSkillOpt(runDir, modelUrl) {
  const profile = {
    name: 'packed-official-skillopt',
    resources: {
      failOnError: true,
      skills: [{ kind: 'inline', name: 'answering', content: '# Answering\nAnswer normally.\n' }],
    },
  }
  return improve(profile, {
    surface: 'skills',
    skills: { resourceName: 'answering' },
    executionRef: digest({ fixture: 'packed-official-skillopt' }),
    method: officialSkillOpt({
      objective: 'Add the required response rule.',
      trainer: {
        epochs: 1,
        batchSize: 1,
        accumulation: 1,
        editBudget: 1,
        minEditBudget: 1,
        analystWorkers: 1,
        minibatchSize: 1,
        maxAnalystRounds: 1,
        evaluationWorkers: 1,
      },
      optimizer: optimizerModel(modelUrl, 256),
      maxEvaluations: 3,
      runner: { command: python },
    }),
    trainScenarios: [{ id: 'train', kind: 'official', prompt: 'Return READY.' }],
    selectionScenarios: [{ id: 'selection', kind: 'official', prompt: 'Return READY.' }],
    testScenarios: [
      { id: 'test-1', kind: 'official', prompt: 'Return READY.' },
      { id: 'test-2', kind: 'official', prompt: 'Return READY again.' },
      { id: 'test-3', kind: 'official', prompt: 'Return READY for case 3.' },
      { id: 'test-4', kind: 'official', prompt: 'Return READY for case 4.' },
      { id: 'test-5', kind: 'official', prompt: 'Return READY for case 5.' },
      { id: 'test-6', kind: 'official', prompt: 'Return READY for case 6.' },
    ],
    agent: async (candidate, _scenario, context) => executeFreeFixtureAgent(context, () => {
      const skill = candidate.resources?.skills?.find(
        (entry) => entry.kind === 'inline' && entry.name === 'answering',
      )
      return { text: skill?.kind === 'inline' ? skill.content : '' }
    }),
    judges: [requiredRuleJudge],
    runDir,
    costCeiling: 1,
    seed: 7,
    resamples: 40,
    expectUsage: 'assert',
    optimizationRunOptions: { expectUsage: 'assert' },
  })
}

async function executeFreeFixtureAgent(context, execute) {
  const model = 'local-deterministic-fixture'
  const attempt = await context.cost.runPaidCall({
    actor: 'optimizer-verification-fixture',
    model,
    maximumCharge: { externallyEnforcedMaximumUsd: 0 },
    execute: async () => execute(),
    receipt: () => ({ model, inputTokens: 0, outputTokens: 0, actualCostUsd: 0 }),
  })
  if (!attempt.succeeded) throw attempt.error
  return attempt.value
}

const kEqualsTwoJudge = {
  name: 'k-equals-two',
  dimensions: [{ key: 'correctness', description: 'candidate sets k to 2' }],
  judgeVersion: 'packed-k-equals-two/1',
  score: ({ artifact }) => {
    let score = 0
    try {
      score = JSON.parse(artifact.text).k === 2 ? 1 : 0
    } catch {
      score = 0
    }
    return {
      dimensions: { correctness: score },
      composite: score,
      notes: score ? '' : 'The candidate must be JSON with k set to 2.',
    }
  },
}

const requiredRuleJudge = {
  name: 'required-rule',
  dimensions: [{ key: 'correctness', description: 'candidate contains required rule' }],
  judgeVersion: 'packed-required-rule/1',
  score: ({ artifact }) => {
    const score = artifact.text.includes('ALWAYS_RETURN_READY') ? 1 : 0
    return {
      dimensions: { correctness: score },
      composite: score,
      notes: score ? '' : 'The required response rule is absent.',
    }
  },
}

function optimizerModel(baseUrl, maxOutputTokensPerRequest) {
  const profile = {
    name: 'packed-official-optimizer',
    harness: 'cli-base',
    model: {
      provider: 'local-openai-compatible',
      default: 'local-model',
      maxVisibleOutputTokens: maxOutputTokensPerRequest,
    },
  }
  const profileDigest = canonicalAgentProfileDigest(profile)
  return {
    model: 'local-model',
    callRef: `packed-official-optimizers:${profileDigest}:${new URL(baseUrl).origin}`,
    call: profileOptimizerModelCall({
      profile,
      context: 'packed official optimizer verification',
      executor: {
        backend: 'router',
        routerBaseUrl: baseUrl,
        routerKey: 'provider-secret',
      },
      pricing: {
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      },
    }),
    budget: {
      maxCostUsd: 1,
      maxRequests: 100,
      maxRequestBytes: 100_000,
      maxResponseBytes: 100_000,
      maxOutputTokensPerRequest,
      pricing: {
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      },
    },
  }
}

/**
 * The optimizer's search ledger, replayed from its bytes: closed, every cell
 * settled, and the returned winner as its selected node. With GEPA's
 * candidate population, every population candidate is a node and every
 * parent GEPA reports is a `correlated` edge into it.
 */
function assertSearchLedger(result, label) {
  const receipt = result.searchHistory
  assert(receipt?.complete === true, `${label} returned no closed search ledger`)
  const path = fileURLToPath(receipt.ledger.uri)
  const bytes = readFileSync(path)
  assert(
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` === receipt.ledger.sha256,
    `${label} ledger bytes differ from its receipt`,
  )
  const state = replaySearchLedgerText(bytes.toString('utf8'), receipt.summary.searchId, path)
  const { audit } = state
  assert(
    audit.status === 'closed' && audit.cells.open === 0 && audit.cells.settled > 0,
    `${label} ledger is not closed with settled cells`,
  )
  assert(
    audit.nodes === receipt.summary.nodes && audit.cells.allocated === receipt.summary.cells,
    `${label} receipt disagrees with its replayed ledger`,
  )
  const winner = state.nodeIdForDigest(surfaceContentHash(result.candidate.value))
  assert(
    winner !== undefined && winner === audit.selectedNodeId,
    `${label} ledger did not select the returned candidate`,
  )
  let populationNodes = 0
  let populationEdges = 0
  const summary = result.raw.best.provenance?.gepaCandidatePopulation
  if (summary) {
    const population = readGepaCandidatePopulationArtifact({ summary })
    const nodeOf = (candidate) =>
      state.nodeIdForDigest(surfaceContentHash(externalSurface(candidate.candidate)))
    const byIndex = new Map(population.candidates.map((candidate) => [candidate.index, candidate]))
    for (const candidate of population.candidates) {
      const nodeId = nodeOf(candidate)
      assert(nodeId, `${label} population candidate ${candidate.index} is not a ledger node`)
      populationNodes += 1
      for (const index of new Set(candidate.parentIndices.filter((i) => i !== null))) {
        const parentId = nodeOf(byIndex.get(index))
        if (parentId === nodeId) continue
        const edge = state
          .edges()
          .find(
            (e) => e.childNodeId === nodeId && e.parents.some((parent) => parent.nodeId === parentId),
          )
        assert(
          edge?.attribution === 'correlated',
          `${label} GEPA parent ${index} of candidate ${candidate.index} is not a correlated edge`,
        )
        populationEdges += 1
      }
    }
  }
  return {
    nodes: audit.nodes,
    edges: audit.edges,
    cells: audit.cells.settled,
    populationNodes,
    populationEdges,
  }
}

function digest(value) {
  const hex = createHash('sha256').update(JSON.stringify(value)).digest('hex')
  return `sha256:${hex}`
}

function localModelCostUsd(requestCount) {
  return requestCount * ((11 * 1) / 1_000_000 + (13 * 2) / 1_000_000)
}

function approximatelyEqual(left, right) {
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(left), Math.abs(right)) * 8
  return Math.abs(left - right) <= tolerance
}

function assertShipped(result, optimizer) {
  const { decision } = result.raw.best
  const evidence = {
    accountingComplete: result.cost.accountingComplete,
    accountingReasons: result.raw.totalCost.incompleteReasons.slice(0, 5),
    lift: result.lift,
    interval: result.liftInterval,
    pairs: decision.n,
    minimumPairs: decision.minimumPairs,
    sufficient: decision.sufficient,
    indeterminateCause: decision.indeterminateCause,
    clearsThreshold: decision.clearsThreshold,
    exactTestVetoes: decision.exactTestVetoes,
  }
  assert(result.decision === 'ship', `${optimizer} candidate was not promoted: ${JSON.stringify(evidence)}`)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function requiredEnv(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

async function startModelServer(content) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            index: 0,
            message: { content, role: 'assistant' },
          },
        ],
        created: 0,
        id: 'chatcmpl-local',
        model: 'local-model',
        object: 'chat.completion',
        usage: {
          completion_tokens: 13,
          prompt_tokens: 11,
          total_tokens: 24,
        },
      }),
    )
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('optimizer model server failed to bind')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}

await main()
