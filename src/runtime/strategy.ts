/**
 * The general agentic primitive — sequential (depth) and parallel (breadth) over a shared,
 * checkable artifact, driven through the keystone Supervisor as one recursive `Agent.act`.
 *
 * The domain lives behind ONE seam — `AgenticSurface` (open an artifact, list tools, call a tool,
 * score the artifact, close it). EnterpriseOps implements it (seed a gym DB, MCP tools, SQL
 * verifier); Commit0/AppWorld/terminal-bench implement it the same way (a repo workspace, shell
 * tools, the test suite). The drivers below are domain-blind: they run over any surface.
 *
 * Two shapes, the agent's POMDP rollout as the unit:
 *  - DEPTH   one persistent artifact carried across shots. Each shot the agent works the tool loop;
 *            between shots a trace-analyst (selector≠judge: reads the trajectory, never the score)
 *            steers the resumed session toward what's unfinished. shot n stands on shot n-1's
 *            artifact state + history. This is continuation — long-horizon, same artifact.
 *  - BREADTH K independent artifacts, each a fresh rollout, the deployable verifier picks the best.
 *
 * Both are an `Agent` whose `act` spawns leaf shots through `scope.spawn` and reacts via
 * `scope.next()` — so the conserved budget pool meters them (equal-k by construction), the journal
 * records the tree, and the same primitive nests. `runAgentic` runs the chosen driver through
 * `createSupervisor().run`. Each leaf carries its own per-spawn executor factory over the open
 * `Executor` seam, rather than using profile metadata to select behavior.
 */

import type { ChatClient } from '@tangle-network/agent-eval'
import { type AgentProfile, agentProfileSchema } from '@tangle-network/agent-interface'
import { InMemoryResultBlobStore, InMemorySpawnJournal } from '../durable/in-memory-spawn-stores'
import type { RuntimeHooks } from '../runtime-hooks'
import { observe } from './observe'
import type { Outcome } from './personify/types'
import type { Corpus } from './personify/wave-types'
import { profileChatClient } from './profile-chat-client'
import type { Strategy, StrategyResult } from './strategy-author'
import { collectAgentTurn, streamAgentTurn } from './stream-agent-turn'
import { firstOf } from './supervise/cut-text'
import { withDriverExecutor } from './supervise/driver-executor'
import {
  assertExecutableAgentProfile,
  concreteModelId,
  profileModelExecutionSettings,
} from './supervise/model-policy'
import { createExecutor, createExecutorRegistry } from './supervise/runtime'
import { createSupervisor } from './supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  Budget,
  Executor,
  ExecutorResult,
  ExecutorToolCall,
  Handle,
  Scope,
  Settled,
} from './supervise/types'

// ── The general surface seam (the only thing a new benchmark implements) ─────────

export interface AgenticTask {
  readonly id: string
  readonly userPrompt: string
  /** Opaque domain payload the surface reads (EOPS: servers/verifiers/tools), answers included. A
   *  `defineStrategy` strategy gets only the keys in `shownMeta`. */
  readonly meta?: Record<string, unknown>
  /** The keys of `meta` that a worker may know. Never list one that holds an answer or a hidden
   *  check. Default: `visibleChecks` and `entryPoint`, which `structuralRollout` reads. */
  readonly shownMeta?: readonly string[]
}

export interface ArtifactHandle {
  readonly id: string
  readonly surface: string
  /** Opaque per-artifact context the surface stashes (EOPS: the seeded gym server + db id). */
  readonly ctx?: unknown
}

export interface AgenticTool {
  readonly type: 'function'
  readonly function: { name: string; description?: string; parameters: Record<string, unknown> }
}

export interface SurfaceScore {
  passes: number
  total: number
  /** Checks left out of `total` because they are malformed (data defect, not the agent). For
   *  information: to say that nothing was scored, `AgenticSurface.score` throws. */
  errored: number
}

/** A stateful, checkable environment an agent operates over with tools. Open behind one interface. */
export interface AgenticSurface {
  readonly name: string
  open(task: AgenticTask): Promise<ArtifactHandle>
  tools(task: AgenticTask, handle: ArtifactHandle): Promise<AgenticTool[]>
  call(handle: ArtifactHandle, name: string, args: Record<string, unknown>): Promise<string>
  /**
   * Check the artifact. A score says the check ran: `passes: 0` is a zero the agent earned.
   * When the check could not run (a grader that is down, a missing workspace), throw. That is the
   * one way to say "not scored", and a comparison then counts no zero. A `total` of 0 is taken as
   * the same, because no check was left.
   */
  score(task: AgenticTask, handle: ArtifactHandle): Promise<SurfaceScore>
  close(handle: ArtifactHandle): Promise<void>
}

