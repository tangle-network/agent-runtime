import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
  AgentSession,
  AgentTurnInput,
} from '@tangle-network/agent-interface/environment-provider'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { createEnvironmentPlaces } from '../../src/runtime/supervise/environment-places'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { forbiddenCheckpointForks } from './checkpoint-capture'
import { durableRetainedProvider } from './durable-retained-provider'

/**
 * One process of a nested team: a root that hires a manager that hires two workers, every one in an
 * environment of a provider whose whole state is on disk. `fault` strikes the first create or
 * delete of one role, once per directory: the provider commits it and its answer is lost (`lost`),
 * this process dies before it hears the answer (`crash`), the provider refuses it (`refused`), or it
 * answers a delete that an agent may still be running (`unproven`). `crash` `undeleted` dies as the
 * delete is asked for, before the provider does it. `crash` `continuation`: the root starts the
 * target with too small a budget and then its key again with a larger one, and this process dies
 * once that second spawn is recorded. `expired` ends the target's environment in its second turn
 * (`turn`), in its first one at a provider that cannot create from a checkpoint (`start`), or once
 * the result of its first turn is recorded (`idle`); the provider still answers for it. After that
 * result it can also end with the answer to a checkpoint request, which made no checkpoint: refused
 * at the snapshot limit (`limit`), the same with two lookups that answer `unknown` first
 * (`unsure`), or lost (`unanswered`). `crash` `cancelled` is `continuation`,
 * and the restarted root cancels that second worker before it is admitted and starts another.
 * `crash` `held` also starts the target with too small a budget; the run holds its directory's lock,
 * and with the target settled and its environment held, this process stays until the file `die`
 * exists. Two faults last: the provider refuses every checkpoint (`full`), or cannot create from
 * one at all (`rigid`).
 */
type Operation =
  | 'create'
  | 'delete'
  | 'undeleted'
  | 'turn'
  | 'start'
  | 'idle'
  | 'limit'
  | 'unsure'
  | 'unanswered'
  | 'continuation'
  | 'cancelled'
  | 'held'
const [directory, bound, fault, operation, target] = process.argv.slice(2) as [
  string,
  'one' | 'two' | 'none',
  'no' | 'lost' | 'crash' | 'refused' | 'unproven' | 'expired' | 'full' | 'rigid' | 'moved',
  Operation,
  string,
]
const runId = 'environment-cap'
const continues = ['continuation', 'cancelled', 'held'].includes(operation)

interface Box {
  readonly role: string
  readonly url: string
  readonly token: string
  readonly files: Record<string, string>
  expired?: boolean
}
interface Fleet {
  readonly boxes: Record<string, Box>
  readonly snapshots: Record<string, Record<string, string>>
  readonly hired: Record<string, string[]>
  raised?: boolean
  struck: boolean
}
const fleetFile = join(directory, 'fleet.json')
const read = (): Fleet =>
  existsSync(fleetFile)
    ? JSON.parse(readFileSync(fleetFile, 'utf8'))
    : { boxes: {}, snapshots: {}, hired: {}, struck: false }
const change = (edit: (fleet: Fleet) => void): void => {
  const fleet = read()
  edit(fleet)
  writeFileSync(fleetFile, JSON.stringify(fleet))
}
const places = createEnvironmentPlaces({ one: 1, two: 2, none: undefined }[bound])
const note = (what: string, role: string, environmentId: string, more = {}): void => {
  const open = Object.values(read().boxes).filter((box) => box.role !== 'root').length
  appendFileSync(
    join(directory, 'moments.jsonl'),
    `${JSON.stringify({ what, role, environmentId, open, counted: places.open, ...more })}\n`,
  )
}
/** Whether the fault strikes now; it is spent on disk first, so a restart does not meet it again. */
const strikes = (at: string, role: string): boolean => {
  if (fault === 'no' || at !== operation || role !== target || read().struck) return false
  change((fleet) => {
    fleet.struck = true
  })
  return true
}
const unanswered = (): never => {
  if (fault === 'crash') process.kill(process.pid, 'SIGKILL')
  throw Object.assign(new Error('502: Bad gateway'), { name: 'ServerError', status: 502 })
}

