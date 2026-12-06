/**
 * One hosted coordinator process: `runGraph` over a SQL run context with no runDir, whose only
 * entry node is a seated manager. `long` mode's seat resets 6 min out (past Runtime's seat park
 * floor); `short` mode's resets within the chain's 2 min recheck, so its node waits in place until
 * the caller cancels it. The clock is the only fake: `resume` reads it 10 min on.
 * `root-act` mode supervises a caller-brain root that spawns the seated node and then holds one
 * real HTTP request open while that node waits on its far reset; `root-requests.jsonl` records
 * when the request reached and left the server.
 *
 * `gate-held` runs a flow whose second entry settles into a gate; answering it holds the same request
 * open while the seated entry waits on its far reset.
 *
 * `turned` mode materializes one turn on a first seat, which ends on its usage limit; the next
 * selection parks on a far reset, and `resume` runs on a replacement environment (the parked
 * process's environments are gone).
 *
 * Usage: `node hosted-seat-parking.mjs <dir> <long|short|root-act|gate-held|turned> <park|early|resume>`
 */
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { recordValue } from '../../../src/record-value'
import {
  createFencedSqlRunContext,
  loadSpawnForest,
  promptHandle,
  type RunGraphOptions,
  RunParkedError,
  runGraph,
  type ToolLoopChat,
} from '../../../src/runtime/index'
import type { SelectSeat } from '../../../src/runtime/supervise/seat-chain'
import { superviseWithTestBrain } from '../../../src/testing/index'
import { openSql, TEST_LEASE } from '../../helpers/durability/sql-adapter'
import { durableRetainedProvider } from '../../helpers/durable-retained-provider'
import { nativeSeatProvider } from '../../helpers/native-seat-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../../kernel/test-agent-profile'

const [dir, mode = 'long', phase = 'park', placement = 'authored'] = process.argv.slice(2)
if (dir === undefined) throw new Error('run directory required')
const RUN_ID = 'hosted-seat-parking'
const now = () => Date.now() + (phase === 'resume' ? 600_000 : 0)
const base =
  mode === 'gate-held'
    ? nativeSeatProvider(dir, { emitOutput: true })
    : durableRetainedProvider(
        join(dir, mode === 'turned' ? `provider-${phase}.json` : 'provider.json'),
      )
/** `turned`: the first seat's one turn ends on its usage limit after it materialized. */
const limited = (environment: AgentEnvironment): AgentEnvironment => ({
  ...environment,
  session: (id, options) => {
    const session = environment.session!(id, options)
    return {
      ...session,
      result: async () => ({
        ...(await session.result()),
        ...(phase === 'park' ? { success: false, error: "You've hit your weekly limit" } : {}),
      }),
    }
  },
})
const provider: AgentEnvironmentProvider = {
  ...base,
  capabilities: async () => ({
    ...(await base.capabilities()),
    create: { runtimeAttachments: { mcp: true } },
  }),
  ...(mode === 'turned'
    ? {
        create: async (input) => limited(await base.create(input)),
        get: async (id) => {
          const environment = await base.get!(id)
          return environment && limited(environment)
        },
      }
    : {}),
}
const backend = { backend: 'provider' as const, provider }
const stage = {
  harness: 'opencode' as const,
  provider: 'anthropic',
  model: 'claude-opus-4-1',
  selector: { kind: 'all-eligible' as const },
}
const systemPrompt = 'Use the native named primary agent for this profile.'
const profile = testAgentProfile('work', {
  harness: stage.harness,
  model: { provider: stage.provider, default: stage.model },
  ...(placement === 'primary' ? { prompt: { systemPrompt } } : { seats: [stage] }),
})
let selections = 0
const abort = new AbortController()
let cancelShortWait: ReturnType<typeof setTimeout> | undefined
const sql = openSql(join(dir, 'run-context.sqlite'))
const context = await createFencedSqlRunContext(sql.adapter, RUN_ID, TEST_LEASE)
const journal = async () => (await context.journal.loadTree(RUN_ID)) ?? []
/** Each materialization kind recorded anywhere in the run's forest, in order. */
const materializations = async () =>
  (await loadSpawnForest(context.journal, RUN_ID)).events
    .map(({ event }) => event)
    .filter(({ kind }) => kind === 'materialized' || kind === 'seat-materialized')
    .map((event) => ({ kind: event.kind, id: event.id }))

