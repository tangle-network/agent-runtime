import { modelHasSnapshot } from '@tangle-network/agent-eval/model-identity'
import { harnessTypeSchema } from '@tangle-network/agent-interface'

const SNAPSHOT_TOKEN = /^[A-Za-z0-9._-]+$/u
const datedIsoSuffix = /^(.*)-(\d{4})-(\d{2})-(\d{2})$/u
const datedCompactSuffix = /^(.*)-(\d{4})(\d{2})(\d{2})$/u
const datedMonthSuffix = /^(.*)-(\d{4})-(\d{2})$/u

export type SnapshotKind = 'date' | 'opaque'

interface ModelIdentityParts {
  readonly base: string
  readonly snapshot?: string
  readonly snapshotKind?: SnapshotKind | 'fixed'
}

export interface CanonicalObservedModelParts {
  readonly base: string
  readonly snapshot?: string
  readonly snapshotKind?: SnapshotKind
  /** The complete provider model id is immutable without a separate snapshot suffix. */
  readonly fixed?: true
  readonly canonical: string
}

/** Match equivalent bare and provider-qualified spellings without discarding observed identity. */
export function observedModelMatchesDeclared(observed: string, declared: string): boolean {
  const observedIdentity = modelIdentityParts(observed)
  const declaredIdentity = modelIdentityParts(declared)
  if (!observedIdentity || !declaredIdentity) return false
  if (
    declaredIdentity.snapshot !== undefined &&
    (observedIdentity.snapshot !== declaredIdentity.snapshot ||
      observedIdentity.snapshotKind !== declaredIdentity.snapshotKind)
  ) {
    return false
  }
  return equivalentModelBase(observedIdentity.base, declaredIdentity.base)
}

/** Merge two observations of one served model while retaining a snapshot-bearing raw identity. */
export function mergeObservedModelIdentity(current: string, next: string): string | undefined {
  const currentIdentity = modelIdentityParts(current)
  const nextIdentity = modelIdentityParts(next)
  if (!currentIdentity || !nextIdentity) return undefined
  if (!equivalentModelBase(currentIdentity.base, nextIdentity.base)) return undefined
  if (
    currentIdentity.snapshot !== undefined &&
    nextIdentity.snapshot !== undefined &&
    (currentIdentity.snapshot !== nextIdentity.snapshot ||
      currentIdentity.snapshotKind !== nextIdentity.snapshotKind)
  ) {
    return undefined
  }
  return currentIdentity.snapshot === undefined && nextIdentity.snapshot !== undefined
    ? next
    : current
}

/** Return the canonical model and its validated snapshot kind for runtime evidence reduction. */
export function canonicalObservedModelParts(
  model: string,
): CanonicalObservedModelParts | undefined {
  const identity = modelIdentityParts(model)
  if (!identity) return undefined
  const base = identity.base.slice(identity.base.lastIndexOf('/') + 1)
  const canonical =
    identity.snapshot === undefined || identity.snapshotKind === 'fixed'
      ? base
      : identity.snapshotKind === 'date'
        ? `${base}-${identity.snapshot}`
        : `${base}@${identity.snapshot}`
  return {
    base,
    ...(identity.snapshot !== undefined ? { snapshot: identity.snapshot } : {}),
    ...(identity.snapshotKind === 'fixed'
      ? { fixed: true as const }
      : identity.snapshotKind !== undefined
        ? { snapshotKind: identity.snapshotKind }
        : {}),
    canonical,
  }
}

/** Return whether an observed identity includes a provider snapshot. */
export function observedModelHasSnapshot(model: string): boolean {
  return modelIdentityParts(model)?.snapshot !== undefined
}

/**
 * Judge one model a provider reported it served against the declared model. A different model is
 * a conflict. The request's own wire id is transport metadata, and a model without a snapshot
 * cannot name what ran, so neither is recorded; a snapshot-bearing match is provider evidence.
 */
export function reportedServedModel(
  reported: string,
  declared: string,
  wireModel?: string,
): 'conflict' | 'record' | 'unrecorded' {
  if (!observedModelMatchesDeclared(reported, declared)) return 'conflict'
  if (reported === wireModel || !observedModelHasSnapshot(reported)) return 'unrecorded'
  return 'record'
}

function modelIdentityParts(model: string): ModelIdentityParts | null {
  if (model.length === 0) return null
  const at = model.lastIndexOf('@')
  if (at < 0) {
    const dated = datedModelIdentity(model)
    if (dated !== undefined) return dated
    const leaf = modelLeaf(model)
    if (leaf.length === 0) return null
    // Eval owns which provider model ids are immutable without a separate build suffix.
    // Their exact id is the snapshot; keep it distinct from an appended opaque token.
    return modelHasSnapshot(model)
      ? { base: model, snapshot: leaf, snapshotKind: 'fixed' }
      : { base: model }
  }
  const base = model.slice(0, at)
  const snapshot = model.slice(at + 1)
  if (base.length === 0 || modelLeaf(base).length === 0 || !SNAPSHOT_TOKEN.test(snapshot)) {
    return null
  }
  return { base, snapshot, snapshotKind: 'opaque' }
}