const expire = (environmentId: string): void => {
  change((fleet) => {
    fleet.boxes[environmentId]!.expired = true
  })
  note('expired', read().boxes[environmentId]!.role, environmentId)
}
/** Faults that strike once the journal holds a row, which no call to the provider marks. */
const admittedIn = new Map<string, string>()
const answered = new Set<string>()
const recorded = (event: SpawnEvent): void => {
  if (event.kind === 'execution-admitted' && event.admission.phase === 'environment')
    admittedIn.set(event.id, event.admission.environmentId)
  if (event.kind === 'execution-result') {
    const environmentId = admittedIn.get(event.id)
    if (environmentId !== undefined) answered.add(environmentId)
    const role = environmentId === undefined ? undefined : read().boxes[environmentId]?.role
    if (role !== undefined && strikes('idle', role)) expire(environmentId!)
  }
  if (continues && event.kind === 'spawned' && event.continues && strikes(operation, target))
    unanswered()
}
/** The restarted root's cancellation, which the admission of the worker it cancels waits for. */
let cancel = (): void => {}
const cancelled = new Promise<void>((resolve) => {
  cancel = resolve
})
const restarted = read().struck
const { appendEvent, appendEvents } = FileSpawnJournal.prototype
FileSpawnJournal.prototype.appendEvent = async function (root, event) {
  if (operation === 'cancelled' && restarted && event.kind === 'admission-granted') await cancelled
  await appendEvent.call(this, root, event)
  recorded(event)
}
FileSpawnJournal.prototype.appendEvents = async function (root, events) {
  await appendEvents.call(this, root, events)
  events.forEach(recorded)
}

