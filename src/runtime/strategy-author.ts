import type { Outcome } from './personify/types'
import {
  type AgenticOptions,
  type AgenticSurface,
  type AgenticTask,
  type AgenticTool,
  type ArtifactHandle,
  analystProfileOf,
  createStrategyLeaf,
  drainOne,
  profileTurnLimit,
  refine,
  type ShotTask,
  type StrategyFailedStep,
  type StrategyMessage,
  type StrategyScoring,
  type StrategyShotResult,
  sample,
  startStep,
  stepOutput,
} from './strategy'
import type { Agent, Settled } from './supervise/types'
/**
 * authorStrategy — the agent-authored layer as a package primitive (software-3.0): an
 * LLM reads a benchmark's per-task LOSSES + the defineStrategy contract and writes a NEW
 * optimization strategy as code; the caller gates it like any human-built candidate
 * (runBenchmark + a frozen holdout).
 *
 * Brokered shot()/critique() calls spend through the Supervisor's conserved pool.
 * Source validation checks obvious forbidden operations; it is not an execution sandbox.
 * Code that uses other execution paths can access state or spend outside that pool.
 * Callers must provide isolation when authored code requires an enforced boundary.
 *
 * The authored module is written to `outDir` and dynamically imported — run under a
 * TS-capable loader (tsx) since models often emit type annotations.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { deepFreezeCandidate, sha256Bytes } from '../candidate-execution/digest'
import { ValidationError } from '../errors'
import { strategyAuthorMethod } from '../improvement/optimizer-prompt'
import { assertAuthoredCode } from './authored-code'
import { profileChatClient } from './profile-chat-client'
import type { ExecutorConfig } from './supervise/runtime'

/** The compressed consumable a skill carries: everything an author needs to emit a loop. */
export const strategyAuthorContract = `
You author an OPTIMIZATION STRATEGY for an agentic loop system. A strategy decides how to
spend a compute budget to beat a task's deployable check. You compose exactly two steps:

  shot(spec?: { handle?, messages?, steer?, profile?, tools? }): Promise<ShotResult | null>
    Runs ONE worker attempt (a bounded tool loop) over an artifact.
    - omit handle  => the shot opens its OWN fresh artifact and closes it after (a sample).
    - pass handle  => the shot CONTINUES that artifact (state accumulates across shots).
    - messages     => the carried conversation (pass the previous ShotResult.messages to continue).
    - steer        => a corrective instruction injected before the shot.
    - profile      => a complete AgentProfile — give THIS shot its own instructions,
      model, skills, tools, hooks, and subagents. Include name, harness, and
      model: { provider, default }; put standing instructions in prompt.appendSystemPrompt.
      For example: { ...opts.workerProfile, name: 'researcher',
        prompt: { ...opts.workerProfile.prompt,
          appendSystemPrompt: 'Inspect the evidence before proposing a change.' } }.
      Choose an available model from the current execution setup. Omit profile to use
      the worker's exact profile. Every shot spends from the same conserved budget.
    - tools        => string[] — restrict THIS shot to a subset of the task's tools by
      name (focus an explore shot on read-only tools, an execute shot on write tools).
      Restriction-only; unknown names make the shot fail. ALWAYS select from
      await listTools(handle) — never hardcode. Omitted => the shot sees every tool.
    ShotResult = { messages, score (0..1 on the task's check), passes, total, completions, toolErrors }
    Returns null if the attempt failed infra-wise, or when all budget shots are started.

  critique(messages): Promise<string | null>
    A firewalled trace-analyst reads the attempt's trajectory and returns ONE corrective
    instruction (or null when it judges the work complete). Costs ~1 completion.

  consult(messages, instruction): Promise<string | null>
    The RAW analyst channel: the same firewalled critic answers YOUR instruction over the
    trajectory verbatim (no reformatting) — use it when you need a specific reply format
    (a decision, a prediction). Costs ~1 completion.

  surface.open(task) / surface.close(handle)
    Open a persistent artifact you manage yourself (remember to close in a finally).
    You can open at most \`budget\` artifacts in a run; one more throws.
    close is idempotent — closing an already-closed handle is a safe no-op.

  listTools(handle): Promise<Array<{ name, description? }>>
    The tools THIS task actually offers. TOOL SETS VARY PER TASK — if you restrict a
    shot with \`tools\`, you MUST pick names from await listTools(handle); hardcoding
    names from an example kills your shots on every task whose tools differ.

Rules:
- ALWAYS await every shot/critique/surface call — a floating promise that rejects
  crashes the whole benchmark run.
- Shots on SEPARATE artifacts may run at once with Promise.all; each returns its own result.
  Never run two shots on one handle at the same time.
- You get exactly \`budget\` shots; every shot/critique also spends from a conserved pool.
- For a FRESH attempt OMIT \`messages\` entirely (never pass \`[]\` — an empty array is a
  fresh conversation too, but be explicit). To CONTINUE, pass the previous
  ShotResult.messages unchanged.
- Return { score, resolved, completions, progression, shots } — progression = score after each
  shot. The harness computes all five itself: a comparison checks every artifact as you LEFT it
  and counts the best one, so never leave your best artifact worse than you had it.
- task and opts are read-only copies: task says what the worker is told, and opts holds only
  workerProfile and analystProfile.
- The module must be EXACTLY this shape (no other imports, no commentary outside code):

import { defineStrategy } from '@tangle-network/agent-runtime/kernel'
export default defineStrategy('your-strategy-name', async ({ surface, task, opts, budget, shot, critique, listTools }) => {
  // your composition (listTools comes from the destructured context — it is NOT a global)
})
`

