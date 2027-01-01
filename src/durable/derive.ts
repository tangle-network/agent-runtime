import { createHash, randomUUID } from 'node:crypto'
import type { AgentCandidateArtifactRef } from '@tangle-network/agent-interface'
import type { AgentCandidateOutputArtifactPort } from '../candidate-execution/types'
import { jsonDataProblem } from '../json-data-problem'
import { contentAddress } from './content-address'
import type {
  DerivationClosureOptions,
  DerivationEdge,
  DerivationInputRole,
  DerivationOutputRow,
  DerivationStore,
  StoredDerivation,
} from './derive-store'

/** JSON data as the ledger stores it. */
export type DerivationJson =
  | null
  | boolean
  | number
  | string
  | readonly DerivationJson[]
  | { readonly [key: string]: DerivationJson }

/**
 * What a transform is. `code` and `agent` are deterministic up to their code and inputs, `model`
 * names the model it calls, and `observation` reads the world, so its params name the freshness
 * window it observed (`params.freshness`): the same window replays, a new one recomputes.
 */
export type DerivationTransformKind = 'code' | 'model' | 'agent' | 'observation'

export interface DerivationTransform {
  /** Stable name of the transform, e.g. `transcribe` or `graph-node:collate`. */
  readonly id: string
  /** `sha256:<hex>` of the transform's code, prompt and configuration. A new digest is a new
   *  transform: every derivation keyed under the old one stays as it was. */
  readonly codeDigest: string
  readonly kind: DerivationTransformKind
  /** The model the transform calls; required for `model`. `salt` forces a recompute under the
   *  same model id, for a provider that changed what the id serves. */
  readonly model?: { readonly id: string; readonly salt?: string }
}

export interface DerivationInput {
  /** The input's name within the transform. Names are unique within one request. */
  readonly name: string
  /** `sha256:<hex>` content digest of the input. */
  readonly digest: string
  /** Default `uses`. */
  readonly role?: DerivationInputRole
  /** The key of the derivation that produced this input, when the caller knows it. It is not part
   *  of the key: it records provenance, so a lineage closure follows this producer and not every
   *  derivation that published the same digest. The first claimant's provenance is kept: a
   *  closure follows the chain whose computation ran, not every chain that replayed its result. */
  readonly from?: string
}

export interface DerivationRequest {
  readonly transform: DerivationTransform
  readonly inputs: readonly DerivationInput[]
  /** JSON parameters; part of the key. Observations carry `freshness` here. */
  readonly params?: DerivationJson
}

/** A bulk output written to the ledger's object store under the running fence. */
export interface DerivationObject {
  readonly name: string
  readonly digest: string
  readonly byteLength: number
  readonly ref: AgentCandidateArtifactRef
}

export interface DerivationRunContext {
  readonly key: string
  /** The fence this holder owns. A stale holder's publish is refused. */
  readonly fence: number
  /** 1 on the first try, counting transient retries under this fence. */
  readonly attempt: number
  /** Aborts when this holder loses its lease or the caller aborts. */
  readonly signal: AbortSignal
  /** Store `bytes` in the ledger's object store as output `name`. Invisible until publish. */
  putObject(name: string, bytes: Uint8Array): Promise<DerivationObject>
}

export interface DerivationRunResult {
  /** Small JSON result kept inline in the ledger; its digest is output `result`. */
  readonly result: DerivationJson
  /** The model the provider says served the call, as echoed by the provider. */
  readonly servedModel?: string
  /** Cost of the computation in USD, when known. */
  readonly cost?: number
  /** Extra JSON evidence kept in the record. */
  readonly detail?: DerivationJson
  /** Digests of parts of `result` that a reader may take alone, such as each element of a list a
   *  later step fans out over. They publish as outputs so lineage follows a reader of one part. */
  readonly parts?: ReadonlyArray<{ readonly name: string; readonly digest: string }>
}

export type DerivationRun = (context: DerivationRunContext) => Promise<DerivationRunResult>

/**
 * The caller passed the ledger something invalid: a malformed request, option or object name.
 * `code` is `'validation'`, as on agent-eval's `ValidationError`, which this class does not extend:
 * the `/derive` entry loads no agent-eval code.
 */
export class DerivationValidationError extends Error {
  readonly code = 'validation' as const
  constructor(message: string) {
    super(message)
    this.name = 'DerivationValidationError'
  }
}

/** `transient` retries and never makes a key sticky; `input` is sticky: the same key fails the
 *  same way; `budget-refused` releases the key without computing it. */
