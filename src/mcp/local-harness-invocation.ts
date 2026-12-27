import { type AgentProfile, nativeReasoningControl } from '@tangle-network/agent-interface'
import {
  HARNESS_CONFIG_ROWS,
  type HarnessId as MaterializerHarnessId,
  qualifyModelId,
} from '@tangle-network/agent-profile-materialize'
import {
  type AgentHarnessId,
  type ControlSlot,
  HARNESS_ROWS,
  type HarnessRow,
  type WireLaunch,
} from '@tangle-network/cli-agent-registry/harness-contracts'
import {
  type ControlRequest,
  resolveControls,
} from '@tangle-network/cli-agent-registry/harness-contracts/controls'
import { concreteProfileModel, profileProviderModel } from '../runtime/supervise/model-policy'
import { CODEX_REPRODUCIBLE_ARGS } from './codex-execution-policy'

/**
 * A harness the local path can launch: a registry row whose profile also lowers through the shared
 * materializer. `LOCAL_HARNESSES` narrows it at runtime to the rows that declare a plain one-shot
 * launch this path can fill. The id is the shared `HarnessType` vocabulary; the executable comes
 * from the row's `names.binary`.
 */
export type LocalHarness = Extract<AgentHarnessId, MaterializerHarnessId>

/** Result of mapping an `AgentProfile` + task prompt onto a harness invocation. */
interface HarnessInvocation {
  command: string
  args: string[]
  /** Exact profile-composed prompt carried by the invocation. */
  prompt: string
}

interface HarnessInvocationOptions {
  /** Let an unattended process edit its isolated candidate worktree without stopping on an
   *  interactive approval gate: the row's `permissionMode.bypass` on the exec wire. A harness with
   *  no approval gate on its one-shot path declares an empty recipe there.
   *
   *  The bypass recipe never surrenders an OS sandbox: the sandbox is what keeps the blast radius
   *  equal to the worktree, and without it a prompt-injected worker reaches `~/.ssh`, `~/.aws`, and
   *  any secrets on the box. */
  dangerouslySkipPermissions?: boolean
  /** With `dangerouslySkipPermissions`: the caller owns the workspace and the machine, so the
   *  harness gets full access, OS sandbox included (the row's `permissionMode.fullAccess`, else its
   *  bypass). Only the in-place leaf sets it; a worktree candidate keeps its sandbox. */
  fullAccess?: boolean
  /** Run Codex with benchmark-safe process controls and JSONL usage output.
   *  Valid only for the Codex harness. */
  codexReproducible?: boolean
}

/** The launch facts `runLocalHarness` reads for one harness. */
interface LocalLaunch {
  command: string
  /** The row's plain one-shot argv with `{prompt}` filled and `{workspace}` as the process cwd. */
  buildArgs: (taskPrompt: string) => string[]
  /** Prompt argument replaced with `-` when this CLI takes the prompt on stdin. */
  stdinPromptArgIndex?: number
}

/** The placeholders the local path fills: the prompt, and the workspace, which is the process's
 *  own cwd (`runLocalHarness` spawns in it). A launch naming any other one is not local. */
const PLACEHOLDER = /\{[A-Za-z]+\}/gu
const LOCAL_PLACEHOLDERS: ReadonlySet<string> = new Set(['{prompt}', '{workspace}'])

function execWire(row: HarnessRow): Extract<WireLaunch, { kind: 'exec' }> | undefined {
  return row.wires.find(
    (wire): wire is Extract<WireLaunch, { kind: 'exec' }> => wire.kind === 'exec',
  )
}

function localLaunch(row: HarnessRow): LocalLaunch | undefined {
  const exec = execWire(row)
  if (exec === undefined || exec.plain === null) return undefined
  const argv = exec.plain ?? exec.args
  const slots = argv.flatMap((arg) => arg.match(PLACEHOLDER) ?? [])
  if (!slots.includes('{prompt}') || slots.some((slot) => !LOCAL_PLACEHOLDERS.has(slot))) {
    return undefined
  }
  const promptIndex = argv.indexOf('{prompt}')
  // `-` among the exec wire's own operands is the CLI's stdin prompt marker.
  const stdin = exec.prompt === 'stdin' && exec.args.includes('-') && promptIndex >= 0
  return {
    command: row.names.binary,
    // One pass per argument, so prompt text is never read as a placeholder.
    buildArgs: (taskPrompt) =>
      argv.map((arg) =>
        arg.replace(PLACEHOLDER, (slot) => (slot === '{prompt}' ? taskPrompt : '.')),
      ),
    ...(stdin ? { stdinPromptArgIndex: promptIndex } : {}),
  }
}

