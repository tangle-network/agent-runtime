import { randomUUID } from 'node:crypto'
import { agentProfileSchema, canonicalAgentProfileDigest } from '@tangle-network/agent-interface'
import {
  inheritedExecutionFields,
  managerStages,
} from '../../runtime/supervise/inherited-execution'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import { runtimeGraphMetadataKey } from '../../runtime/supervise/provider-visible-profile'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { McpToolDescriptor } from '../server'
import { spawnBudgetArg } from './coordination-budget'
import type {
  CoordinationTools,
  CoordinationToolsOptions,
  ResourceRequest,
} from './coordination-contracts'
import { obj, parseContinuity, steerExpectationOf, str } from './coordination-input'
import { downMessageRefusalReasons, HELD_MESSAGE_REASON } from './coordination-messages'
import {
  profileSchemaIssues,
  profileTableRefusal,
  spawnProfileArg,
  spawnProfileArgWithTable,
} from './coordination-profile-schema'
import type { createSpawnAdmission } from './coordination-spawn-admission'
import type { WorkerActions } from './coordination-worker-actions'
import { idArg } from './coordination-worker-argument'
import type { createWorkerObservation } from './coordination-worker-observation'
import { admissionWaitReport, environmentWaitReport } from './coordination-worker-observation'
import {
  hostDirectoryReader,
  type ResolveSpawnResourcePathsResult,
  resolveSpawnResourcePaths,
  type SpawnResourcePathIssue,
} from './spawn-resource-paths'
import type { createWorkerOutputReader } from './worker-output'
import { WORKER_OUTPUT_PAGE_CHARS, workerOutputReadOptions } from './worker-output'

type WorkerToolsCtx = {
  readonly opts: CoordinationToolsOptions
  readonly profileTable: CoordinationToolsOptions['profiles']
  readonly spawn: ReturnType<typeof createSpawnAdmission>
  readonly actions: WorkerActions
  readonly workers: ReturnType<typeof createWorkerObservation>
  readonly descendantOutRefs: ReadonlySet<string>
  readonly redactJournalEvent: (value: unknown) => unknown
  readonly readWorkerOutput: ReturnType<typeof createWorkerOutputReader>
  readonly steerWorker: CoordinationTools['steerWorker']
  readonly cancel: (workerId: string, reason: string | undefined) => Promise<CancelledWorker>
}

export function createWorkerTools(ctx: WorkerToolsCtx): McpToolDescriptor[] {
  return [spawnWorkerTool(ctx), observeAgentTool(ctx), steerAgentTool(ctx), cancelWorkerTool(ctx)]
}