export type DerivationFailureKind = 'transient' | 'input' | 'budget-refused'

/** Throw from a transform to classify its failure. Anything else thrown is `transient`. */
export class DerivationFailure extends Error {
  readonly kind: DerivationFailureKind
  readonly errorClass: string
  constructor(
    kind: DerivationFailureKind,
    errorClass: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'DerivationFailure'
    this.kind = kind
    this.errorClass = errorClass
  }
}

export interface DerivationFailureRecord {
  readonly kind: DerivationFailureKind
  readonly errorClass: string
  readonly message: string
  readonly attempts: number
  readonly at: string
}

/** What the ledger records about the computation that published a key. */
export interface DerivationRecord {
  readonly transform: {
    readonly id: string
    readonly kind: DerivationTransformKind
    readonly codeDigest: string
    readonly model?: { readonly id: string; readonly salt?: string }
  }
  readonly fence: number
  readonly attempts: number
  readonly startedAt: string
  readonly finishedAt: string
  readonly servedModel?: string
  readonly cost?: number
  readonly runRef?: string
  readonly detail?: DerivationJson
}

export interface DerivationDone {
  readonly status: 'done'
  readonly key: string
  /** True when the ledger replayed a published derivation instead of computing it here. */
  readonly hit: boolean
  readonly result: DerivationJson
  readonly resultDigest: string
  /** Every visible output, the inline result included. */
  readonly outputs: readonly DerivationOutputRow[]
  readonly record: DerivationRecord
  /** How many times this caller computed the key and had its publish refused, because a
   *  successor took the key over or because the holder outlived its lease and fenced itself. */
  readonly fencedAttempts: number
}

export interface DerivationFailed {
  readonly status: 'failed'
  readonly key: string
  readonly hit: boolean
  /** True for an `input` failure, which every later call replays. */
  readonly sticky: boolean
  readonly failure: DerivationFailureRecord
}

export interface DerivationBudgetRefused {
  readonly status: 'budget-refused'
  readonly key: string
  readonly failure: DerivationFailureRecord
}

/** Another holder runs the key. Await `ready` without holding a worker, then `resume`. */
export interface DerivationPending<T> {
  readonly status: 'pending'
  readonly key: string
  /** Resolves when the key may have moved: published, failed, released or past its lease. */
  ready(signal?: AbortSignal): Promise<void>
  resume(): Promise<T>
}

export type DerivationOutcome =
  | DerivationDone
  | DerivationFailed
  | DerivationBudgetRefused
  | DerivationPending<DerivationOutcome>

/** This caller's publish was refused: another holder took the key over after its lease. */
export interface DerivationSuperseded {
  readonly status: 'superseded'
  readonly key: string
  readonly fence: number
}

/** A claim this caller holds. Its lease is kept alive until `run` or `release` ends it. */
export interface DerivationHeldClaim {
  readonly status: 'claimed'
  readonly key: string
  readonly fence: number
  /** Compute, publish and end the claim. */
  run(
    run: DerivationRun,
  ): Promise<DerivationDone | DerivationFailed | DerivationBudgetRefused | DerivationSuperseded>
  /** Give the key back unpublished, not sticky. */
  release(): Promise<void>
}

export type DerivationClaimOutcome =
  | DerivationDone
  | DerivationFailed
  | DerivationHeldClaim
  | DerivationPending<DerivationClaimOutcome>

export interface DerivationCallOptions {
  /** `await` (default) waits for another holder; `yield` returns a pending handle instead. */
  readonly wait?: 'await' | 'yield'
  readonly signal?: AbortSignal
  /** Who asked, recorded with the derivation, e.g. `<runId>/<nodeId>`. */
  readonly runRef?: string
}

export interface DerivationLineage {
  /** The input edges of `key`. */
  inputsOf(key: string): Promise<DerivationEdge[]>
  /** The derivations that read `digest`. */
  readersOf(digest: string, options?: DerivationClosureOptions): Promise<DerivationEdge[]>
  /** The visible outputs of `key`. */
  outputsOf(key: string): Promise<DerivationOutputRow[]>
  /** The published derivations that output `digest`. */
  producersOf(digest: string): Promise<string[]>
  /** Every derivation reachable from `digest` through inputs and published outputs. */
  descendantsOf(digest: string, options?: DerivationClosureOptions): Promise<string[]>
  /** Every published derivation whose output `key` read, transitively. */
  ancestorsOf(key: string, options?: DerivationClosureOptions): Promise<string[]>
}

