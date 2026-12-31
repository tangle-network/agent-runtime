import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type SuperviseGraphPursuitOptions,
  superviseGraphPursuit,
} from '../../../src/durable/supervise-pursuit'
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

const whileHeld = async (directory: string, name: string): Promise<void> => {
  while (existsSync(join(directory, `hold-${name}`)))
    await new Promise((resolve) => setTimeout(resolve, 20))
}

/** Run `flow.yaml` of the directory. A step settles once no `hold-<step>` file is there, and the
 *  caller's hook lets the row of a gate's nth decision through once neither `hold-row-<gate>` nor
 *  `hold-row-<gate>-<n>` is. */
export async function runOwnerFlow(
  directory: string,
  options: Pick<
    SuperviseGraphPursuitOptions,
    'decideGate' | 'onCoordinationEvent' | 'reopen' | 'runId'
  > = {},
) {
  const { graph } = await loadGraphFile(join(directory, 'flow.yaml'))
  return superviseGraphPursuit(graphFromStored(graph), {
    pursuitId: 'owner-decision',
    runDir: join(directory, 'run'),
    runId: 'owner-decision',
    driverRetry: { enabled: false },
    onCoordinationEvent: async (_context, _id, { event }) => {
      if (event.type !== 'route' || event.route.kind !== 'traversal') return
      if (event.route.gate === undefined) return
      const gate = event.route.from
      appendFileSync(join(directory, 'decided.log'), `${gate}\n`)
      const nth = gatesDecided(directory).filter((decided) => decided === gate).length
      await whileHeld(directory, `row-${gate}`)
      await whileHeld(directory, `row-${gate}-${nth}`)
    },
    ...options,
    makeLeafAgent: echoAgents(async (name, task) => {
      appendFileSync(join(directory, 'steps.log'), `${name}\n`)
      await whileHeld(directory, name)
      return { task }
    }),
  })
}

export const stepsRun = (directory: string): string[] =>
  readFileSync(join(directory, 'steps.log'), 'utf8').trim().split('\n')
/** The gates whose decision the flow has followed, in that order, written to the journal or not. */
export const gatesDecided = (directory: string): string[] =>
  existsSync(join(directory, 'decided.log'))
    ? readFileSync(join(directory, 'decided.log'), 'utf8').trim().split('\n')
    : []

// As a process of its own: `own-process <directory> [<choice its decideGate always gives>]`.
if (process.argv[2] === 'own-process') {
  const [, , , directory, choice] = process.argv as string[]
  const { result } = await runOwnerFlow(
    directory as string,
    choice === undefined
      ? {}
      : { decideGate: async () => ({ kind: 'choose', choice, by: 'owner' }) },
  )
  console.log(JSON.stringify(result.stopped ?? result.result.kind))
}