function equivalentModelBase(observed: string, declared: string): boolean {
  const observedPath = modelBaseParts(observed)
  const declaredPath = modelBaseParts(declared)
  if (!samePath(observedPath.path, declaredPath.path)) return servesClaudeAlias(observed, declared)

  // A bare id omits provider routing. It can match an explicitly qualified spelling
  // only when the model path is otherwise identical.
  if (
    observedPath.provider === undefined ||
    declaredPath.provider === undefined ||
    sameProvider(observedPath.provider, declaredPath.provider)
  ) {
    return true
  }

  // Tangle Router may report the upstream provider's qualified spelling. Preserve this
  // one documented alias without allowing arbitrary provider-to-provider substitutions.
  if (observedPath.provider === 'tangle-router' || declaredPath.provider === 'tangle-router') {
    const router = observedPath.provider === 'tangle-router' ? observedPath : declaredPath
    const upstream = observedPath.provider === 'tangle-router' ? declaredPath : observedPath
    if (upstream.provider === undefined) return false
    return (
      samePath(router.path, upstream.path) ||
      (router.path[0] === upstream.provider && samePath(router.path.slice(1), upstream.path))
    )
  }

  return false
}

// Claude Code serves a family alias (`anthropic/opus`) as its current model (`claude-opus-5-5`).
function servesClaudeAlias(observed: string, declared: string): boolean {
  const route = '^(?:claude-code/)?(?:anthropic/)?'
  const alias = new RegExp(`${route}(opus|sonnet|haiku)$`, 'u').exec(declared)?.[1]
  return alias !== undefined && new RegExp(`${route}claude-${alias}-[\\w.-]+$`, 'u').test(observed)
}

/**
 * Compare provider slugs across catalogs that spell one vendor with or without hyphens,
 * such as `zai` and OpenRouter's `z-ai`. Any other provider difference is a substitution.
 */
function sameProvider(left: string, right: string): boolean {
  return left.replaceAll('-', '') === right.replaceAll('-', '')
}

interface ModelBaseParts {
  readonly provider: string | undefined
  readonly path: ReadonlyArray<string>
}

function modelBaseParts(model: string): ModelBaseParts {
  const segments = model.split('/')
  const normalized =
    segments.length > 1 && isHarnessPrefix(segments[0]) ? segments.slice(1) : segments
  if (normalized.length === 1) return { provider: undefined, path: normalized }
  return { provider: normalized[0], path: normalized.slice(1) }
}

function isHarnessPrefix(segment: string | undefined): boolean {
  return segment !== undefined && harnessTypeSchema.safeParse(segment).success
}

function samePath(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index])
}

function modelLeaf(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1)
}

/**
 * Parse the provider's documented dated snapshot forms.
 *
 * `undefined` means that the model has no dated shape and must be treated as a normal base.
 * `null` means that it has a dated shape but the date is invalid, so identity matching fails.
 */
function datedModelIdentity(model: string): ModelIdentityParts | null | undefined {
  const iso = datedIsoSuffix.exec(model)
  if (iso) {
    const [, base, yearText, monthText, dayText] = iso
    return buildDatedIdentity(
      base,
      `${yearText}-${monthText}-${dayText}`,
      isValidCalendarDate(yearText, monthText, dayText),
    )
  }

  const compact = datedCompactSuffix.exec(model)
  if (compact) {
    const [, base, yearText, monthText, dayText] = compact
    return buildDatedIdentity(
      base,
      `${yearText}-${monthText}-${dayText}`,
      isValidCalendarDate(yearText, monthText, dayText),
    )
  }

  const month = datedMonthSuffix.exec(model)
  if (month) {
    const [, base, yearText, monthText] = month
    return buildDatedIdentity(
      base,
      `${yearText}-${monthText}`,
      isValidCalendarMonth(yearText, monthText),
    )
  }

  return undefined
}

function buildDatedIdentity(
  base: string | undefined,
  snapshot: string,
  valid: boolean,
): ModelIdentityParts | null | undefined {
  // A dated shape needs a model name; do not reinterpret a bare suffix as a fixed id.
  if (base === undefined || base.length === 0 || base.endsWith('/')) return null
  return valid ? { base, snapshot, snapshotKind: 'date' } : null
}

function isValidCalendarDate(
  yearText: string | undefined,
  monthText: string | undefined,
  dayText: string | undefined,
): boolean {
  if (yearText === undefined || monthText === undefined || dayText === undefined) return false
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false
  }
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

function isValidCalendarMonth(
  yearText: string | undefined,
  monthText: string | undefined,
): boolean {
  if (yearText === undefined || monthText === undefined) return false
  const year = Number(yearText)
  const month = Number(monthText)
  return year >= 2000 && year <= 2099 && month >= 1 && month <= 12
}
