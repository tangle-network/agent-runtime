import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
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

// December's leads lost most model, seat and credential launches to fields the engine already
// knew: their own harness, provider, model and effort. Through the real tool server, a lead that
// leaves them out gets a worker on its own stage and a reply that says what was copied and
// whether the worker can lead; a lead that names another stage gets exactly what it named.
// This lead runs on a caller's own harness, so Runtime cannot know whether the workers' provider
// holds the lead's subscription: a worker names no payer, which reads as the Router, and the lead is
// told. A graph, or the run's own resolver, may replace a worker's profile: the reply then speaks of
// the profile that runs. `children-take-the-seat-in-use.test.ts` has the lead Runtime drives.
it('fills what a lead left out from its own stage, says what it copied and whether the worker can lead', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spawn-inherits-'))
  // Every profile the provider is asked to create a worker for.
  const created: AgentProfile[] = []
  const base = durableRetainedProvider(join(dir, 'provider.json'))
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      if (typeof input.profile === 'object') created.push(input.profile as AgentProfile)
      return base.create(input)
    },
  }
  const replies: Record<string, Record<string, unknown>> = {}
  const prompt = (role: string) => ({ instructions: [`You are the ${role} worker.`] })
  const pinned = testAgentProfile('pinned', { harness: 'codex', prompt: prompt('pinned') })
  /** The profile a worker was created with, found by its own instruction. */
  const ran = (role: string): any =>
    created.find((profile) =>
      profile.prompt?.instructions?.some((line) => String(line).includes(`the ${role} worker`)),
    )
  try {
    await supervise(
      testAgentProfile('root', {
        harness: 'codex',
        model: {
          provider: 'offline',
          default: 'offline-test-model',
          reasoningEffort: 'high',
          metadata: { credentialSource: 'subscription' },
        },
        tools: runtimeToolDeclarations('spawn_worker', 'stop'),
      }),
      'delegate',
      {
        budget: { maxIterations: 20, maxTokens: 100_000 },
        perWorker: { maxIterations: 1, maxTokens: 1_000 },
        driverRetry: { enabled: false },
        backend: { backend: 'provider', provider },
        resolveSpawnProfile: (profile) => (profile.name === 'pinned' ? pinned : profile),
        driveHarness: (async ({ coordinationMcpUrl: url }) => {
          if (replies.bare !== undefined) return void (await callTool(url, 'stop', {}))
          // Names nothing about execution.
          replies.bare = await callTool(url, 'spawn_worker', {
            profile: { name: 'bare', prompt: prompt('bare') },
            task: 'check',
          })
          // Changes only effort on the lead's own model.
          replies.lower = await callTool(url, 'spawn_worker', {
            profile: { name: 'lower', prompt: prompt('lower'), model: { reasoningEffort: 'low' } },
            task: 'sweep',
          })
          // Names another harness and model: nothing is copied into it.
          replies.other = await callTool(url, 'spawn_worker', {
            profile: {
              name: 'other',
              harness: 'opencode',
              prompt: prompt('other'),
              model: { provider: 'offline', default: 'offline-other-model' },
            },
            task: 'compare',
          })
          // Names only its role; the run replaces it with a whole profile.
          replies.pinned = await callTool(url, 'spawn_worker', {
            profile: { name: 'pinned', prompt: prompt('pinned') },
            task: 'judge',
          })
        }) as DriveHarness,
      },
    )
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
    inherited: {
      harness: 'codex',
      'model.provider': 'offline',
      'model.default': 'offline-test-model',
    },
  })
  expect(replies.lower?.inherited).not.toHaveProperty(['model.reasoningEffort'])
  expect(replies.other).toHaveProperty('workerId')
  expect(replies.other).not.toHaveProperty('inherited')
  expect(replies.pinned).toHaveProperty('workerId')
  expect(replies.pinned).not.toHaveProperty('inherited')
  for (const role of ['bare', 'lower', 'other', 'pinned']) {
    expect(replies[role]?.payerNote, role).toContain('"subscription"')
    expect(ran(role)?.model, role).not.toHaveProperty('metadata')
  }

  // Each worker was created on exactly what its reply reported.
  expect(created, JSON.stringify(created.map((profile) => profile.name))).toHaveLength(4)
  expect(ran('bare')).toMatchObject({
    harness: 'codex',
    model: { provider: 'offline', default: 'offline-test-model', reasoningEffort: 'high' },
  })
  expect(ran('lower')).toMatchObject({
    harness: 'codex',
    model: { provider: 'offline', default: 'offline-test-model', reasoningEffort: 'low' },
  })
  expect(ran('other')).toMatchObject({
    harness: 'opencode',
    model: { provider: 'offline', default: 'offline-other-model' },
  })
  expect(ran('other')?.model).not.toHaveProperty('reasoningEffort')
})
