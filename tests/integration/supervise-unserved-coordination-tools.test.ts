import { expect, it } from 'vitest'
import { runGraph } from '../../src/runtime/supervise/graph'
import { loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { zeroSpend } from '../../src/runtime/util'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

// A root that declares coordination tools its run does not serve is refused before its harness
// runs a turn (the backend create), with every unserved name in one error (#1219). The resolver
// serves `served_tool`; the profile also declares two names nothing serves.
it('refuses a root declaring unserved coordination tools before its first drive, naming each', async () => {
  let drives = 0
  const res = await supervise(
    testAgentProfile('root', {
      tools: runtimeToolDeclarations('spawn_worker', 'served_tool', 'missing_a', 'missing_b'),
    }),
    'task',
    {
      budget: { maxIterations: 10, maxTokens: 10_000 },
      inheritSpawnRights: false,
      driverRetry: { enabled: false },
      makeLeafAgent: () => {
        throw new Error('no children in this fixture')
      },
      resolveSupervisorTools: () => [
        {
          name: 'served_tool',
          description: 'A product tool the resolver serves.',
          inputSchema: { type: 'object' },
          handler: async () => 'ok',
        },
      ],
      driveHarness: async () => {
        drives += 1
      },
    },
  )
  expect(res.kind).toBe('no-winner')
  expect(JSON.stringify(res)).toContain(
    'requested tools \\"missing_a\\", \\"missing_b\\" are unavailable',
  )
  expect(drives).toBe(0)
})

it('keeps native leaf checks when a product tool needs a driver', async () => {
  const run = async (mode: 'leaf' | 'invalid' | 'wrong' | 'manager') => {
    const tools = mode === 'manager' ? ['lookup', 'submit_result'] : ['lookup']
    const { graph } = await loadGraphFile('lookup.graph.json', {
      source: JSON.stringify({
        graph: 'lookup',
        nodes: [
          {
            id: 'reader',
            profile: testAgentProfile('reader', { tools: runtimeToolDeclarations(...tools) }),
          },
        ],
        entry: ['reader'],
        edges: [],
        budget: { maxIterations: 8, maxTokens: 10000 },
        check: { node: 'reader', pointer: '/content', equals: 'the plan' },
      }),
    })
    let reads = 0
    let output: string | undefined
    const drive: DriveHarness = async ({ coordinationMcpUrl, coordinationMcpHeaders }) => {
      const response = await fetch(coordinationMcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...coordinationMcpHeaders },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'lookup', arguments: {} },
        }),
      })
      const reply = (await response.json()) as { result: { content: [{ text: string }] } }
      output = reply.result.content[0].text
    }
    drive.resultArtifact = () => ({
      outRef: 'native:lookup',
      out: { content: output },
      spent: zeroSpend(),
      ...(mode === 'invalid' ? { verdict: { valid: false, score: 0 } } : {}),
    })
    const result = await runGraph(graphFromStored(graph), {
      makeLeafAgent: () => {
        throw new Error('The worker must have a live product tool transport')
      },
      driverRetry: { enabled: false },
      driveHarness: drive,
      resolveSupervisorTools: () => [
        {
          name: 'lookup',
          description: 'Read the assigned plan.',
          inputSchema: { type: 'object' },
          handler: async () => {
            reads++
            return mode === 'wrong' ? 'another plan' : 'the plan'
          },
        },
      ],
    })
    expect(reads, JSON.stringify(result.result)).toBe(1)
    return result.result
  }
  expect(await run('leaf')).toMatchObject({
    kind: 'winner',
    out: { reader: { content: 'the plan' } },
  })
  for (const mode of ['invalid', 'wrong', 'manager'] as const) {
    expect((await run(mode)).kind, mode).toBe('no-winner')
  }
})
