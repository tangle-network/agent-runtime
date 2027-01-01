/**
 * Runtime 15.0.9 to 17.0.3 admitted a turn on a chosen model with that model on the turn alone. The
 * environment, and the profile a credentialed turn binds, kept the registered model. A manager
 * whose turn was in flight when its Runtime was upgraded must rejoin that execution. A refused
 * admission is retried, then abandoned: its live execution is cancelled and the work is paid again.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentExactRunControlRef,
  type AgentProfile,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
  AgentTurnInput,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { FileResultBlobStore, FileSpawnJournal, type SpawnEvent } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { mintRetainedIdentity, startRetainedRun } from '../../src/runtime/retained-run-start'
import {
  type RetainedExecutorContext,
  retainedExecutorSeamKey,
} from '../../src/runtime/supervise/retained-executor'
import { releaseScopeRetainedOwnerForSeatPause } from '../../src/runtime/supervise/retained-owner-seat-switch'
import {
  bindScopeRetainedOwnerProvider,
  consumeScopeRetainedOwnerResult,
  prepareScopeRetainedOwnerTask,
  reconcileScopeRetainedOwnerEnvironment,
  registerScopeRetainedOwner,
  scopeRetainedOwnerContext,
} from '../../src/runtime/supervise/retained-scope-owner'
import type { Scope, SpawnJournal } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'

const ROOT = 'root'
const OWNER = 'owner'
const REGISTERED = 'fixture/registered-model'
const CHOSEN = 'fixture/chosen-model'
const CHOSEN_LATER = 'fixture/model-chosen-later'
const at = new Date(0).toISOString()
type Dispatch = Parameters<NonNullable<AgentEnvironment['dispatch']>>[0]

/** The durable test provider, whose session holds the operator's choice for its next turn. */
function selectingProvider(
  stateFile: string,
  dispatched: Dispatch[],
  operator: { readonly model: string },
): AgentEnvironmentProvider {
  const base = durableRetainedProvider(stateFile)
  const wrap = async (environment: AgentEnvironment): Promise<AgentEnvironment> => {
    const declared = await base.capabilities()
    return {
      ...environment,
      capabilities: {
        ...declared,
        retainedControl: { ...declared.retainedControl!, previousRun: true },
      },
      async dispatch(input) {
        dispatched.push(input)
        return environment.dispatch!(input)
      },
      session(id, options) {
        return {
          ...environment.session!(id, options),
          async modelChangeCapability(run) {
            const request = {
              operationId: `choose ${operator.model}`,
              run,
              modelChange: { model: operator.model, boundary: 'next_turn' as const },
            }
            const requestDigest = canonicalCandidateDigest(request)
            const acknowledgement = { ...request, status: 'queued' as const, requestDigest }
            return {
              run,
              boundary: 'next_turn' as const,
              selection: { request, acknowledgement },
            }
          },
        }
      },
    }
  }
  return {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    async get(id) {
      const environment = await base.get!(id)
      return environment ? wrap(environment) : null
    },
  }
}

/** The request those releases passed to the retained start for a turn that continues a session. */
function startAsReleased(
  provider: AgentEnvironmentProvider,
  profile: AgentProfile,
  context: RetainedExecutorContext,
  mapped: AgentTurnInput,
) {
  const { priorSession, modelSelection, previousRun } = context
  if (!priorSession || !modelSelection || !previousRun)
    throw new Error('the second turn did not seal the choice and its predecessor')
  const { idempotencyKey, sessionId, environmentId } = priorSession
  const turnId = `${context.executionId}:turn:0`
  const { executionId } = mintRetainedIdentity(idempotencyKey, turnId)
  return startRetainedRun({
    provider,
    environment: { profile, idempotencyKey },
    turn: {
      ...mapped,
      model: modelSelection.request.modelChange.model,
      previousRun,
      turnId,
      // Only a turn with a subscription or keyless credential carries its profile.
      ...(profile.model?.metadata?.credentialSource === undefined ? {} : { profile }),
    },
    preserveEnvironment: true,
    existingEnvironmentId: environmentId,
    identity: { sessionId, executionId },
    onAdmission: context.onAdmission,
  })
}