export interface AuthorStrategyOptions {
  /** Exact author identity. Runtime binds it to every authoring turn. */
  profile: AgentProfile
  /** Execution substrate for the author. Behavioral settings are forbidden here. */
  executor: ExecutorConfig
  /** An exact fallback author tried once when the primary call fails or returns no code
   *  block (thinking models time out at the edge on long authoring prompts, or return
   *  empty content without `maxTokens`). Opt-in — absent means the primary's failure
   *  propagates. */
  fallbackProfile?: AgentProfile
  /** The contract text shown to the author. Default `strategyAuthorContract`. The
   *  meta-optimization coordinate: a GEPA/skill loop can evolve this text and gate each
   *  variant on the same frozen holdout as any strategy. */
  contract?: string
  /** The environment the losses came from (orientation only — never the verifiers). */
  environmentName: string
  /** The per-task losses table (e.g. JSON.stringify(report.perTask)) — the gradient. */
  lossesJson: string
  /** The budget the strategy must respect (shots/width). */
  budget: number
  /** Where the authored module file is written (created if missing). */
  outDir: string
  signal?: AbortSignal
}

/** Standing behavior callers put in the strategy-author AgentProfile. */
export const strategyAuthorSystemPrompt =
  'You are a senior researcher authoring optimization strategies for agent loops: you read ' +
  'per-task losses like experimental data, form a mechanism-level hypothesis, and author the ' +
  'one composition that tests it. Output exactly one fenced ```ts code block and nothing else.'

/** Static CONTRACT lint over an authored strategy module — the module-boundary
 *  enforcement of the harness's two measurement invariants:
 *    - author blindness: the only import allowed is `defineStrategy`. A body that could
 *      reach the filesystem, network, or process could read or mutate verifier/artifact
 *      state outside the brokered shots, and one that could reach the harness's own classes
 *      could change how it counts. The harness-verified score would stop meaning "what the
 *      shots achieved".
 *    - conserved dose: no out-of-band compute (fetch/require/eval) — every unit a
 *      strategy spends is metered by the Supervisor's pool, which is what makes
 *      equal-budget comparisons between strategies valid.
 *  A lint, not a security sandbox: it keeps the benchmark numbers interpretable. */
export function assertStrategyContract(code: string): void {
  assertAuthoredCode(code, {
    allowedImport: { name: 'defineStrategy', from: '@tangle-network/agent-runtime/kernel' },
  })
}

export interface AuthoredStrategy {
  strategy: Strategy
  file: string
  code: string
}

/** One authoring turn: the author's reply and what the call reported spending. */
export interface StrategyAuthorTurn {
  content: string
  /** The model the provider reported answering. */
  model: string
  inputTokens: number
  outputTokens: number
  /** False when the call reported no token usage. */
  tokensKnown: boolean
  /** Provider-billed dollars; null when the call reported none. */
  costUsd: number | null
}

/** What an author wrote: the fenced module, or null when no reply carried one, and every
 *  authoring turn that ran (the primary, then the fallback when the primary failed). */
interface StrategySource {
  code: string | null
  turns: StrategyAuthorTurn[]
}

