import { canonicalJson } from '@tangle-network/agent-eval'
import {
  type GepaOptimizationMethodConfig,
  gepaOptimizationMethod,
  type JudgeScore,
  type OptimizationMethod,
  type SearchRunIdentity,
  type SkillOptOptimizationMethodConfig,
  skillOptOptimizationMethod,
} from '@tangle-network/agent-eval/campaign'
import { canonicalCandidateDigest } from '../candidate-execution/digest'
import { ConfigError } from '../errors'
import { defaultRedactorIdentityMaterial, type Redactor, resolveRedactor } from '../redact'
import { privateValuePaths } from './candidate-validation'
import type {
  ImproveCandidateValidationInput,
  ImproveMethodContext,
  ImproveMethodFactory,
} from './improve'
import { assertNoCallerArtifactDescriptor, withMethodRuntimeControls } from './method-controls'

const defaultMaxFindingsChars = 50_000
const pythonClientDocs = 'https://github.com/tangle-network/agent-eval/tree/main/clients/python'
const bridgeInstall = '`python -m pip install "agent-eval-rpc==0.145.0"`'
const gepaWheelInstall = '`python -m pip install "gepa[full]==0.1.4"`'
const gepaSourceInstall =
  '`python -m pip install "gepa[full] @ git+https://github.com/gepa-ai/gepa.git@f919db0a622e2e9f9204779b81fe00cc1b2d808f"`'
const skillOptInstall =
  `${bridgeInstall}, then ` +
  '`python -m pip install "skillopt @ git+https://github.com/microsoft/SkillOpt.git@61735e3922efc2b90c6d6cab561e62e98452ca90"`'

/** Runtime context appended to an official optimizer's own configuration. */
export interface OfficialOptimizerContextOptions {
  /** Context supplied to the optimizer before Runtime appends the profile surface and findings. */
  background?: string
  /** Include current trace or analyst findings in the optimizer background. Default true. */
  includeFindings?: boolean
  /** Reject oversized serialized findings before starting Python. Default 50,000 characters. */
  maxFindingsChars?: number
  /**
   * Redact caller-supplied context and descriptors before they leave Runtime.
   * The built-in redactor is the default. Pass `false` only for public data
   * that has already been reviewed.
   */
  redact?: Redactor | false
  /** Authorize one exact candidate containing structurally sensitive fields.
   * The callback must return true for every accepted baseline and candidate. */
  authorizeSensitiveCandidate?: (input: OfficialSensitiveCandidateInput) => boolean
}

export interface OfficialSensitiveCandidateInput extends ImproveCandidateValidationInput {
  sensitivePaths: readonly string[]
}

/** Official GEPA configuration plus bounded Runtime findings context. */
export type OfficialGepaOptions<
  TScenario extends { id: string; kind: string },
  TArtifact = unknown,
> = Omit<
  GepaOptimizationMethodConfig<TScenario, TArtifact>,
  'background' | 'evaluationId' | 'searchLedger'
> &
  OfficialOptimizerContextOptions

/** Official SkillOpt configuration plus bounded Runtime findings context. */
export type OfficialSkillOptOptions<
  TScenario extends { id: string; kind: string },
  TArtifact = unknown,
> = Omit<
  SkillOptOptimizationMethodConfig<TScenario, TArtifact>,
  'background' | 'evaluationId' | 'searchLedger'
> &
  OfficialOptimizerContextOptions

/** Missing optional Python dependencies for an official optimizer. */
class OfficialOptimizerUnavailableError extends ConfigError {
  readonly optimizer: 'gepa' | 'skillopt'

  constructor(optimizer: 'gepa' | 'skillopt', cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    const install =
      optimizer === 'gepa'
        ? [
            `Install the Python bridge: ${bridgeInstall}.`,
            `The direct GEPA engine uses the published wheel: ${gepaWheelInstall}.`,
            `Composed recipes and source-only engines use the tested source revision: ${gepaSourceInstall}.`,
          ].join(' ')
        : `Install Microsoft SkillOpt: ${skillOptInstall}.`
    super(
      [
        `Official ${optimizer === 'gepa' ? 'GEPA' : 'SkillOpt'} could not start.`,
        'Runtime did not use a local fallback.',
        install,
        `Setup: ${pythonClientDocs}.`,
        `Cause: ${detail}`,
      ].join(' '),
      { cause },
    )
    this.optimizer = optimizer
  }
}

