import {
  canonicalObservedModelParts,
  observedModelHasSnapshot,
  observedModelMatchesDeclared,
} from '../../runtime/model-identity'
import type {
  NodeId,
  ProviderModelAttemptEvidence,
  ProviderModelExecutionEvidence,
  SpawnEvent,
} from '../../runtime/supervise/types'
import type { SpawnForest, SpawnForestNode } from './spawn-forest'

export interface ProviderModelRosterAttempt extends ProviderModelAttemptEvidence {
  readonly treeRoot: NodeId
  readonly nodeId: NodeId
}

export type ProviderModelRosterEvidence = ProviderModelExecutionEvidence & {
  readonly attempts: readonly ProviderModelRosterAttempt[]
}

/** Read the exact snapshots served to an explicitly approved roster from the owned journal.
 * Work without a provider dispatch contributes no served snapshot. Missing ownership or evidence,
 * an individual attempt's conflicting identity, or an unapproved served snapshot still refuses it.
 */
export function aggregateProviderModelRosterEvidence(
  forest: SpawnForest,
  approved: readonly string[],
): ProviderModelRosterEvidence {
  if (!approved.length || approved.some((model) => !observedModelHasSnapshot(model))) {
    throw new Error('The approved provider model roster must name immutable model snapshots')
  }
  const attempts: ProviderModelRosterAttempt[] = []
  const { models, reason } = reduceProviderModelEvidence(forest, (attempt, treeRoot, nodeId) => {
    attempts.push(Object.freeze({ ...attempt, treeRoot, nodeId }))
  })
  const unauthorized = attempts.some(({ observations }) =>
    rosterAttemptRefused(observations, approved),
  )
  return freezeProviderModelEvidence(
    attempts,
    models,
    unauthorized ? 'provider-model-conflict' : reason,
  )
}

function rosterAttemptRefused(observations: readonly string[], approved: readonly string[]) {
  let qualified: string | undefined
  for (const observation of observations) {
    if (!observedModelHasSnapshot(observation)) continue
    if (!approved.some((allowed) => observedModelMatchesDeclared(observation, allowed))) {
      return true
    }
    if (qualified !== undefined && !observedModelMatchesDeclared(observation, qualified)) {
      return true
    }
    if (qualified === undefined && observation.includes('/')) qualified = observation
  }
  return false
}

/**
 * Aggregate provider-served model evidence across one recursively owned journal forest.
 *
 * The parent tree records an owned driver's terminal summary, while that driver's own inference
 * and descendants live in its owned tree. This reducer follows the forest reader's explicit tree
 * edges and consumes each tree's metered attempts plus terminal leaf settlements exactly once.
 * A summary node is skipped because its owned tree supplies the source records. Plan materialization
 * is intentionally not read: it proves only what Runtime requested, not what a provider served.
 *
 * Missing legacy evidence, an unfinished node, an unopened owned tree, an identity conflict, and a
 * paid attempt without a qualified served snapshot all return unknown. An explicit
 * `providerDispatch: "not_started"` arm and Runtime accounting-only metered records are ignored
 * for served-model identity, while absent or malformed legacy data remains unknown here.
 */
export function aggregateProviderModelEvidence(
  forest: SpawnForest,
): ProviderModelExecutionEvidence {
  const attempts: ProviderModelAttemptEvidence[] = []
  const { canonicalModels, models, reason } = reduceProviderModelEvidence(forest, (attempt) => {
    attempts.push(attempt)
  })
  return freezeProviderModelEvidence(
    attempts,
    models,
    canonicalModels.size > 1 ? 'provider-model-conflict' : reason,
  )
}

type ProviderModelRefusal = Extract<ProviderModelExecutionEvidence, { status: 'unknown' }>['reason']

function freezeProviderModelEvidence<Attempt extends ProviderModelAttemptEvidence>(
  attempts: Attempt[],
  models: ReadonlyArray<string>,
  reason: ProviderModelRefusal | undefined,
) {
  const frozenAttempts = Object.freeze(attempts)
  return Object.freeze(
    reason === undefined
      ? { status: 'known' as const, attempts: frozenAttempts, models }
      : { status: 'unknown' as const, attempts: frozenAttempts, models, reason },
  )
}