function spawnWorkerTool(ctx: WorkerToolsCtx): McpToolDescriptor {
  const { profileTable } = ctx
  return {
    name: 'spawn_worker',
    description:
      'Start a worker the driver will drive. `profile` is the worker or another driver; ' +
      '`task` is what it should do. Reserves budget from the conserved pool and fails closed. ' +
      'Pass an optional `budget` (per-field) to give a sub-task more or less than the default — ' +
      'it merges over the per-worker default; the conserved pool is still the hard fence. Each worker ' +
      'reserves only the channels capped by the pool. workerSlots sets concurrency. A funded ' +
      'worker waits with `status: "queued"` when every slot is busy and starts when one frees. ' +
      'A worker held at admission carries `gate` (`slot`, `budget` or `seat`) and, for a model ' +
      'seat, the `resumeAt` that seat reopens; when that falls after `stopAt`, its last time, the ' +
      'result says `willRunInThisRun: false`, so cancel_worker it or do the work yourself. ' +
      'A new worker whose budget cannot fit is refused immediately. Wait for settlements or ' +
      'request a smaller allocation before trying again. End your turn to be woken with results. ' +
      'Pass a `key` naming the assignment to make it run-once ACROSS restarts: a key that ' +
      'already completed returns the finished result (`resumed: "completed"` — no work re-runs, ' +
      'nothing is spent). A keyed worker that settled with a `budgetStop` keeps its session for ' +
      'a while: spawn the same key with a larger `budget` and a new worker continues that same ' +
      'session where it stopped (`resumed: "continued"`, `priorWorkerId`), or cancel_worker the ' +
      'stopped worker to release it. A key whose prior attempt failed (`down`) spawns fresh and says so ' +
      '(`resumed: "retried"`), and a key the process died with IN FLIGHT retries under the same ' +
      'key when the executor provably died with the process (an inline worker — the same ' +
      '`resumed: "retried"`, naming the interruption). A key with no terminal receipt whose ' +
      'execution may still exist elsewhere (sandbox, CLI bridge, router) is refused ' +
      '(`error: "in-doubt"`) until its exact prior execution is recovered, and the refusal says ' +
      'what to do when nobody can recover it; the first spawn of a ' +
      'recovered key returns that worker (`resumed: "recovered"`), any other spawn of a key still ' +
      'running is refused (`error: "duplicate-key"`). ' +
      'Returns `freeSlots`: how many MORE workers start at once (`null` = no slot bound), and ' +
      '`queued`: how many of your workers wait for a slot. Parallel workers finish the run ' +
      'sooner than one at a time. A worker runs `harness`, `model.provider`, a concrete ' +
      '`model.default` and `model.reasoningEffort`. Leave them out to run it on your own ' +
      'harness, provider, model and effort: the result lists what was copied as `inherited`, and ' +
      '`payerNote` says when the worker does not pay as you do. ' +
      '`seatNote` says when a resumed worker goes on on the seat you had before. ' +
      'Copying happens only when every one of harness, provider and model you do name matches ' +
      'yours; to run another model, name the harness and provider for it too, and one refusal ' +
      'names every field still missing. The result also says whether the worker can start ' +
      'workers of its own (`canLead`), and when it cannot, `leadNote` says why.' +
      (profileTable === undefined
        ? ''
        : " This run has a profiles table: pass `profile` as one of the table's names to run " +
          'that exact profile, or write a new profile under a name the table does not hold.'),
    inputSchema: {
      type: 'object',
      properties: {
        profile:
          profileTable === undefined ? spawnProfileArg() : spawnProfileArgWithTable(profileTable),
        task: { description: 'The task the worker should perform.' },
        label: {
          type: 'string',
          description: 'Optional trace label; defaults to the profile name.',
        },
        key: {
          type: 'string',
          description:
            'Optional semantic name for this assignment (e.g. "summarize-ch3"). The same key ' +
            'never runs twice: completed keys return their committed result, even after a ' +
            'coordinator restart.',
        },
        continuity: {
          type: 'string',
          enum: ['fresh', 'resume'],
          description:
            'How this spawn continues the node\'s prior work. "fresh" (the default) starts a ' +
            'brand-new session. "resume" spawns a NEW live worker that opens the session of the ' +
            "node's most recent SETTLED worker again. If that worker's computer is still kept, the " +
            'new one goes on in it, with its files and conversation (`resumed: "continued"`). ' +
            "Otherwise a worker on a provider's own computer gets " +
            'a new computer: the earlier one and its files are gone, and the earlier ' +
            'conversation comes back only if the provider kept it outside that computer. So ' +
            'write what the worker needs into its task. ' +
            'Resume fails closed when the node has no settled prior worker ' +
            '(`error: "resume-no-prior"` — spawn it fresh first), while a prior worker of the ' +
            'node is still live (`error: "resume-while-live"` — steer_agent is the ' +
            'live-worker channel), and under a `key` (`error: "resume-with-key"` — keys are ' +
            "run-once, resume runs again). Omit to use the run's declared default for this " +
            'profile name.',
        },
        successorOf: {
          type: 'string',
          description:
            'The workerId of a worker you spawned that this new worker revises or replaces — for ' +
            'example one that failed, stalled, or finished with a weak result, restarted with a ' +
            'changed profile or task. The predecessor may still be live; cancel_worker it if the ' +
            'successor supersedes it. The run record names the predecessor on the new worker. ' +
            'Refused for an id you did not spawn (`error: "successor-unknown"`). ' +
            'Put what the successor needs from its predecessor in `task`.',
        },
        goodWhen: {
          type: 'object',
          description:
            "What would show this worker's output is good. Give a `command` for every worker whose " +
            "output a program can test. It runs once in the worker's own workspace when it finishes, " +
            'and exit code 0 is a pass. It must fail if the output is missing or wrong. Use the ' +
            "task's own checker if there is one; otherwise write a short test of the file you asked " +
            'for: every item present, totals add up, the build matches. If the worker may honestly ' +
            'find nothing, the command must also pass on a correct "nothing found" report. Use ' +
            '`criterion`, one sentence a judge can answer yes or no, alone only when no program ' +
            'could tell: a worker with only a `criterion` is recorded as not judged unless this run ' +
            'has a judge that reads it. The settlement carries `judgement`: pass, fail or ' +
            'not-judged, with the reason and who judged. Without `goodWhen` the output is recorded as ' +
            'not judged, never as good. A failed judgement stops nothing and retries nothing: you ' +
            'decide what to do.',
          properties: {
            command: { type: 'string' },
            criterion: { type: 'string' },
          },
          additionalProperties: false,
        },
        budget: spawnBudgetArg(ctx.opts),
        ...machineArg(ctx.opts.spawnCeilings?.maxWorkerResources),
      },
      required: ['profile', 'task'],
    },
    handler: (raw) => spawnWorkerHandler(ctx, raw),
  }
}

