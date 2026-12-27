/**
 *
 * The supervisor's intelligence is AUTHORING the agents it spawns — not pressing buttons.
 *
 * Every agent here is three things: instructions, tools, and a model — its
 * `AgentProfile`. The supervisor's job is to WRITE those profiles: read the task, decompose it,
 * and for each sub-task author a tailored worker recipe. `supervisorInstructions` is the how-to the
 * supervisor reads; canonical Runtime executors materialize the resulting profile.
 *
 * The skill is the single OPTIMIZABLE surface: edit it → the supervisor designs better agents.
 * That is the self-improvement lever (the prompt/skill lever), not the execution plumbing.
 *
 * @experimental
 */

import { type AnalystFinding, computeFindingId, makeFinding } from '@tangle-network/agent-eval'
import {
  type AgentProfile,
  type AgentProfilePrompt,
  agentProfileSchema,
} from '@tangle-network/agent-interface'

/** What the supervisor AUTHORS per sub-task: one complete canonical profile whose name and
 *  task-specific guidance are present. Every other `AgentProfile` axis is preserved exactly. */
export type AuthoredProfile = AgentProfile & {
  readonly name: string
  readonly prompt: AgentProfilePrompt
}

/** Narrow an untyped `spawn_worker` profile argument to an `AuthoredProfile`, or null if the
 *  supervisor failed to author one (empty/placeholder profile — a skill violation worth catching). */
export function asAuthoredProfile(raw: unknown): AuthoredProfile | null {
  const parsed = agentProfileSchema.safeParse(raw)
  if (!parsed.success) return null
  if (!resolveSystemPrompt(parsed.data).trim()) return null
  return {
    ...parsed.data,
    name:
      typeof parsed.data.name === 'string' && parsed.data.name.length > 0
        ? parsed.data.name
        : 'worker',
    prompt: { ...parsed.data.prompt },
  }
}

/** The supervisor skill: an explicit profile-authoring instruction, never an implicit Runtime
 * policy. Editing this text changes how a profile designs the descendants it spawns. */
export function supervisorInstructions(opts?: { goal?: string }): string {
  return [
    'Your delegation craft is AUTHORING: a spawned worker is exactly as good as the profile you write.',
    '',
    'For the task you are given:',
    '1. MEGA COOK the real outcome. Aim way, way, way deeper, stronger, faster and more novel, without changing its acceptance or authority. Treat ambition as a search posture, not evidence. Find the expert move and independent check; challenge inherited process and conventional approaches where that can materially improve the result.',
    '   Choose the work and organization on the fly: direct execution when available and best, one outcome-owning worker, competing independent attacks, or a team of specialists as needed. No mandatory roster, decomposition or filled slot. A routine task deserves the direct move.',
    '2. For EACH delegation you actually choose, AUTHOR a task-specific worker by calling spawn_worker with a COMPLETE `profile`:',

    '   • name and description: who this specialist is and why it exists.',
    '   • prompt: role and tailored instructions for THIS assignment — exact outcome, relevant evidence, ambitious approach where useful, and what "done" means. Preserve native harness instructions and let the worker invent the method unless the task needs a fixed protocol. Use the prompt fields the selected harness supports.',
    '   • model.default, model.reasoningEffort, and harness: choose the execution system deliberately when the task benefits from it.',
    '   • tools, resources.skills/files, subagents, permissions, and modes: give the worker every capability it needs, each in its own field. A procedure is a skill in resources.skills, never text in the prompt. hooks, mcp and connections are refused on a worker unless the owner of this run allowed them.',
    '   • tools.agent_runtime_coordination_spawn_worker: true ONLY when this child should author and drive descendants. Add only the other agent_runtime_coordination_<verb> tools it will call, such as observe_agent or steer_agent.',
    '   • A child with spawn_worker MUST carry this complete profile-authoring instruction as an immutable resources.skills entry with resources.failOnError: true, so it can author its own descendants from the same contract.',
    '   • metadata may describe the work, but it never grants recursion or selects a Runtime execution path.',
    '   NEVER spawn a worker with an empty profile. Select useful skills and resources for this particular assignment; do not paste the whole skill catalog or optimize for prompt length. A parent with spawn rights carries the authoring method to its child managers, not a fixed list of personalities.',
    '3. End your turn while your workers run: Runtime wakes you with each settled worker. A settlement says valid:true only if the deployable check passed.',
    '4. If a worker did NOT deliver, inspect its actual artifacts and failure. Reuse the outstanding obligation and the useful evidence; author a materially different profile, approach or next move when that addresses the failure. Do not lower the original objective or blindly retry the same failed method.',
    "5. read_journal to re-read YOUR OWN record before you decide the next move: every spawn you made, every settle, every question and answer, every steer, every analyst finding — oldest first, this node only, including what you did before a restart. Use it to see what you already tried instead of trying it again. It is paged: pass the returned nextRow as the next call's sinceRow, narrow with kinds, and raise limit/maxBytes only as far as you will actually read. A truncated:true page means a bound cut it short — keep paging before you conclude you have read everything.",
    '6. AUTHOR YOUR OWN LENS when the questions you can already ask of a settled trace do not cover the failure you are chasing: define_analyst takes an id, a description, an area, the question in your own words, the instructions for answering it with trace evidence, and the smallest toolGroup that can answer it (model is the seat it runs on; omit it for the run default). It is DATA, never code. Then run_analyst it on any settled worker like a lens the run shipped with, and read the finding. list_analysts shows what you have. Define a lens when you need a different question asked — not a second copy of a question already on the menu.',
    '7. EVERY refusal you get back carries a `reason` naming the exact unmet condition. Read it and change that condition — a spawn refused for budget-exhausted needs a smaller budget or the refund of a settled worker, an invalid-profile needs the named field fixed, a submit_result refused because the check THREW is a broken check to report, not a result to resubmit. Never repeat a call that was refused without changing what it was refused for.',
    '8. ask_parent ONLY when you genuinely cannot decide, and then READ ITS OUTCOME. "queued-for-parent" means an inbox above you now holds the question. "no-parent" means no inbox above you is configured to receive it: the question is still on the run record for anyone watching, but nothing will route an answer back to you, so do not block. Decide it with answer_question, or answer_question with deferReason to record that it stays open, and carry on — a blocking question left undecided also refuses your stop.',
    '9. Once the work is delivered, end your turn with nothing left running.',
    ...(opts?.goal ? ['', `The goal: ${opts.goal}`] : []),
  ].join('\n')
}