const PARK_AFTER_MS = 30
let announceFarSeat!: () => void
const farSeatPaused = new Promise<void>((resolve) => {
  announceFarSeat = resolve
})
let requestDone: Promise<void> = Promise.resolve()
const server = createServer((_req, res) => {
  const reachedAt = Date.now()
  requestDone = (async () => {
    if (mode === 'gate-held') await farSeatPaused
    // The gate stays open across multiple checks after the other worker is actually eligible.
    await delay(mode === 'gate-held' ? 4 * PARK_AFTER_MS : 3_000)
    res.end('ok')
    appendFileSync(
      join(dir, 'root-requests.jsonl'),
      `${JSON.stringify({ reachedAt, answeredAt: Date.now() })}\n`,
    )
  })()
})
const holdsRequest = mode === 'root-act' || mode === 'gate-held'
if (holdsRequest) await new Promise<void>((resolve) => server.listen(0, resolve))
const heldRequest = async (): Promise<void> => {
  const address = server.address() as { port: number }
  await (await fetch(`http://127.0.0.1:${address.port}/effect`, { method: 'POST' })).text()
}
let rootTurns = 0
const rootBrain: ToolLoopChat = async () => {
  rootTurns += 1
  if (rootTurns === 1) {
    return {
      toolCalls: [
        {
          id: 'spawn-work',
          name: 'spawn_worker',
          arguments: JSON.stringify({ profile, task: 'Finish the seated work.', key: 'work' }),
        },
      ],
    }
  }
  if (rootTurns === 2) await heldRequest()
  return { content: 'waiting for the seated work', toolCalls: [] }
}
// A caller-brain root under `supervise`: a rooted graph places a harness child only on a
// driverBackend, which a caller brain excludes.
const lead = testAgentProfile('lead', {
  harness: 'cli-base',
  tools: runtimeToolDeclarations('spawn_worker'),
})
const directive = promptHandle('delegates/worker-brief/v1')
const graph =
  mode === 'gate-held'
    ? {
        nodes: [
          { id: 'work', profile },
          { id: 'build', profile: testAgentProfile('build') },
        ],
        entry: [
          { node: 'work', task: 'Finish the seated work.' },
          { node: 'build', task: 'Build it.' },
        ],
        edges: [
          { kind: 'routes' as const, from: 'build', to: 'review', directive },
          ...['approve', 'reject'].map((choice) => ({
            kind: 'routes' as const,
            from: 'review',
            to: { stop: choice },
            directive,
            when: { pointer: '/choice', equals: choice },
          })),
        ],
        gates: [{ id: 'review', question: 'Ship it?', choices: ['approve', 'reject'] }],
      }
    : {
        nodes: [{ id: 'work', profile }],
        edges: [],
        entry: [{ node: 'work', task: 'Finish the seated work.' }],
      }
const selectSeat: SelectSeat = async (input) => {
  selections += 1
  if (placement === 'primary') {
    assert.equal(input.profile.prompt?.systemPrompt, systemPrompt)
    assert.equal(input.profile.seats, undefined)
    assert.deepEqual(input.stage, stage)
  }
  if (phase === 'resume') return { seat: 'ready-seat', backend }
  if (mode === 'turned' && input.excludedSeatIds.length === 0)
    return { seat: 'first-seat', backend }
  return { resumeAt: new Date(now() + (mode === 'short' ? 300 : 360_000)).toISOString() }
}
const shared = {
  runId: RUN_ID,
  runContext: context,
  ...(phase === 'park' ? {} : { resume: true }),
  parking: { afterMs: PARK_AFTER_MS },
  now,
  backend,
  selectSeat,
  useProfilePrimarySeat: (candidate: Readonly<typeof profile>) =>
    placement === 'primary' && candidate.name === profile.name,
  coordination: {
    authentication: {
      signingKeys: { activeKeyId: 'fixture', keys: { fixture: 'fixture-signing-key-'.repeat(4) } },
    },
    publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
  },
  perWorker: { maxIterations: 2, maxTokens: 500 },
  childSettleGraceMs: 0,
  signal: abort.signal,
  hooks: {
    onEvent(event) {
      if (event.target === 'agent.seat' && recordValue(event.payload)?.phase === 'paused') {
        if (mode === 'gate-held') announceFarSeat()
        if (mode !== 'short') return
        // Cancel after the worker's durable wait gives the parking policy a chance to hand off.
        cancelShortWait ??= setTimeout(() => abort.abort(new Error('stop the in-place wait')), 300)
      }
    },
  },
} satisfies RunGraphOptions
const deliverable = { describe: 'the seated work', check: () => true }
const budget = { maxIterations: 20, maxTokens: 10_000, deadlineMs: 3_600_000 }
try {
  const result =
    mode === 'root-act'
      ? await superviseWithTestBrain(lead, 'Finish the seated work.', {
          ...shared,
          deliverable,
          budget,
          brain: rootBrain,
        })
      : (
          await runGraph(
            { ...graph, deliverable, budget },
            {
              ...shared,
              // The gate's answer is the flow root's own outside request, made while it settles
              // `build`.
              ...(mode === 'gate-held'
                ? {
                    decideGate: async ({ evidence }) => {
                      if (recordValue(evidence.build)?.text !== 'native completed')
                        throw new Error('the build worker did not return its native result')
                      await heldRequest()
                      return { kind: 'choose' as const, choice: 'reject', by: 'fixture' }
                    },
                  }
                : {}),
            },
          )
        ).result
  process.stdout.write(
    `${JSON.stringify({
      kind: 'settled',
      selections,
      result: result.kind,
      reason: 'reason' in result ? result.reason : undefined,
      nodes: result.tree.nodes.map((node) => ({ label: node.label, status: node.status })),
      events: await journal(),
      seatSegments: (await loadSpawnForest(context.journal, RUN_ID)).events
        .map(({ event }) => event)
        .filter(({ kind }) => kind === 'seat-segment'),
      materializations: await materializations(),
    })}\n`,
  )
} catch (error) {
  if (!(error instanceof RunParkedError)) throw error
  process.stdout.write(
    `${JSON.stringify({
      kind: 'parked',
      runId: error.runId,
      parking: error.parking,
      selections,
      events: await journal(),
      materializations: await materializations(),
    })}\n`,
  )
} finally {
  clearTimeout(cancelShortWait)
  sql.database.close()
  // A root request still open when the run parked would answer after this point; record it.
  if (holdsRequest) {
    await requestDone
    server.closeAllConnections()
    server.close()
  }
}
