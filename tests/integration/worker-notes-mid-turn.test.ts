/**
 * A lead heard that a worker had ended only after its own turn, at its next wake. When its harness
 * reads messages inside a running turn, the news now reaches that turn. These cases run the real
 * supervisor over a retained provider whose lead takes notes the way a harness answers them.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentRunSteerRequest, canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { ManagerWakePolicy } from '../../src/runtime/supervise/wake'
import { testContinuation } from '../helpers/continuation'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

type Reply = Record<string, unknown>
type NoteAnswer = 'queued' | 'not_live' | 'unknown' | 'unsupported'
type Turn = AsyncGenerator<AgentEnvironmentEvent, void, void>

interface Lead {
  /** Call one coordination tool as the lead's harness does. */
  call(name: string, args: unknown): Promise<Reply>
  /** The lead's model writes: the start of a model call. */
  says(text: string): AgentEnvironmentEvent
  /** One tool call that takes as long as `work`. */
  runs(name: string, work: () => Promise<unknown>): Turn
  spawn(name: string): Promise<string>
  /** Let these workers end. */
  end(...names: string[]): void
  /** The notes the running turn was sent so far. */
  readonly notes: ReadonlyArray<AgentRunSteerRequest>
  /** Workers that have settled in the coordinator so far. */
  settled(): number
}

const ANSWER = { answer: 'ROOT' }

const until = (condition: () => boolean) =>
  expect.poll(condition, { timeout: 30_000 }).toBe(true)

async function runTeam(
  runId: string,
  options: {
    readonly leadHarness?: 'claude-code' | 'kimi-code'
    /** How the lead's harness answers its nth note. Default: it takes every one. */
    readonly answers?: (index: number) => NoteAnswer
    readonly turn: (lead: Lead, turn: number, prompt: string) => Turn
    readonly failing?: ReadonlyArray<string>
    readonly wake?: ManagerWakePolicy
    readonly stallAfterMs?: number
  },
) {
  const directory = await mkdtemp(join(tmpdir(), 'worker-notes-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const context = createFileRunContext(join(directory, 'run'))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrappers = new Map<string, (environment: AgentEnvironment) => AgentEnvironment>()
  const notes: AgentRunSteerRequest[] = []
  const prompts: string[] = []
  const events: CoordinationEvent[] = []
  const ended = new Set<string>()
  const endings = new Set<() => void>()
  const workerEnds = async (name: string): Promise<void> => {
    while (!ended.has(name)) await new Promise<void>((resolve) => endings.add(resolve))
  }
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    async create(input) {
      const name = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
      const created = await base.create(input)
      const attachment = input.runtimeAttachments?.mcp?.['agent-runtime-coordination']
      const lead: Lead = {
        notes,
        settled: () => events.filter((event) => event.type === 'settled').length,
        async call(tool, args) {
          if (attachment?.transport !== 'http') throw new Error('missing coordination attachment')
          const response = await fetch(attachment.url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${input.env?.AGENT_RUNTIME_COORDINATION_TOKEN}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: tool,
              method: 'tools/call',
              params: { name: tool, arguments: args },
            }),
          })
          const body = await response.json()
          if (!response.ok || body.error || body.result?.isError)
            throw new Error(JSON.stringify(body))
          return JSON.parse(body.result.content[0].text)
        },
        says: (text) => part({ type: 'text', text }, text),
        async *runs(tool, work) {
          const callID = `call-${++parts}`
          yield part({ type: 'tool', tool, callID, state: { status: 'running', input: {} } })
          const output = JSON.stringify((await work()) ?? 'ok')
          yield part({
            type: 'tool',
            tool,
            callID,
            state: { status: 'completed', input: {}, output },
          })
        },
        async spawn(worker) {
          const reply = await lead.call('spawn_worker', {
            profile: testAgentProfile(worker, { harness: 'claude-code' }),
            task: `Do the part called ${worker}.`,
          })
          return String(reply.workerId)
        },
        end(...names) {
          for (const worker of names) ended.add(worker)
          for (const resume of endings) resume()
          endings.clear()
        },
      }
      let parts = 0
      const part = (fields: Reply, delta?: string): AgentEnvironmentEvent => {
        const id = `part-${++parts}`
        return {
          id: `${created.id}:${id}`,
          type: 'message.part.updated',
          data: { part: { id, ...fields }, ...(delta === undefined ? {} : { delta }) },
        }
      }
      const turnOver = new Map<string, Promise<void>>()
      const turnPrompt = new Map<string, string>()
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        async dispatch(turn) {
          const dispatched = await environment.dispatch!(turn)
          if (name === 'root') {
            const text = String(turn.prompt ?? '')
            prompts.push(text)
            turnPrompt.set(dispatched.controlRef?.executionId ?? '', text)
          }
          return dispatched
        },
        session(id, sessionOptions) {
          const session = environment.session!(id, sessionOptions)
          const executionId = sessionOptions?.controlRef?.executionId ?? ''
          if (name !== 'root')
            return {
              ...session,
              async result() {
                await workerEnds(name)
                const result = await session.result()
                return options.failing?.includes(name)
                  ? { ...result, success: false, error: `the ${name} mesh\ndid not converge` }
                  : { ...result, text: `result of ${name}` }
              },
            }
          return {
            ...session,
            async steerRun(request) {
              notes.push(request)
              const answer = options.answers?.(notes.length - 1) ?? 'queued'
              return {
                operationId: request.operationId,
                run: request.run,
                requestDigest: canonicalCandidateDigest(request),
                status: answer,
              }
            },
            async *events(eventOptions) {
              yield* session.events!(eventOptions)
              const prompt = turnPrompt.get(executionId)
              if (prompt === undefined || turnOver.has(executionId)) return
              let over!: () => void
              turnOver.set(
                executionId,
                new Promise<void>((resolve) => {
                  over = resolve
                }),
              )
              try {
                yield* options.turn(lead, prompts.indexOf(prompt) + 1, prompt)
              } finally {
                over()
              }
            },
            async result() {
              await expect.poll(() => turnOver.has(executionId), { timeout: 30_000 }).toBe(true)
              await turnOver.get(executionId)
              return session.result()
            },
          }
        },
      })
      wrappers.set(created.id, wrap)
      return wrap(created)
    },
    async get(id) {
      const environment = await base.get!(id)
      const wrap = wrappers.get(id)
      return environment && wrap ? wrap(environment) : environment
    },
  }
  const backend = { backend: 'provider' as const, provider }
  const result = await supervise(
    testAgentProfile('root', {
      harness: options.leadHarness ?? 'claude-code',
      tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'submit_result'),
    }),
    'Divide the work, then submit the answer.',
    {
      runId,
      runDir: join(directory, 'run'),
      journal: context.journal,
      blobs: context.blobs,
      backend,
      driverBackend: backend,
      budget: { maxIterations: 200, maxTokens: 100_000, deadlineMs: 100_000 },
      perWorker: { maxIterations: 2, maxTokens: 100 },
      driverRetry: { enabled: false },
      retainedAtSettlement: 'release',
      teardownConfirmMs: 0,
      wake: { deadlineWarningMs: 0, debounceMs: 300, ...options.wake },
      ...(options.stallAfterMs === undefined ? {} : { stallAfterMs: options.stallAfterMs }),
      deliverable: { check: (out) => (out as { answer?: string })?.answer === ANSWER.answer },
      continuation: testContinuation(),
      onCoordinationEvent: (event) => {
        events.push(event)
      },
      coordination: {
        authentication: {
          signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
        },
        publicUrl: (address) => `http://127.0.0.1:${address.port}/manager`,
      },
    },
  )
  expect(result).toMatchObject({ kind: 'winner', out: ANSWER })
  return { notes, prompts, events }
}

