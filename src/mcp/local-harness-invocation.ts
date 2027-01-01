import {
  type AgentProfile,
  nativeReasoningControl,
  resolveModelProvider,
} from '@tangle-network/agent-interface'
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
import { ValidationError } from '../errors'
import { concreteProfileModel, profileProviderModel } from '../runtime/supervise/model-policy'
import { CODEX_REPRODUCIBLE_ARGS } from './codex-execution-policy'

/**
 * A harness the local path can launch: a registry row whose profile also lowers through the shared
 * materializer. `LOCAL_HARNESSES` narrows it at runtime to the rows this path can run unattended
 * with a chosen model. The id is the shared `HarnessType` vocabulary; the executable comes from the
 * row's `names.binary`.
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

/**
 * The launch a registry row gives the local path, or why it gives none. Both executors run
 * unattended with the profile's model, so a row that cannot take either is refused here, before
 * any workspace exists, and becomes local by itself once the registry declares the control.
 */
export function localLaunch(row: HarnessRow): LocalLaunch | { refused: string } {
  const exec = execWire(row)
  if (exec === undefined || exec.plain === null) return { refused: 'it has no one-shot launch' }
  const argv = exec.plain ?? exec.args
  const slots = argv.flatMap((arg) => arg.match(PLACEHOLDER) ?? [])
  if (!slots.includes('{prompt}') || slots.some((slot) => !LOCAL_PLACEHOLDERS.has(slot))) {
    return { refused: 'its one-shot launch needs more than a prompt and a workspace' }
  }
  const bypass = execControlArgs(row, { permissionMode: 'bypass' }).refused
  if (bypass.length > 0) return { refused: `it has no unattended mode: ${bypass.join(', ')}` }
  // A wire with `unattendedArgs` gets no bypass flag from the resolver: the launch must hold it.
  const absent = (exec.unattendedArgs ?? []).filter(
    (arg) => !exec.args.includes(arg) && !argv.includes(arg),
  )
  if (absent.length > 0) {
    return { refused: `its one-shot launch leaves out the unattended ${absent.join(' ')}` }
  }
  const model = execControlArgs(row, { model: 'model' }).refused
  if (model.length > 0) return { refused: `it takes no model: ${model.join(', ')}` }
  const promptIndex = argv.indexOf('{prompt}')
  // The row's `prompt` says how `args` take it, and `-` there is the stdin marker. It can stand in
  // for `{prompt}` only as a bare operand (codex): as an option's value it would be the prompt
  // itself, because the row reads stdin through another option (openclaw's `--message-file`).
  const stdin =
    exec.prompt === 'stdin' &&
    exec.args.includes('-') &&
    promptIndex >= 0 &&
    !argv[promptIndex - 1]?.startsWith('-')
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

/** The row's launch when the shared materializer also lowers a profile for it. */
function materializedLaunch(row: HarnessRow): LocalLaunch | { refused: string } {
  return Object.hasOwn(HARNESS_CONFIG_ROWS, row.names.id)
    ? localLaunch(row)
    : { refused: 'the profile materializer does not write its configuration' }
}

/** Each local harness's launch, read from its registry row. */
export const HARNESS_INVOCATIONS: Partial<Record<LocalHarness, LocalLaunch>> = Object.fromEntries(
  Object.values(HARNESS_ROWS).flatMap((row: HarnessRow) => {
    const launch = materializedLaunch(row)
    return 'refused' in launch ? [] : [[row.names.id, launch]]
  }),
)

/** Every local harness, in registry order: the one list `AGENT_RUNTIME_LOCAL_HARNESSES` and any
 *  other harness enumeration reads. A row that launches once, unattended, with a chosen model is a
 *  local harness. */
export const LOCAL_HARNESSES = Object.keys(HARNESS_INVOCATIONS) as ReadonlyArray<LocalHarness>

/** `harness` as a local one, or a refusal that gives the registry row's reason. */
export function requireLocalHarness(harness: string | undefined, context: string): LocalHarness {
  if (harness !== undefined && Object.hasOwn(HARNESS_INVOCATIONS, harness)) {
    return harness as LocalHarness
  }
  const row =
    harness !== undefined && Object.hasOwn(HARNESS_ROWS, harness)
      ? (HARNESS_ROWS as Record<string, HarnessRow>)[harness]
      : undefined
  const launch = row ? materializedLaunch(row) : { refused: 'it is not in the harness registry' }
  const reason = 'refused' in launch ? launch.refused : 'it has no launch'
  throw new ValidationError(
    `${context}: harness ${String(harness)} cannot run locally: ${reason}. ` +
      `AgentProfile.harness must select ${LOCAL_HARNESSES.join(', ')}`,
  )
}

function rowFor(harness: LocalHarness): HarnessRow {
  return HARNESS_ROWS[requireLocalHarness(harness, 'harnessInvocation')]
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
  row: HarnessRow,
  request: ControlRequest,
): { args: string[]; refused: string[] } {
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

function execArgsOrThrow(row: HarnessRow, request: ControlRequest): string[] {
  const { args, refused } = execControlArgs(row, request)
  if (refused.length > 0) {
    throw new Error(`harnessInvocation: ${row.names.id} cannot express ${refused.join(', ')}`)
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
  return execControlArgs(rowFor(harness), { effort: reasoningEffort }).refused.length === 0
}

/**
 * Whether a profile's MCP servers reach this harness on the local-harness path: the materializer's
 * config row for the harness names an MCP surface rather than a refusal. Admission checks read this
 * so a profile the spawn would silently disarm is rejected BEFORE any workspace state is created.
 */
export function harnessMaterializesProfileMcp(harness: LocalHarness): boolean {
  return !('refused' in HARNESS_CONFIG_ROWS[harness].mcp)
}

/** A Codex sign-in brings the apps its owner connected (mail, chat, code). An agent gets the tools
 * its profile names, not those. `connectors` is the old name of `apps`: Codex applies the names in
 * alphabetical order, so one left on in a config.toml would turn the apps on again. */
const CODEX_WITHOUT_ACCOUNT_APPS = ['apps', 'connectors', 'plugins', 'remote_plugin'].flatMap(
  (feature) => ['-c', `features.${feature}=false`],
)

/** The same for a Claude sign-in: its connectors, and the plugins and skills of its account. They
 * stand on the start line, above a project's own settings file. */
const CLAUDE_WITHOUT_ACCOUNT_APPS = {
  disableClaudeAiConnectors: true,
  syncClaudeAiPlugins: false,
  syncClaudeAiSkills: false,
}

/** What a harness needs in its environment for the same end; `undefined` removes a variable. */
export const WITHOUT_ACCOUNT_APPS_ENV: Partial<
  Record<LocalHarness, Readonly<Record<string, string | undefined>>>
> = {
  'claude-code': {
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_SYNC_PLUGINS: undefined,
    CLAUDE_CODE_SYNC_SKILLS: undefined,
  },
}

/**
 * A harness invocation's arguments with a materialized profile's flags behind them. Claude reads
 * one `--settings`, and a profile with hooks brings its own file, so both become one value in
 * which the account switches win.
 */
export async function withProfileFlags(
  harness: LocalHarness,
  args: readonly string[],
  flags: readonly string[],
  readWorkspaceFile: (relPath: string) => Promise<string>,
): Promise<string[]> {
  const at = flags.indexOf('--settings')
  if (harness !== 'claude-code' || at < 0) return [...args, ...flags]
  const path = flags[at + 1]
  const rest = [...flags.slice(0, at), ...flags.slice(at + 2)]
  if (path === undefined || rest.includes('--settings')) {
    throw new Error('harnessInvocation: a Claude profile takes exactly one settings file')
  }
  const merged = JSON.stringify({
    ...(JSON.parse(await readWorkspaceFile(path)) as Record<string, unknown>),
    ...CLAUDE_WITHOUT_ACCOUNT_APPS,
  })
  const own = args.lastIndexOf('--settings') + 1
  return [...args.slice(0, own), merged, ...args.slice(own + 1), ...rest]
}

export function buildHarnessArgs(
  harness: LocalHarness,
  taskPrompt: string,
  options: HarnessInvocationOptions = {},
): string[] {
  const row = rowFor(harness)
  const args = HARNESS_INVOCATIONS[harness]!.buildArgs(taskPrompt)
  // Reproducible mode pins `approval_policy="never"` inside its own controlled config, which is
  // the same non-interactive guarantee with the sandbox left INTACT. Emitting a blanket bypass
  // flag on top would tear that sandbox down and break the exact-argv reproducibility contract,
  // so the reproducible arg set owns approvals whenever it is active.
  if (options.dangerouslySkipPermissions && !options.codexReproducible) {
    args.push(
      ...execArgsOrThrow(row, { permissionMode: options.fullAccess ? 'fullAccess' : 'bypass' }),
    )
  }
  if (options.codexReproducible) {
    // KEPT harness-name test: same reason as `runLocalHarness` — `codexReproducible` is a
    // codex-SPECIFIC public option, so this asserts caller self-consistency and throws loudly.
    if (harness !== 'codex') {
      throw new Error('harnessInvocation: codexReproducible requires the Codex harness')
    }
    args.push(...CODEX_REPRODUCIBLE_ARGS)
  } else if (harness === 'codex') {
    args.push(...CODEX_WITHOUT_ACCOUNT_APPS)
  } else if (harness === 'claude-code') {
    args.push('--settings', JSON.stringify(CLAUDE_WITHOUT_ACCOUNT_APPS))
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

  args.push(...harnessModelArgs(harness, profile))

  const reasoningEffort = profile.model?.reasoningEffort
  if (reasoningEffort !== undefined) {
    // Refused before the level is mapped, so a harness with no effort control refuses every rung.
    if (!harnessSupportsReasoningEffort(harness, String(reasoningEffort))) {
      throw new Error(
        `harnessInvocation: ${harness} cannot express reasoning effort ${String(reasoningEffort)}`,
      )
    }
    // `null` from agent-interface means the CLI takes no flag for that rung (opencode `none`).
    const model = harnessProfileModel(harness, profile)?.model
    const level = nativeReasoningControl(harness, reasoningEffort, model)
    if (level !== null) args.push(...execArgsOrThrow(row, { effort: level }))
  }

  return { command: row.names.binary, args, prompt: composedPrompt }
}

/**
 * The argv that selects the profile's model, or a refusal when the harness cannot be given it.
 * Admission calls this for the refusal, so it lands BEFORE any workspace state is created.
 */
export function harnessModelArgs(harness: LocalHarness, profile: AgentProfile): string[] {
  const row = rowFor(harness)
  const selected = harnessProfileModel(harness, profile)
  if (!selected) return []
  // pi takes the provider as its own flag; the row's model recipe carries the id.
  const provider = selected.provider ? ['--provider', selected.provider] : []
  return [...provider, ...execArgsOrThrow(row, { model: selected.model })]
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
  // kimi's id is an alias from the operator's own kimi config, which also names its provider.
  if (nativeProvider !== undefined || harness === 'kimi-code') return { model }
  // Every other row takes one model id and no provider, so the id has to name the provider itself.
  if (resolveModelProvider(model) !== provider) {
    throw new Error(
      `harnessInvocation: ${harness} takes a model id and no provider, and model ${JSON.stringify(model)} does not name the profile's provider ${JSON.stringify(provider)}`,
    )
  }
  return { model }
}
