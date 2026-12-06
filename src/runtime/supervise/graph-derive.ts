import type { AgentProfile } from '@tangle-network/agent-interface'
import { contentAddress } from '../../durable/content-address'
import type {
  DerivationClaimOutcome,
  DerivationDone,
  DerivationHeldClaim,
  DerivationInput,
  DerivationJson,
  DerivationLedger,
  DerivationRequest,
} from '../../durable/derive'
import { ValidationError } from '../../errors'
import { assertJsonData } from '../../json-data'
import type { MakeWorkerAgent, WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { resolveJsonPointer } from '../../mcp/tools/coordination-map-routing'
import { isRuntimeCheckFactory, runtimeCheckFactory } from './flow-brain'
import type { AgentGraph, RunGraphOptions } from './graph'
import { isStoredGraphCheck } from './graph-file-schema'
import {
  attestRuntimeOwnedNoProviderDispatch,
  inheritRuntimeOwnedExecutorAttestation,
  prepareRuntimeOwnedExecutor,
  runtimeOwnedExecutorProviderEvidence,
} from './materialization'
import { retainedExecutorContext } from './retained-executor'
import { executionSeatStages } from './seat-chain'
import { isExternalSupervisor } from './supervise-profile-admission'
import { declaredRuntimeToolNames } from './supervisor-agent-profile'
import type { AgentSpec, Executor, ExecutorContext, ExecutorFactory, ExecutorResult } from './types'
import { type WorkerSlotYield, workerSlotSeamKey } from './worker-slots'

/**
 * A node that memoizes through the run's derivation ledger (`RunGraphOptions.derivations`). Its
 * key is the node's identity (its pinned profile or check command, the backend that runs it, the
 * run's deliverable, `code` and `salt`), its task and `params`; a key any run already published
 * replays its result without running the node. Only the JSON result replays: files the node
 * wrote in a workspace do not. Do not declare `derive` on a node whose result depends on files
 * another node writes during the run: no static field can name them, so a hit would replay a
 * verdict on files it never read. Name other dependencies, such as the version of the harness
 * CLI or a fixed script, in `code`, `salt` or `params`.
 */
export interface GraphNodeDerive {
  /** `sha256:<hex>` of code the node runs that its profile or command does not show, such as a
   *  script it calls. A new digest recomputes. */
  readonly code?: string
  /** Any string; changing it recomputes the node under the same profile and model. */
  readonly salt?: string
  /** JSON parameters that belong to the key. */
  readonly params?: Readonly<Record<string, unknown>>
  /** Marks a node that observes the world: the window it observed, such as a date. The same
   *  window replays; a new one recomputes. */
  readonly freshness?: unknown
}

/** The run's derive nodes, wrapped around whatever leaf the run builds for them. @internal */
export interface GraphDeriveNodes {
  readonly names: ReadonlyArray<string>
  wrap(
    leaf: ReturnType<MakeWorkerAgent>,
    profile: AgentProfile,
    spawn: WorkerSpawnContext,
  ): ReturnType<MakeWorkerAgent>
}

const SHA256 = /^sha256:[0-9a-f]{64}$/
const declarationKeys = new Set(['code', 'salt', 'params', 'freshness'])
/** A node result above this many bytes is published as an object, not inline. */
const INLINE_RESULT_BYTES = 64 * 1024
const OUT_OBJECT = 'out.json'

/** Refuse a malformed declaration with the node it belongs to. */
export function assertGraphNodeDerive(id: string, derive: unknown): void {
  const fail = (message: string): never => {
    throw new ValidationError(`runGraph: derive of node ${id} ${message}`)
  }
  if (typeof derive !== 'object' || derive === null || Array.isArray(derive))
    fail('must be an object')
  const declaration = derive as Record<string, unknown>
  for (const key of Object.keys(declaration))
    if (!declarationKeys.has(key)) fail(`has unknown key ${key}`)
  if (declaration.code !== undefined && !SHA256.test(String(declaration.code)))
    fail('code must be sha256:<64 hex>')
  if (declaration.salt !== undefined && typeof declaration.salt !== 'string')
    fail('salt must be a string')
  if (declaration.params !== undefined) {
    if (
      typeof declaration.params !== 'object' ||
      declaration.params === null ||
      Array.isArray(declaration.params)
    )
      fail('params must be an object')
    assertJsonData(declaration.params, `runGraph: derive of node ${id} params`)
  }
  if ('freshness' in declaration) {
    if (declaration.freshness === undefined || declaration.freshness === null)
      fail('freshness must be a JSON value')
    assertJsonData(declaration.freshness, `runGraph: derive of node ${id} freshness`)
  }
}

/**
 * Bind a flow graph's derive nodes to the run's ledger. Each spawn of one decides before Scope reads
 * its materialization: a published key replays as an executor that dispatches nothing and spends
 * nothing, journaling the hit as execution evidence; a key it claims runs the node's own executor
 * and publishes its result when it settles usable; a key another holder runs is awaited with the
 * worker slot given back. Only the run's own nodes declare derive; a maps item graph's do not.
 */
export function bindGraphDeriveNodes(
  graph: AgentGraph,
  options: RunGraphOptions,
): GraphDeriveNodes | undefined {
  const declared = new Map(
    graph.nodes.flatMap((node) => (node.derive === undefined ? [] : ([[node.id, node]] as const))),
  )
  const refuseNested = (edges: AgentGraph['edges']): void => {
    for (const edge of edges) {
      if (edge.kind !== 'maps' || edge.graph === undefined) continue
      const nested = edge.graph.nodes.find((node) => node.derive !== undefined)
      if (nested !== undefined)
        throw new ValidationError(
          `runGraph: node ${nested.id} of a maps item graph declares derive; only the graph's own nodes do`,
        )
      refuseNested(edge.graph.edges)
    }
  }
  refuseNested(graph.edges)
  if (declared.size === 0) return undefined
  const ledger = options.derivations
  if (ledger === undefined)
    throw new ValidationError('runGraph: derive nodes need RunGraphOptions.derivations')
  if (graph.entry === undefined)
    throw new ValidationError('runGraph: derive nodes run only in a flow graph (one with entry)')
  for (const [id, node] of declared) assertGraphNodeDerive(id, node.derive)
  // Every element a maps edge fans out over publishes as a part of its source's result, so the
  // lineage of an item reaches the node whose list it came from.
  const pointersOf = new Map<string, string[]>()
  for (const edge of graph.edges)
    if (edge.kind === 'maps')
      pointersOf.set(edge.from, [...(pointersOf.get(edge.from) ?? []), edge.pointer])
  for (const [id, node] of declared) {
    if (node.check !== undefined) continue
    // A node with coordination tools or execution seats runs on the managed driver path, which
    // builds no leaf executor for the ledger to decide around.
    if (
      declaredRuntimeToolNames(node.profile).length > 0 ||
      (isExternalSupervisor(node.profile) &&
        executionSeatStages(node.profile, options.useProfilePrimarySeat) !== undefined)
    )
      throw new ValidationError(
        `runGraph: derive node ${id} runs as a managed node (coordination tools or execution seats); derive memoizes leaf nodes only`,
      )
  }
  // A resumed spawn continues the session of the node's previous spawn, which a hit never starts.
  for (const edge of graph.edges) {
    if ((edge as { continuity?: unknown }).continuity !== 'resume') continue
    const to = (edge as { to?: unknown }).to
    for (const target of Array.isArray(to) ? to : [to])
      if (typeof target === 'string' && declared.has(target))
        throw new ValidationError(
          `runGraph: derive node ${target} is the target of a continuity: 'resume' edge; a hit starts no session to resume`,
        )
  }
  const trigger = options.trigger
  const runId = options.runId ?? options.runContext?.runId
  // What runs a node beside its profile, and the check whose verdict a hit replays. A function's
  // source stands for its code; data it closes over is the author's to name in `salt` or `params`.
  const deliverable = graph.deliverable as Partial<AgentGraph['deliverable']>
  const runIdentity = contentAddress({
    backend: options.backend?.backend ?? (options.makeLeafAgent === undefined ? null : 'caller'),
    deliverable: {
      checkRef: deliverable.checkRef ?? null,
      command: deliverable.command ?? null,
      when: deliverable.when ?? null,
      describe: deliverable.describe ?? null,
      // A stored graph builds its check from the data above, so its source adds nothing.
      check: isStoredGraphCheck(deliverable.check) ? 'stored' : sourceOf(deliverable.check),
      checkState: sourceOf(deliverable.checkState),
      requireSubmission: deliverable.requireSubmission ?? null,
      feedback: deliverable.feedback ?? null,
      sealed: deliverable.sealed ?? null,
    },
    resolveDeliverable: sourceOf(options.resolveDeliverable),
  })
  // The derivation that produced a node's result in this run, by node and result digest: an
  // input edge that carries that result names it, so lineage follows provenance, not equal bytes.
  const producers = new Map<string, string>()
  const producerOf = (node: string, digest: string) => producers.get(`${node}\n${digest}`)

  const wrap: GraphDeriveNodes['wrap'] = (leaf, profile, spawn) => {
    const id = profile.name as string
    const node = declared.get(id)
    if (node === undefined) throw new ValidationError(`runGraph: ${id} is not a derive node`)
    const declaration = node.derive as GraphNodeDerive
    const spec = (leaf as { executorSpec?: AgentSpec }).executorSpec
    const byo = spec?.executor
    const inner: ExecutorFactory<unknown> | undefined =
      spec?.executorFactory ?? (byo === undefined ? undefined : () => byo)
    if (spec === undefined || inner === undefined)
      throw new ValidationError(
        `runGraph: derive node ${id} needs a leaf with an executor or executorFactory`,
      )
    const executorFactory: ExecutorFactory<unknown> = (factorySpec, context) => {
      const executor = inner(factorySpec, context)
      // The executor that would run the node is part of what it computes.
      const request = derivationRequest(id, profile, node.check, declaration, spawn, trigger, {
        executor: { run: runIdentity, harness: spec.harness ?? null, runtime: executor.runtime },
        producerOf,
      })
      return derivedExecutor(ledger, request, executor, context, {
        runRef: `${runId ?? 'run'}/${id}`,
        pointers: pointersOf.get(id) ?? [],
        task: spawn.task,
        produced: (key, out) => producers.set(`${id}\n${contentAddress(out ?? null)}`, key),
      })
    }
    return {
      ...leaf,
      executorSpec: {
        ...spec,
        executorFactory: isRuntimeCheckFactory(spec.executorFactory)
          ? runtimeCheckFactory(executorFactory)
          : executorFactory,
      },
    } as ReturnType<MakeWorkerAgent>
  }
  return { names: [...declared.keys()], wrap }
}

/** The ledger request of one spawn: the node's identity, its task's parts and its params. */
function derivationRequest(
  id: string,
  profile: AgentProfile,
  check: AgentGraph['nodes'][number]['check'],
  declaration: GraphNodeDerive,
  spawn: WorkerSpawnContext,
  trigger: RunGraphOptions['trigger'],
  context: {
    readonly executor: DerivationJson
    readonly producerOf: (node: string, digest: string) => string | undefined
  },
): DerivationRequest {
  const model = profile.model?.default
  const codeDigest = contentAddress({
    node: id,
    ...(check === undefined ? { profile } : { check }),
    executor: context.executor,
    code: declaration.code ?? null,
    // Without a model the salt has no model to ride on, so it changes the code identity.
    ...(model === undefined && declaration.salt !== undefined ? { salt: declaration.salt } : {}),
  })
  const params = {
    ...(declaration.params ?? {}),
    ...(declaration.freshness === undefined ? {} : { freshness: declaration.freshness }),
  } as DerivationJson
  return {
    transform: {
      id: `graph-node:${id}`,
      codeDigest,
      kind:
        declaration.freshness !== undefined
          ? 'observation'
          : check !== undefined
            ? 'code'
            : 'agent',
      ...(model === undefined
        ? {}
        : {
            model: {
              id: model,
              ...(declaration.salt === undefined ? {} : { salt: declaration.salt }),
            },
          }),
    },
    // A check command reads the trigger beside its task; an agent sees only its task.
    inputs: taskInputs(spawn, check === undefined ? undefined : trigger, context.producerOf),
    ...(Object.keys(params as object).length === 0 ? {} : { params }),
  }
}

/**
 * A spawn's task as input edges. `task` is the whole task, which keys the derivation; the other
 * edges name the settled results it carries, so lineage reaches the nodes that produced them. A
 * map join's task names its source worker, which differs per run, so that field is left out.
 */
function taskInputs(
  spawn: WorkerSpawnContext,
  trigger: RunGraphOptions['trigger'],
  producerOf: (node: string, digest: string) => string | undefined,
): DerivationInput[] {
  let task = spawn.task
  if (spawn.map?.role === 'join' && task && typeof task === 'object' && !Array.isArray(task)) {
    const { source: _source, ...rest } = task as Record<string, unknown>
    task = rest
  }
  const inputs: DerivationInput[] = [{ name: 'task', digest: contentAddress(task ?? null) }]
  if (trigger !== undefined) inputs.push({ name: 'trigger', digest: contentAddress(trigger) })
  if (!task || typeof task !== 'object' || Array.isArray(task)) return inputs
  const { from, evidence, results } = task as {
    from?: unknown
    evidence?: unknown
    results?: unknown
  }
  const upstream = (name: string, node: string, result: unknown): DerivationInput => {
    const digest = contentAddress(result ?? null)
    const from = producerOf(node, digest)
    return { name, digest, ...(from === undefined ? {} : { from }) }
  }
  if (from && typeof from === 'object' && 'node' in from && 'result' in from) {
    const node = String((from as { node: unknown }).node)
    inputs.push(upstream(`from:${node}`, node, (from as { result: unknown }).result))
  }
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence))
    for (const [node, result] of Object.entries(evidence))
      if (!inputs.some((input) => input.name === `from:${node}`))
        inputs.push(upstream(`evidence:${node}`, node, result))
  if (spawn.map?.role === 'join' && Array.isArray(results))
    for (const entry of results as Array<{ index?: unknown; result?: unknown }>)
      if (Number.isSafeInteger(entry?.index))
        inputs.push({ name: `result:${entry.index}`, digest: contentAddress(entry.result ?? null) })
  return inputs
}