export interface AgenticOptions {
  routerBaseUrl: string
  routerKey: string
  /** Exact worker identity. Model and standing instructions are read only from this profile. */
  workerProfile: AgentProfile
  /** Optional completion transport (see `RouterConfig.complete`): when set, BOTH legs of an
   *  offline run use it instead of `fetch`-ing the router — the worker's tool loop (threaded into
   *  its `routerToolLoop` cfg) AND the analyst's critic (its `ChatClient` is bound to this same
   *  transport). One injected responder serves both, as a localhost mock endpoint would. Absent ⇒
   *  the live router fetch path (the default). */
  complete?: (body: Record<string, unknown>) => Promise<unknown>
  /** Exact critic identity. It answers in one completion, so it may enable no tools and set no
   *  `maxTurns`. Omitted means the worker's profile without its tools and its turn loop. */
  analystProfile?: AgentProfile
  /** Across-run learning: when set, the analyst's observe() pass appends trace-derived
   *  facts here (the flywheel write side). Read-back is opt-in via `corpusReadback`
   *  because unconditional priming can pollute context on some domains. */
  corpus?: Corpus
  /** Tags written onto learned facts (and used by the caller's priming query). */
  corpusTags?: string[]
  /** In-context learning: when set, query `corpus` before each depth shot and inject
   *  the top trace-derived facts as guidance for the active run. No corpus means no read-back. */
  corpusReadback?: CorpusReadbackOptions
  /** Count every `defineStrategy` strategy by the state it leaves, whatever rule it declares.
   *  `runBenchmark` and `runStrategyEvolution` always do; set it to compare your own runs. */
  scoring?: 'final'
}

/**
 * What a strategy's score counts.
 * - `final`: each artifact as the strategy left it, checked once more after the last shot. The
 *   best artifact is the result. `refine`, `relay`, `sample` and `board` count this way.
 * - `best`: the highest check after any shot, even when a later shot damaged the artifact. More
 *   shots on one artifact are more chances, so it does not compare fairly with `final`.
 */
export type StrategyScoring = 'final' | 'best'

/**
 * Why a strategy stopped. `solved`: a shot passed the check. `budget`: every shot was used.
 * `reviewer`: the reviewer found nothing left to do, with shots unused. `failed`: a shot or the
 * reviewer went down, or the pool refused one.
 */
export type StrategyStop = 'solved' | 'budget' | 'reviewer' | 'failed'

/** A shot, a review, a handoff or a note that gave no result, and why. */
export interface StrategyFailedStep {
  /** `shot:<n>`, `rollout:<n>` or `analyst:<n>`. */
  step: string
  reason: string
}

export interface CorpusReadbackOptions {
  /** Minimum confidence for a fact to be injected. Default 0.7. */
  minConfidence?: number
  /** Extra tags a fact must carry, in addition to `corpusTags`. */
  tags?: ReadonlyArray<string>
  /** Max facts injected per shot. Default 3. */
  maxFacts?: number
  /** Default false: only facts tagged `audience:agent` are injected into the worker. */
  includeOperatorFacts?: boolean
}

// ── The unit: one agentic shot (a bounded tool loop) over a handle ───────────────

/** One provider-neutral conversation record carried between strategy shots. */
export type StrategyMessage = Record<string, unknown>
interface ToolCall {
  id: string
  function: { name: string; arguments: string }
}

export interface ShotTask {
  task: AgenticTask
  handle?: ArtifactHandle // present ⇒ DEPTH (shared artifact); absent ⇒ BREADTH (open own)
  messages?: StrategyMessage[] // carried conversation (depth); fresh when absent
  steer?: string // analyst-derived steer injected before this shot (depth)
  profile?: AgentProfile // exact role/model override for this shot
  tools?: string[] // restrict THIS shot to these domain tools (names); unknown names throw
  /** analyst leaf only: a RAW instruction — the analyst answers it over the trajectory
   *  directly (no findings schema). The verdict-capable channel. */
  rawInstruction?: string
}

interface ShotOut {
  messages: StrategyMessage[]
  completions: number
  toolCalls: number
  toolErrors: number
  /** Real router usage summed over the shot's turns; zeros only when the provider omits usage. */
  tokens: { input: number; output: number }
  /** False when any Router turn omitted usage. */
  tokensKnown?: false
  /** Provider-billed dollars over the shot's turns; `usdKnown` is false when any turn billed none. */
  usd: number
  usdKnown: boolean
}

const taskNudge =
  'Use the available tools to bring the artifact to the required final state. Address EVERY distinct ' +
  'change the request implies. After each tool result, check what remains and continue. Re-read the ' +
  'values you set to confirm they took. Reply DONE only once every required change is made and verified.'

function exactAgenticProfile(profile: AgentProfile, context: string): AgentProfile {
  const parsed = agentProfileSchema.safeParse(profile)
  if (!parsed.success) throw new Error(`${context}: invalid AgentProfile: ${parsed.error.message}`)
  return parsed.data
}

/** The profile for one plain completion, such as a review, a handoff or a note. A direct completion
 *  refuses enabled tools without their schemas and the settings of a turn loop, so a worker's own
 *  profile can run its shots but not its reviews. Model, instructions and the rest stay. */
export function completionProfile(profile: AgentProfile): AgentProfile {
  const { tools: _tools, model, ...rest } = profile
  if (!model?.metadata) return { ...rest, ...(model ? { model } : {}) }
  const {
    maxTurns: _maxTurns,
    codeMode: _codeMode,
    toolChoice: _toolChoice,
    ...metadata
  } = model.metadata
  return { ...rest, model: { ...model, metadata } }
}