/** Ask the author for a strategy module. A failed call throws; a reply without a fenced
 *  module is `code: null`. With `fallbackProfile`, the fallback gets one attempt when the
 *  primary call fails or its reply carries no module. */
export async function requestStrategySource(opts: AuthorStrategyOptions): Promise<StrategySource> {
  const turns: StrategyAuthorTurn[] = []
  const attempt = async (profile: AgentProfile): Promise<string | null> => {
    const res = await profileChatClient({
      profile,
      executor: opts.executor,
      context: 'strategy author',
    }).chat(
      {
        messages: [
          {
            role: 'user',
            content: `${opts.contract ?? strategyAuthorContract}\n\nBASELINE RESULTS on the "${opts.environmentName}" environment (budget=${opts.budget}) — the per-task losses are your gradient:\n${opts.lossesJson}\n\nAuthor ONE new strategy that you expect to beat the baselines on THIS environment at the same budget.\n${strategyAuthorMethod}\n\nOutput only the module code block.`,
          },
        ],
      },
      { ...(opts.signal ? { signal: opts.signal } : {}) },
    )
    turns.push({
      content: res.content,
      model: res.model,
      inputTokens: res.usage.promptTokens,
      outputTokens: res.usage.completionTokens,
      tokensKnown: res.usage.captured !== false,
      costUsd: res.costUsd,
    })
    return res.content.match(/```(?:ts|typescript)?\s*\n([\s\S]*?)```/)?.[1] ?? null
  }
  try {
    const code = await attempt(opts.profile)
    if (code !== null || !opts.fallbackProfile) return { code, turns }
  } catch (primaryError) {
    if (!opts.fallbackProfile) throw primaryError
  }
  return { code: await attempt(opts.fallbackProfile), turns }
}

// The strategies whose score the harness computes. An authored module runs in this process, so the
// two methods are bound before one can load and replace them on the prototype.
const harnessScored = new WeakSet<object>()
const markHarnessScored = harnessScored.add.bind(harnessScored)
const isHarnessScored = harnessScored.has.bind(harnessScored)

/** @internal Mark a strategy whose score comes from the environment's check, and fix its driver.
 *  Not exported from the package: a module that could call it could name its own score. */
export function harnessScoredStrategy<Result extends StrategyResult>(
  strategy: Strategy<Result>,
): Strategy<Result> {
  Object.freeze(strategy)
  markHarnessScored(strategy)
  return strategy
}

/** Lint an authored module, write it under `outDir` at a name its content fixes, and import
 *  its default Strategy. The same source always loads from the same file. Throws when the
 *  module breaks the contract, or exports anything but what `defineStrategy` returned: a driver
 *  of its own could report any score. */
export async function loadAuthoredStrategy(
  code: string,
  outDir: string,
): Promise<{ strategy: Strategy; file: string }> {
  assertStrategyContract(code)
  const digest = sha256Bytes(Buffer.from(code, 'utf8')).slice('sha256:'.length)
  const file = join(outDir, `strategy-${digest}.mts`)
  if (!existsSync(file)) {
    mkdirSync(outDir, { recursive: true })
    const partial = `${file}.${process.pid}.tmp`
    writeFileSync(partial, code)
    renameSync(partial, file)
  }
  const strategy = ((await import(pathToFileURL(file).href)) as { default?: Strategy }).default
  if (!strategy || !isHarnessScored(strategy)) {
    throw new ValidationError(
      `authorStrategy: ${file} must default-export what defineStrategy returned, from the same installed @tangle-network/agent-runtime`,
    )
  }
  return { strategy, file }
}

/** Author + load a strategy from losses. Throws when the author emits no loadable module;
 *  with `fallbackProfile` set, the fallback gets one attempt first. */
export async function authorStrategy(opts: AuthorStrategyOptions): Promise<AuthoredStrategy> {
  const { code, turns } = await requestStrategySource(opts)
  if (code === null) {
    throw new Error(
      `authorStrategy: no code block in the author's reply: ${(turns.at(-1)?.content ?? '').slice(0, 300)}`,
    )
  }
  return { ...(await loadAuthoredStrategy(code, opts.outDir)), code }
}