/** What a derive node does for one spawn, decided before Scope reads its attestation. */
type Decision =
  | { readonly kind: 'hit'; readonly artifact: ExecutorResult<unknown>; readonly key: string }
  | { readonly kind: 'held'; readonly claim: DerivationHeldClaim }
  | { readonly kind: 'unmemoized' }

/**
 * Wrap a node's executor. Until the decision every member reads through to the inner executor,
 * which has not run; after a hit it stays unexecuted, so its observers report nothing ran.
 */
function derivedExecutor(
  ledger: DerivationLedger,
  request: DerivationRequest,
  inner: Executor<unknown>,
  context: ExecutorContext,
  binding: {
    readonly runRef: string
    readonly pointers: readonly string[]
    readonly task: unknown
    /** Record that `key` produced this node's `out` in this run. */
    readonly produced: (key: string, out: unknown) => void
  },
): Executor<unknown> {
  let decision: Decision | undefined
  const slot = context.seams[workerSlotSeamKey] as WorkerSlotYield | undefined
  const decide = async (): Promise<Decision> => {
    let outcome: DerivationClaimOutcome = await ledger.claim(request, {
      signal: context.signal,
      runRef: binding.runRef,
    })
    if (outcome.status === 'pending') {
      // Another holder computes this key: wait for it without holding a worker slot, and take the
      // slot back once the outcome is final, not on every heartbeat of the holder.
      slot?.pause()
      try {
        while (outcome.status === 'pending') {
          await outcome.ready(context.signal)
          outcome = await outcome.resume()
        }
      } finally {
        const resumed = slot?.resume()
        // An aborted child never runs, so it does not wait to take a slot back.
        if (context.signal.aborted) resumed?.catch(() => undefined)
        else await resumed
      }
    }
    if (outcome.status === 'done') {
      const artifact = await replay(outcome)
      binding.produced(outcome.key, artifact.out)
      return { kind: 'hit', artifact, key: outcome.key }
    }
    if (outcome.status === 'claimed') return { kind: 'held', claim: outcome }
    // A key another ledger user failed stickily is not this node's to replay: run it unmemoized.
    return { kind: 'unmemoized' }
  }
  const replay = async (done: DerivationDone): Promise<ExecutorResult<unknown>> => {
    const stored = done.result as { readonly out?: unknown; readonly object?: string }
    let out = stored.out
    if (stored.object !== undefined) {
      const object = done.outputs.find((output) => output.name === stored.object)
      if (object === undefined) throw new Error(`derivation ${done.key} lost its ${stored.object}`)
      out = JSON.parse(new TextDecoder().decode(await ledger.readObject(object)))
    }
    const detail = (done.record.detail ?? {}) as {
      readonly verdict?: ExecutorResult<unknown>['verdict']
      readonly outputFormat?: 'json'
    }
    return {
      out,
      outRef: contentAddress(out),
      ...(detail.verdict === undefined ? {} : { verdict: detail.verdict }),
      ...(detail.outputFormat === undefined ? {} : { outputFormat: detail.outputFormat }),
      spent: {
        iterations: 0,
        tokens: { input: 0, output: 0 },
        tokensKnown: true,
        usd: 0,
        usdKnown: true,
        ms: 0,
      },
    }
  }
  const evidence = (record: Record<string, unknown>) =>
    retainedExecutorContext(context)?.onEvidence?.({
      derivation: { ...record, task: contentAddress(binding.task ?? null) },
    })
  /** Publish a usable settle. The node's result stands whatever the ledger answers: a refused or
   *  failed publish is journaled beside it and the next run computes the key again. */
  const publish = async (claim: DerivationHeldClaim, artifact: ExecutorResult<unknown>) => {
    try {
      const published = await publishSettle(claim, artifact)
      if (published === 'done') binding.produced(claim.key, artifact.out)
      await evidence({ key: claim.key, hit: false, fence: claim.fence, published })
    } catch (error) {
      await claim.release().catch(() => undefined)
      await evidence({
        key: claim.key,
        hit: false,
        fence: claim.fence,
        published: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const publishSettle = async (
    claim: DerivationHeldClaim,
    artifact: ExecutorResult<unknown>,
  ): Promise<string> => {
    const usable = artifact.outcome?.success !== false && artifact.verdict?.valid !== false
    const detail = {
      ...(artifact.verdict === undefined ? {} : { verdict: artifact.verdict }),
      ...(artifact.outputFormat === undefined ? {} : { outputFormat: artifact.outputFormat }),
    }
    if (!usable || !isJson(artifact.out) || !isJson(detail)) {
      await claim.release()
      return usable ? 'not-json' : 'unusable'
    }
    const served = runtimeOwnedExecutorProviderEvidence(inner)
    const bytes = new TextEncoder().encode(JSON.stringify(artifact.out))
    const outcome = await claim.run(async ({ putObject }) => {
      const result: DerivationJson =
        bytes.byteLength <= INLINE_RESULT_BYTES
          ? { out: artifact.out as DerivationJson }
          : { object: (await putObject(OUT_OBJECT, bytes)).name }
      return {
        result,
        detail: detail as DerivationJson,
        // The node's output by its own digest, as the next node's task carries it.
        parts: [
          { name: 'out', digest: contentAddress(artifact.out) },
          ...partsOf(artifact.out, binding.pointers),
        ],
        ...(served?.status === 'known' && served.models.length > 0
          ? { servedModel: served.models.at(-1) as string }
          : {}),
        ...(artifact.spent.usdKnown === false ? {} : { cost: artifact.spent.usd }),
      }
    })
    return outcome.status
  }

  const execute = (task: unknown, signal: AbortSignal) => {
    const settled = decision
    if (settled === undefined)
      throw new ValidationError('runGraph: a derive node executed before its decision')
    if (settled.kind === 'hit') {
      return (async () => {
        await evidence({ key: settled.key, hit: true })
        return settled.artifact
      })()
    }
    if (contentAddress(task ?? null) !== contentAddress(binding.task ?? null))
      throw new ValidationError('runGraph: a derive node ran another task than it was keyed by')
    const ran = inner.execute(task, signal)
    const claim = settled.kind === 'held' ? settled.claim : undefined
    if (isAsyncIterable(ran)) {
      return (async function* () {
        let finished = false
        try {
          yield* ran
          finished = true
        } finally {
          if (claim !== undefined) {
            if (finished) await publish(claim, inner.resultArtifact())
            else await claim.release()
          }
        }
      })()
    }
    return ran.then(
      async (artifact) => {
        if (claim !== undefined) await publish(claim, artifact)
        return artifact
      },
      async (error: unknown) => {
        await claim?.release()
        throw error
      },
    )
  }

  // Every other member reads through to the inner executor, bound to it.
  const wrapper = new Proxy(inner, {
    get(target, property) {
      if (property === 'execute') return execute
      if (property === 'resultArtifact')
        return () => (decision?.kind === 'hit' ? decision.artifact : target.resultArtifact())
      if (property === 'teardown')
        return async (grace: Parameters<Executor<unknown>['teardown']>[0]) => {
          // A claim that never ran is given back; its key stays claimable.
          if (decision?.kind === 'held') await decision.claim.release().catch(() => undefined)
          return target.teardown(grace)
        }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const prepared = decide().then((made) => {
    decision = made
    if (made.kind === 'hit') attestRuntimeOwnedNoProviderDispatch(wrapper)
    else inheritRuntimeOwnedExecutorAttestation(inner, wrapper)
  })
  return prepareRuntimeOwnedExecutor(wrapper, prepared)
}

/** Each element of a list a maps edge fans out over, by digest. */
function partsOf(out: unknown, pointers: readonly string[]) {
  const parts: Array<{ name: string; digest: string }> = []
  for (const [edge, pointer] of pointers.entries()) {
    const found = resolveJsonPointer(out, pointer)
    if (!found.found || !Array.isArray(found.value)) continue
    for (const [index, item] of found.value.entries())
      parts.push({ name: `item:${edge}/${index}`, digest: contentAddress(item ?? null) })
  }
  return parts
}

/** A function's source as the identity of the code it runs; absent is null. */
function sourceOf(value: unknown): string | null {
  return typeof value === 'function' ? String(value) : null
}

function isJson(value: unknown): boolean {
  try {
    assertJsonData(value, 'derive')
    return true
  } catch {
    return false
  }
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AsyncIterable<T>)[Symbol.asyncIterator] === 'function'
  )
}