export interface DerivationLedger {
  /** The content address of a request: what `derive` keys it by. */
  key(request: DerivationRequest): string
  /** Replay `request` if published, else compute it exactly once across every process. */
  derive(
    request: DerivationRequest,
    run: DerivationRun,
    options?: DerivationCallOptions,
  ): Promise<DerivationOutcome>
  /** Two-phase form of `derive`: decide hit, hold or wait before running anything. */
  claim(
    request: DerivationRequest,
    options?: Omit<DerivationCallOptions, 'wait'>,
  ): Promise<DerivationClaimOutcome>
  read(key: string): Promise<StoredDerivation | undefined>
  /** The bytes of an object output, checked against its digest. */
  readObject(output: DerivationOutputRow): Promise<Uint8Array>
  /** Make a key that failed stickily claimable again, so the next `derive` computes it. False when
   *  the key is not `failed`. For a failure whose cause was outside the key, such as a fixed
   *  vendor fault; a changed transform takes a new code digest instead. */
  reopen(key: string): Promise<boolean>
  readonly lineage: DerivationLineage
  /** Stop listening for other processes' notifications. */
  close(): Promise<void>
}

export interface DerivationRetryPolicy {
  /** Tries per claim, the first included. Default 3. */
  readonly attempts?: number
  /** Backoff before the second try, doubled per try. Default 500. */
  readonly baseMs?: number
  /** Backoff cap. Default 30000. */
  readonly maxMs?: number
}

export interface DerivationLedgerOptions {
  readonly store: DerivationStore
  /** Where `putObject` writes bulk outputs. Without it a transform can publish only its result.
   *  The port must address objects by content, as `createPrivateCasArtifactPort` does: every
   *  object of a key, and every holder's attempt, is put under the same execution id, so a port
   *  that locates by execution id lets one overwrite another. `readObject` checks the bytes. */
  readonly objects?: AgentCandidateOutputArtifactPort
  /** A holder whose process stops heartbeating for this long may be taken over. Default 30000.
   *  The heartbeat proves the holder's process is alive, not that its transform progresses: a
   *  transform that can hang bounds itself with the call's `signal`, such as
   *  `AbortSignal.timeout`, which releases the key when it fires. */
  readonly leaseMs?: number
  /** Heartbeat interval; at most a third of the lease. Default `leaseMs / 3`. */
  readonly heartbeatMs?: number
  /** How often a waiter rereads a key when no notification arrives. Default `leaseMs / 6`. */
  readonly pollMs?: number
  readonly retry?: DerivationRetryPolicy
  /** Largest inline result in UTF-8 bytes. Default 262144. Larger results belong in objects. */
  readonly maxInlineResultBytes?: number
  /** Classify an error a transform threw. Default: a `DerivationFailure`'s kind, else transient. */
  readonly classify?: (error: unknown) => DerivationFailureKind | undefined
  readonly now?: () => Date
}

const SHA256 = /^sha256:[0-9a-f]{64}$/
const OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/
const KINDS: ReadonlySet<string> = new Set(['code', 'model', 'agent', 'observation'])
const ROLES: ReadonlySet<string> = new Set(['uses', 'excludes', 'observes'])

/** The key of a derivation: a content address over its transform, sorted inputs and params. */
export function derivationKey(request: DerivationRequest): string {
  return contentAddress(canonicalRequest(request))
}

