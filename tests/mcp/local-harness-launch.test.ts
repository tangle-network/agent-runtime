import { type AgentProfile, preferredHarnessForModel } from '@tangle-network/agent-interface'
import {
  type AgentHarnessId,
  type ControlSlot,
  HARNESS_ROWS,
  type HarnessRow,
} from '@tangle-network/cli-agent-registry/harness-contracts'
import { expect, it, vi } from 'vitest'
import {
  HARNESS_INVOCATIONS,
  harnessInvocation,
  LOCAL_HARNESSES,
  type LocalHarness,
  localLaunch,
  requireLocalHarness,
} from '../../src/mcp/local-harness-invocation'
import { createInPlaceCliExecutor } from '../../src/runtime/supervise/in-place-cli-executor'
import { createWorktreeCliExecutor } from '../../src/runtime/supervise/worktree-cli-executor'

const rows: ReadonlyArray<HarnessRow> = Object.values(HARNESS_ROWS)
// Holds placeholder and replacement text, so a launch that expands the prompt fails the comparison.
const PROMPT = 'say {prompt} in {workspace} for $& and "quotes"'

/** What Runtime adds to a row's launch, so that the signed-in account brings no tools of its own. */
const PROFILE_TOOLS_ONLY: Partial<Record<AgentHarnessId, ReadonlyArray<string>>> = {
  codex: [
    '-c',
    'features.apps=false',
    '-c',
    'features.connectors=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.remote_plugin=false',
  ],
  'claude-code': [
    '--settings',
    '{"disableClaudeAiConnectors":true,"syncClaudeAiPlugins":false,"syncClaudeAiSkills":false}',
  ],
}

/** The argv a row's exec recipe adds for one control, or undefined when it is not a flag there. */
function flagArgs(slot: ControlSlot): ReadonlyArray<string> | undefined {
  const recipe = 'via' in slot ? slot : slot.exec
  return recipe?.via === 'flag' ? recipe.args : undefined
}

/** A model the harness runs natively, else one any router-backed harness takes. */
function modelFor(id: AgentHarnessId): { provider: string; default: string } {
  const native = [
    { provider: 'anthropic', default: 'claude-sonnet-5-5' },
    { provider: 'openai', default: 'gpt-5.5' },
    { provider: 'moonshot', default: 'kimi-k3' },
  ].find((model) => preferredHarnessForModel(model.default) === id)
  return native ?? { provider: 'xai', default: 'grok-4.7' }
}

function profileFor(id: AgentHarnessId, model = modelFor(id)): AgentProfile {
  return { name: `launch-${id}`, harness: id, model }
}

it.each(rows.map((row) => [row.names.id, row] as const))(
  'launches %s exactly as its registry row says, with the tools of its profile only, or refuses it before any workspace exists',
  (id, row) => {
    const exec = row.wires.find((wire) => wire.kind === 'exec')
    const argv = exec === undefined ? null : exec.plain === undefined ? exec.args : exec.plain
    const bypass = flagArgs(row.controls.permissionMode.bypass)
    const model = flagArgs(row.controls.model)
    const runHarness = vi.fn()
    const missing = '/nonexistent/local-harness-launch'

    if (argv === null || bypass === undefined || model === undefined) {
      expect(LOCAL_HARNESSES).not.toContain(id)
      const refusal = new RegExp(`harness ${id} cannot run locally: it (has|takes) no `, 'u')
      const profile = profileFor(id)
      expect(() => requireLocalHarness(id, 'test')).toThrow(refusal)
      expect(() =>
        createWorktreeCliExecutor({ repoRoot: missing, profile, taskPrompt: 'task', runHarness }),
      ).toThrow(refusal)
      expect(() =>
        createInPlaceCliExecutor({ workspacePath: missing, profile, taskPrompt: 'task' }),
      ).toThrow(refusal)
      expect(runHarness).not.toHaveBeenCalled()
      return
    }

    expect(LOCAL_HARNESSES).toContain(id)
    const chosen = modelFor(id)
    const modelId = id === 'opencode' ? `${chosen.provider}/${chosen.default}` : chosen.default
    const launch = argv.map((arg) =>
      arg === '{workspace}' ? '.' : arg.split('{prompt}').join(PROMPT),
    )
    // A wire that declares its unattended launch already holds the permission flag.
    const permission = exec?.unattendedArgs === undefined ? bypass : []
    const added = PROFILE_TOOLS_ONLY[id] ?? []
    const invocation = harnessInvocation(id as LocalHarness, profileFor(id), PROMPT, {
      dangerouslySkipPermissions: true,
    })
    expect(invocation).toEqual({
      command: row.names.binary,
      args: [
        ...launch,
        ...permission,
        ...added,
        ...(id === 'pi' ? ['--provider', chosen.provider] : []),
        ...model.map((arg) => arg.replace('{model}', modelId)),
      ],
      prompt: PROMPT,
    })
    for (const flag of bypass) {
      const expected = 1 + added.filter((arg) => arg === flag).length
      expect(invocation.args.filter((arg) => arg === flag)).toHaveLength(expected)
    }

    const stdinAt = HARNESS_INVOCATIONS[id as LocalHarness]?.stdinPromptArgIndex
    if (stdinAt !== undefined) {
      expect(exec).toMatchObject({ prompt: 'stdin' })
      expect(argv[stdinAt]).toBe('{prompt}')
      expect(argv[stdinAt - 1]).not.toMatch(/^-/u)
    }
  },
)

it('makes a harness local once its row declares the control, and keeps its prompt on argv', () => {
  // The row that reads stdin through `--message-file -` takes the plain prompt behind `--message`.
  const row: HarnessRow = HARNESS_ROWS.openclaw
  const declared: HarnessRow = {
    ...row,
    controls: {
      ...row.controls,
      permissionMode: {
        ...row.controls.permissionMode,
        bypass: { via: 'flag', args: ['--unattended'] },
      },
    },
  }
  const launch = localLaunch(declared)
  if ('refused' in launch) throw new Error(launch.refused)
  expect(launch.stdinPromptArgIndex).toBeUndefined()
  expect(launch.buildArgs(PROMPT).slice(-2)).toEqual(['--message', PROMPT])

  // An unattended launch the plain argv leaves out would run with nobody to answer its approvals.
  const exec = declared.wires.find((wire) => wire.kind === 'exec')
  if (!exec) throw new Error('the row has no exec wire')
  const unattendedArgs = [...exec.args, '--unattended']
  expect(localLaunch({ ...declared, wires: [{ ...exec, unattendedArgs }] })).toEqual({
    refused: 'its one-shot launch leaves out the unattended --unattended',
  })
})

it('refuses a provider the harness cannot be given, before any workspace exists', () => {
  const dropped = { provider: 'openrouter', default: 'claude-sonnet-5-5' }
  for (const harness of ['grok', 'factory-droids', 'hermes'] as const) {
    const refusal = `${harness} takes a model id and no provider, and model "claude-sonnet-5-5" does not name the profile's provider "openrouter"`
    const runHarness = vi.fn()
    expect(() =>
      createWorktreeCliExecutor({
        repoRoot: '/nonexistent/local-harness-launch',
        profile: profileFor(harness, dropped),
        taskPrompt: 'task',
        runHarness,
      }),
    ).toThrow(refusal)
    expect(runHarness).not.toHaveBeenCalled()
    // The id names its provider here, so nothing is dropped.
    const named = profileFor(harness, { provider: 'openrouter', default: 'openrouter/some-model' })
    expect(harnessInvocation(harness, named, 'task').args).toContain('openrouter/some-model')
  }
})
