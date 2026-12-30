import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { superviseGraphPursuit } from '../../../src/durable/supervise-pursuit'
import type { MakeWorkerAgent } from '../../../src/mcp/tools/coordination-contracts'
import { loadGraphFile } from '../../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../../src/runtime/supervise/graph-registry'
import type { AgentSpec, ExecutorResult } from '../../../src/runtime/supervise/types'

/** Every agent settles the task it was handed, so a test reads exactly what each edge delivered. */
export function echoAgents(onRun: (name: string, task: unknown) => unknown): MakeWorkerAgent {
  return (profile, context) => {
    const name = profile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile,
      harness: null,
      executor: {
        runtime: 'inline',
        async execute() {
          artifact = {
            out: await onRun(name, context?.task),
            outRef: `echo:${name}`,
            verdict: { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
          }
          return artifact
        },
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new Error(`${name} has not executed`)
          return artifact
        },
      },
    }
    return { name, act: async () => undefined, executorSpec }
  }
}

export async function runOwnerFlow(directory: string, decideGate?: () => Promise<undefined>) {
  const { graph } = await loadGraphFile(join(directory, 'flow.yaml'))
  return superviseGraphPursuit(graphFromStored(graph), {
    pursuitId: 'owner-decision',
    runDir: join(directory, 'run'),
    runId: 'owner-decision',
    driverRetry: { enabled: false },
    ...(decideGate === undefined ? {} : { decideGate }),
    makeLeafAgent: echoAgents((name, task) => {
      appendFileSync(join(directory, 'steps.log'), `${name}\n`)
      return { task }
    }),
  })
}

export const stepsRun = (directory: string): string[] =>
  readFileSync(join(directory, 'steps.log'), 'utf8').trim().split('\n')

if (process.argv[2] === 'hold') {
  const directory = process.argv[3] as string
  const { result } = await runOwnerFlow(directory)
  console.log(JSON.stringify(result.result.kind))
}