/**
 * A Strategy is HOW you spend the compute budget to beat the Environment's check — it
 * builds the driver `Agent` the Supervisor runs. This is the OPEN extension point: a dev
 * authors their own by implementing `driver()` to return an Agent whose `act()` spawns
 * shots/analysts via `scope.spawn` / `scope.next` / `scope.send`. The two built-ins are
 * the reference implementations to copy:
 *   sample — K INDEPENDENT attempts, keep the best-verifying (best-of-N / resample).
 *   refine — attempt → observe() reads the trace → steer the next → repeat (iterate).
 * (A multi-agent "team" is just a Strategy whose driver spawns several different agents.)
 */
declare const strategyResult: unique symbol

export interface Strategy<Result extends StrategyResult = StrategyResult> {
  readonly name: string
  /** @internal Associates a strategy with its typed result without adding a runtime field. */
  readonly [strategyResult]?: Result
  driver(
    surface: AgenticSurface,
    task: AgenticTask,
    opts: AgenticOptions,
    budget: number,
  ): Agent<unknown, Outcome<unknown>>
}

// ── The composable LEGO: author a strategy in ~15 lines from two steps ───────────
//
// A strategy body gets `shot()` (run one worker attempt over an artifact) and
// `critique()` (the firewalled analyst reads the trace → a steer). Compose them — no
// Supervisor/Scope ceremony. This is the skillifiable unit: an agent can emit a
// `defineStrategy(name, body)` of a few step-calls; it can't reliably emit a 70-line
// driver. (depthStrategy/breadthStrategy are the hand-written reference impls; refine/sample
// stay on them — proven — while NEW strategies are authored compactly here.)

export interface ShotSpec {
  /** present ⇒ continue this artifact (depth); absent ⇒ the shot opens a fresh one (sample/restart). */
  handle?: ArtifactHandle
  messages?: StrategyMessage[]
  steer?: string
  /** Exact profile for this shot. Omitted means `AgenticOptions.workerProfile`. */
  profile?: AgentProfile
  /** Restrict THIS shot to a subset of the domain's tools (by name) — focus a shot on
   *  the relevant capabilities. Restriction-only; unknown names throw. Omitted ⇒ all. */
  tools?: string[]
}

export interface StrategyResult {
  score: number
  resolved: boolean
  completions: number
  progression: number[]
  shots: number
}

/** Artifact lifecycle a strategy may manage itself — open/close ONLY. Raw `call`/`score`
 *  are withheld: scores reach the body solely through `shot()`'s StrategyShotResult (the
 *  harness-verified channel), so a body cannot peek the check or fabricate around it. */
export interface StrategyArtifacts {
  readonly name: string
  open(task: AgenticTask): Promise<ArtifactHandle>
  close(handle: ArtifactHandle): Promise<void>
}

/** What a strategy body composes with: the artifact lifecycle, the budget, and the two steps.
 *  Every object here is a frozen copy, and every result a copy of its own, so nothing a body
 *  changes reaches what the harness runs, checks or counts. */
export interface StrategyCtx {
  /** Open/close artifacts the body manages itself (e.g. one persistent handle for depth). */
  readonly surface: StrategyArtifacts
  /** What the task says to a worker: `id`, `userPrompt` and the shown keys of `meta`
   *  (`AgenticTask.shownMeta`). The rest of `meta` stays with the environment. */
  readonly task: AgenticTask
  /** The profiles a shot can build on. */
  readonly opts: Readonly<Pick<AgenticOptions, 'workerProfile' | 'analystProfile'>>
  /** The shots this run may start. */
  readonly budget: number
  /** Run ONE worker shot; its harness-scored result, or null if it went down or the budget is
   *  used. Shots on separate artifacts may run at once: `Promise.all` gives each caller its own
   *  result. */
  shot(spec?: ShotSpec): Promise<StrategyShotResult | null>
  /** The firewalled critic reads the trajectory → a steer string, or null on COMPLETE/down. The
   *  result names every step that went down in `failedSteps`. */
  critique(messages: StrategyMessage[]): Promise<string | null>
  /** The RAW analyst channel: the firewalled critic answers `instruction` over the
   *  trajectory verbatim — no findings extraction, so verdict-shaped formats
   *  (CONTINUE/STOP decisions, calibrated predictions) survive. Same firewall:
   *  trajectory in, never scores. Null when the analyst went down. */
  consult(messages: StrategyMessage[], instruction: string): Promise<string | null>
  /** The tools THIS artifact's task actually offers (names + descriptions only — never
   *  the implementations). Tool sets vary per task on heterogeneous domains; a strategy
   *  that restricts shots MUST select from this list, never from hardcoded names. */
  listTools(handle: ArtifactHandle): Promise<Array<{ name: string; description?: string }>>
}