/**
 * `spawn_worker`'s optional machine argument, offered only where some machine can be admitted. A
 * run whose ceiling is `{}` admits none, so offering the argument there only invites a refusal.
 * Absent ceiling: no pre-flight judges the argument, so it is offered as before.
 */
function machineArg(ceiling: ResourceRequest | undefined) {
  if (ceiling !== undefined && Object.keys(ceiling).length === 0) return {}
  return {
    resources: {
      type: 'object',
      description:
        'Optional machine for this worker: `cpu`, `memoryMb`, `diskMb`, `gpu`. Omit for the ' +
        "run's default. Files the worker reads go in `profile.resources`, not here. " +
        (ceiling === undefined
          ? "Refused, naming the ceiling, above the backend's `maxWorkerResources`."
          : `This run admits at most ${JSON.stringify(ceiling)}.`),
      properties: {
        cpu: { type: 'number', exclusiveMinimum: 0 },
        memoryMb: { type: 'number', exclusiveMinimum: 0 },
        diskMb: { type: 'number', exclusiveMinimum: 0 },
        gpu: { type: 'string' },
      },
      additionalProperties: false,
    },
  }
}

/** The least wait a temporary workspace refusal names: a planned host-agent restart takes about
 *  18 s (`HOST_RESTART_WINDOW_MS` in host-restart.ts), so an earlier retry would meet it again. */
const TEMPORARY_RETRY_MS = 20_000

/** The refusal body for a profile that cannot run. */
const invalidProfile = (
  reason: string,
  issues: ReadonlyArray<{ path: string; message: string; fix?: string }>,
) => ({
  error: 'invalid-profile' as const,
  reason,
  issues,
})

/** The profile a spawn will run (table entry, path-resolved resources, composed), or a refusal body. */
async function resolveSpawnedProfile({ opts, profileTable }: WorkerToolsCtx, rawProfile: unknown) {
  // A name selects a profiles-table entry: its exact validated profile stands in for an
  // authored one, and every step below treats it the same way.
  const tableRefusal = profileTableRefusal(profileTable, rawProfile)
  if (tableRefusal !== undefined) {
    return {
      refusal: invalidProfile(tableRefusal, [{ path: 'profile', message: tableRefusal }]),
    }
  }
  const tableEntry = typeof rawProfile === 'string' ? profileTable?.get(rawProfile) : undefined
  // A resource named by path is read here, inside the manager's workspace, so the
  // canonical schema validates the inline resource its bytes make and the journal records
  // exactly what the child received. A table entry carries its own bytes.
  const resourcePaths: ResolveSpawnResourcePathsResult =
    tableEntry === undefined
      ? await resolveSpawnResourcePaths(
          rawProfile,
          opts.spawnResourceReader ??
            (opts.spawnResourceRoot === undefined
              ? undefined
              : hostDirectoryReader(opts.spawnResourceRoot)),
        )
      : { ok: true as const, profile: tableEntry.profile, resolved: [] }
  if (!resourcePaths.ok) {
    const failed: readonly SpawnResourcePathIssue[] = resourcePaths.issues ?? [resourcePaths]
    const issues = failed.map(({ at, reason }) => ({
      path: `resources.${at}`,
      message: reason,
    }))
    if (failed.every((issue) => issue.temporary !== undefined)) {
      // Nothing is wrong with the profile: the workspace could not answer for now.
      const waits = failed.flatMap((issue) =>
        issue.temporary?.retryAfterMs === undefined ? [] : [issue.temporary.retryAfterMs],
      )
      const retryAfterMs = Math.max(TEMPORARY_RETRY_MS, ...waits)
      const detail = issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')
      return {
        refusal: {
          error: 'workspace-unavailable' as const,
          reason: `your workspace could not be read just now (${detail}). This is temporary and nothing is wrong with the profile: call spawn_worker again unchanged in about ${Math.ceil(retryAfterMs / 1000)} s`,
          retryAfterMs,
          issues,
        },
      }
    }
    return {
      refusal: invalidProfile(
        issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '),
        issues,
      ),
    }
  }
  const parsedProfile = agentProfileSchema.safeParse(resourcePaths.profile)
  if (!parsedProfile.success) {
    const issues = profileSchemaIssues(parsedProfile.error.issues)
    return {
      refusal: invalidProfile(
        `the profile you wrote is not a valid AgentProfile: ${issues
          .map(
            (issue) =>
              `${issue.path || 'profile'} ${issue.message}${issue.fix === undefined ? '' : ` (${issue.fix})`}`,
          )
          .join('; ')}`,
        issues,
      ),
    }
  }
  // Only run_graph starts a graph: the topology a graph root carries is Runtime's to write,
  // so a profile that carries one would start a graph without the run_graph grant.
  if (parsedProfile.data.metadata?.[runtimeGraphMetadataKey] !== undefined) {
    const reason = `metadata.${runtimeGraphMetadataKey} is written by Runtime for the root of a run_graph subtask; call run_graph to run a graph`
    return {
      refusal: invalidProfile(reason, [
        { path: `metadata.${runtimeGraphMetadataKey}`, message: reason },
      ]),
    }
  }
  const profile = detachedFrozen(
    opts.composeSpawnProfile
      ? agentProfileSchema.parse(opts.composeSpawnProfile(parsedProfile.data))
      : parsedProfile.data,
  )
  return {
    profile,
    authored: parsedProfile.data,
    resolved: resourcePaths.resolved,
  }
}