function isLocalHarness(id: string): id is LocalHarness {
  return Object.hasOwn(HARNESS_CONFIG_ROWS, id) && Object.hasOwn(HARNESS_ROWS, id)
}

/** Each local harness's launch, read from its registry row. */
export const HARNESS_INVOCATIONS: Partial<Record<LocalHarness, LocalLaunch>> = Object.fromEntries(
  Object.values(HARNESS_ROWS).flatMap((row: HarnessRow) => {
    const launch = isLocalHarness(row.names.id) ? localLaunch(row) : undefined
    return launch ? [[row.names.id, launch]] : []
  }),
)

/** Every local harness, in registry order: the one list `AGENT_RUNTIME_LOCAL_HARNESSES` and any
 *  other harness enumeration reads. A row with a plain exec launch is a local harness. */
export const LOCAL_HARNESSES = Object.keys(HARNESS_INVOCATIONS) as ReadonlyArray<LocalHarness>

function rowFor(harness: LocalHarness): HarnessRow {
  const row = (HARNESS_ROWS as Record<string, HarnessRow>)[harness]
  if (!row || !HARNESS_INVOCATIONS[harness]) {
    throw new Error(`harnessInvocation: unknown harness ${String(harness)}`)
  }
  return row
}

function execRecipe(slot: ControlSlot): { via: string } | undefined {
  return 'via' in slot ? slot : slot.exec
}

/**
 * The argv one request adds on the exec wire, read through `resolveControls`. The local path passes
 * argv only, so a control the row carries by env, file or hook on this wire is refused here, with
 * the resolver's own refusals.
 */
function execControlArgs(
  harness: LocalHarness,
  request: ControlRequest,
): { args: string[]; refused: string[] } {
  const row = rowFor(harness)
  const refused: string[] = []
  const asked: [string, ControlSlot][] = []
  if (request.model !== undefined) asked.push(['model', row.controls.model])
  if (request.effort !== undefined) asked.push(['effort', row.controls.effort])
  const mode = request.permissionMode
  if (mode === 'bypass' || mode === 'fullAccess') {
    const { permissionMode } = row.controls
    asked.push([`permissionMode.${mode}`, permissionMode[mode] ?? permissionMode.bypass])
  }
  for (const [name, slot] of asked) {
    const via = execRecipe(slot)?.via
    if (via === 'hook') refused.push(`${name} (a hook the local path does not run)`)
  }
  const resolved = resolveControls(row, 'exec', request)
  for (const refusal of resolved.refused) refused.push(`${refusal.control} (${refusal.detail})`)
  for (const name of Object.keys(resolved.launch.env)) {
    refused.push(`${name} (an environment control the local path does not pass)`)
  }
  if (resolved.launch.files.length > 0) {
    refused.push('a file control the local path does not write')
  }
  return { args: resolved.launch.args, refused }
}

function execArgsOrThrow(harness: LocalHarness, request: ControlRequest): string[] {
  const { args, refused } = execControlArgs(harness, request)
  if (refused.length > 0) {
    throw new Error(`harnessInvocation: ${harness} cannot express ${refused.join(', ')}`)
  }
  return args
}

/**
 * Whether the harness's exec wire can express this reasoning effort. Admission checks read this so
 * a profile the invocation would later refuse is rejected BEFORE any workspace state is created,
 * against the same row that emits the argv.
 */
export function harnessSupportsReasoningEffort(
  harness: LocalHarness,
  reasoningEffort: string,
): boolean {
  return execControlArgs(harness, { effort: reasoningEffort }).refused.length === 0
}

/**
 * Whether a profile's MCP servers reach this harness on the local-harness path: the materializer's
 * config row for the harness names an MCP surface rather than a refusal. Admission checks read this
 * so a profile the spawn would silently disarm is rejected BEFORE any workspace state is created.
 */
export function harnessMaterializesProfileMcp(harness: LocalHarness): boolean {
  return !('refused' in HARNESS_CONFIG_ROWS[harness].mcp)
}

