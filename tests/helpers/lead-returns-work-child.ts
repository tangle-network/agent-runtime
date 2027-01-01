import { isLiveNodeStatus } from '../../src/runtime/supervise/node-status'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { NodeStatus } from '../../src/runtime/supervise/types'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'
import { perWorker, sleepingComputers, workerProfile } from './sleeping-computers'

/**
 * One process of a whole run: a lead hires a writer whose profile names no Runtime tool, and sends
 * the finished writer its work back. `killed` dies as the second turn is on its way to the computer,
 * and `resume` is the next process of that run.
 */
const [directory, phase] = process.argv.slice(2) as [string, 'whole' | 'killed' | 'resume']
const runId = 'lead-returns-work'
const { service, provider } = sleepingComputers(directory)
if (phase === 'killed')
  service.beforeTurn = () => service.turns().length > 1 && process.kill(process.pid, 'SIGKILL')

type Reply = Record<string, unknown>
const replies: Record<'hired' | 'returned', Reply | undefined> = {
  hired: undefined,
  returned: undefined,
}
const urls = new Set<string>()
const created: string[] = []

const result = await supervise(
  testAgentProfile('root', {
    tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'steer_agent', 'submit_result'),
  }),
  'Get it written, then shortened.',
  {
    runId,
    runDir: `${directory}/run`,
    budget: { maxIterations: 20, maxTokens: 10_000, deadlineMs: 20_000 },
    perWorker,
    backend: {
      backend: 'provider',
      provider: {
        ...provider,
        create: async (input) => {
          created.push(JSON.stringify(input))
          return provider.create(input)
        },
      },
    },
    // The lead submits this; a writer's own answer is the text of its last turn.
    deliverable: {
      check: (out) => out === 'ready' || JSON.stringify(out)?.includes('durable result') === true,
    },
    continuation: testContinuation(),
    wake: { debounceMs: 0, deadlineWarningMs: 0 },
    driverRetry: { enabled: false },
    driveHarness: async ({ authoredProfile, coordinationMcpUrl }) => {
      urls.add(new URL(coordinationMcpUrl).host)
      const call = async (name: string, args: object): Promise<Reply> => {
        const response = await fetch(coordinationMcpUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        })
        const body = (await response.json()) as {
          result?: { content?: Array<{ text?: string }> }
        }
        return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Reply
      }
      const submit = () => call('submit_result', { result: 'ready' })
      // A writer that got its lead's tools is driven here too, and has to submit.
      if (authoredProfile.name !== 'root') return void (await submit())
      const worker = (ordinal: number) =>
        call('observe_agent', { workerId: `${runId}:s${ordinal}`, events: false })
      const over = ({ status }: Reply) => !isLiveNodeStatus(status as NodeStatus)

      const first = await worker(0)
      if (first.error !== undefined) {
        replies.hired = await call('spawn_worker', {
          profile: workerProfile('writer'),
          task: 'Write it.',
        })
        return
      }
      if (!over(first)) return
      const second = await worker(1)
      if (second.error !== undefined) {
        replies.returned = await call('steer_agent', {
          workerId: first.id,
          instruction: 'Shorten it.',
        })
        if (replies.returned.workerId === undefined) await submit()
        return
      }
      if (over(second)) await submit()
    },
  },
)
process.stdout.write(
  `${JSON.stringify({
    kind: result.kind,
    ...replies,
    // Whether any computer was told how to reach the tools of a manager.
    reachesTools: created.some((input) => [...urls].some((host) => input.includes(host))),
  })}\n`,
)