/** Who reviews and writes notes: the analyst the caller named, or the worker without its tools. */
export function analystProfileOf(
  opts: Pick<AgenticOptions, 'workerProfile' | 'analystProfile'>,
): AgentProfile {
  return opts.analystProfile ?? completionProfile(opts.workerProfile)
}

function requiredProfileModel(profile: AgentProfile, context: string): string {
  assertExecutableAgentProfile(profile, context)
  const model = concreteModelId(profile.model?.default)
  if (!model) {
    throw new Error(
      `${context}: AgentProfile.model.default must name the exact provider model; runtime-selected and missing models are not executable`,
    )
  }
  return model
}

function profileSystemPrompt(profile: AgentProfile): string {
  const sections = [
    profile.prompt?.systemPrompt,
    profile.prompt?.appendSystemPrompt,
    ...(profile.prompt?.instructions ?? []),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  const instructions = profile.resources?.instructions
  if (typeof instructions === 'string' && instructions.trim()) sections.push(instructions)
  else if (
    instructions &&
    typeof instructions === 'object' &&
    instructions.kind === 'inline' &&
    instructions.content.trim()
  ) {
    sections.push(instructions.content)
  } else if (instructions && typeof instructions === 'object' && instructions.kind === 'github') {
    throw new Error(
      'agentic profile: github resource instructions require a workspace materializer; use inline instructions for the direct Router worker',
    )
  }
  return sections.join('\n\n')
}

function assertProfileTools(
  profile: AgentProfile,
  tools: ReadonlyArray<AgenticTool>,
  context: string,
): void {
  const supplied = new Set(tools.map((tool) => tool.function.name))
  const declared = profile.tools ?? {}
  for (const name of supplied) {
    if (declared[name] !== true) {
      throw new Error(
        `${context}: tool ${JSON.stringify(name)} is not enabled by AgentProfile.tools`,
      )
    }
  }
  for (const [name, enabled] of Object.entries(declared)) {
    if (enabled && !supplied.has(name)) {
      throw new Error(
        `${context}: AgentProfile enables tool ${JSON.stringify(name)} but the surface did not supply it`,
      )
    }
  }
}

/** One shot: run the agent's tool loop (≤ innerTurns) over the handle, mutating the artifact via
 *  `surface.call`, carrying `messages`. Returns the updated conversation + counts. */
async function runShot(
  surface: AgenticSurface,
  _task: AgenticTask,
  handle: ArtifactHandle,
  tools: AgenticTool[],
  messages: StrategyMessage[],
  opts: AgenticOptions,
  profileOverride?: AgentProfile,
): Promise<ShotOut> {
  // The canonical off-box tool loop (routerToolLoop) drives the turns; this shot supplies
  // the carried conversation (depth continuation, via initialMessages) and the tool dispatch
  // (surface.call). An ERROR:-prefixed result or a thrown call is a real tool outcome —
  // counted as a toolError and fed back to the model, never thrown to kill the shot.
  let toolErrors = 0
  const execute = async (name: string, args: Record<string, unknown>): Promise<string> => {
    try {
      const out = await surface.call(handle, name, args)
      if (out.startsWith('ERROR:')) toolErrors += 1
      return out
    } catch (e) {
      toolErrors += 1
      return `ERROR: ${e instanceof Error ? e.message : String(e)}`
    }
  }
  const profile = exactAgenticProfile(profileOverride ?? opts.workerProfile, 'agentic shot')
  requiredProfileModel(profile, 'agentic shot')
  profileModelExecutionSettings(profile, 'agentic shot')
  assertProfileTools(profile, tools, 'agentic shot')
  const factory = createExecutor({
    backend: 'router-tools',
    routerBaseUrl: opts.routerBaseUrl,
    routerKey: opts.routerKey,
    tools,
    executeToolCall: execute,
    ...(opts.complete ? { complete: opts.complete } : {}),
  })
  const turn = await collectAgentTurn(
    streamAgentTurn(
      { kind: 'executor', profile, factory },
      {
        providerOptions: {
          messages,
        },
      },
    ),
  )
  if (turn.status !== 'completed') {
    throw new Error(`agentic shot failed: ${turn.error?.message ?? turn.status}`)
  }
  const out = turn.output as
    | { messages?: StrategyMessage[]; turns?: number; toolCalls?: ExecutorToolCall[] }
    | undefined
  return {
    messages: out?.messages ?? messages,
    completions: out?.turns ?? 0,
    toolCalls: out?.toolCalls?.length ?? 0,
    toolErrors,
    tokens: { input: turn.usage.input, output: turn.usage.output },
    ...(turn.usage.tokensKnown === false ? { tokensKnown: false } : {}),
    ...billedSpend(turn.usage.usdKnown === false ? undefined : turn.usage.costUsd),
  }
}

/** Provider-billed dollars of one call, or unknown when it billed none: never a fabricated 0. */
function billedSpend(costUsd: number | null | undefined): { usd: number; usdKnown: boolean } {
  return typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0
    ? { usd: costUsd, usdKnown: true }
    : { usd: 0, usdKnown: false }
}

/** The trace-analyst (selector≠judge): reads ONLY the trajectory + task, never the score. */
/** The depth STEERER, on the CANONICAL analyst: agent-eval's `observe()` (makeFinding +
 *  ChatClient + the derived_from_judge firewall) reads the agent's tool-call trajectory
 *  (behavior, never the score) and returns findings; we steer on their recommended_actions.
 *  The trajectory (calls + RESULTS) rides in `output` so the analyst sees what actually
 *  happened, not just tool names. No actionable findings ⇒ COMPLETE (depth self-terminates). */
interface AnalyzeOut {
  steer: string
  tokens: { input: number; output: number }
  /** False when any analyst call omitted usage. */
  tokensKnown?: false
  usd: number
  usdKnown: boolean
}

/** The firewall's input shape: the trajectory as compacted text — calls, results,
 *  assistant text. NEVER scores, NEVER check internals. Shared by both analyst channels.
 *  A long run keeps whole steps from its start and, with twice the room, from its end: that is
 *  where it failed. */
function compactTrajectory(messages: StrategyMessage[]): string {
  const short = (text: string, max: number) =>
    text.length > max ? `${firstOf(text, max)}… [${text.length - max} more characters]` : text
  const steps = messages
    .filter((m) => m.role === 'assistant' || m.role === 'tool')
    .map((m) => {
      if (m.role === 'tool') return `RESULT ${short(String(m.content), 280)}`
      const calls = (m.tool_calls as ToolCall[] | undefined)
        ?.map((c) => `${c.function.name}(${c.function.arguments})`)
        .join(', ')
      return calls ? `CALL ${short(calls, 1000)}` : `SAY ${short(String(m.content), 200)}`
    })
  // How many of `some` fit in `room` characters, one line each.
  const stepsThatFit = (some: string[], room: number) => {
    let left = room
    const over = some.findIndex((step) => {
      left -= step.length + 1
      return left < 0
    })
    return over < 0 ? some.length : over
  }
  if (stepsThatFit(steps, 7000) === steps.length) return steps.join('\n')
  const first = stepsThatFit(steps, 2300)
  const last = steps.length - stepsThatFit(steps.slice(first).reverse(), 4600)
  return [
    ...steps.slice(0, first),
    `[${last - first} steps in between are not shown]`,
    ...steps.slice(last),
  ].join('\n')
}

/** The analyst's chat seam: the live router by default, or — when a `complete` transport is
 *  injected — that SAME transport, so an offline run drives the critic with no network too (the
 *  worker and the analyst share the one injected responder, exactly as a localhost mock would
 *  serve both). The critic speaks the OpenAI request shape; we forward it to `complete` and lift
 *  the parsed `/chat/completions` JSON back into a `ChatResponse`. */
function analystChat(opts: AgenticOptions, profile: AgentProfile): ChatClient {
  return profileChatClient({
    profile,
    context: 'agentic analyst',
    executor: {
      backend: 'router',
      routerBaseUrl: opts.routerBaseUrl,
      routerKey: opts.routerKey,
      ...(opts.complete ? { complete: opts.complete } : {}),
    },
  })
}

/** The RAW analyst channel: the firewalled critic answers `instruction` over the
 *  trajectory directly — no findings schema, no recommended-action extraction. The
 *  channel for verdict-shaped steering (budget controllers, calibrated predictions)
 *  whose output format the findings protocol would strip. Same firewall as analyze():
 *  trajectory in, never scores. */
async function consultAnalyst(
  task: AgenticTask,
  messages: StrategyMessage[],
  instruction: string,
  opts: AgenticOptions,
): Promise<AnalyzeOut> {
  const trajectory = compactTrajectory(messages)
  const analystProfile = exactAgenticProfile(analystProfileOf(opts), 'agentic analyst')
  const analystModel = requiredProfileModel(analystProfile, 'agentic analyst')
  const chat = analystChat(opts, analystProfile)
  // The profile owns the standing system instruction. This strategy-authored question is task
  // input, so it stays in the user turn even when a trajectory is present.
  const consultMessages = [
    {
      role: 'user' as const,
      content: trajectory
        ? `${instruction}\n\nTASK: ${firstOf(task.userPrompt, 1500)}\n\nTRAJECTORY:\n${trajectory}`
        : `${instruction}\n\nTASK:\n${firstOf(task.userPrompt, 1500)}`,
    },
  ]
  const res = await chat.chat({
    model: analystModel,
    messages: consultMessages,
  })
  const usage = (
    res as {
      usage?: {
        promptTokens?: number
        prompt_tokens?: number
        completionTokens?: number
        completion_tokens?: number
        captured?: boolean
      }
    }
  ).usage
  const input = usage?.promptTokens ?? usage?.prompt_tokens
  const output = usage?.completionTokens ?? usage?.completion_tokens
  const tokensKnown =
    usage?.captured !== false && typeof input === 'number' && typeof output === 'number'
  return {
    steer: res.content.trim(),
    tokens: {
      input: input ?? 0,
      output: output ?? 0,
    },
    ...(tokensKnown ? {} : { tokensKnown: false }),
    ...billedSpend(res.costUsd),
  }
}

async function analyze(
  task: AgenticTask,
  messages: StrategyMessage[],
  opts: AgenticOptions,
): Promise<AnalyzeOut> {
  const trajectory = compactTrajectory(messages)
  const analystProfile = exactAgenticProfile(analystProfileOf(opts), 'agentic analyst')
  const obs = await observe(
    {
      task: task.userPrompt,
      output: trajectory,
      trace: messages,
      outcome: 'failed',
      runId: task.id,
    },
    {
      profile: analystProfile,
      executor: {
        backend: 'router',
        routerBaseUrl: opts.routerBaseUrl,
        routerKey: opts.routerKey,
        ...(opts.complete ? { complete: opts.complete } : {}),
      },
      // Already shortened; a second cut would lose the last steps again.
      maxOutputChars: trajectory.length,
      ...(opts.corpus ? { corpus: opts.corpus, tags: opts.corpusTags ?? [] } : {}),
    },
  )
  // The steer = the analyst's recommended actions for the agent. Empty ⇒ nothing left to do.
  const steer = obs.findings
    .map((f) => f.recommended_action)
    .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
    .join('\n')
    .trim()
  return {
    steer: steer || 'COMPLETE',
    tokens: { input: obs.usage.input, output: obs.usage.output },
    ...(obs.usage.known ? {} : { tokensKnown: false }),
    ...billedSpend(obs.usage.costUsd),
  }
}

async function renderCorpusReadback(opts: AgenticOptions): Promise<string> {
  if (!opts.corpus || !opts.corpusReadback) return ''
  const maxFacts = opts.corpusReadback.maxFacts ?? 3
  if (!Number.isInteger(maxFacts) || maxFacts < 0) {
    throw new Error(`corpusReadback.maxFacts must be a non-negative integer, got ${maxFacts}`)
  }
  if (maxFacts === 0) return ''

  const tags = [
    ...(opts.corpusTags ?? []),
    ...(opts.corpusReadback.tags ?? []),
    ...(opts.corpusReadback.includeOperatorFacts ? [] : ['audience:agent']),
  ]
  const facts = await opts.corpus.query({
    ...(tags.length > 0 ? { tags } : {}),
    minConfidence: opts.corpusReadback.minConfidence ?? 0.7,
    limit: maxFacts,
  })
  if (facts.length === 0) return ''

  const rendered = facts.map((fact) =>
    fact.rationale ? `- ${fact.claim} (${fact.rationale})` : `- ${fact.claim}`,
  )
  return `Relevant learned facts from prior attempts:\n${rendered.join('\n')}`
}

// ── Leaf executors (one shot / one analyst), constructed per spawn from the surface ──

/** Measured result of one strategy shot. */
export interface StrategyShotResult {
  messages: StrategyMessage[]
  score: number
  passes: number
  total: number
  completions: number
  toolErrors: number
}

/** Resolve a shot: if `handle` given, operate on the SHARED artifact (depth); else open+score+close
 *  an OWN artifact (breadth). Always scores the artifact's final state as the deployable verdict. */
function shotExecutor(surface: AgenticSurface, opts: AgenticOptions): Executor<unknown> {
  let artifact: ExecutorResult<unknown> | undefined
  return {
    runtime: 'agentic-shot',
    async execute(task: unknown): Promise<ExecutorResult<unknown>> {
      const t = task as ShotTask
      const own = !t.handle
      const handle = t.handle ?? (await surface.open(t.task))
      try {
        const allTools = await surface.tools(t.task, handle)
        // Tool SELECTION is a strategy decision (which of the domain's tools this shot
        // sees) — restriction-only: a strategy can focus a shot, never grant a tool the
        // domain didn't offer. Unknown names fail loud (an authored typo must not
        // silently become an unrestricted shot).
        let tools = allTools
        if (t.tools) {
          const known = new Set(allTools.map((tool) => tool.function.name))
          const unknown = t.tools.filter((name) => !known.has(name))
          if (unknown.length > 0) {
            throw new Error(
              `shot tools: unknown tool name(s) ${unknown.join(', ')} — domain offers: ${[...known].join(', ')}`,
            )
          }
          const want = new Set(t.tools)
          tools = allTools.filter((tool) => want.has(tool.function.name))
        }
        // An EMPTY messages array means "fresh" too — an authored body passing
        // `messages: []` must not silently blank the worker's system/task prompt.
        const profile = exactAgenticProfile(t.profile ?? opts.workerProfile, 'agentic shot')
        const systemPrompt = profileSystemPrompt(profile)
        const messages: StrategyMessage[] = t.messages?.length
          ? [...t.messages]
          : [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: `${t.task.userPrompt}\n\n${taskNudge}` },
            ]
        // On a CARRIED conversation, a profile switch arrives as a role hand-off message.
        if (t.messages?.length && t.profile && systemPrompt) {
          messages.push({
            role: 'user',
            content: `[hand-off] You are now acting as: ${systemPrompt}`,
          })
        }
        if (t.steer) messages.push({ role: 'user', content: t.steer })
        const shot = await runShot(surface, t.task, handle, tools, messages, opts, profile)
        const s = await surface.score(t.task, handle)
        const score = s.total > 0 ? s.passes / s.total : 0
        const out: StrategyShotResult = {
          messages: shot.messages,
          score,
          passes: s.passes,
          total: s.total,
          completions: shot.completions,
          toolErrors: shot.toolErrors,
        }
        artifact = {
          outRef: `shot:${handle.id}:${shot.completions}:${s.passes}/${s.total}`,
          out,
          verdict: { valid: s.total > 0 && s.passes === s.total, score },
          // Real usage to the conserved pool: tokens from the router responses; dollars only
          // when the provider billed them (never a fabricated number).
          spent: {
            iterations: shot.completions,
            tokens: shot.tokens,
            ...(shot.tokensKnown === false ? { tokensKnown: false } : {}),
            usd: shot.usd,
            usdKnown: shot.usdKnown,
            ms: 0,
          },
        }
        return artifact
      } finally {
        if (own) await surface.close(handle)
      }
    },
    teardown: () => Promise.resolve({ destroyed: true }),
    resultArtifact() {
      if (!artifact) throw new Error('shotExecutor: resultArtifact before execute')
      return artifact
    },
  }
}