// A successor names a worker of this manager, so the relation the journal records is true. A
// live predecessor is admitted: a director revising a stalled worker must not lose the lineage.
function successorRefusal({ opts, spawn, workers }: WorkerToolsCtx, successorOf: string) {
  const predecessor = spawn.nodeForWorker(successorOf)
  if (predecessor === undefined || predecessor.parent !== opts.scope.view.root) {
    return {
      error: 'successor-unknown' as const,
      reason: `'${successorOf}' is not a worker this manager spawned — successorOf takes a workerId from one of your own spawn_worker results`,
      live: workers.liveWorkerCount(),
      freeSlots: workers.freeWorkerSlots(),
    }
  }
  return undefined
}

const refusedWith = (reply: unknown, ...errors: readonly string[]): boolean =>
  errors.includes(String((reply as { error?: unknown } | undefined)?.error))

async function spawnWorkerHandler(ctx: WorkerToolsCtx, raw: unknown): Promise<unknown> {
  const { opts, spawn, workers } = ctx
  const a = obj(raw)
  const key = a.key === undefined ? undefined : str(a.key, 'key')
  const resolvedProfile = await resolveSpawnedProfile(ctx, a.profile)
  if ('refusal' in resolvedProfile) return resolvedProfile.refusal
  const { profile, authored, resolved } = resolvedProfile
  const stages = opts.composeSpawnProfile && managerStages.get(opts.composeSpawnProfile)
  if (
    stages?.seatPending() &&
    Object.keys(inheritedExecutionFields(authored, profile)).length > 0
  ) {
    return {
      error: 'seat-unavailable' as const,
      reason: `the fields you left out come from your own seat, and yours is still being chosen. This is temporary and nothing is wrong with the profile: call spawn_worker again unchanged in about ${TEMPORARY_RETRY_MS / 1000} s`,
      retryAfterMs: TEMPORARY_RETRY_MS,
    }
  }
  // Continuity resolves BEFORE any assignment is minted or budget reserved, so a refused
  // resume touches nothing — same fail-closed discipline as the fences above.
  const continuity = spawn.resolveContinuity(parseContinuity(a.continuity), profile.name, key)
  if ('error' in continuity) {
    return {
      error: continuity.error,
      reason: continuity.hint,
      live: workers.liveWorkerCount(),
      freeSlots: workers.freeWorkerSlots(),
    }
  }
  const successorOf = a.successorOf === undefined ? undefined : str(a.successorOf, 'successorOf')
  if (successorOf !== undefined) {
    const refusal = successorRefusal(ctx, successorOf)
    if (refusal !== undefined) return refusal
  }
  const admit = (child: typeof profile, seatNote?: string) =>
    spawn.admitSpawn({
      profile: child,
      args: a,
      task: a.task,
      key,
      continuity,
      successorOf,
      resourcesFromPath: resolved,
      // magnetar-rust-20261018b's 13 workers were all labelled 'worker', so no view showed a role.
      defaultLabel: typeof child.name === 'string' && child.name.length > 0 ? child.name : 'worker',
      authored,
      accepted: (effective) => {
        // A graph node runs on its own profile, whatever was filled into the one that named it.
        const replaced =
          canonicalAgentProfileDigest(effective) !== canonicalAgentProfileDigest(child)
        const inherited = replaced ? {} : inheritedExecutionFields(authored, child)
        const payerNote = stages?.payerNote(effective)
        return {
          ...(Object.keys(inherited).length === 0 ? {} : { inherited }),
          ...(payerNote === undefined ? {} : { payerNote }),
          ...(seatNote === undefined ? {} : { seatNote }),
        }
      },
    })
  // The child as each seat of this manager fills it, for a worker that an earlier seat started.
  const onEachStage = () =>
    (stages?.onEachStage(authored) ?? []).map((filled) =>
      detachedFrozen(agentProfileSchema.parse(filled)),
    )
  // A resumed worker goes on in its computer only with its own profile, also after such a move.
  const prior = continuity.continuity === 'resume' ? continuity.resume.ofWorker : undefined
  const own =
    prior !== undefined && a.resources === undefined
      ? [profile, ...onEachStage()].find((child) => spawn.goesOnAs(prior, child))
      : undefined
  const reply = await (own === undefined || own === profile
    ? admit(profile)
    : admit(
        own,
        'this worker goes on with the profile it started with, which may name an earlier seat or ' +
          'payer than the one you use now',
      ))
  // The pre-flight answers before the key is looked up, so its refusal can hide a worker too.
  const recorded =
    key !== undefined &&
    (refusedWith(reply, 'key-conflict') ||
      (refusedWith(reply, 'preflight-refused') && spawn.holdsKey(key)))
  if (!recorded) return reply
  // A key names its first spawn for good. A manager that has moved to another seat since then, or
  // was resumed by a Runtime that fills more fields, writes the same child and would be refused its
  // own worker, or its result.
  const tried = new Set([canonicalAgentProfileDigest(profile)])
  for (const child of onEachStage()) {
    const digest = canonicalAgentProfileDigest(child)
    if (tried.has(digest)) continue
    tried.add(digest)
    const earlier = await admit(child)
    if (!refusedWith(earlier, 'key-conflict', 'preflight-refused')) return earlier
  }
  return reply
}

