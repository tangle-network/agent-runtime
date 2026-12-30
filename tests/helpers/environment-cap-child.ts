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
import { createEnvironmentPlaces } from '../../src/runtime/supervise/environment-places'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { forbiddenCheckpointForks } from './checkpoint-capture'
import { durableRetainedProvider } from './durable-retained-provider'

/**
 * One process of a nested team: a root that hires a manager that hires two workers, every one in an
 * environment of a provider whose whole state is on disk. `fault` strikes the first create or
 * delete of one role, once per directory: the provider commits it and its answer is lost (`lost`),
 * this process dies before it hears the answer (`crash`), the provider refuses it (`refused`), or it
 * answers a delete that an agent may still be running (`unproven`). Two faults last: the provider
 * refuses every checkpoint (`full`), or cannot create from one at all (`rigid`). `moved` is no fault:
 * an operator's model change reaches the manager while its turn runs.
 */
const [directory, bound, fault, operation, target] = process.argv.slice(2) as [
  string,
  'one' | 'two' | 'none',
  'no' | 'lost' | 'crash' | 'refused' | 'unproven' | 'full' | 'rigid' | 'moved',
  'create' | 'delete',
  string,
]
const runId = 'environment-cap'

interface Box {
  readonly role: string
  readonly url: string
  readonly token: string
  readonly files: Record<string, string>
}
interface Fleet {
  readonly boxes: Record<string, Box>
  readonly snapshots: Record<string, Record<string, string>>
  readonly hired: Record<string, string[]>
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
const note = (what: string, role: string, environmentId: string, model?: string): void => {
  const open = Object.values(read().boxes).filter((box) => box.role !== 'root').length
  appendFileSync(
    join(directory, 'moments.jsonl'),
    `${JSON.stringify({ what, role, environmentId, open, counted: places.open, model })}\n`,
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
  root: [manager],
  manager: [leaf('worker-a'), leaf('worker-b')],
}
/** A lead hires in its first turn, and stops in the turn that finds its hires finished. */
const leadTurn = async (box: Box): Promise<void> => {
  let hired = read().hired[box.role]
  if (hired === undefined) {
    hired = []
    for (const profile of hires[box.role]!) {
      const spawned = await call(box, 'spawn_worker', {
        key: profile.name,
        profile,
        task: `Do ${profile.name}.`,
      })
      hired.push(String(spawned.workerId))
    }
    const ids = hired
    change((fleet) => {
      fleet.hired[box.role] = ids
    })
    return
  }
  const states = await Promise.all(
    hired.map((workerId) => call(box, 'observe_agent', { workerId })),
  )
  if (states.every((state) => ['done', 'failed', 'cancelled'].includes(String(state.status))))
    await call(box, 'stop', {})
}

/** The session's events, after the receipt of a model its harness accepted for its next request. */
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
  return {
    ...environment,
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
      if (hires[box.role] !== undefined) await leadTurn(box)
      return admitted
    },
    session(sessionId, options) {
      const session = environment.session!(sessionId, options)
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
        if (fault === 'full') {
          note('checkpoint-refused', box.role, id)
          return {
            status: 'unknown',
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            message: 'the snapshot limit is reached',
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
      lookupCheckpoint: async (input) => ({ ...input, status: 'not_found' }),
      deleteCheckpoint: async (input) => ({ ...input, status: 'deleted' }),
    },
    async destroy() {
      if (fault === 'refused' && strikes('delete', box.role)) {
        note('delete-refused', box.role, id)
        throw Object.assign(new Error('503: try again'), { name: 'ServerError', status: 503 })
      }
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
    create: { runtimeAttachments: { mcp: true }, workspaceCheckpoint: fault !== 'rigid' },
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
    note(resent ? 'create-resent' : 'create', role, environment.id, model)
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
const result = await supervise(
  testAgentProfile('root', {
    harness: 'opencode',
    tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'stop'),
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
)
process.stdout.write(
  `${JSON.stringify({ kind: result.kind, open: places.open, waiting: places.waiting, result })}\n`,
)