function analystExecutor(opts: AgenticOptions): Executor<unknown> {
  let artifact: ExecutorResult<unknown> | undefined
  return {
    runtime: 'agentic-analyst',
    async execute(task: unknown): Promise<ExecutorResult<unknown>> {
      const t = task as { task: AgenticTask; messages: StrategyMessage[]; rawInstruction?: string }
      const { steer, tokens, tokensKnown, usd, usdKnown } = t.rawInstruction
        ? await consultAnalyst(t.task, t.messages, t.rawInstruction, opts)
        : await analyze(t.task, t.messages, opts)
      artifact = {
        outRef: `analyst:${steer.length}`,
        out: steer,
        spent: {
          iterations: 1,
          tokens,
          ...(tokensKnown === false ? { tokensKnown: false } : {}),
          usd,
          usdKnown,
          ms: 0,
        },
      }
      return artifact
    },
    teardown: () => Promise.resolve({ destroyed: true }),
    resultArtifact() {
      if (!artifact) throw new Error('analystExecutor: resultArtifact before execute')
      return artifact
    },
  }
}

export function createStrategyLeaf(
  name: string,
  kind: 'shot' | 'analyst',
  profile: AgentProfile,
  surface: AgenticSurface,
  opts: AgenticOptions,
): Agent<unknown, Outcome<unknown>> {
  const exactProfile = exactAgenticProfile(profile, `agentic ${kind}`)
  const agent = {
    name,
    executorSpec: {
      profile: {
        ...exactProfile,
        name,
      },
      harness: null,
      // The execution behavior is a trusted, per-spawn factory. It is not profile metadata, so
      // changing a descriptive profile field can never select a different Runtime authority path.
      executorFactory: () =>
        (kind === 'analyst'
          ? analystExecutor(opts)
          : shotExecutor(surface, opts)) as Executor<unknown>,
    } as AgentSpec,
    act(): Promise<Outcome<unknown>> {
      // SPAWNED, not run: its `executorSpec` resolves its per-spawn leaf executor. `act` is never
      // called for a spawned child; it fails loud if mis-used as a root.
      throw new Error(`agentic: spawned child "${name}" was run directly (the executor drives it)`)
    },
  }
  return agent as Agent<unknown, Outcome<unknown>>
}