function observeAgentTool(ctx: WorkerToolsCtx): McpToolDescriptor {
  return {
    name: 'observe_agent',
    description:
      'Inspect a worker WHILE IT RUNS, not only after it finishes: status, spend so far, and ' +
      '`progress` — how long since it last did anything (`idleMs`), whether that counts as ' +
      'stalled, how many turns it has taken, the last tools/files it touched ' +
      '(`recentActivity`), what its executor CHANGED about the profile you gave it ' +
      '(`derived` — an MCP config it materialized, an extension it had to add), whether a ' +
      'steer can reach it (the `steerable` field, not a tool), and how many ' +
      'steers it has not yet read (`pendingMessages`). For a worker that leads its own team, ' +
      '`progress.team` counts the agents below it (working, queued, done, down) and its idle ' +
      'clock reads the newest activity anywhere in that team, so a lead whose workers are busy ' +
      'is not stalled. A queued worker says WHY it waits: `gate` (`slot`, `budget` or `seat`) and, ' +
      'for a model seat, `resumeAt`. When `resumeAt` falls after `stopAt`, its last time, it ' +
      'reports `willRunInThisRun: false` — it will not act in this run, so cancel_worker it or do ' +
      'the work yourself. A worker with `waitingForMachine` has no machine and does no work until it gets one: ' +
      'it says since when, how often the provider refused one, why, and when it asks again. You may ' +
      'keep waiting, cancel_worker it, spawn one with smaller `resources`, or do the work yourself. ' +
      '`environmentWait` says why environment places do not come free for the workers that wait for one. ' +
      'A completed worker reports its terminal status and output before your next wake. ' +
      '`settlementPending` means its event has not yet been delivered. The output is ' +
      'what the worker submitted, often a plain string, else its provider ' +
      'result. Omit `outputPath` to read it whole; ["content"] selects a provider result without its events. ' +
      'Large outputs return a bounded JSON `outputPage`; ' +
      'repeat with `outputOffset: outputPage.nextOffset` until it is null, concatenate page text, ' +
      'then parse the JSON. Offsets and limits count UTF-16 characters. The full artifact stays ' +
      'retained; an outRef is a content address, not a workspace path. Use this BEFORE steer_agent: a steer is only worth ' +
      'sending when the progress says the worker is on the wrong path or has stopped making any.',
    inputSchema: {
      type: 'object',
      properties: {
        events: {
          type: 'boolean',
          description:
            'False skips live events on a worker read. True reads live events for an owned ' +
            'descendant. Omitting this flag or supplying an eventCursor keeps the event page.',
        },
        tree: {
          type: 'boolean',
          description: "Read this manager's complete owned tree without reading state files.",
        },
        eventCursor: {
          type: 'object',
          properties: {
            epoch: { type: 'string', minLength: 1 },
            next: { type: 'integer', minimum: 0 },
          },
          required: ['epoch', 'next'],
          additionalProperties: false,
        },

        workerId: idArg,
        outRef: {
          type: 'string',
          description:
            "Instead of workerId: the content address of a settled worker's result, one in its " +
            '`subtree.results`, or one authorized for your analyst assignment, to read it in full.',
        },
        outputPath: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Own field names from the artifact root; array indices use strings. Default: the complete artifact.',
        },
        outputOffset: {
          type: 'integer',
          minimum: 0,
          description: 'Start at this retained JSON character offset; default 0.',
        },
        outputLimit: {
          type: 'integer',
          minimum: 1,
          maximum: WORKER_OUTPUT_PAGE_CHARS,
          description: `Maximum JSON characters per page; default ${WORKER_OUTPUT_PAGE_CHARS}.`,
        },
      },
    },
    handler: (raw) => observeAgentHandler(ctx, raw),
  }
}

