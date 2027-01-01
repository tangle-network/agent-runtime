import type { AgentProfile } from '@tangle-network/agent-interface'
import { concreteModelId } from './model-policy'

/** The execution fields Runtime copies from a manager into a child that left them out. */
export type InheritedExecutionField =
  | 'harness'
  | 'model.provider'
  | 'model.default'
  | 'model.reasoningEffort'
  | 'model.metadata.credentialSource'

/**
 * The execution fields Runtime copied from a spawning manager into a child profile, keyed by the
 * profile path a manager writes (`model.provider`, not `provider`), so the launch reply names
 * exactly what to write to choose otherwise.
 */
export type InheritedExecution = Readonly<Partial<Record<InheritedExecutionField, string>>>

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined

const payerOf = (profile: AgentProfile): string | undefined =>
  text(profile.model?.metadata?.credentialSource)

/** The one execution stage a manager itself runs on. A manager with seats is given here as the
 *  profile of the seat it uses (`seatExecutionProfile`); as authored it names its first seat, which
 *  the profile contract requires to match its own fields. */
const managerStage = (manager: AgentProfile) => ({
  harness: text(manager.harness),
  provider: text(manager.model?.provider),
  model: concreteModelId(text(manager.model?.default)),
  reasoningEffort: text(manager.model?.reasoningEffort),
})

/** A model id with an exact `<provider>/` prefix removed, so `anthropic/x` and `x` compare equal
 *  under provider `anthropic`. Any other prefix is part of the id. */
function bareModel(model: string, provider: string | undefined): string {
  return provider !== undefined && model.startsWith(`${provider}/`)
    ? model.slice(provider.length + 1)
    : model
}

/**
 * Which of harness, provider and model a child names that differ from its manager's own stage. A
 * model compares without an exact `<provider>/` prefix. Empty when the child agrees with, or
 * leaves out, each of them.
 */
function executionDisagreement(
  parent: AgentProfile,
  child: AgentProfile,
): ReadonlyArray<'harness' | 'model.provider' | 'model.default'> {
  const stage = managerStage(parent)
  const harness = text(child.harness)
  const provider = text(child.model?.provider)
  const model = text(child.model?.default)
  const out: Array<'harness' | 'model.provider' | 'model.default'> = []
  if (harness !== undefined && harness !== stage.harness) out.push('harness')
  if (provider !== undefined && provider !== stage.provider) out.push('model.provider')
  if (
    model !== undefined &&
    (stage.model === undefined ||
      bareModel(model, provider ?? stage.provider) !== bareModel(stage.model, stage.provider))
  ) {
    out.push('model.default')
  }
  return out
}

/** A child Runtime never completes. One with `seats`: a seat chain is an explicit execution policy.
 *  And one with nothing but a `name`: that is a reference a pinning layer resolves (a graph node, a
 *  check node), not a profile. */
const standsAsWritten = (child: AgentProfile): boolean =>
  child.seats !== undefined ||
  Object.entries(child).every(([key, value]) => key === 'name' || value === undefined)

/** Whether `child` runs on its manager's own stage: it agrees with the manager on every one of
 *  harness, provider and model it names. */
export const runsOnManagerStage = (parent: AgentProfile, child: AgentProfile): boolean =>
  !standsAsWritten(child) && executionDisagreement(parent, child).length === 0

/**
 * Fill the execution fields a manager left out of a child profile from the manager's own stage. Only
 * an omission is filled; a named field always stands.
 *
 * Only for a child that {@link runsOnManagerStage}. That stage is known to execute, and
 * the manager's reasoning effort is valid there too. A child that names another harness, provider
 * or model is filled with nothing: which provider serves another model, or which model another
 * harness should run, is not the manager's to guess, and the spawn's own check names each field
 * still missing. Who pays is {@link withManagerPayer}'s, because not every backend takes it.
 *
 * With `harness: false` (workers run on a backend with no harness, such as the Router) the harness
 * and reasoning effort are not copied: a harness-less profile is complete there, and the manager's
 * effort belongs to the manager's harness.
 */