function canonicalRequest(request: DerivationRequest) {
  const { transform, inputs, params } = request
  if (typeof transform !== 'object' || transform === null)
    throw new DerivationValidationError('derive: transform is required')
  if (typeof transform.id !== 'string' || transform.id.length === 0 || transform.id.length > 200)
    throw new DerivationValidationError('derive: transform.id must be 1-200 characters')
  if (typeof transform.codeDigest !== 'string' || !SHA256.test(transform.codeDigest))
    throw new DerivationValidationError('derive: transform.codeDigest must be sha256:<64 hex>')
  if (!KINDS.has(transform.kind))
    throw new DerivationValidationError(
      'derive: transform.kind must be code, model, agent or observation',
    )
  const model = transform.model
  if (model !== undefined) {
    if (typeof model.id !== 'string' || model.id.length === 0)
      throw new DerivationValidationError('derive: transform.model.id must be a non-empty string')
    if (model.salt !== undefined && typeof model.salt !== 'string')
      throw new DerivationValidationError('derive: transform.model.salt must be a string')
  } else if (transform.kind === 'model') {
    throw new DerivationValidationError('derive: a model transform must name its model')
  }
  const paramsProblem = params === undefined ? undefined : jsonDataProblem(params)
  if (paramsProblem !== undefined)
    throw new DerivationValidationError(`derive: params: ${paramsProblem}`)
  if (transform.kind === 'observation') {
    const freshness =
      typeof params === 'object' && params !== null && !Array.isArray(params)
        ? (params as Record<string, unknown>).freshness
        : undefined
    if (freshness === undefined || freshness === null)
      throw new DerivationValidationError('derive: an observation must state params.freshness')
  }
  if (!Array.isArray(inputs)) throw new DerivationValidationError('derive: inputs must be an array')
  const names = new Set<string>()
  const edges = inputs.map((input) => {
    if (typeof input.name !== 'string' || input.name.length === 0 || input.name.length > 200)
      throw new DerivationValidationError('derive: input names must be 1-200 characters')
    if (names.has(input.name))
      throw new DerivationValidationError(`derive: input ${input.name} repeats`)
    names.add(input.name)
    if (typeof input.digest !== 'string' || !SHA256.test(input.digest))
      throw new DerivationValidationError(
        `derive: input ${input.name} digest must be sha256:<64 hex>`,
      )
    const role = input.role ?? 'uses'
    if (!ROLES.has(role))
      throw new DerivationValidationError(
        `derive: input ${input.name} role must be uses, excludes or observes`,
      )
    if (input.from !== undefined && (typeof input.from !== 'string' || !SHA256.test(input.from)))
      throw new DerivationValidationError(
        `derive: input ${input.name} from must be a derivation key, sha256:<64 hex>`,
      )
    return { name: input.name, digest: input.digest, role }
  })
  edges.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return {
    derive: 1,
    transform: {
      id: transform.id,
      kind: transform.kind,
      codeDigest: transform.codeDigest,
      model: model === undefined ? null : { id: model.id, salt: model.salt ?? null },
    },
    inputs: edges,
    params: params ?? null,
  }
}

interface Observation {
  readonly fence: number
  readonly pulse: number
  readonly state: string
  readonly since: number
}

/**
 * Open a content-addressed derivation ledger. `derive(request, run)` returns the published
 * result of the same transform over the same inputs and params if any process ever published it,
 * and otherwise computes it once: one holder at a time owns a key under a fence, keeps it alive
 * with heartbeats, and publishes only by compare-and-set on that fence, so a holder that stalled
 * past its lease and was taken over cannot publish. Outputs become visible only with the publish.
 */