type ObservedEventCursor = { readonly epoch: string; readonly next: number }

function parseEventCursor(raw: unknown): ObservedEventCursor | undefined {
  if (raw === undefined) return undefined
  const cursor = obj(raw)
  if (
    typeof cursor.epoch !== 'string' ||
    cursor.epoch.length === 0 ||
    !Number.isSafeInteger(cursor.next) ||
    Number(cursor.next) < 0
  )
    throw new Error('eventCursor must name an epoch and a non-negative safe integer')
  return { epoch: cursor.epoch, next: Number(cursor.next) }
}

/** This manager's complete owned tree, without reading state files. */
function observeTree({ opts, redactJournalEvent }: WorkerToolsCtx) {
  const tree = opts.scope.observeTree?.() ?? opts.scope.view
  return redactJournalEvent({
    tree: {
      root: tree.root,
      inFlight: tree.inFlight,
      nodes: tree.nodes.map((node) => ({
        id: node.id,
        parent: node.parent,
        label: node.label,
        status: node.status,
        ...admissionWaitReport(node),
        ...(node.failure === undefined ? {} : { failure: node.failure }),
        runtime: node.runtime,
        spawnedAt: node.spawnedAt,
        settledAt: node.settledAt,
      })),
    },
  })
}

/** Bounded live output for an owned descendant. */
function observeEvents(
  { opts, redactJournalEvent }: WorkerToolsCtx,
  args: Record<string, unknown>,
  eventCursor: ObservedEventCursor | undefined,
) {
  const id = str(args.workerId, 'workerId')
  const node = (opts.scope.observeTree?.() ?? opts.scope.view).nodes.find(
    (candidate) => candidate.id === id,
  )
  if (!node) return { error: 'unknown-worker' as const }
  return redactJournalEvent({
    id: node.id,
    parent: node.parent,
    label: node.label,
    status: node.status,
    ...admissionWaitReport(node),
    runtime: node.runtime,
    ...(node.failure === undefined ? {} : { failure: node.failure }),
    events: opts.scope.observeEvents?.(id, eventCursor) ?? {
      status: 'unavailable',
      reason: 'not-captured',
    },
  })
}