/**
 * Build a complete method backed by GEPA's official Optimize Anything API.
 *
 * The recipe is passed through unchanged. Use `engine`, `sequential`,
 * `adaptive-sequential`, `best-of`, `vote`, or `omni` explicitly.
 */
export function officialGepa<TScenario extends { id: string; kind: string }, TArtifact = unknown>(
  options: OfficialGepaOptions<TScenario, TArtifact>,
): ImproveMethodFactory<TScenario, TArtifact> {
  return officialOptimizer<TScenario, TArtifact, OfficialGepaOptions<TScenario, TArtifact>>(
    'gepa',
    options,
    (config) => gepaOptimizationMethod(config),
    'gepa',
  )
}

/** Build a complete method backed by Microsoft's official SkillOpt trainer. */
export function officialSkillOpt<
  TScenario extends { id: string; kind: string },
  TArtifact = unknown,
>(
  options: OfficialSkillOptOptions<TScenario, TArtifact>,
): ImproveMethodFactory<TScenario, TArtifact> {
  return officialOptimizer<TScenario, TArtifact, OfficialSkillOptOptions<TScenario, TArtifact>>(
    'skillopt',
    options,
    (config) => skillOptOptimizationMethod(config),
    'skillopt',
  )
}

export type ExternalTextOptimizerContext<
  TScenario extends { id: string; kind: string },
  TArtifact,
> = Pick<
  GepaOptimizationMethodConfig<TScenario, TArtifact>,
  | 'objective'
  | 'evaluationId'
  | 'background'
  | 'describeScenario'
  | 'describeArtifact'
  | 'searchLedger'
>

type RuntimeOptimizerBindingOptions<
  TScenario extends { id: string; kind: string },
  TArtifact,
> = OfficialOptimizerContextOptions &
  Pick<
    ExternalTextOptimizerContext<TScenario, TArtifact>,
    'objective' | 'describeScenario' | 'describeArtifact'
  >

export interface ExternalTextOptimizerOptions<
  TScenario extends { id: string; kind: string },
  TArtifact,
> extends RuntimeOptimizerBindingOptions<TScenario, TArtifact> {
  /** Stable machine name of the external method, for example prism. */
  name: string
  /** Exact model execution identity, excluding the transport or its credentials. */
  optimizer: { model: string; callRef: string }
  /** Finite JSON settings that affect the method's search identity. */
  settings: Record<string, unknown>
  /** The caller binds its Eval adapter to the prepared redacted evidence and ledger. */
  create: (
    context: ExternalTextOptimizerContext<TScenario, TArtifact>,
  ) => OptimizationMethod<TScenario, TArtifact>
}

/**
 * Bind an external text optimizer to Runtime's standard evidence and candidate controls.
 * Use structured artifacts with `describeArtifact` for protected evidence. Some supported
 * Eval versions use raw strings as optimizer evidence before consulting that hook, so this
 * binding refuses string artifacts unless the caller explicitly uses `redact: false`.
 */
export function externalTextOptimizer<
  TScenario extends { id: string; kind: string },
  TArtifact = unknown,
>(
  options: ExternalTextOptimizerOptions<TScenario, TArtifact>,
): ImproveMethodFactory<TScenario, TArtifact> {
  const { name, create, ...binding } = options
  if (!/^[a-z][a-z0-9-]*$/.test(name))
    throw new ConfigError('External optimizer needs a stable lowercase name')
  const snapshot = {
    ...binding,
    optimizer: { ...binding.optimizer },
    settings: structuredClone(binding.settings),
  }
  canonicalCandidateDigest(snapshot.settings)
  return officialOptimizer<TScenario, TArtifact, typeof snapshot>(name, snapshot, create)
}

/** Share evidence redaction, identity, and candidate controls across external optimizers. */
function officialOptimizer<
  TScenario extends { id: string; kind: string },
  TArtifact,
  TOptions extends RuntimeOptimizerBindingOptions<TScenario, TArtifact>,