/** A manager whose processes share one journal, one blob directory and one provider. */
async function managerFixture(
  credentialSource?: 'free',
  taskToTurn: (task: unknown, profile: AgentProfile) => AgentTurnInput = (task) => ({
    prompt: String(task),
  }),
) {
  const directory = await mkdtemp(join(tmpdir(), 'released-model-admission-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const profile: AgentProfile = {
    name: 'manager',
    harness: 'opencode',
    model: {
      provider: 'fixture',
      default: REGISTERED,
      ...(credentialSource && { metadata: { credentialSource } }),
    },
  }
  const path = join(directory, 'spawn-journal.jsonl')
  const seed = new FileSpawnJournal(path)
  await seed.beginTree(ROOT, at)
  await seed.appendEvent(ROOT, {
    kind: 'spawned',
    id: OWNER,
    parent: ROOT,
    label: OWNER,
    runtime: 'cli',
    budget: { maxIterations: 1_000, maxTokens: 1_000_000 },
    seq: 0,
    at,
  })
  const dispatched: Dispatch[] = []
  const operator = { model: CHOSEN }

  /** One Runtime process: it holds only what the journal, the blobs and the provider keep. */
  const openProcess = async () => {
    const journal = new FileSpawnJournal(path)
    const blobs = new FileResultBlobStore(join(directory, 'blobs'))
    const provider = selectingProvider(join(directory, 'provider.json'), dispatched, operator)
    const { signal } = new AbortController()
    const scope = { signal, budget: {} } as unknown as Scope<unknown>
    let diesAt: string | undefined
    const durable: SpawnJournal = {
      loadTree: (root) => journal.loadTree(root),
      beginTree: (root, time) => journal.beginTree(root, time),
      async appendEvent(root, event) {
        await journal.appendEvent(root, event)
        if (event.kind === 'execution-admitted' && event.admission.phase === diesAt)
          throw new Error('the process ended here')
      },
    }
    registerScopeRetainedOwner(scope, {
      rootId: ROOT,
      nodeId: OWNER,
      journal: durable,
      blobs,
      priorEvents: (await journal.loadTree(ROOT)) ?? [],
      now: () => 0,
    })
    bindScopeRetainedOwnerProvider(scope, provider)
    const context = scopeRetainedOwnerContext(scope)!
    return {
      scope,
      journal,
      provider,
      context,
      dieAt: (phase: 'intent' | 'dispatched') => {
        diesAt = phase
      },
      prepare: (task: string, session?: 'fresh') =>
        prepareScopeRetainedOwnerTask(scope, task, session),
      async run(task: unknown) {
        const executor = providerAsExecutor(provider, { destroyOnSettle: false, taskToTurn })(
          { profile, harness: 'opencode' },
          {
            signal,
            node: { rootId: ROOT, parentId: OWNER, nodeId: OWNER },
            seams: { [retainedExecutorSeamKey]: context },
          },
        )
        const events =
          context.admissions.length > 0
            ? executor.recover!(task, signal)
            : executor.execute(task, signal)
        for await (const _event of events as AsyncIterable<unknown>) {
          // Consume the production executor through its committed result or its failure.
        }
      },
    }
  }
  const rows = async <K extends SpawnEvent['kind']>(kind: K) =>
    ((await new FileSpawnJournal(path).loadTree(ROOT)) ?? []).filter(
      (event): event is Extract<SpawnEvent, { kind: K }> => event.kind === kind,
    )
  const intents = async () =>
    (await rows('execution-admitted')).flatMap(({ admission }) =>
      admission.phase === 'intent' ? [admission] : [],
    )
  return { profile, dispatched, operator, openProcess, rows, intents }
}

it.each([
  ['intent', undefined, 'default'],
  ['dispatched', undefined, 'default'],
  ['intent', 'free', 'default'],
  ['dispatched', 'free', 'default'],
  ['dispatched', undefined, 'profile'],
  ['dispatched', 'free', 'profile'],
] as const)(
  'rejoins a turn on a chosen model that an earlier release admitted up to its %s (credential: %s, %s mapping)',
  async (lastPhase, credentialSource, mapping) => {
    // A caller's own mapping may put anything of the registered profile into the turn.
    const taskToTurn = (task: unknown, registered: AgentProfile): AgentTurnInput =>
      mapping === 'default'
        ? { prompt: String(task) }
        : {
            prompt: `${String(task)}, registered on ${registered.model?.default}`,
            profile: registered,
          }
    const { profile, dispatched, openProcess, rows, intents } = await managerFixture(
      credentialSource,
      taskToTurn,
    )

    const released = await openProcess()
    await released.run(await released.prepare('do the first part'))
    const second = await released.prepare('do the second part')
    released.dieAt(lastPhase)
    await expect(
      startAsReleased(released.provider, profile, released.context, taskToTurn(second, profile)),
    ).rejects.toThrow()
    const written = await intents()
    expect(written).toHaveLength(2)
    // What separates it from an admission of this release: the environment's registered profile.
    expect(written[1]?.requestedProfileDigest).toBe(written[0]?.requestedProfileDigest)
    expect(dispatched).toHaveLength(lastPhase === 'intent' ? 1 : 2)

    const upgraded = await openProcess()
    await upgraded.run(await upgraded.prepare('a new instruction must not replace the open turn'))

    expect(await intents()).toEqual(written)
    expect(await rows('execution-input')).toHaveLength(2)
    expect(await rows('execution-result')).toHaveLength(2)
    expect(await rows('execution-abandoned')).toEqual([])
    // One dispatch of the open turn in all, with the request the earlier release admitted.
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1]).toMatchObject({
      prompt: taskToTurn('do the second part', profile).prompt,
      model: CHOSEN,
      executionId: written[1]?.executionId,
    })
    expect(dispatched[1]?.profile?.model?.default).toBe(
      credentialSource || mapping === 'profile' ? REGISTERED : undefined,
    )

    // A later turn is this release's own: the mapping still reads the registered profile, and the
    // chosen model goes on the turn it returns.
    await upgraded.run(await upgraded.prepare('do the third part'))
    expect(dispatched).toHaveLength(3)
    expect(dispatched[2]).toMatchObject({
      prompt: taskToTurn('do the third part', profile).prompt,
      model: CHOSEN,
    })
    expect(dispatched[2]?.profile?.model?.default).toBe(
      credentialSource || mapping === 'profile' ? CHOSEN : undefined,
    )
  },
)