async function submits(lead: Lead): Promise<void> {
  expect(await lead.call('submit_result', { result: ANSWER })).toMatchObject({ accepted: true })
}

it('tells a lead inside its running turn who ended, how, and where the result is, in one note', {
  timeout: 60_000,
}, async () => {
  let read: Reply = {}
  const { notes, prompts, events } = await runTeam('notes-one-turn', {
    failing: ['bracket'],
    async *turn(lead) {
      yield lead.says('I divide the work.')
      const hull = await lead.spawn('hull')
      await lead.spawn('bracket')
      yield* lead.runs('bash', async () => {
        lead.end('hull', 'bracket')
        await until(() => lead.notes.length > 0)
      })
      yield lead.says('Both have ended.')
      yield* lead.runs('observe_agent', async () => {
        read = await lead.call('observe_agent', { workerId: hull })
      })
      await submits(lead)
    },
  })
  // The lead read the result and finished in the turn it was told in: no second turn was bought.
  expect(prompts).toHaveLength(1)
  expect(read).toMatchObject({ status: 'done' })
  expect(notes).toHaveLength(1)
  expect(notes[0]).toMatchObject({ interrupt: false })
  expect(notes[0]?.message.split('\n')).toEqual([
    '[WORKER NOTE] News of your workers, sent while you work. Your task has not changed.',
    expect.stringMatching(
      /^- notes-one-turn:s1 \(bracket\) failed: .*did not converge.*observe_agent \{"workerId":"notes-one-turn:s1"\}\.$/,
    ),
    expect.stringMatching(
      /^- notes-one-turn:s0 \(hull\) finished.*observe_agent \{"workerId":"notes-one-turn:s0"\}\.$/,
    ),
  ])
  // The journal says when the lead's harness took the note, and that the turn then processed it.
  const acknowledged = events.flatMap((event) =>
    event.type === 'acknowledgement' ? [event.acknowledgement] : [],
  )
  expect(acknowledged[0]).toMatchObject({
    by: 'queued',
    attempt: 1,
    messageId: notes[0]?.operationId,
    seqs: [expect.any(Number), expect.any(Number)],
  })
  expect(acknowledged.slice(1).flatMap((row) => row.seqs)).toEqual(
    expect.arrayContaining([...(acknowledged[0]?.seqs ?? [])]),
  )
})