export function openDerivationLedger(options: DerivationLedgerOptions): DerivationLedger {
  const { store, objects } = options
  const leaseMs = options.leaseMs ?? 30_000
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 3)
  const pollMs = options.pollMs ?? Math.max(10, Math.floor(leaseMs / 6))
  const attempts = options.retry?.attempts ?? 3
  const baseMs = options.retry?.baseMs ?? 500
  const maxMs = options.retry?.maxMs ?? 30_000
  const maxInline = options.maxInlineResultBytes ?? 262_144
  const now = options.now ?? (() => new Date())
  for (const [name, value, floor] of [
    ['leaseMs', leaseMs, 1],
    ['heartbeatMs', heartbeatMs, 1],
    ['pollMs', pollMs, 1],
    ['retry.attempts', attempts, 1],
    ['retry.baseMs', baseMs, 0],
    ['retry.maxMs', maxMs, 0],
    ['maxInlineResultBytes', maxInline, 1],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < floor)
      throw new DerivationValidationError(
        `derivation ledger ${name} must be an integer of at least ${floor}`,
      )
  }
  if (heartbeatMs * 3 > leaseMs)
    throw new DerivationValidationError(
      'derivation ledger heartbeatMs must be at most a third of leaseMs',
    )

  const waiters = new Map<string, Set<() => void>>()
  let subscription: Promise<(() => Promise<void>) | undefined> | undefined
  const wake = (key: string) => {
    const set = waiters.get(key)
    if (set === undefined) return
    waiters.delete(key)
    for (const resolve of set) resolve()
  }
  /** Start the store's notifications and wait until they flow, or one poll interval at most: a
   *  waiter that reads a key before its LISTEN is active would miss a publish that lands between. */
  const listening = async () => {
    if (store.subscribe === undefined) return
    subscription ??= store.subscribe(wake).catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      subscription,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, pollMs)
      }),
    ])
    clearTimeout(timer)
  }

  /**
   * Arm a wakeup for `key`: it resolves on the key's next notification or after one poll
   * interval. A waiter arms before it reads the key, so a notification that lands while the read
   * is in flight still wakes it.
   */
  const arm = (key: string, signal: AbortSignal | undefined) => {
    let set = waiters.get(key)
    if (set === undefined) {
      set = new Set()
      waiters.set(key, set)
    }
    const armed = set
    let wakeup: () => void = () => undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    const woken = new Promise<void>((resolve, reject) => {
      wakeup = () => resolve()
      if (signal?.aborted) return reject(signal.reason)
      timer = setTimeout(wakeup, pollMs)
      if (signal !== undefined) {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      }
    })
    // An abort while the read is in flight rejects before anything awaits the wakeup.
    woken.catch(() => undefined)
    armed.add(wakeup)
    const disarm = () => {
      clearTimeout(timer)
      if (abort !== undefined) signal?.removeEventListener('abort', abort)
      armed.delete(wakeup)
      if (armed.size === 0 && waiters.get(key) === armed) waiters.delete(key)
    }
    return { woken, disarm }
  }

  /** Resolve once the key leaves the observed running state or its holder stalls past its lease. */
  const ready = async (key: string, seen: Observation, signal: AbortSignal | undefined) => {
    await listening()
    for (;;) {
      const wakeup = arm(key, signal)
      try {
        const row = await store.read(key)
        if (row === undefined || row.state !== 'running') return
        if (row.fence !== seen.fence || row.pulse !== seen.pulse) return
        if (performance.now() - seen.since >= row.leaseMs) return
        await wakeup.woken
      } finally {
        wakeup.disarm()
      }
    }
  }

  const doneOutcome = async (
    row: StoredDerivation,
    hit: boolean,
    fencedAttempts: number,
  ): Promise<DerivationDone> => ({
    status: 'done',
    key: row.key,
    hit,
    result: row.result as DerivationJson,
    resultDigest: row.resultDigest ?? contentAddress(row.result),
    outputs: await store.outputs(row.key),
    record: row.record as DerivationRecord,
    fencedAttempts,
  })

  const failedOutcome = (row: StoredDerivation, hit: boolean): DerivationFailed => ({
    status: 'failed',
    key: row.key,
    hit,
    sticky: true,
    failure: row.failure as DerivationFailureRecord,
  })

  const attemptClaim = async (
    request: DerivationRequest,
    canonical: ReturnType<typeof canonicalRequest>,
    key: string,
    seen: Observation | undefined,
    callOptions: Omit<DerivationCallOptions, 'wait'>,
  ): Promise<DerivationClaimOutcome> => {
    callOptions.signal?.throwIfAborted()
    const owner = randomUUID()
    let row = await store.read(key)
    let fence: number | undefined
    if (row === undefined) {
      const claimed = await store.claim({
        key,
        transformId: canonical.transform.id,
        transformKind: canonical.transform.kind,
        codeDigest: canonical.transform.codeDigest,
        ...(canonical.transform.model === null ? {} : { modelId: canonical.transform.model.id }),
        owner,
        leaseMs,
        at: now().toISOString(),
        inputs: canonical.inputs.map((edge) => {
          const producer = request.inputs.find((input) => input.name === edge.name)?.from
          return producer === undefined ? edge : { ...edge, producer }
        }),
      })
      if (claimed.claimed) fence = claimed.fence
      else row = claimed.current
    }
    if (fence === undefined && row !== undefined) {
      if (row.state === 'done') return doneOutcome(row, true, 0)
      if (row.state === 'failed') return failedOutcome(row, true)
      const stalled =
        row.state === 'running' &&
        seen !== undefined &&
        seen.state === 'running' &&
        seen.fence === row.fence &&
        seen.pulse === row.pulse &&
        performance.now() - seen.since >= row.leaseMs
      if (row.state === 'open' || stalled) {
        fence = await store.takeover({
          key,
          owner,
          state: row.state === 'open' ? 'open' : 'running',
          fence: row.fence,
          pulse: row.pulse,
          leaseMs,
          at: now().toISOString(),
        })
        if (fence === undefined)
          return attemptClaim(request, canonical, key, undefined, callOptions)
      } else {
        const unchanged =
          seen !== undefined &&
          seen.state === row.state &&
          seen.fence === row.fence &&
          seen.pulse === row.pulse
        const observation: Observation = unchanged
          ? seen
          : { fence: row.fence, pulse: row.pulse, state: row.state, since: performance.now() }
        return {
          status: 'pending',
          key,
          ready: (signal) => ready(key, observation, signal),
          resume: () => attemptClaim(request, canonical, key, observation, callOptions),
        }
      }
    }
    if (fence === undefined) throw new Error(`derivation ${key} could not be claimed`)
    return holdClaim(canonical, key, owner, fence, callOptions)
  }

  const holdClaim = (
    canonical: ReturnType<typeof canonicalRequest>,
    key: string,
    owner: string,
    fence: number,
    callOptions: Omit<DerivationCallOptions, 'wait'>,
  ): DerivationHeldClaim => {
    const lost = new AbortController()
    let ended = false
    // A successor holds the key: this holder's fenced writes would all be refused.
    let takenOver = false
    let lastProof = performance.now()
    let beat: Promise<void> = Promise.resolve()
    const write = () => ({ key, fence, owner, at: now().toISOString() })
    const loseLease = (reason: string) => {
      if (!lost.signal.aborted) lost.abort(new Error(`derivation ${key} fence ${fence} ${reason}`))
    }
    const pulse = async (attempt: boolean) => {
      const owned = await store.heartbeat({ ...write(), attempt })
      if (!owned) {
        takenOver = true
        loseLease('was taken over')
      } else lastProof = performance.now()
      return owned
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      timer = setTimeout(() => {
        // A process paused past its lease must assume a successor and stop writing. It sends no
        // heartbeat: one that landed would keep a key nobody computes running for another lease.
        if (performance.now() - lastProof >= leaseMs) return loseLease('outlived its lease')
        beat = pulse(false)
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            if (!ended && !lost.signal.aborted) schedule()
          })
      }, heartbeatMs)
      timer.unref?.()
    }
    schedule()
    const stop = async () => {
      ended = true
      if (timer !== undefined) clearTimeout(timer)
      await beat
    }
    const settle = async (
      state: 'failed' | 'open',
      failure: DerivationFailureRecord | undefined,
    ) => {
      const settled = await store.settle({ ...write(), state, failure })
      wake(key)
      return settled
    }
    /** This holder lost the key: stop its heartbeat and report the refusal. A holder that fenced
     *  itself after outliving its lease gives the key back, in case no successor took it; the
     *  release is a fenced write, refused when one did. */
    const superseded = async (): Promise<DerivationSuperseded> => {
      await stop()
      if (!takenOver) await settle('open', undefined).catch(() => false)
      return { status: 'superseded', key, fence }
    }

    let used = false
    return {
      status: 'claimed',
      key,
      fence,
      async release() {
        if (used) return
        used = true
        await stop()
        if (!takenOver) await settle('open', undefined)
      },
      async run(run) {
        if (used) throw new Error(`derivation ${key} claim was already used`)
        used = true
        const startedAt = now().toISOString()
        // The objects of the current attempt. A retry starts empty: it may write the same names
        // again, and a failed attempt's objects never publish.
        let staged: DerivationObject[] = []
        const signal = callOptions.signal
          ? AbortSignal.any([lost.signal, callOptions.signal])
          : lost.signal
        let attempt = 0
        let output: DerivationRunResult | undefined
        let failure: DerivationFailureRecord | undefined
        try {
          while (output === undefined) {
            attempt += 1
            staged = []
            if (!(await pulse(true))) return superseded()
            const objectsOfAttempt = staged
            try {
              const result = await run({
                key,
                fence,
                attempt,
                signal,
                putObject: (name, bytes) =>
                  stageObject(objects, objectsOfAttempt, key, name, bytes, signal),
              })
              // A code transform returns the same result for the same key, so a malformed one is
              // sticky; a model or agent may return a valid one on the next try.
              const shape = canonical.transform.kind === 'code' ? 'input' : 'transient'
              const checked = checkResult(result, maxInline, shape)
              if (checked.parts?.some((part) => staged.some((object) => object.name === part.name)))
                throw new DerivationFailure(
                  shape,
                  'invalid-result',
                  'derive: a part and an object share a name',
                )
              output = checked
            } catch (error) {
              if (lost.signal.aborted) return superseded()
              if (callOptions.signal?.aborted) throw error
              const kind = classifyFailure(error, options.classify)
              const record = failureRecord(error, kind, attempt, now())
              if (kind === 'transient' && attempt < attempts) {
                await sleep(Math.min(maxMs, baseMs * 2 ** (attempt - 1)), signal).catch(() => {})
                if (lost.signal.aborted) return superseded()
                callOptions.signal?.throwIfAborted()
                continue
              }
              failure = record
              break
            }
          }
          await stop()
          if (failure !== undefined) {
            const sticky = failure.kind === 'input'
            if (!(await settle(sticky ? 'failed' : 'open', failure))) return superseded()
            if (failure.kind === 'budget-refused') return { status: 'budget-refused', key, failure }
            return { status: 'failed', key, hit: false, sticky, failure }
          }
          if (output === undefined) throw new Error(`derivation ${key} ended without a result`)
          const resultDigest = contentAddress(output.result)
          await store.stageOutputs(key, fence, [
            { name: 'result', digest: resultDigest },
            ...(output.parts ?? []),
            ...staged.map((object) => ({
              name: object.name,
              digest: object.digest,
              byteLength: object.byteLength,
              ref: object.ref,
            })),
          ])
          const record: DerivationRecord = {
            transform: {
              id: canonical.transform.id,
              kind: canonical.transform.kind as DerivationTransformKind,
              codeDigest: canonical.transform.codeDigest,
              ...(canonical.transform.model === null
                ? {}
                : {
                    model: {
                      id: canonical.transform.model.id,
                      ...(canonical.transform.model.salt === null
                        ? {}
                        : { salt: canonical.transform.model.salt }),
                    },
                  }),
            },
            fence,
            attempts: attempt,
            startedAt,
            finishedAt: now().toISOString(),
            ...(output.servedModel === undefined ? {} : { servedModel: output.servedModel }),
            ...(output.cost === undefined ? {} : { cost: output.cost }),
            ...(callOptions.runRef === undefined ? {} : { runRef: callOptions.runRef }),
            ...(output.detail === undefined ? {} : { detail: output.detail }),
          }
          const published = await store.publish({
            ...write(),
            result: output.result,
            resultDigest,
            record,
          })
          wake(key)
          if (!published) return superseded()
          const row = await store.read(key)
          if (row === undefined) throw new Error(`derivation ${key} vanished after its publish`)
          return doneOutcome(row, false, 0)
        } catch (error) {
          await stop()
          // The caller aborted or the ledger failed: give the key back unless it moved on.
          if (!takenOver) await settle('open', undefined).catch(() => false)
          throw error
        }
      },
    }
  }

  const claim: DerivationLedger['claim'] = (request, callOptions = {}) => {
    const canonical = canonicalRequest(request)
    const key = contentAddress(canonical)
    return attemptClaim(request, canonical, key, undefined, callOptions)
  }

  const derive = async (
    request: DerivationRequest,
    run: DerivationRun,
    callOptions: DerivationCallOptions = {},
    start?: () => Promise<DerivationClaimOutcome>,
    fencedSoFar = 0,
  ): Promise<DerivationOutcome> => {
    let fencedAttempts = fencedSoFar
    let next = start ?? (() => claim(request, callOptions))
    for (;;) {
      const held = await next()
      if (held.status === 'done') return fencedAttempts === 0 ? held : { ...held, fencedAttempts }
      if (held.status === 'failed') return held
      if (held.status === 'pending') {
        if (callOptions.wait === 'yield') {
          const fenced = fencedAttempts
          return {
            status: 'pending',
            key: held.key,
            ready: held.ready,
            resume: () => derive(request, run, callOptions, held.resume, fenced),
          }
        }
        await held.ready(callOptions.signal)
        next = held.resume
        continue
      }
      const outcome = await held.run(run)
      if (outcome.status === 'done')
        return fencedAttempts === 0 ? outcome : { ...outcome, fencedAttempts }
      if (outcome.status !== 'superseded') return outcome
      // A successor owns the key, or this holder released it after outliving its lease: replay
      // what a successor publishes, or claim the key again.
      fencedAttempts += 1
      next = () => claim(request, callOptions)
    }
  }

  return {
    key: derivationKey,
    derive: (request, run, callOptions) => derive(request, run, callOptions),
    claim,
    read: (key) => store.read(key),
    async readObject(output) {
      if (objects === undefined)
        throw new DerivationValidationError('derive: readObject needs an object store')
      if (output.ref === undefined)
        throw new DerivationValidationError(`derive: output ${output.name} has no stored object`)
      const ref = output.ref as AgentCandidateArtifactRef
      if (ref.sha256 !== output.digest)
        throw new Error(`derive: output ${output.name} names a different object`)
      const bytes = await objects.read(ref)
      const read = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      if (read !== output.digest)
        throw new Error(`derive: object ${output.name} of ${output.key} does not match its digest`)
      return bytes
    },
    async reopen(key) {
      const reopened = await store.reopen({ key, at: now().toISOString() })
      if (reopened) wake(key)
      return reopened
    },
    lineage: {
      inputsOf: (key) => store.inputs(key),
      readersOf: (digest, closure) => store.readers(digest, closure),
      outputsOf: (key) => store.outputs(key),
      producersOf: (digest) => store.producers(digest),
      descendantsOf: (digest, closure) => store.descendants(digest, closure),
      ancestorsOf: (key, closure) => store.ancestors(key, closure),
    },
    async close() {
      const unsubscribe = await subscription
      subscription = undefined
      await unsubscribe?.()
    },
  }
}