export function inheritOmittedExecution(
  parent: AgentProfile,
  child: AgentProfile,
  options: { readonly harness: boolean },
): AgentProfile {
  const stage = managerStage(parent)
  const inherited: Partial<Record<InheritedExecutionField, string>> = {}
  if (options.harness && text(child.harness) === undefined && stage.harness !== undefined) {
    inherited.harness = stage.harness
  }
  if (text(child.model?.provider) === undefined && stage.provider !== undefined) {
    inherited['model.provider'] = stage.provider
  }
  if (text(child.model?.default) === undefined && stage.model !== undefined) {
    inherited['model.default'] = stage.model
  }
  if (
    options.harness &&
    text(child.model?.reasoningEffort) === undefined &&
    stage.reasoningEffort !== undefined
  ) {
    inherited['model.reasoningEffort'] = stage.reasoningEffort
  }
  if (Object.keys(inherited).length === 0) return child
  return {
    ...child,
    ...(inherited.harness === undefined
      ? {}
      : { harness: inherited.harness as AgentProfile['harness'] }),
    model: {
      ...child.model,
      ...(inherited['model.provider'] === undefined
        ? {}
        : { provider: inherited['model.provider'] }),
      ...(inherited['model.default'] === undefined ? {} : { default: inherited['model.default'] }),
      ...(inherited['model.reasoningEffort'] === undefined
        ? {}
        : { reasoningEffort: inherited['model.reasoningEffort'] }),
    },
  } as AgentProfile
}

/** Whether the Router pays: `managed` is the earlier spelling, and no credential source reads so. */
const routerPays = (payer: string | undefined): boolean =>
  payer === undefined || payer === 'router' || payer === 'managed'

/**
 * `child`, paid for as its manager is, unless it names who pays. The profile contract reads a
 * profile without a credential source as `router`, so a child on its manager's subscription stage
 * that left the field out would move to paid Router use.
 *
 * A shared box takes no profile that names a credential source. With `sharedBox`, a child the
 * Router pays for stays unnamed and keeps its place there; any other gets a box of its own.
 */
export function withManagerPayer(
  parent: AgentProfile,
  child: AgentProfile,
  options: { readonly sharedBox: boolean },
): AgentProfile {
  const credentialSource = payerOf(parent)
  if (credentialSource === undefined || payerOf(child) !== undefined) return child
  if (options.sharedBox && routerPays(credentialSource)) return child
  const { model } = child
  return {
    ...child,
    model: { ...model, metadata: { ...model?.metadata, credentialSource } },
  }
}

/** What a manager on a credential of its own is told about a child that runs and names no payer: the
 *  contract decides that the Router pays, and the manager may not have meant it. A child that names
 *  the Router as its provider chose it, and one that names no provider is a check, not an agent. */
export function otherPayerNote(parent: AgentProfile, child: AgentProfile): string | undefined {
  const payer = payerOf(parent)
  const provider = text(child.model?.provider)
  if (routerPays(payer)) return undefined
  if (payerOf(child) !== undefined) return undefined
  if (provider === undefined || provider === 'tangle-router') return undefined
  return `this worker does not pay as you do ("${payer}"): its profile names no model.metadata.credentialSource, which reads as "router". If the Router should not pay for it, cancel it and spawn it with the credential source that should`
}

/** What a manager's `composeSpawnProfile` knows beyond the profile it returns. */
export interface ManagerStages {
  /** See {@link otherPayerNote}. */
  readonly payerNote: (child: AgentProfile) => string | undefined
  /** The child as each stage of this manager fills it, with and without the manager's payer: what an
   *  earlier spawn of the same child may have recorded. Runtime 17.0.2 never copied the payer. */
  readonly onEachStage: (authored: AgentProfile) => ReadonlyArray<AgentProfile>
  /** The manager has seats and Runtime has not selected one yet, as after a restart. */
  readonly seatPending: () => boolean
}

/** {@link ManagerStages} by the composer `supervise` built for that manager. */
export const managerStages = new WeakMap<object, ManagerStages>()

/** The fields `composed` holds that `authored` left out, among those a child takes from its
 *  manager: what the spawn reply reports as copied. Comparing the two profiles, rather than threading
 *  a side channel through the composer, keeps the report true to the profile that runs. */
export function inheritedExecutionFields(
  authored: AgentProfile,
  composed: AgentProfile,
): InheritedExecution {
  const pairs: ReadonlyArray<[InheritedExecutionField, unknown, unknown]> = [
    ['harness', authored.harness, composed.harness],
    ['model.provider', authored.model?.provider, composed.model?.provider],
    ['model.default', authored.model?.default, composed.model?.default],
    ['model.reasoningEffort', authored.model?.reasoningEffort, composed.model?.reasoningEffort],
    ['model.metadata.credentialSource', payerOf(authored), payerOf(composed)],
  ]
  const out: Partial<Record<InheritedExecutionField, string>> = {}
  for (const [path, before, after] of pairs) {
    if (text(before) === undefined && text(after) !== undefined) out[path] = after as string
  }
  return out
}