>(
  optimizer: string,
  options: TOptions,
  create: (
    config: Omit<
      TOptions,
      keyof OfficialOptimizerContextOptions | 'describeScenario' | 'describeArtifact'
    > &
      ExternalTextOptimizerContext<TScenario, TArtifact>,
  ) => OptimizationMethod<TScenario, TArtifact>,
  builtin?: 'gepa' | 'skillopt',
): ImproveMethodFactory<TScenario, TArtifact> {
  const label =
    builtin === 'gepa'
      ? 'officialGepa'
      : builtin === 'skillopt'
        ? 'officialSkillOpt'
        : `externalTextOptimizer(${optimizer})`
  const {
    background,
    includeFindings = true,
    maxFindingsChars,
    describeScenario,
    describeArtifact,
    redact,
    authorizeSensitiveCandidate,
    ...config
  } = options
  const redactor = resolveRedactor(redact)
  const redactionPolicyRef = optimizerRedactionPolicyRef(redact)
  const guardStringArtifacts = builtin === undefined && redact !== false
  assertMaxFindingsChars(label, maxFindingsChars)
  const objective = redactOptimizerText(label, 'objective', config.objective, redactor)
  return (context) => {
    const externalEvaluationRef = optimizerEvidencePolicyRef({
      runtimeEvaluationRef: context.evaluationRef,
      redactionPolicyRef,
      guardStringArtifacts,
      describeScenario,
      describeArtifact,
      authorizeSensitiveCandidate,
    })
    const method = withOptimizerEvidence(
      label,
      builtin,
      externalEvaluationRef,
      redactor,
      redactionPolicyRef,
      guardStringArtifacts,
      create({
        ...config,
        objective,
        evaluationId: externalEvaluationRef,
        searchLedger: {
          identity: optimizerSearchIdentity(optimizer, context, externalEvaluationRef, config),
        },
        background: methodBackground({
          context,
          background,
          includeFindings,
          maxFindingsChars,
          label,
          redactor,
        }),
        ...(describeScenario
          ? {
              describeScenario: (scenario) =>
                redactOptimizerEvidence(
                  label,
                  'scenario descriptor',
                  describeScenario(scenario),
                  redactor,
                ),
            }
          : {}),
        ...(describeArtifact
          ? {
              describeArtifact: (artifact, scenario) =>
                redactOptimizerEvidence(
                  label,
                  'artifact descriptor',
                  describeArtifact(artifact, scenario),
                  redactor,
                ),
            }
          : {}),
      }),
    )
    return withMethodRuntimeControls(method, {
      costAttribution: 'optimizer-run',
      validateCandidate: (input) =>
        assertSafeOptimizerCandidate(label, input, authorizeSensitiveCandidate),
    })
  }
}

/**
 * The identities the optimizer's search ledger records. Its search source is
 * a digest of the optimizer's declared settings under this evaluation; the
 * upstream revision it ran is in the method's provenance. Its proposer is the
 * optimizer model Eval's proxy meters, or GEPA's own reflection model.
 */
function optimizerSearchIdentity(
  optimizer: string,
  context: ImproveMethodContext,
  evaluationId: string,
  config: object,
): SearchRunIdentity {
  // How a run is started, resumed or launched does not change the search, so
  // a resumed run records under the header of the run it continues.
  const {
    resume: _resume,
    trustResumeState: _trustResumeState,
    runner: _runner,
    timeoutMs: _timeoutMs,
    ...searchSettings
  } = config as Record<string, unknown>
  const search = {
    uri: `agent-runtime:official-${optimizer}`,
    revision: canonicalCandidateDigest({
      optimizer,
      evaluationId,
      // Functions (model calls, descriptors) are identified by evaluationId.
      settings: JSON.parse(JSON.stringify(searchSettings)) as unknown,
    }),
  }
  const model = (config as { optimizer?: { model: string; callRef: string } }).optimizer
  return {
    ...context.searchIdentity,
    search,
    proposer: model
      ? {
          kind: 'model',
          model: {
            provider: 'unspecified',
            alias: model.model,
            unknown: 'Eval meters each optimizer call; the ledger records the configured model',
          },
          source: {
            uri: `optimizer-call:${model.callRef}`,
            revision: canonicalCandidateDigest({ callRef: model.callRef, model: model.model }),
          },
        }
      : {
          kind: 'model',
          model: {
            provider: 'unspecified',
            alias: 'unspecified',
            unknown: 'GEPA calls the reflection model its recipe configures',
          },
          source: search,
        },
  }
}

function assertMaxFindingsChars(label: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new ConfigError(`${label}: maxFindingsChars must be a positive safe integer`)
  }
}