/** The `meta` a strategy may read when a task does not say: the check it shows, and what to name. */
const SHOWN_META = ['visibleChecks', 'entryPoint']

/** The task as a worker may know it. Answers and check settings in `meta` are not in it. */
function shownTask({ id, userPrompt, meta = {}, shownMeta = SHOWN_META }: AgenticTask) {
  const shown = Object.fromEntries(Object.entries(meta).filter(([key]) => shownMeta.includes(key)))
  return deepFreezeCandidate(structuredClone({ id, userPrompt, meta: shown }))
}

/** One artifact of a strategy, and the steps that use it. */
interface OpenArtifact {
  /** The environment's handle. Its `ctx` never reaches the body. */
  artifact: ArtifactHandle
  /** A shot was started on it. Until then its state is not the strategy's work. */
  worked: boolean
  /** What the environment offers on it, asked for once. */
  tools?: Promise<AgenticTool[]>
  steps: Array<Promise<void>>
}

/** Author a Strategy from the composable steps — the open, compact way. `scoring` is what its
 *  score counts; the default `best` is keep-best, and the result names the rule that was used.
 *  The harness makes the result's score and counts itself; other fields the body returns, such as
 *  `stopped`, are its own words. */
export function defineStrategy<Result extends StrategyResult>(
  name: string,
  run: (ctx: StrategyCtx) => Promise<Result>,
  options: { scoring?: StrategyScoring } = {},
): Strategy<Result> {
  if (typeof name !== 'string') throw new ValidationError('defineStrategy: name must be a string')
  const declared = options.scoring ?? 'best'
  return harnessScoredStrategy<Result>({
    name,
    driver: (surface, task, opts, budget) => ({
      name,
      async act(_t, scope): Promise<Outcome<unknown>> {
        let seq = 0
        // HARNESS-VERIFIED: score, shots, completions and progression are made HERE, from the shots
        // the harness ran and the environment's check. The body's own numbers are not read.
        const scoring = opts.scoring ?? declared
        let verifiedScore = 0
        let verifiedResolved = false
        let completions = 0
        /** One entry per started shot, in the order they started; undefined when it went down. */
        const shotScores: Array<number | undefined> = []
        const count = ({ passes, total }: { passes: number; total: number }) => {
          if (total <= 0) return
          verifiedScore = Math.max(verifiedScore, passes / total)
          if (passes === total) verifiedResolved = true
        }
        // The body holds a name for each artifact, the key here, so it cannot have a state checked
        // that no shot made.
        const opened = new Map<ArtifactHandle, OpenArtifact>()
        const steps: Array<Promise<void>> = []
        const closing: Array<Promise<void>> = []
        const failures: unknown[] = []
        const failedSteps: StrategyFailedStep[] = []
        let opens = 0
        /** The body returned. A step its loose code still asks for does nothing. */
        let ended = false
        // An artifact is checked and closed only after the steps that use it, and the run ends only
        // after every step, also when the body did not wait.
        const during = <T>(held: OpenArtifact | undefined, step: () => Promise<T>): Promise<T> => {
          const running = step()
          const settled = running.then(
            () => {},
            () => {},
          )
          steps.push(settled)
          held?.steps.push(settled)
          return running
        }
        // Close is IDEMPOTENT for the body: authored code double-closes, often as a floating promise
        // inside a finally. A failed check or close is thrown once the body is done, from `failures`:
        // thrown here, it would be an unhandled rejection in a body that does not wait for close.
        const close = (handle: ArtifactHandle): Promise<void> => {
          const held = opened.get(handle)
          if (!held) return Promise.resolve()
          opened.delete(handle)
          const closed = (async () => {
            await Promise.all(held.steps)
            // The check after a shot is not reused: a body may have stopped because it was lucky.
            if (scoring === 'final' && held.worked) {
              try {
                count(await surface.score(task, held.artifact))
              } catch (error) {
                failures.push(error)
              }
            }
            try {
              await surface.close(held.artifact)
            } catch (error) {
              failures.push(error)
            }
          })()
          closing.push(closed)
          return closed
        }
        // The scope delivers settlements in the order children finish. A body that runs several
        // steps at once must get each result back at the call that asked for it.
        const arrived = new Map<string, Settled<Outcome<unknown>>>()
        let arriving: Promise<void> | undefined
        const settlementOf = async (id: string): Promise<Settled<Outcome<unknown>>> => {
          for (;;) {
            const settled = arrived.get(id)
            if (settled) {
              arrived.delete(id)
              return settled
            }
            arriving ??= drainOne(scope)
              .then((next) => {
                arrived.set(next.handle.id, next)
              })
              .finally(() => {
                arriving = undefined
              })
            await arriving
          }
        }
        // Copying a value runs the code it carries, such as a getter. So a step copies first and
        // checks afterwards, and nothing of the body's runs between a check and what it allows.
        const ask = async (messages: StrategyMessage[], rawInstruction?: string) => {
          const asked = { task, ...structuredClone({ messages, rawInstruction }) }
          if (ended) return null
          const child = createStrategyLeaf(
            `analyst:${seq}`,
            'analyst',
            analystProfileOf(opts),
            surface,
            opts,
          )
          seq += 1
          return during(undefined, async () => {
            const handle = startStep(scope, child, asked, 1, failedSteps)
            if (!handle) return null
            completions += 1
            return stepOutput<string>(await settlementOf(handle.id), failedSteps) ?? null
          })
        }
        const { workerProfile, analystProfile } = opts
        const ctx: StrategyCtx = {
          // Narrowed to open/close — the body gets no raw call()/score() access.
          surface: {
            name: surface.name,
            open: async () => {
              if (ended) return { id: 'ended', surface: surface.name }
              // The body's mistake, so the environment is not asked. Without a limit, a body that is
              // losing could open artifacts until the environment fails and the task is left out.
              if (opens >= budget) {
                throw new ValidationError(`surface.open: at most ${budget} artifacts, one per shot`)
              }
              opens += 1
              return during(undefined, async () => {
                const artifact = await surface.open(task)
                const handle = Object.freeze({ id: artifact.id, surface: artifact.surface })
                opened.set(handle, { artifact, worked: false, steps: [] })
                return handle
              })
            },
            close,
          },
          task: shownTask(task),
          opts: deepFreezeCandidate(
            structuredClone({ workerProfile, ...(analystProfile ? { analystProfile } : {}) }),
          ),
          budget,
          async shot({ handle, messages, steer, profile: own, tools } = {}) {
            const { profile, ...asked } = structuredClone({
              messages,
              steer,
              tools,
              profile: own ?? workerProfile,
            })
            // An artifact that is closed or was never opened is the body's mistake, so the
            // environment is not asked and does not count as faulty.
            const held = handle && opened.get(handle)
            if (ended || (handle && !held) || shotScores.length >= budget) return null
            const innerTurns = profileTurnLimit(profile, 'authored strategy shot')
            const child = createStrategyLeaf(`shot:${seq}`, 'shot', profile, surface, opts)
            seq += 1
            return during(held, async () => {
              const spec = { task, handle: held?.artifact, ...asked, profile } as ShotTask
              const started = startStep(scope, child, spec, innerTurns, failedSteps)
              if (!started) return null
              const at = shotScores.push(undefined) - 1
              if (held) held.worked = true
              const settled = await settlementOf(started.id)
              const out = stepOutput<StrategyShotResult>(settled, failedSteps)
              if (!out) return null
              shotScores[at] = out.score
              completions += out.completions
              // A shot without a handle opened and closed its own artifact, so this check is final.
              if (scoring === 'best' || !held) count(out)
              return structuredClone(out)
            })
          },
          async listTools(handle) {
            const held = opened.get(handle)
            if (!held) throw new ValidationError('listTools: the artifact is not open')
            held.tools ??= during(held, () => surface.tools(task, held.artifact))
            return (await held.tools).map((t) => ({
              name: t.function.name,
              ...(t.function.description ? { description: t.function.description } : {}),
            }))
          },
          async critique(messages) {
            const findings = await ask(messages)
            return findings === null || /^\s*COMPLETE\b/i.test(findings) ? null : findings
          },
          consult: (messages, instruction) => ask(messages, instruction),
        }
        Object.freeze(ctx.surface)
        Object.freeze(ctx)
        let result: Result
        try {
          result = await run(ctx)
        } finally {
          ended = true
          await Promise.all(steps)
          // Artifacts the body left open, and closes it did not wait for.
          for (const handle of [...opened.keys()]) void close(handle)
          await Promise.all(closing)
        }
        if (failures.length > 0) throw failures[0]
        return {
          kind: 'done',
          deliverable: {
            ...result,
            mode: name,
            progression: shotScores.filter((score): score is number => score !== undefined),
            completions,
            shots: shotScores.length,
            score: verifiedScore,
            resolved: verifiedResolved,
            scoring,
            failedSteps,
          },
        }
      },
    }),
  })
}