// Coordinators keep one address across processes, as a stable public URL gives them.
const origin = 'http://127.0.0.1:9'
const ports = new Map<string, number>()
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(`${origin}/`)) return realFetch(input, init)
  const actor = url.slice(origin.length + 1).split('/')[0]!
  return realFetch(`http://127.0.0.1:${ports.get(actor)}${url.slice(origin.length)}`, init)
}
const call = async (box: Box, name: string, args: unknown): Promise<Record<string, unknown>> => {
  const response = await fetch(box.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${box.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const body = await response.json()
  if (!response.ok || body.error || body.result?.isError) throw new Error(JSON.stringify(body))
  return JSON.parse(body.result.content[0].text)
}

const leaf = (name: string) => testAgentProfile(name, { harness: 'opencode' })
const manager = testAgentProfile('manager', {
  harness: 'opencode',
  tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'stop'),
})
const hires: Record<string, ReturnType<typeof testAgentProfile>[]> = {
  root: [continues ? leaf(target) : manager],
  manager: [leaf('worker-a'), leaf('worker-b')],
}
const hire = async (box: Box, profile: (typeof hires)[string][number], maxTokens?: number) => {
  const spawned = await call(box, 'spawn_worker', {
    key: profile.name,
    profile,
    task: `Do ${profile.name}.`,
    ...(maxTokens === undefined ? {} : { budget: { maxTokens } }),
  })
  return String(spawned.workerId)
}
/** A lead hires in its first turn, and stops in the turn that finds its hires finished. */
const leadTurn = async (box: Box): Promise<void> => {
  let hired = read().hired[box.role]
  if (hired === undefined) {
    hired = []
    // A turn uses five tokens.
    for (const profile of hires[box.role]!)
      hired.push(await hire(box, profile, continues ? 1 : undefined))
    const ids = hired
    change((fleet) => {
      fleet.hired[box.role] = ids
    })
    return
  }
  const states = await Promise.all(
    hired.map((workerId) => call(box, 'observe_agent', { workerId })),
  )
  if (!states.every((state) => ['done', 'failed', 'cancelled'].includes(String(state.status))))
    return
  if (operation === 'held' && strikes('held', target)) {
    note('held', target, '')
    while (!existsSync(join(directory, 'die'))) await new Promise((done) => setTimeout(done, 20))
    unanswered()
  }
  if (continues && operation !== 'held' && read().raised !== true) {
    let last = await hire(box, hires[box.role]![0]!, 500)
    // This process dies once that spawn is recorded, which can be later than its answer.
    if (!restarted) await new Promise(() => {})
    if (operation === 'cancelled') {
      const answer = await call(box, 'cancel_worker', { workerId: last })
      if (answer.cancelled !== true) throw new Error(JSON.stringify(answer))
      cancel()
      last = await hire(box, leaf('worker-b'))
    }
    change((fleet) => {
      fleet.raised = true
      fleet.hired[box.role] = [last]
    })
    // After a restart it may be finished already.
    return leadTurn(box)
  }
  await call(box, 'stop', {})
}

let lookups = 0
/** What the root reads about its manager once a place is waited for that only time can free. */
const observeWait = async (): Promise<void> => {
  const fleet = read()
  const box = Object.values(fleet.boxes).find(({ role }) => role === 'root')!
  for (;;) {
    const state = await call(box, 'observe_agent', { workerId: fleet.hired.root![0] })
    if (state.environmentWait !== undefined)
      return note('told', 'root', '', { wait: state.environmentWait })
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/**
 * Fault `moved`, which is none: an operator's model change reaches the manager while its turn runs.
 * These are the session's events, after the receipt its harness gave for its next request.
 */
async function* afterModelChange(
  session: AgentSession,
  options: Parameters<AgentSession['events']>[0],
): AsyncGenerator<AgentEnvironmentEvent> {
  const run = session.controlRef!
  const request = {
    operationId: 'move-the-manager',
    run,
    modelChange: { model: 'operator-model', boundary: 'next_model_request' },
  }
  const requestDigest = canonicalCandidateDigest(request)
  const { sessionId, executionId } = run
  if (options?.since === undefined)
    yield {
      type: 'session.model_change',
      data: {
        sessionId,
        executionId,
        request,
        acknowledgement: { ...request, status: 'queued', requestDigest },
      },
    }
  yield* session.events(options)
}

const base = durableRetainedProvider(join(directory, 'provider.json'))
const wrap = (environment: AgentEnvironment): AgentEnvironment => {
  const { id } = environment
  const box = read().boxes[id]
  if (box === undefined) throw new Error(`environment ${id} has no box`)
  const expired = () => read().boxes[id]?.expired === true
  return {
    ...environment,
    status: async () => (expired() ? 'expired' : environment.status()),
    read: async (path) => {
      const value = read().boxes[id]?.files[path]
      if (value === undefined) throw new Error('absent workspace file')
      return value
    },
    write: async (path, value) => {
      change((fleet) => {
        fleet.boxes[id]!.files[path] = String(value)
      })
    },
    async dispatch(turn: AgentTurnInput) {
      const admitted = await environment.dispatch!(turn)
      note('dispatch', box.role, id)
      if (strikes(read().hired[box.role] === undefined ? 'start' : 'turn', box.role)) {
        expire(id)
        return admitted
      }
      if (hires[box.role] !== undefined) await leadTurn(box)
      return admitted
    },
    session(sessionId, options) {
      const session = environment.session!(sessionId, options)
      // One that ended after its turn has already answered for it.
      if (expired() && (operation === 'turn' || operation === 'start'))
        return {
          ...session,
          async *events() {
            yield* []
            throw new Error('Sandbox expired')
          },
          result: async () => {
            throw new Error('Sandbox expired')
          },
        }
      return {
        ...session,
        events: (from) =>
          fault === 'moved' && box.role === 'manager'
            ? afterModelChange(session, from)
            : session.events(from),
        result: async () => {
          // Long enough for the second worker to wait while the first one works.
          if (fault === 'full' && box.role.startsWith('worker'))
            await new Promise((resolve) => setTimeout(resolve, 2_000))
          return { ...(await session.result()), usage: { inputTokens: 3, outputTokens: 2 } }
        },
      }
    },
    workspaceBranching: {
      ...forbiddenCheckpointForks,
      checkpoint: async (request) => {
        const checkpointId = request.idempotencyKey
        const ends =
          ['limit', 'unsure', 'unanswered'].includes(operation) &&
          answered.has(id) &&
          strikes(operation, box.role)
        if (fault === 'full' || ends || expired()) {
          note('checkpoint-refused', box.role, id)
          if (ends) expire(id)
          // The run ends the root's coordination server under a wait that is never reported.
          if (ends && operation === 'unanswered') void observeWait().catch(() => undefined)
          const reason =
            operation === 'unanswered'
              ? 'fetch failed'
              : 'Snapshot limit reached (3). Delete existing snapshots or upgrade your plan.'
          return {
            status: 'unknown',
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            // As agent-provider-tangle words both.
            message: `Sandbox checkpoint outcome is unresolved: ${reason}`,
          }
        }
        change((fleet) => {
          fleet.snapshots[checkpointId] = { ...fleet.boxes[id]!.files }
        })
        return {
          status: 'created',
          idempotencyKey: request.idempotencyKey,
          requestDigest: request.requestDigest,
          checkpoint: {
            checkpointId,
            provider: environment.provider,
            source: request.source,
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            createdAt: new Date().toISOString(),
          },
        }
      },
      lookupCheckpoint: async (input) => {
        if (operation !== 'unsure' || !expired() || lookups++ >= 2)
          return { ...input, status: 'not_found' }
        note('lookup-unknown', box.role, id)
        return { ...input, status: 'unknown', message: 'the checkpoint store restarts' }
      },
      deleteCheckpoint: async (input) => ({ ...input, status: 'deleted' }),
    },
    // One that ended offers no checkpoint.
    ...(expired() ? { workspaceBranching: undefined } : {}),
    async destroy() {
      if (fault === 'refused' && strikes('delete', box.role)) {
        note('delete-refused', box.role, id)
        throw Object.assign(new Error('503: try again'), { name: 'ServerError', status: 503 })
      }
      // Without a bound the manager still hires in the turn that hired this worker. Let it end.
      while (operation === 'undeleted' && read().hired.manager === undefined)
        await new Promise((resolve) => setTimeout(resolve, 10))
      if (strikes('undeleted', box.role)) unanswered()
      await environment.destroy!()
      change((fleet) => {
        delete fleet.boxes[id]
      })
      note('delete', box.role, id)
      if (!strikes('delete', box.role)) return
      if (fault === 'unproven') return { agentMayStillBeRunning: [{ runId: 'run-1' }] } as never
      unanswered()
    },
  }
}
const provider: AgentEnvironmentProvider = {
  ...base,
  capabilities: async () => ({
    ...(await base.capabilities()),
    create: {
      runtimeAttachments: { mcp: true },
      workspaceCheckpoint: fault !== 'rigid' && operation !== 'start',
    },
    usage: true,
  }),
  create: async (input) => {
    const role = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
    const environment = await base.create(input)
    const attachment = input.runtimeAttachments?.mcp?.['agent-runtime-coordination']
    const resent = read().boxes[environment.id] !== undefined
    change((fleet) => {
      const checkpoint = input.workspace?.checkpoint
      fleet.boxes[environment.id] ??= {
        role,
        url: attachment?.transport === 'http' ? attachment.url : '',
        token: input.env?.AGENT_RUNTIME_COORDINATION_TOKEN ?? '',
        files: { ...(checkpoint ? fleet.snapshots[checkpoint.checkpointId] : {}) },
      }
    })
    const model = typeof input.profile === 'string' ? undefined : input.profile.model?.default
    note(resent ? 'create-resent' : 'create', role, environment.id, { model })
    if (strikes('create', role)) unanswered()
    return wrap(environment)
  },
  get: async (id, options) => {
    const environment = await base.get!(id, options)
    return environment && wrap(environment)
  },
}
const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
const backend = { backend: 'provider' as const, provider }
const team: Parameters<typeof supervise> = [
  testAgentProfile('root', {
    harness: 'opencode',
    tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'cancel_worker', 'stop'),
  }),
  'Deliver through your team.',
  {
    runId,
    runDir: join(directory, 'run'),
    journal: context.journal,
    blobs: context.blobs,
    backend,
    driverBackend: backend,
    budget: { maxIterations: 60, maxTokens: 10_000 },
    perWorker: { maxIterations: 20, maxTokens: 2_000 },
    maxDepth: 3,
    ...(bound === 'none' ? {} : { environmentPlaces: places }),
    // A request without an answer counts as never made after ten times this.
    ...(operation === 'unanswered' ? { runtimeLimits: { 'workspace-checkpoint-seconds': 2 } } : {}),
    driverRetry: { initialBackoffMs: 10, maxBackoffMs: 20 },
    wake: { heartbeatMs: 60_000, deadlineWarningMs: 0, debounceMs: 10 },
    retainedAtSettlement: 'release',
    teardownConfirmMs: 5_000,
    finalizer: () => 'delivered',
    coordination: {
      authentication: {
        signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
      },
      publicUrl: ({ port, actorId }) => {
        const actor = encodeURIComponent(actorId)
        ports.set(actor, port)
        return `${origin}/${actor}`
      },
    },
  },
]
const [profile, task, options] = team
const result =
  operation === 'held'
    ? (
        await supervisePursuit(profile, task, {
          ...options,
          pursuitId: runId,
          runDir: join(directory, 'run'),
          retainedAtSettlement: 'release',
        })
      ).result
    : await supervise(...team)
process.stdout.write(
  `${JSON.stringify({ kind: result.kind, open: places.open, waiting: places.waiting, result })}\n`,
)