function classifyFailure(
  error: unknown,
  classify: DerivationLedgerOptions['classify'],
): DerivationFailureKind {
  const kind = classify?.(error)
  if (kind !== undefined) return kind
  return error instanceof DerivationFailure ? error.kind : 'transient'
}

function checkResult(
  output: DerivationRunResult,
  maxInline: number,
  kind: DerivationFailureKind,
): DerivationRunResult {
  if (typeof output !== 'object' || output === null)
    throw new DerivationFailure(
      kind,
      'invalid-result',
      'derive: a transform must return { result }',
    )
  const resultProblem = jsonDataProblem(output.result)
  if (resultProblem !== undefined)
    throw new DerivationFailure(kind, 'invalid-result', `derive: result: ${resultProblem}`)
  const detailProblem = output.detail === undefined ? undefined : jsonDataProblem(output.detail)
  if (detailProblem !== undefined)
    throw new DerivationFailure(kind, 'invalid-result', `derive: detail: ${detailProblem}`)
  if (output.servedModel !== undefined && typeof output.servedModel !== 'string')
    throw new DerivationFailure(kind, 'invalid-result', 'derive: servedModel must be a string')
  if (output.cost !== undefined && !(Number.isFinite(output.cost) && output.cost >= 0))
    throw new DerivationFailure(kind, 'invalid-result', 'derive: cost must be non-negative')
  const names = new Set<string>()
  for (const part of output.parts ?? []) {
    if (
      typeof part?.name !== 'string' ||
      !OBJECT_NAME.test(part.name) ||
      part.name === 'result' ||
      names.has(part.name) ||
      typeof part.digest !== 'string' ||
      !SHA256.test(part.digest)
    )
      throw new DerivationFailure(
        kind,
        'invalid-result',
        'derive: each part needs a unique name and a sha256:<64 hex> digest',
      )
    names.add(part.name)
  }
  const bytes = Buffer.byteLength(JSON.stringify(output.result), 'utf8')
  if (bytes > maxInline)
    throw new DerivationFailure(
      kind,
      'inline-result-too-large',
      `derive: the inline result is ${bytes} bytes, above ${maxInline}; put it in an object`,
    )
  return output
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function failureRecord(
  error: unknown,
  kind: DerivationFailureRecord['kind'],
  attempts: number,
  at: Date,
): DerivationFailureRecord {
  return {
    kind,
    errorClass:
      error instanceof DerivationFailure
        ? error.errorClass
        : error instanceof Error
          ? error.name
          : 'Error',
    message: error instanceof Error ? error.message : String(error),
    attempts,
    at: at.toISOString(),
  }
}

/** Put one object of the current attempt in the object store, invisible until the publish. */
async function stageObject(
  objects: AgentCandidateOutputArtifactPort | undefined,
  staged: DerivationObject[],
  key: string,
  name: string,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<DerivationObject> {
  if (objects === undefined)
    throw new DerivationValidationError('derive: putObject needs a ledger object store')
  if (!OBJECT_NAME.test(name) || name === 'result')
    throw new DerivationValidationError(`derive: object name ${name} is not allowed`)
  if (staged.some((object) => object.name === name))
    throw new DerivationValidationError(`derive: object ${name} was already written`)
  const ref = await objects.put({
    executionId: `derive-${key.slice('sha256:'.length)}`,
    purpose: 'task-output',
    bytes,
    signal,
  })
  const object = { name, digest: ref.sha256, byteLength: ref.byteLength, ref }
  staged.push(object)
  return object
}