// ── Profile-richness gate ────────────────────────────────────────────────────
//
// The supervisor's product is the worker PROFILE it authors. The failure mode the existing
// gates miss: `asAuthoredProfile` / `local-harness` only reject a FULLY EMPTY system prompt —
// a two-sentence stub passes. `assessAuthoredProfile` OBSERVES the authored artifact (it reads
// no judge verdict, so it steers cleanly past `assertTraceDerivedFindings`) and flags THIN:
// a short/few-line system prompt, OR no tools, OR no skills, OR no MCP when the task needs one.
// It emits a real `AnalystFinding` so it rides the SAME coordination bus the driver pulls via
// receives in its next wake — the supervisor can self-correct and re-author richer.

/** Thresholds below which a system prompt is treated as a thin stub. Tunable per call. */
export interface ProfileRichnessThresholds {
  /** A prompt shorter than this many characters is thin (default 600). */
  readonly minSystemPromptChars: number
  /** A prompt with fewer than this many non-blank lines is thin (default 6). */
  readonly minSystemPromptLines: number
}

/** Default thresholds for `ProfileRichnessThresholds` — 600 chars / 6 lines minimum system prompt. */
export const defaultProfileRichnessThresholds: ProfileRichnessThresholds = {
  minSystemPromptChars: 600,
  minSystemPromptLines: 6,
}

/** Per-field verdict on one authored profile — the raw material the bench renders + scores. */
export interface ProfileRichness {
  readonly name: string
  /** Resolved authored guidance from replacement, addition and instruction sections. */
  readonly systemPrompt: string
  readonly systemPromptChars: number
  readonly systemPromptLines: number
  readonly sentenceCount: number
  readonly hasDescription: boolean
  readonly hasTools: boolean
  readonly hasSkills: boolean
  readonly hasMcp: boolean
  readonly hasSubagents: boolean
  /** 0..1 — fraction of richness signals present (prompt-depth + the four levers). */
  readonly richness: number
  /** True when the supervisor authored a stub instead of a real profile. */
  readonly thin: boolean
  /** The specific reasons it is thin (empty when rich) — used in the finding's action. */
  readonly reasons: string[]
}

/** Read authored guidance without requiring replacement of native coding instructions. */
function resolveSystemPrompt(profile: AgentProfile): string {
  const pr = (profile as { prompt?: unknown }).prompt
  if (typeof pr === 'string') return pr
  if (pr && typeof pr === 'object') {
    const o = pr as { systemPrompt?: unknown; system?: unknown }
    return [
      Reflect.get(o, 'systemPrompt'),
      Reflect.get(o, 'appendSystemPrompt'),
      ...(Array.isArray(Reflect.get(o, 'instructions')) ? Reflect.get(o, 'instructions') : []),
      Reflect.get(o, 'system'),
    ]
      .filter((value) => typeof value === 'string')
      .join('\n\n')
  }
  return ''
}

/** OBSERVE one authored `AgentProfile` and score its richness (no judge verdict is read). The task
 *  context (`needsMcp`) lets a domain say "this work needs a data/tool MCP" so a missing MCP counts. */