function reduceProviderModelEvidence(
  forest: SpawnForest,
  observe: (attempt: ProviderModelAttemptEvidence, treeRoot: NodeId, nodeId: NodeId) => void,
) {
  const observedModels = new Set<string>()
  const canonicalModels = new Set<string>()
  const nodes = new Map<string, SpawnForestNode>()
  let reason: ProviderModelRefusal | undefined

  for (const node of forest.nodes) nodes.set(forestNodeKey(node.treeRoot, node.id), node)
  if (forest.missingTrees.length > 0 || forest.inDoubt.length > 0) {
    reason = 'provider-model-missing'
  }

  const markMissing = () => {
    reason ??= 'provider-model-missing'
  }
  const markConflict = () => {
    reason = 'provider-model-conflict'
  }

  const append = (raw: unknown, treeRoot: NodeId, nodeId: NodeId): void => {
    if (!isProviderEvidenceObject(raw)) {
      markMissing()
      return
    }
    if (raw.status === 'unknown') {
      if (raw.reason === 'provider-model-conflict') {
        markConflict()
      } else if (!hasOnlyNotStartedAttempts(raw)) {
        markMissing()
      }
    } else if (raw.status !== 'known') {
      markMissing()
      return
    }
    if (!Array.isArray(raw.attempts) || !Array.isArray(raw.models)) {
      markMissing()
      return
    }

    const declared = new Set<string>()
    for (const model of raw.models) {
      if (typeof model !== 'string' || model.length === 0) {
        markMissing()
      } else {
        declared.add(model)
      }
    }
    const observedInRecord = new Set<string>()
    for (const rawAttempt of raw.attempts) {
      if (!isProviderAttemptEvidence(rawAttempt)) {
        markMissing()
        continue
      }
      if (rawAttempt.identityConflict === true) markConflict()
      const observations = [...rawAttempt.observations]
      const native = rawAttempt.nativeReportedModels
        ? { nativeReportedModels: Object.freeze([...rawAttempt.nativeReportedModels]) }
        : {}
      if (rawAttempt.providerDispatch === 'not_started') {
        if (observations.length > 0 || rawAttempt.nativeReportedModels?.length) markMissing()
        observe(
          Object.freeze({
            observations: Object.freeze([]),
            providerDispatch: 'not_started' as const,
            ...(rawAttempt.identityConflict === true ? { identityConflict: true } : {}),
          }),
          treeRoot,
          nodeId,
        )
        continue
      }
      if (observations.length === 0) {
        markMissing()
        observe(
          Object.freeze({
            observations: Object.freeze([]),
            ...native,
            ...(rawAttempt.identityConflict === true ? { identityConflict: true } : {}),
          }),
          treeRoot,
          nodeId,
        )
        continue
      }
      let base: string | undefined
      let snapshot: string | undefined
      for (const model of observations) {
        if (typeof model !== 'string' || model.length === 0) {
          markMissing()
          continue
        }
        observedInRecord.add(model)
        observedModels.add(model)
        const identity = canonicalObservedModelParts(model)
        if (identity === undefined) {
          markMissing()
          continue
        }
        if (base !== undefined && base !== identity.base) markConflict()
        if (
          snapshot !== undefined &&
          identity.snapshot !== undefined &&
          snapshot !== identity.snapshot
        ) {
          markConflict()
        }
        base = identity.base
        snapshot ??= identity.snapshot
        if (identity.snapshot !== undefined) {
          canonicalModels.add(identity.canonical)
        }
      }
      if (base === undefined || snapshot === undefined) markMissing()
      observe(
        Object.freeze({
          observations: Object.freeze(observations),
          ...native,
          ...(rawAttempt.providerReportedModels && {
            providerReportedModels: Object.freeze([...rawAttempt.providerReportedModels]),
          }),
          ...(rawAttempt.identityConflict === true ? { identityConflict: true } : {}),
        }),
        treeRoot,
        nodeId,
      )
    }
    if (
      declared.size !== observedInRecord.size ||
      [...declared].some((model) => !observedInRecord.has(model))
    ) {
      markMissing()
    }
  }

  const terminal = (
    treeRoot: NodeId,
    event: Extract<SpawnEvent, { kind: 'settled' | 'cancelled' }>,
  ) => {
    const node = nodes.get(forestNodeKey(treeRoot, event.id))
    if (node === undefined) {
      markMissing()
      return
    }
    // This event is a parent-side summary. Its owned tree is the authoritative source and is
    // traversed above; consuming its summary here would count nested attempts twice.
    if (node.ownedTreeRoot !== undefined) return
    if (event.kind === 'cancelled' && event.providerModel === undefined) {
      markMissing()
      return
    }
    append(event.providerModel ?? node.providerModel, treeRoot, event.id)
  }

  for (const tree of forest.trees) {
    for (const event of tree.events) {
      if (event.kind === 'metered') {
        if (event.accountingOnly === true) {
          if (event.providerModel !== undefined) markMissing()
          continue
        }
        // The parent scope re-homes a driver's nested metered spend onto the driver's parent node.
        // Its owned tree carries the provider attempts; consuming this summary would both
        // double-count and treat the spend-only legacy summary as missing identity evidence.
        const summaryNode = nodes.get(forestNodeKey(tree.root, event.id))
        if (summaryNode?.ownedTreeRoot !== undefined) continue
        const evidence = (event as SpawnEvent & { providerModel?: unknown }).providerModel
        if (evidence === undefined) markMissing()
        else append(evidence, tree.root, event.id)
      } else if (event.kind === 'settled' || event.kind === 'cancelled') {
        terminal(tree.root, event)
      }
    }
  }

  if (observedModels.size === 0) markMissing()
  return { canonicalModels, models: Object.freeze([...observedModels]), reason }
}

function forestNodeKey(treeRoot: NodeId, nodeId: NodeId): string {
  return `${treeRoot}\u0000${nodeId}`
}

function isProviderEvidenceObject(value: unknown): value is ProviderModelExecutionEvidence {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'status' in value
}

function hasOnlyNotStartedAttempts(evidence: ProviderModelExecutionEvidence): boolean {
  return (
    Array.isArray(evidence.attempts) &&
    evidence.attempts.length > 0 &&
    evidence.attempts.every(
      (attempt) =>
        isProviderAttemptEvidence(attempt) &&
        attempt.providerDispatch === 'not_started' &&
        attempt.observations.length === 0 &&
        !attempt.nativeReportedModels?.length &&
        attempt.identityConflict !== true,
    )
  )
}

function isProviderAttemptEvidence(value: unknown): value is ProviderModelAttemptEvidence {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const attempt = value as Partial<ProviderModelAttemptEvidence>
  const observations = attempt.observations
  return (
    Array.isArray(observations) &&
    (attempt.providerDispatch === undefined || attempt.providerDispatch === 'not_started') &&
    (attempt.nativeReportedModels === undefined ||
      (Array.isArray(attempt.nativeReportedModels) &&
        attempt.nativeReportedModels.every(
          (model) => typeof model === 'string' && model.trim().length > 0,
        ))) &&
    (attempt.providerReportedModels === undefined ||
      (Array.isArray(attempt.providerReportedModels) &&
        attempt.providerReportedModels.every(
          (model) => typeof model === 'string' && model.length > 0 && observations.includes(model),
        )))
  )
}