/** Start one step. A refused one is named in `failedSteps`. */
export function startStep(
  scope: Scope<Outcome<unknown>>,
  child: Agent<unknown, Outcome<unknown>>,
  task: unknown,
  maxTurns: number,
  failedSteps: StrategyFailedStep[],
): Handle<Outcome<unknown>> | undefined {
  const started = scope.spawn(child, task, { budget: perChild(maxTurns), label: child.name })
  if (started.ok) return started.handle
  failedSteps.push({ step: child.name, reason: `not started: ${started.reason}` })
  return undefined
}

/** What one step delivered. One that went down is named in `failedSteps`. */
export function stepOutput<T>(
  settled: Settled<Outcome<unknown>>,
  failedSteps: StrategyFailedStep[],
): T | undefined {
  if (settled.kind !== 'down') return settled.out as unknown as T
  failedSteps.push({ step: settled.handle.label, reason: settled.reason })
  return undefined
}

/** Drain exactly one settlement (the just-spawned child). */
export async function drainOne(scope: Scope<Outcome<unknown>>): Promise<Settled<Outcome<unknown>>> {
  const s = await scope.next()
  if (!s) throw new Error('agentic: spawned child never settled')
  return s
}

// ── The result + the two drivers (domain-blind Agents run by the Supervisor) ─────