it('sends a note again under a new operation id while the harness retries its model call', {
  timeout: 60_000,
}, async () => {
  const { notes, prompts } = await runTeam('notes-model-retry', {
    // A harness between two tries of a failed model call takes nothing, and its turn runs on.
    answers: (index) => (index === 0 ? 'not_live' : index === 1 ? 'unsupported' : 'queued'),
    async *turn(lead) {
      yield lead.says('I divide the work.')
      await lead.spawn('hull')
      yield* lead.runs('bash', async () => {
        lead.end('hull')
        await until(() => lead.notes.length === 3)
      })
      yield lead.says('The hull is done.')
      await submits(lead)
    },
  })
  expect(prompts).toHaveLength(1)
  expect(new Set(notes.map((note) => note.operationId)).size).toBe(3)
  expect(new Set(notes.map((note) => note.message)).size).toBe(1)
})

it('never repeats a note whose delivery is unknown, and leaves its events to the next wake', {
  timeout: 60_000,
}, async () => {
  const { notes, prompts } = await runTeam('notes-unknown', {
    answers: (index) => (index === 0 ? 'unknown' : 'queued'),
    async *turn(lead, turn, prompt) {
      if (turn === 2) {
        expect(prompt).toContain('"settled":"notes-unknown:s0"')
        expect(prompt).not.toContain('"settled":"notes-unknown:s1"')
        return submits(lead)
      }
      yield lead.says('I divide the work.')
      await lead.spawn('hull')
      await lead.spawn('bracket')
      yield* lead.runs('bash', async () => {
        lead.end('hull')
        await until(() => lead.notes.length === 1)
      })
      yield lead.says('I carry on.')
      yield* lead.runs('bash', async () => {
        lead.end('bracket')
        await until(() => lead.notes.length === 2)
      })
      yield lead.says('Only the hull is left to hear of.')
    },
  })
  expect(prompts).toHaveLength(2)
  expect(notes.map((note) => note.message.match(/notes-unknown:s\d/)?.[0])).toEqual([
    'notes-unknown:s0',
    'notes-unknown:s1',
  ])
})

it('gives a lead with forty workers one note for each of its own steps', {
  timeout: 90_000,
}, async () => {
  const names = Array.from({ length: 40 }, (_, index) => `part-${index}`)
  const told = (sent: ReadonlyArray<AgentRunSteerRequest>, index: number): number =>
    sent.filter((note) => new RegExp(`notes-forty:s${index}\\b`).test(note.message)).length
  let duringOneCall = 0
  const { notes, prompts } = await runTeam('notes-forty', {
    async *turn(lead) {
      yield lead.says('I divide the work.')
      for (const name of names) await lead.spawn(name)
      yield* lead.runs('bash', async () => {
        lead.end(...names)
        await until(() => lead.settled() === names.length && lead.notes.length > 0)
        duringOneCall = lead.notes.length
      })
      yield lead.says('I read what came.')
      yield* lead.runs('bash', () =>
        until(() => names.every((_, index) => told(lead.notes, index) === 1)),
      )
      yield lead.says('All forty have ended.')
      await submits(lead)
    },
  })
  expect(prompts).toHaveLength(1)
  expect(duringOneCall).toBe(1)
  expect(notes.length).toBeLessThanOrEqual(2)
  for (const note of notes) expect(note.message.split('\n').length).toBeLessThanOrEqual(12)
})

it('names a worker that has gone silent once, while the lead works', {
  timeout: 60_000,
}, async () => {
  const { notes } = await runTeam('notes-silent', {
    wake: { heartbeatMs: 1_500 },
    stallAfterMs: 1_000,
    async *turn(lead) {
      yield lead.says('I divide the work.')
      await lead.spawn('hull')
      yield* lead.runs('bash', () => until(() => lead.notes.length === 1))
      yield lead.says('I leave it.')
      yield* lead.runs('bash', async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_000))
        lead.end('hull')
        await until(() => lead.notes.length === 2)
      })
      yield lead.says('It ended after all.')
      await submits(lead)
    },
  })
  expect(notes[0]?.message).toContain('(hull) has shown no activity for')
  expect(notes[1]?.message).toContain('(hull) finished')
  expect(notes).toHaveLength(2)
})

it('keeps the wake after the turn for a harness that would cut its work short to read a message', {
  timeout: 60_000,
}, async () => {
  const { notes, prompts } = await runTeam('notes-interrupting-harness', {
    leadHarness: 'kimi-code',
    async *turn(lead, turn, prompt) {
      if (turn === 2) {
        expect(prompt).toContain('"settled":"notes-interrupting-harness:s0"')
        return submits(lead)
      }
      yield lead.says('I divide the work.')
      await lead.spawn('hull')
      yield* lead.runs('bash', async () => {
        lead.end('hull')
        await new Promise((resolve) => setTimeout(resolve, 2_000))
      })
      // The coordinator takes no settlement from the cursor while this turn runs, as before.
      expect(lead.settled()).toBe(0)
      yield lead.says('I end my turn to wait.')
    },
  })
  expect(notes).toHaveLength(0)
  expect(prompts).toHaveLength(2)
})