export function buildHarnessArgs(
  harness: LocalHarness,
  taskPrompt: string,
  options: HarnessInvocationOptions = {},
): string[] {
  rowFor(harness)
  const args = HARNESS_INVOCATIONS[harness]!.buildArgs(taskPrompt)
  // Reproducible mode pins `approval_policy="never"` inside its own controlled config, which is
  // the same non-interactive guarantee with the sandbox left INTACT. Emitting a blanket bypass
  // flag on top would tear that sandbox down and break the exact-argv reproducibility contract,
  // so the reproducible arg set owns approvals whenever it is active.
  if (options.dangerouslySkipPermissions && !options.codexReproducible) {
    args.push(
      ...execArgsOrThrow(harness, { permissionMode: options.fullAccess ? 'fullAccess' : 'bypass' }),
    )
  }
  if (options.codexReproducible) {
    // KEPT harness-name test: same reason as `runLocalHarness` — `codexReproducible` is a
    // codex-SPECIFIC public option, so this asserts caller self-consistency and throws loudly.
    if (harness !== 'codex') {
      throw new Error('harnessInvocation: codexReproducible requires the Codex harness')
    }
    args.push(...CODEX_REPRODUCIBLE_ARGS)
  }
  return args
}

/** Task/instruction preamble and model controls; native prompts are applied in the workspace plan. */
export function harnessInvocation(
  harness: LocalHarness,
  profile: AgentProfile,
  taskPrompt: string,
  options: HarnessInvocationOptions = {},
): HarnessInvocation {
  const row = rowFor(harness)

  if (options.codexReproducible) {
    const model = harnessProfileModel(harness, profile)
    if (!model) {
      throw new Error('harnessInvocation: codexReproducible requires profile.model.default')
    }
    if (profile.model?.reasoningEffort === undefined) {
      throw new Error('harnessInvocation: codexReproducible requires profile.model.reasoningEffort')
    }
  }

  const instructions = profile.prompt?.instructions
  if (
    instructions !== undefined &&
    (!Array.isArray(instructions) ||
      instructions.some((instruction) => typeof instruction !== 'string'))
  ) {
    throw new Error('harnessInvocation: profile.prompt.instructions must be an array of strings')
  }
  const promptSections = [
    ...(instructions?.filter((instruction) => instruction.trim().length > 0) ?? []),
    taskPrompt,
  ]
  const composedPrompt = promptSections.join('\n\n')

  const args = buildHarnessArgs(harness, composedPrompt, options)

  const selected = harnessProfileModel(harness, profile)
  if (selected) {
    // pi takes the provider as its own flag; the row's model recipe carries the id.
    if (selected.provider) args.push('--provider', selected.provider)
    args.push(...execArgsOrThrow(harness, { model: selected.model }))
  }

  const reasoningEffort = profile.model?.reasoningEffort
  if (reasoningEffort !== undefined) {
    // Refused before the level is mapped, so a harness with no effort control refuses every rung.
    if (!harnessSupportsReasoningEffort(harness, String(reasoningEffort))) {
      throw new Error(
        `harnessInvocation: ${harness} cannot express reasoning effort ${String(reasoningEffort)}`,
      )
    }
    // `null` from agent-interface means the CLI takes no flag for that rung (opencode `none`).
    const level = nativeReasoningControl(harness, reasoningEffort, selected?.model)
    if (level !== null) args.push(...execArgsOrThrow(harness, { effort: level }))
  }

  return { command: row.names.binary, args, prompt: composedPrompt }
}

/**
 * Render the exact profile provider/model through the selected native harness. The row's model
 * control takes one id; how a profile's provider reaches that id is this path's rule, since a
 * control request carries no provider.
 */
function harnessProfileModel(
  harness: LocalHarness,
  profile: AgentProfile,
): { model: string; provider?: string } | undefined {
  const model = concreteProfileModel(profile)
  if (!model) return undefined
  const provider = profile.model?.provider?.trim()
  if (!provider) return { model }
  if (harness === 'opencode') return { model: qualifyModelId(provider, model) }
  // pi takes any provider as its own `--provider` flag, with the id unqualified.
  if (harness === 'pi') return { model: profileProviderModel(profile) ?? model, provider }
  // codex and claude-code each speak one vendor's API; any other provider cannot reach them.
  const nativeProvider =
    harness === 'codex' ? 'openai' : harness === 'claude-code' ? 'anthropic' : undefined
  if (nativeProvider !== undefined && provider !== nativeProvider) {
    throw new Error(
      `harnessInvocation: ${harness} cannot materialize model provider ${JSON.stringify(provider)}; expected ${nativeProvider}`,
    )
  }
  // Every other harness resolves the id itself (kimi against the operator's own kimi config) and
  // refuses an unknown one at the CLI, so the id passes through whole.
  return { model }
}