export interface AgenticRunResult {
  /** The strategy name (built-in 'depth'/'breadth' or a custom strategy's name). */
  mode: string
  score: number
  resolved: boolean
  completions: number
  /** DEPTH: score after each shot — the progress-over-rounds curve. BREADTH: best-so-far per rollout. */
  progression: number[]
  shots: number
  /** What `score` counts. Absent when a hand-written driver does not say. */
  scoring?: StrategyScoring
  /** Why it stopped, when the strategy says. */
  stopped?: StrategyStop
  /** The steps that gave no result, so the strategy went on or ended without them. Empty when every
   *  step worked. Absent when a hand-written driver does not say. */
  failedSteps?: StrategyFailedStep[]
  /** Observed billed subtotal. `usdKnown:false` means it is incomplete, never a measured zero. */
  usd: number
  usdKnown: boolean
  ms: number
  tokens: { input: number; output: number }
  tokensKnown: boolean
}

const UNBOUNDED_TURN_RESERVATION = 1_000_000_000

export function profileTurnLimit(profile: AgentProfile, context: string): number {
  return profileModelExecutionSettings(profile, context).maxTurns ?? 0
}

export const perChild = (maxTurns: number): Budget => ({
  maxIterations: maxTurns === 0 ? UNBOUNDED_TURN_RESERVATION : maxTurns + 1,
  maxTokens: 1_000_000,
})