async function observeAgentHandler(ctx: WorkerToolsCtx, raw: unknown): Promise<unknown> {
  const { opts, workers, descendantOutRefs, readWorkerOutput } = ctx
  const args = obj(raw)
  if (args.tree === true) return observeTree(ctx)
  const eventCursor = parseEventCursor(args.eventCursor)
  if (args.events === true) return observeEvents(ctx, args, eventCursor)
  const outputRead = workerOutputReadOptions(args)
  if (args.outRef !== undefined && args.workerId === undefined) {
    const outRef = str(args.outRef, 'outRef')
    if (!descendantOutRefs.has(outRef)) {
      return {
        error: 'unknown-result' as const,
        reason:
          "this outRef is not a settled worker's result, one in its subtree summary, or authorized assignment evidence; pass one of those, or observe your own worker by workerId",
      }
    }
    return { outRef, ...(await readWorkerOutput(outRef, outputRead)) }
  }
  const id = str(args.workerId, 'workerId')
  const node = opts.scope.view.nodes.find((n) => n.id === id)
  if (!node) {
    // A worker from a PRIOR process of this run: not in the live nursery, but its committed
    // record is on the resumed view — observable like any settled worker, marked `resumed`.
    const resumed = opts.scope.resume?.view.nodes.find((n) => n.id === id)
    if (!resumed)
      return {
        error: 'unknown-worker' as const,
        reason: `no worker of this manager has the id ${JSON.stringify(id)}; spawn_worker returns the ids you may observe`,
      }
    return {
      ...workers.projectNodeEvidence(resumed, true),
      outRef: resumed.outRef ?? null,
      ...(await readWorkerOutput(resumed.outRef, outputRead)),
      progress: null,
    }
  }
  const progress = workers.readProgress(id)
  const pending = node.settlementPending
  return {
    ...workers.projectNodeEvidence(node),
    ...(isLiveNodeStatus(node.status) ? environmentWaitReport(opts.scope) : {}),
    events:
      args.events === false && eventCursor === undefined
        ? { status: 'omitted' }
        : (opts.scope.observeEvents?.(node.id, eventCursor) ?? {
            status: 'unavailable',
            reason: 'not-captured',
          }),
    outRef: node.outRef ?? null,
    ...(await readWorkerOutput(node.outRef, outputRead)),
    progress: progress ?? null,
    ...(pending
      ? {
          settlementPending: pending,
          hint: `this worker's ${pending.kind} settlement awaits delivery at your next wake`,
        }
      : {}),
  }
}