function methodBackground(options: {
  context: ImproveMethodContext
  background: string | undefined
  includeFindings: boolean
  maxFindingsChars: number | undefined
  label: string
  redactor: Redactor
}): string {
  const {
    context,
    background,
    includeFindings,
    maxFindingsChars = defaultMaxFindingsChars,
    label,
    redactor,
  } = options
  const safeBackground =
    background === undefined
      ? undefined
      : redactOptimizerText(label, 'background', background, redactor)
  const safeProfileName =
    context.profile.name === undefined
      ? undefined
      : redactOptimizerText(label, 'profile name', context.profile.name, redactor)
  const sections = [
    safeBackground?.trim(),
    safeProfileName
      ? `Agent profile: ${safeProfileName}. Surface: ${context.surface}.`
      : `Agent surface: ${context.surface}.`,
  ].filter((value): value is string => Boolean(value))
  if (includeFindings && context.findings.length > 0) {
    let serialized: string
    try {
      serialized = canonicalJson(
        redactOptimizerEvidence(label, 'findings', context.findings, redactor),
      )
    } catch (cause) {
      throw new ConfigError(`${label}: findings must be JSON-serializable`, { cause })
    }
    if (serialized.length > maxFindingsChars) {
      throw new ConfigError(
        `${label}: serialized findings exceed maxFindingsChars (${serialized.length} > ${maxFindingsChars})`,
      )
    }
    sections.push(`Observed failures:\n${serialized}`)
  }
  return sections.join('\n\n')
}

function assertSafeOptimizerCandidate(
  label: string,
  input: ImproveCandidateValidationInput,
  authorizeSensitiveCandidate: ((input: OfficialSensitiveCandidateInput) => boolean) | undefined,
): void {
  const privatePaths = privateValuePaths([input.value, input.candidateSurface])
  if (privatePaths.length > 0) {
    throw new ConfigError(
      `${label}: the selected profile surface contains a common credential or private value at ` +
        `${privatePaths.slice(0, 8).join(', ')}. ` +
        'Store live credentials as provider references, or remove private data before starting an external optimizer.',
    )
  }
  const sensitivePaths = sensitiveProfileSurfacePaths(input)
  if (sensitivePaths.length === 0) return
  let authorized = false
  if (authorizeSensitiveCandidate) {
    try {
      authorized =
        authorizeSensitiveCandidate(
          Object.freeze({
            ...input,
            sensitivePaths: Object.freeze([...sensitivePaths]),
          }),
        ) === true
    } catch (cause) {
      throw new ConfigError(`${label}: sensitive candidate authorization failed`, { cause })
    }
  }
  if (!authorized) {
    throw new ConfigError(
      `${label}: the selected profile surface contains fields that may carry private values: ` +
        `${sensitivePaths.slice(0, 8).join(', ')}. Remove them, replace values with safe references, ` +
        'or authorize the exact profile with authorizeSensitiveCandidate.',
    )
  }
}

function sensitiveProfileSurfacePaths(input: ImproveCandidateValidationInput): string[] {
  const paths = new Set<string>()
  if (
    input.surface === 'tools' ||
    input.surface === 'mcp' ||
    input.surface === 'hooks' ||
    input.surface === 'subagents' ||
    input.surface === 'agent-profile'
  ) {
    paths.add('$')
  }
  const seen = new WeakSet<object>()
  const visit = (current: unknown, path: string): void => {
    if (current === null || typeof current !== 'object') return
    if (seen.has(current)) return
    seen.add(current)
    if (Array.isArray(current)) {
      current.forEach((child, index) => {
        visit(child, `${path}[${index}]`)
      })
      return
    }
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      const childPath = `${path}.${key}`
      if (['env', 'headers', 'url', 'metadata', 'extensions'].includes(key.toLowerCase())) {
        paths.add(childPath)
        continue
      }
      visit(child, childPath)
    }
  }
  visit(input.value, '$')
  return [...paths]
}

function redactOptimizerEvidence(
  label: string,
  field: string,
  value: unknown,
  redactor: Redactor,
): unknown {
  try {
    return redactor(value)
  } catch (cause) {
    throw new ConfigError(`${label}: ${field} redaction failed`, { cause })
  }
}

function redactOptimizerText(
  label: string,
  field: string,
  value: string,
  redactor: Redactor,
): string {
  const redacted = redactOptimizerEvidence(label, field, value, redactor)
  if (typeof redacted !== 'string' || !redacted.trim()) {
    throw new ConfigError(`${label}: ${field} redaction must return a non-empty string`)
  }
  return redacted
}

function redactJudgeScore(score: JudgeScore, redactor: Redactor): JudgeScore {
  const notes = redactOptimizerEvidence('official optimizer', 'judge notes', score.notes, redactor)
  return {
    ...score,
    notes: typeof notes === 'string' ? notes : '[redacted]',
  }
}

