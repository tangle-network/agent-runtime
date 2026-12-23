import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { DriveHarness } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

async function callTool(url: string, name: string, args: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const body = (await response.json()) as { result?: { content?: Array<{ text?: string }> } }
  return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

/** Every profile the provider was asked to run, by profile name, from its durable state file. */
async function dispatchedProfiles(stateFile: string): Promise<Record<string, any>> {
  const state = JSON.parse(await readFile(stateFile, 'utf8')) as {
    environments: Record<
      string,
      { sessions: Record<string, { dispatches: Array<{ profile?: { name?: string } }> }> }
    >
  }
  const out: Record<string, any> = {}
  for (const environment of Object.values(state.environments))
    for (const session of Object.values(environment.sessions))
      for (const dispatch of session.dispatches)
        if (dispatch.profile?.name !== undefined) out[dispatch.profile.name] = dispatch.profile
  return out
}

// December's leads lost most model, seat and credential launches to fields the engine already
// knew: their own harness, provider, model and effort. Through the real tool server, a lead that
// leaves them out gets a worker on its own stage and a reply that says what was copied and
// whether the worker can lead; a lead that names another stage gets exactly what it named.
it('fills what a lead left out from its own stage, says what it copied and whether the worker can lead', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spawn-inherits-'))
  const stateFile = join(dir, 'provider.json')
  const provider = durableRetainedProvider(stateFile)
  const replies: Record<string, Record<string, unknown>> = {}
  const instructions = { instructions: ['Do the task and report what you found.'] }
  let dispatched: Record<string, any> = {}
  try {
    await supervise(
      testAgentProfile('root', {
        harness: 'codex',
        model: { provider: 'offline', default: 'offline-test-model', reasoningEffort: 'high' },
        tools: runtimeToolDeclarations('spawn_worker', 'stop'),
      }),
      'delegate',
      {
        budget: { maxIterations: 20, maxTokens: 100_000 },
        perWorker: { maxIterations: 1, maxTokens: 1_000 },
        driverRetry: { enabled: false },
        backend: { backend: 'provider', provider },
        driveHarness: (async ({ coordinationMcpUrl: url }) => {
          if (replies.bare !== undefined) return void (await callTool(url, 'stop', {}))
          // Names nothing about execution.
          replies.bare = await callTool(url, 'spawn_worker', {
            profile: { name: 'bare', prompt: instructions },
            task: 'check',
          })
          // Changes only effort on the lead's own model.
          replies.lower = await callTool(url, 'spawn_worker', {
            profile: { name: 'lower', prompt: instructions, model: { reasoningEffort: 'low' } },
            task: 'sweep',
          })
          // Names another harness and model: nothing is copied into it.
          replies.other = await callTool(url, 'spawn_worker', {
            profile: {
              name: 'other',
              harness: 'opencode',
              prompt: instructions,
              model: { provider: 'offline', default: 'offline-other-model' },
            },
            task: 'compare',
          })
        }) as DriveHarness,
      },
    )
    dispatched = await dispatchedProfiles(stateFile)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  expect(replies.bare).toMatchObject({
    workerId: expect.any(String),
    inherited: {
      harness: 'codex',
      'model.provider': 'offline',
      'model.default': 'offline-test-model',
      'model.reasoningEffort': 'high',
    },
    canLead: false,
  })
  // This run has no completion check, so no worker it starts can deliver as a manager.
  expect(String(replies.bare?.leadNote)).toMatch(/launch rights/)
  expect(replies.lower).toMatchObject({
    workerId: expect.any(String),
    inherited: { harness: 'codex', 'model.provider': 'offline', 'model.default': 'offline-test-model' },
  })
  expect(replies.lower?.inherited).not.toHaveProperty(['model.reasoningEffort'])
  expect(replies.other).toHaveProperty('workerId')
  expect(replies.other).not.toHaveProperty('inherited')

  // Each worker ran on exactly what its reply reported.
  expect(dispatched.bare, JSON.stringify(Object.keys(dispatched))).toMatchObject({
    harness: 'codex',
    model: { provider: 'offline', default: 'offline-test-model', reasoningEffort: 'high' },
  })
  expect(dispatched.lower).toMatchObject({
    harness: 'codex',
    model: { provider: 'offline', default: 'offline-test-model', reasoningEffort: 'low' },
  })
  expect(dispatched.other).toMatchObject({
    harness: 'opencode',
    model: { provider: 'offline', default: 'offline-other-model' },
  })
  expect(dispatched.other?.model).not.toHaveProperty('reasoningEffort')
})