export function assessAuthoredProfile(
  profile: AgentProfile,
  opts?: { needsMcp?: boolean; thresholds?: Partial<ProfileRichnessThresholds> },
): ProfileRichness {
  const th = { ...defaultProfileRichnessThresholds, ...(opts?.thresholds ?? {}) }
  const systemPrompt = resolveSystemPrompt(profile)
  const trimmed = systemPrompt.trim()
  const systemPromptChars = trimmed.length
  const systemPromptLines = trimmed
    ? trimmed.split('\n').filter((l) => l.trim().length > 0).length
    : 0
  const sentenceCount = trimmed
    ? (trimmed.match(/[.!?](\s|$)/g) ?? []).length || (trimmed ? 1 : 0)
    : 0
  const hasDescription =
    typeof profile.description === 'string' && profile.description.trim().length > 0
  const tools = (profile as { tools?: Record<string, unknown> }).tools
  const hasTools = !!tools && Object.keys(tools).length > 0
  const skills = (profile.resources as { skills?: unknown[] } | undefined)?.skills
  const hasSkills = Array.isArray(skills) && skills.length > 0
  const mcp = (profile as { mcp?: Record<string, unknown> }).mcp
  const hasMcp = !!mcp && Object.keys(mcp).length > 0
  const subagents = (profile as { subagents?: Record<string, unknown> }).subagents
  const hasSubagents = !!subagents && Object.keys(subagents).length > 0

  const reasons: string[] = []
  const promptThin =
    systemPromptChars < th.minSystemPromptChars || systemPromptLines < th.minSystemPromptLines
  if (promptThin)
    reasons.push(
      `system prompt is thin (${systemPromptChars} chars, ${systemPromptLines} lines; need ≥${th.minSystemPromptChars} chars and ≥${th.minSystemPromptLines} lines)`,
    )
  if (!hasTools)
    reasons.push('no tools granted (a worker can only act through the tools you grant it)')
  if (!hasSkills) reasons.push('no skills attached (no reusable how-to notes injected)')
  if (opts?.needsMcp && !hasMcp) reasons.push('no MCP server, but the task needs data/tool access')

  // Richness = fraction of signals present. Prompt-depth is one signal; the four levers are the rest.
  const signals = [!promptThin, hasTools, hasSkills, hasDescription, opts?.needsMcp ? hasMcp : true]
  const richness = signals.filter(Boolean).length / signals.length
  // THIN ⟺ the prompt is a stub OR the worker has no levers at all (no tools AND no skills AND no mcp).
  const thin = promptThin || (!hasTools && !hasSkills && !hasMcp)

  return {
    name: profile.name ?? 'worker',
    systemPrompt,
    systemPromptChars,
    systemPromptLines,
    sentenceCount,
    hasDescription,
    hasTools,
    hasSkills,
    hasMcp,
    hasSubagents,
    richness,
    thin,
    reasons,
  }
}

/** Turn a {@link ProfileRichness} verdict into a bus-routable `AnalystFinding` (area `profile-quality`).
 *  Severity scales with thinness; the recommended action names the MISSING lever so the supervisor can
 *  re-author. `subject` = the worker name so per-worker findings diff cleanly across re-authors. */
export function profileRichnessFinding(
  richness: ProfileRichness,
  opts?: { analystId?: string; runId?: string },
): AnalystFinding {
  const analyst_id = opts?.analystId ?? 'profile-richness'
  const subject = richness.name
  const claim = richness.thin
    ? `Worker "${richness.name}" was authored as a THIN profile: ${richness.reasons.join('; ')}.`
    : `Worker "${richness.name}" was authored as a rich profile (richness ${(richness.richness * 100).toFixed(0)}%).`
  const severity: AnalystFinding['severity'] = richness.thin
    ? richness.richness < 0.25
      ? 'high'
      : 'medium'
    : 'info'
  return makeFinding({
    analyst_id,
    severity,
    area: 'profile-quality',
    claim,
    subject,
    confidence: 0.9,
    evidence_refs: [
      {
        kind: 'metric',
        uri: `profile:${subject}`,
        excerpt: `chars=${richness.systemPromptChars} lines=${richness.systemPromptLines} tools=${richness.hasTools} skills=${richness.hasSkills} mcp=${richness.hasMcp} richness=${richness.richness.toFixed(2)}`,
      },
    ],
    ...(richness.thin
      ? { recommended_action: `Re-author "${richness.name}" with: ${richness.reasons.join('; ')}.` }
      : {}),
    id_basis: computeFindingId({
      analyst_id,
      area: 'profile-quality',
      subject,
      claim: `richness:${richness.thin ? 'thin' : 'rich'}`,
    }),
  })
}