function steerAgentTool({ opts, workers, spawn, steerWorker }: WorkerToolsCtx): McpToolDescriptor {
  return {
    name: 'steer_agent',
    description:
      'Send a message DOWN to a still-LIVE worker (parent→child): a new instruction, a course ' +
      'correction, or a continuation. The worker reads it at its next step boundary — and before ' +
      'it may settle, so it cannot finish while a message it never read is pending. A worker that ' +
      'has not started yet returns delivered:false and `held: true`: the message is kept and ' +
      'reaches it when it starts. A worker that waits at a gate reads nothing until the gate opens: ' +
      'the reply then has its `gate` and `resumeAt`, and `willRunInThisRun: false` means that it ' +
      'will never read the message. ' +
      'Send it to a worker that already FINISHED to give its work back with what to change: a new ' +
      'worker goes on in the same computer, files and conversation, with its own budget and result ' +
      '(`resumed: "continued"`, and `workerId` names the new worker, which is the one to wait for). ' +
      'Its computer is kept for that where its provider can stop one and start it again, until you ' +
      'end or cancel_worker it. A worker that holds Runtime tools, such as one that can start ' +
      'workers, keeps none. When it is gone, the reply is delivered:false and says how to go on.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: idArg,
        instruction: { type: 'string', description: 'What the worker should do next.' },
        interrupt: {
          type: 'boolean',
          description:
            'true = forceful: abort the worker’s in-flight inference so it re-plans on the NEXT ' +
            'turn (a tool already mid-execution finishes first; only the owned tool-loop honors this). ' +
            'false/omitted = queued: it flushes at the next step boundary (and before it may settle).',
        },
        expect: {
          type: 'object',
          description:
            'What this steer should change, for the run record; the worker does not see it. ' +
            '`change`: one observable thing that will be different. `check`: a command in the ' +
            "worker's workspace that exits 0 once it has happened. `withinMinutes`: by when. " +
            '`alternatives`: what else you considered. Leave it out when the steer is urgent: the ' +
            'message goes at once either way.',
          properties: {
            change: { type: 'string' },
            check: { type: 'string' },
            withinMinutes: { type: 'number' },
            alternatives: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['workerId', 'instruction'],
    },
    handler: async (raw) => {
      const a = obj(raw)
      const workerId = str(a.workerId, 'workerId')
      const instruction = str(a.instruction, 'instruction')
      const expect = steerExpectationOf(a.expect)
      const returned = await spawn.returnWork(workerId, instruction)
      if (returned !== undefined) return returned
      const delivery = await steerWorker(workerId, instruction, {
        interrupt: a.interrupt === true,
        ...(expect === undefined ? {} : { expect }),
      })
      // An inbox takes a message also while its worker waits at a gate and reads nothing.
      const node = scopeNodeReaders.get(opts.scope)?.read(workerId)
      const gated: Record<string, unknown> = node?.gate ? admissionWaitReport(node) : {}
      if (delivery.delivered) {
        return { delivered: true, ...gated, progress: workers.readProgress(workerId) ?? null }
      }
      return {
        delivered: false,
        outcome: delivery.outcome,
        ...(delivery.held ? { held: true } : {}),
        ...gated,
        reason: delivery.held
          ? (gated.waitNote ?? HELD_MESSAGE_REASON)
          : downMessageRefusalReasons[delivery.outcome],
        ...(delivery.outcome === 'already-settled' ? spawn.whyFinished(workerId) : {}),
        progress: workers.readProgress(workerId) ?? null,
      }
    },
  }
}

function cancelWorkerTool({ cancel, workers }: WorkerToolsCtx): McpToolDescriptor {
  return {
    name: 'cancel_worker',
    description:
      'Cancel one of YOUR live workers — running, or queued for a worker slot or a model seat — and every worker ' +
      'it leads. Its unspent budget returns to your pool when it settles, so this is how you ' +
      'take back what a stalled or no-longer-needed worker holds (for example when spawn_worker ' +
      'is refused budget-exhausted while workers you no longer need hold the budget). The ' +
      'cancelled worker still settles `down`, delivered in your next wake with what it spent. ' +
      'For a worker that finished and still keeps its computer, so that you can send it more work, ' +
      'this deletes that computer (`released: true`); its result stays. ' +
      'Refused (`error: "not-live"`) for a worker that already settled or is not yours.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: idArg,
        reason: {
          type: 'string',
          description: 'Why it is cancelled; recorded on its settlement.',
        },
      },
      required: ['workerId'],
    },
    handler: async (raw) => {
      const a = obj(raw)
      const workerId = str(a.workerId, 'workerId')
      const reason = a.reason === undefined ? undefined : str(a.reason, 'reason')
      const ended = await cancel(workerId, reason)
      const counts = { live: workers.liveWorkerCount(), queued: workers.queuedWorkerCount() }
      if (ended === undefined) {
        return {
          error: 'not-live' as const,
          reason: `'${workerId}' is not a live worker you spawned; only your own running or queued workers can be cancelled`,
          ...counts,
        }
      }
      if ('released' in ended) return { released: true, workerId, ...counts }
      return { cancelled: true, workerId: ended.id, label: ended.label, ...counts }
    },
  }
}

/** What ended: a live worker, a settled one that still held its session, or nothing. */
export type CancelledWorker =
  | { readonly id: string; readonly label: string }
  | { readonly released: true }
  | undefined

/** End one of this manager's workers. `current` is read in the same step as the abort. */
export async function cancelWorker(
  { opts, spawn, actions }: Pick<WorkerToolsCtx, 'opts' | 'spawn' | 'actions'>,
  workerId: string,
  reason = 'cancelled by its manager',
  operation?: { readonly id: string; readonly current: () => boolean },
): Promise<CancelledWorker> {
  if (operation?.current() === false) return undefined
  // Exact ids only: a label or profile name could name a sibling the manager did not mean.
  const { nodes, root } = opts.scope.view
  const worker = nodes.find((node) => node.id === workerId)
  if (worker && isLiveNodeStatus(worker.status)) {
    const cancelled = spawn.abortWorker(workerId, reason, operation?.id)
    if (cancelled !== undefined) return cancelled
  }
  if (worker?.parent !== root) return undefined
  if ((await opts.scope.releaseHeld?.(workerId, 'cancel-worker')) !== true) return undefined
  actions.record(workerId, operation?.id ?? randomUUID())
  return { released: true }
}