harnessScoredStrategy(sample)
harnessScoredStrategy(refine)

/** A NEW strategy, authored from the steps (~20 lines): refine, but when a steered shot
 *  fails to improve the score it ABANDONS that line and restarts fresh (branch-when-stuck)
 *  — the widen/MCTS idea the depth-stuck failure motivated. On its own it is scored `best`
 *  (the best check across all lines); a comparison scores the lines as it left them. This is the
 *  "experts build BETTER optimizations" path: a new technique, compact, with zero Supervisor
 *  ceremony. */
export const adaptiveRefine = defineStrategy(
  'adaptiveRefine',
  async ({ surface, task, budget, shot, critique }) => {
    let handle = await surface.open(task)
    const progression: number[] = []
    let messages: StrategyMessage[] | undefined
    let steer: string | undefined
    let completions = 0
    let best = -1
    try {
      for (let i = 0; i < budget; i += 1) {
        const out = await shot({ handle, messages, steer })
        if (!out) break
        completions += out.completions
        progression.push(out.score)
        if (out.score >= 1) break
        if (out.score <= best) {
          // Stuck: steering isn't improving this line — abandon it, restart fresh.
          await surface.close(handle)
          handle = await surface.open(task)
          messages = undefined
          steer = undefined
          continue
        }
        best = out.score
        messages = out.messages
        const findings = await critique(out.messages)
        completions += 1
        if (!findings) break
        steer = `A reviewer flagged unfinished items:\n${findings}\n\nAddress each with the tools, verify they took, then continue.`
      }
      const score = progression.length ? Math.max(...progression) : 0
      return { score, resolved: score >= 1, completions, progression, shots: progression.length }
    } finally {
      await surface.close(handle)
    }
  },
)