/** DEPTH: one persistent artifact, carried across analyst-steered shots. */
export function depthStrategy(
  surface: AgenticSurface,
  task: AgenticTask,
  opts: AgenticOptions,
  cfg: { maxShots: number },
): Agent<unknown, Outcome<unknown>> {
  const innerTurns = profileTurnLimit(opts.workerProfile, 'depth worker')
  let pendingSteer: string | undefined // analyst-derived steer carried between shots
  return {
    name: 'depth',
    async act(_t, scope): Promise<Outcome<unknown>> {
      const handle = await surface.open(task)
      const progression: number[] = []
      let messages: StrategyMessage[] | undefined
      let completions = 0
      let shots = 0
      let stopped: StrategyStop = 'failed'
      const failedSteps: StrategyFailedStep[] = []
      try {
        for (shots = 0; shots < cfg.maxShots; shots += 1) {
          const child = createStrategyLeaf(
            `shot:${shots}`,
            'shot',
            opts.workerProfile,
            surface,
            opts,
          )
          const memorySteer = await renderCorpusReadback(opts)
          const steer = [shots === 0 ? undefined : pendingSteer, memorySteer]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join('\n\n')
          const shot: ShotTask = {
            task,
            handle,
            steer,
            ...(messages ? { messages } : {}),
          }
          if (!startStep(scope, child, shot, innerTurns, failedSteps)) break
          const out = stepOutput<StrategyShotResult>(await drainOne(scope), failedSteps)
          if (!out) break
          messages = out.messages
          completions += out.completions
          progression.push(out.score)
          if (out.score >= 1 || shots === cfg.maxShots - 1) {
            stopped = out.score >= 1 ? 'solved' : 'budget'
            break
          }
          // Analyst reads the trajectory (firewalled) → steer the resumed session.
          const aChild = createStrategyLeaf(
            `analyst:${shots}`,
            'analyst',
            analystProfileOf(opts),
            surface,
            opts,
          )
          if (!startStep(scope, aChild, { task, messages }, 1, failedSteps)) break
          const findings = stepOutput<string>(await drainOne(scope), failedSteps)
          completions += 1
          if (findings === undefined) break
          if (/^\s*COMPLETE\b/i.test(findings)) {
            stopped = 'reviewer'
            break
          }
          pendingSteer = `A reviewer flagged unfinished items:\n${findings}\n\nAddress each with the tools, verify they took, then continue.`
        }
        const final = await surface.score(task, handle)
        const score = final.total > 0 ? final.passes / final.total : 0
        return {
          kind: 'done',
          deliverable: {
            mode: 'depth',
            score,
            resolved: final.total > 0 && final.passes === final.total,
            completions,
            progression,
            shots: shots + 1,
            scoring: 'final',
            stopped,
            failedSteps,
          },
        }
      } finally {
        await surface.close(handle)
      }
    },
  }
}

/** BREADTH: K independent rollouts (each own artifact), verifier picks the best. */
export function breadthStrategy(
  _surface: AgenticSurface,
  task: AgenticTask,
  opts: AgenticOptions,
  cfg: { width: number },
): Agent<unknown, Outcome<unknown>> {
  const innerTurns = profileTurnLimit(opts.workerProfile, 'breadth worker')
  return {
    name: 'breadth',
    async act(_t, scope): Promise<Outcome<unknown>> {
      let opened = 0
      const failedSteps: StrategyFailedStep[] = []
      for (let k = 0; k < cfg.width; k += 1) {
        const child = createStrategyLeaf(`rollout:${k}`, 'shot', opts.workerProfile, _surface, opts)
        if (startStep(scope, child, { task } as ShotTask, innerTurns, failedSteps)) opened += 1
      }
      if (opened === 0) return { kind: 'blocked', blockers: ['breadth: pool admitted no rollout'] }
      let best = -1
      let bestResolved = false
      let completions = 0
      const progression: number[] = []
      for (let s = await scope.next(); s !== null; s = await scope.next()) {
        const out = stepOutput<StrategyShotResult>(s, failedSteps)
        if (!out) continue
        completions += out.completions
        if (out.score > best) best = out.score
        if (out.total > 0 && out.passes === out.total) bestResolved = true
        progression.push(best)
      }
      if (best < 0) {
        const reasons = failedSteps.map(({ step, reason }) => `${step}: ${reason}`)
        return { kind: 'blocked', blockers: ['breadth: every rollout went down', ...reasons] }
      }
      return {
        kind: 'done',
        deliverable: {
          mode: 'breadth',
          score: best,
          resolved: bestResolved,
          completions,
          progression,
          shots: opened,
          scoring: 'final',
          failedSteps,
        },
      }
    },
  }
}