function optimizerRedactionPolicyRef(
  redact: Redactor | false | undefined,
  builtInIdentity: unknown = defaultRedactorIdentityMaterial(),
): string {
  if (redact === false) return 'caller-approved-raw'
  return canonicalCandidateDigest({
    kind: redact === undefined ? 'default-redactor' : 'caller-redactor-with-default',
    builtIn: builtInIdentity,
    ...(redact === undefined
      ? {}
      : {
          callerSource: Function.prototype.toString.call(redact),
          composition: Function.prototype.toString.call(resolveRedactor),
        }),
  })
}

function optimizerEvidencePolicyRef(input: {
  runtimeEvaluationRef: ImproveMethodContext['evaluationRef']
  redactionPolicyRef: string
  guardStringArtifacts: boolean
  describeScenario: unknown
  describeArtifact: unknown
  authorizeSensitiveCandidate: unknown
}): ReturnType<typeof canonicalCandidateDigest> {
  return canonicalCandidateDigest({
    runtimeEvaluationRef: input.runtimeEvaluationRef,
    redactionPolicyRef: input.redactionPolicyRef,
    ...(input.guardStringArtifacts ? { stringArtifactPolicy: 'refuse-before-eval' } : {}),
    describeScenario: callbackSource(input.describeScenario),
    describeArtifact: callbackSource(input.describeArtifact),
    authorizeSensitiveCandidate: callbackSource(input.authorizeSensitiveCandidate),
  })
}

function callbackSource(callback: unknown): string | null {
  return typeof callback === 'function' ? Function.prototype.toString.call(callback) : null
}

function withOptimizerEvidence<TScenario extends { id: string; kind: string }, TArtifact>(
  label: string,
  builtin: 'gepa' | 'skillopt' | undefined,
  evaluationRef: ImproveMethodContext['evaluationRef'],
  redactor: Redactor,
  redactionPolicyRef: string,
  guardStringArtifacts: boolean,
  method: OptimizationMethod<TScenario, TArtifact>,
): OptimizationMethod<TScenario, TArtifact> {
  return {
    ...method,
    async optimize(input) {
      assertNoCallerArtifactDescriptor(input, label)
      let artifactRefusal: ConfigError | undefined
      const guardedDispatch: typeof input.dispatchWithSurface = async (surface, scenario, ctx) => {
        if (artifactRefusal) throw artifactRefusal
        const artifact = await input.dispatchWithSurface(surface, scenario, ctx)
        if (typeof artifact === 'string') {
          artifactRefusal ??= new ConfigError(
            `${label}: protected string artifacts are unsupported; return a structured artifact and describe it with describeArtifact`,
          )
          throw artifactRefusal
        }
        return artifact
      }
      try {
        const judges = input.judges.map((judge) =>
          Object.freeze({
            ...judge,
            judgeVersion: canonicalCandidateDigest({
              evaluationRef,
              name: judge.name,
              dimensions: judge.dimensions,
              judgeVersion: judge.judgeVersion ?? null,
              outwardEvidence: redactionPolicyRef,
            }),
            async score(scoreInput: Parameters<typeof judge.score>[0]) {
              return redactJudgeScore(await judge.score(scoreInput), redactor)
            },
          }),
        )
        const result = await method.optimize({
          ...input,
          ...(guardStringArtifacts ? { dispatchWithSurface: guardedDispatch } : {}),
          judges: Object.freeze(judges),
        })
        if (artifactRefusal) throw artifactRefusal
        return result
      } catch (cause) {
        if (artifactRefusal) throw artifactRefusal
        if (builtin && isMissingDependency(builtin, cause)) {
          throw new OfficialOptimizerUnavailableError(builtin, cause)
        }
        throw cause
      }
    },
  }
}

function isMissingDependency(optimizer: 'gepa' | 'skillopt', cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause)
  const common = [
    `${optimizer === 'gepa' ? 'GEPA' : 'SkillOpt'} bridge could not start`,
    'source inspection could not start',
    "No module named 'agent_eval_rpc'",
    `No module named 'agent_eval_rpc.${optimizer === 'gepa' ? 'gepa_bridge' : 'skillopt_bridge'}'`,
  ]
  const specific =
    optimizer === 'gepa'
      ? [
          'requires GEPA',
          "requires GEPA's Optimize Anything",
          "No module named 'gepa'",
          'gepa is importable but its package metadata is unavailable',
        ]
      : [
          'requires skillopt',
          'requires SkillOpt',
          "No module named 'skillopt'",
          'skillopt is importable but its package metadata is unavailable',
        ]
  return [...common, ...specific].some((fragment) => message.includes(fragment))
}