/** The explore-then-exploit MIX: spend ⌈budget/2⌉ on independent samples (kept open),
 *  then refine the best-verifying line with the remaining budget. Sample's basin escape +
 *  refine's accumulation — the third built-in, authored from the public steps. */
export const sampleThenRefine = defineStrategy(
  'sampleThenRefine',
  async ({ surface, task, budget, shot, critique }) => {
    const explore = Math.max(1, Math.ceil(budget / 2))
    const open = new Set<ArtifactHandle>()
    const progression: number[] = []
    let completions = 0
    let shots = 0
    try {
      // Explore: independent lines on handles we own (kept open so the best can continue).
      let best: { handle: ArtifactHandle; out: StrategyShotResult } | undefined
      for (let i = 0; i < explore; i += 1) {
        const handle = await surface.open(task)
        open.add(handle)
        const out = await shot({ handle })
        if (!out) continue
        shots += 1
        completions += out.completions
        progression.push(out.score)
        if (!best || out.score > best.out.score) best = { handle, out }
        if (out.score >= 1) break
      }
      if (!best) return { score: 0, resolved: false, completions, progression, shots }
      // Exploit: close the losers, refine the winner with the remaining budget.
      for (const h of [...open]) {
        if (h !== best.handle) {
          await surface.close(h)
          open.delete(h)
        }
      }
      let messages = best.out.messages
      let topScore = best.out.score
      for (let i = explore; i < budget && topScore < 1; i += 1) {
        const findings = await critique(messages)
        completions += 1
        if (!findings) break
        const out = await shot({
          handle: best.handle,
          messages,
          steer: `A reviewer flagged unfinished items:\n${findings}\n\nAddress each with the tools, verify they took, then continue.`,
        })
        if (!out) break
        shots += 1
        completions += out.completions
        progression.push(out.score)
        messages = out.messages
        if (out.score > topScore) topScore = out.score
      }
      const score = progression.length ? Math.max(...progression) : 0
      return { score, resolved: score >= 1, completions, progression, shots }
    } finally {
      for (const h of open) await surface.close(h)
    }
  },
)