/** Built-in `Strategy`: K independent attempts, keep the best-verifying (best-of-N / resample). */
export const sample: Strategy = {
  name: 'sample',
  driver: (surface, task, opts, budget) => breadthStrategy(surface, task, opts, { width: budget }),
}
/** Built-in `Strategy`: attempt → `observe()` reads the trace → steer the next attempt → repeat (deepen one lineage). */
export const refine: Strategy = {
  name: 'refine',
  driver: (surface, task, opts, budget) => depthStrategy(surface, task, opts, { maxShots: budget }),
}

export interface RunAgenticOptions<Result extends StrategyResult = StrategyResult>
  extends AgenticOptions {
  surface: AgenticSurface
  task: AgenticTask
  /** Lifecycle observability — every spawn/settle (shots, analysts) streams here live.
   *  The seam online watchdogs/route-auditors subscribe to. */
  hooks?: RuntimeHooks
  /** A Strategy (the open way) — author/pass your own. Overrides `mode` when present. */
  strategy?: Strategy<Result>
  /** Built-in shorthand: 'depth'→refine, 'breadth'→sample. Default 'depth'. */
  mode?: 'depth' | 'breadth'
  /** budget: refine→max shots; sample→rollout width. */
  budget: number
  rootBudget?: Budget
  /** Forwarded to `SupervisorOpts.teardownConfirmMs`: how long settlement keeps retrying a child
   *  teardown the executor has not confirmed. `0` makes one attempt only. Default: 90000. */
  teardownConfirmMs?: number
}

/** Run a Strategy through the keystone Supervisor — `Agent.act` over a conserved-budget Scope. */
export async function runAgentic<Result extends StrategyResult = StrategyResult>(
  opts: RunAgenticOptions<Result>,
): Promise<AgenticRunResult & Result> {
  const workerProfile = exactAgenticProfile(opts.workerProfile, 'runAgentic worker')
  requiredProfileModel(workerProfile, 'runAgentic worker')
  const analystProfile = exactAgenticProfile(
    analystProfileOf({ ...opts, workerProfile }),
    'runAgentic analyst',
  )
  requiredProfileModel(analystProfile, 'runAgentic analyst')
  // A strategy's body reads these. The surface is not among them: its check stays with the harness.
  const { surface, ...agentic } = opts
  const exactOpts: AgenticOptions = { ...agentic, workerProfile, analystProfile }
  const strategy: Strategy = opts.strategy ?? (opts.mode === 'breadth' ? sample : refine)
  const driver = strategy.driver(surface, opts.task, exactOpts, opts.budget)
  const supervisor = createSupervisor<unknown, Outcome<unknown>>()
  const rootTurnLimit = profileTurnLimit(workerProfile, 'runAgentic worker')
  const root: Budget = opts.rootBudget ?? {
    maxIterations:
      opts.budget * ((rootTurnLimit === 0 ? UNBOUNDED_TURN_RESERVATION : rootTurnLimit) + 2),
    maxTokens: 1_000_000_000,
  }
  const started = Date.now()
  const result = await supervisor.run(driver, undefined, {
    budget: root,
    runId: `agentic:${strategy.name}:${opts.task.id}`,
    journal: new InMemorySpawnJournal(),
    blobs: new InMemoryResultBlobStore(),
    executors: withDriverExecutor(createExecutorRegistry()),
    maxDepth: 3,
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.teardownConfirmMs === undefined ? {} : { teardownConfirmMs: opts.teardownConfirmMs }),
  })
  if (result.kind !== 'winner' || result.out.kind !== 'done') {
    const reason =
      result.kind === 'winner'
        ? `blocked: ${(result.out as { blockers?: string[] }).blockers?.join('; ')}`
        : `no-winner: ${result.reason}`
    throw new Error(`runAgentic(${strategy.name}) produced no result — ${reason}`)
  }
  // Drivers deliver the strategy outcome; the cost vector is stamped here from `result.spentTotal`
  // (the journal aggregate: settled child work + metered driver inference) + wall clock.
  const core = result.out.deliverable as Omit<
    AgenticRunResult & Result,
    'usd' | 'usdKnown' | 'ms' | 'tokens' | 'tokensKnown'
  >
  return {
    ...core,
    usd: result.spentTotal.usd,
    usdKnown: result.spentTotal.usdKnown !== false,
    tokens: result.spentTotal.tokens,
    tokensKnown: result.spentTotal.tokensKnown !== false,
    ms: Date.now() - started,
  } as AgenticRunResult & Result
}