type Manager = Awaited<ReturnType<Awaited<ReturnType<typeof managerFixture>>['openProcess']>>

/** The newest checkpoint holds the environment, so a pause of the seat gives it back. */
const checkpointed = (manager: Manager, source: AgentExactRunControlRef) =>
  manager.journal.appendEvent(ROOT, {
    kind: 'workspace-checkpoint',
    id: OWNER,
    provider: manager.provider.name,
    environmentId: source.environmentId,
    checkpoint: {
      checkpointId: 'checkpoint-1',
      provider: manager.provider.name,
      source,
      idempotencyKey: 'checkpoint-key',
      requestDigest: canonicalCandidateDigest({ checkpoint: 1 }),
      createdAt: at,
    },
    seq: 1_000,
    at,
  })

/** A pause of the seat whose delete gets no answer, whether or not the environment is gone. */
async function giveBackWithoutAnswer(manager: Manager, gone: boolean) {
  const { get } = manager.provider
  Object.assign(manager.provider, {
    async get(id: string) {
      const environment = await get!(id)
      return (
        environment && {
          ...environment,
          async destroy() {
            if (gone) await environment.destroy!()
            throw new Error('the answer to the delete was lost')
          },
        }
      )
    },
  })
  await expect(releaseScopeRetainedOwnerForSeatPause(manager.scope, at)).rejects.toThrow(
    'the answer to the delete was lost',
  )
  Object.assign(manager.provider, { get })
}

it.each([
  'given back',
  'given back by a second try',
  'given back by a second try, after another choice',
  'given back by a process that ended before it knew',
  'left for a fresh session',
] as const)(
  'keeps a model staged between two turns when the session it was staged in is %s',
  async (how) => {
    const { dispatched, operator, openProcess, rows } = await managerFixture()
    const manager = await openProcess()
    await manager.run(await manager.prepare('do the first part'))
    const [first] = (await rows('execution-admitted')).flatMap(({ admission }) =>
      admission.phase === 'dispatched' ? [admission.controlRef] : [],
    )
    const fresh = how === 'left for a fresh session'
    const chosenAgain = how === 'given back by a second try, after another choice'
    if (!fresh) await checkpointed(manager, first!)
    if (!fresh && how !== 'given back') {
      // The environment is gone all the same, except where the operator still reaches its session.
      await giveBackWithoutAnswer(manager, !chosenAgain)
      if (chosenAgain) operator.model = CHOSEN_LATER
    }
    const ended = how === 'given back by a process that ended before it knew'
    if (!fresh && !ended) await releaseScopeRetainedOwnerForSeatPause(manager.scope, at)
    const next = fresh ? manager : await openProcess()
    if (ended)
      expect(await reconcileScopeRetainedOwnerEnvironment(next.scope)).toMatchObject({
        state: 'lost',
      })
    if (!fresh) {
      expect((await rows('environment-teardown')).at(-1)).toMatchObject({
        environmentId: first!.environmentId,
        destroyed: true,
      })
      // A resumed run takes the committed result first, so what follows is a new turn.
      consumeScopeRetainedOwnerResult(next.scope)
    }
    await next.run(await next.prepare('do the second part', fresh ? 'fresh' : undefined))

    const model = chosenAgain ? CHOSEN_LATER : CHOSEN
    const input = (await rows('execution-input'))[1]
    expect(input?.modelSelection?.request.modelChange.model).toBe(model)
    // The next turn does not continue the first one, so it names no predecessor.
    expect(input).not.toHaveProperty('previousRun')
    expect(dispatched[1]).toMatchObject({ model })
    expect(dispatched[1]?.sessionId).not.toBe(first!.sessionId)
  },
)

it('stays in an environment that ran another turn after its delete failed', async () => {
  const { openProcess, rows } = await managerFixture()
  const manager = await openProcess()
  const runs = async () =>
    (await rows('execution-admitted')).flatMap(({ admission }) =>
      admission.phase === 'dispatched' ? [admission.controlRef] : [],
    )
  await manager.run(await manager.prepare('do the first part'))
  const [first] = await runs()
  await checkpointed(manager, first!)
  await giveBackWithoutAnswer(manager, false)
  expect((await rows('environment-teardown')).map((row) => row.destroyed)).toEqual([false])
  await manager.run(await manager.prepare('do the second part'))
  expect((await runs()).map((run) => run.environmentId)).toEqual([
    first!.environmentId,
    first!.environmentId,
  ])

  Object.assign(manager.provider, {
    get: async () => {
      throw new Error('the lookup failed')
    },
  })
  // The work since the checkpoint is in that environment, so one failed lookup must not retire it.
  expect((await reconcileScopeRetainedOwnerEnvironment(manager.scope)).state).toBe('unknown')
  expect(await rows('environment-teardown')).toHaveLength(1)
})
