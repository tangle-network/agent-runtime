import type { AgentProfile } from '@tangle-network/agent-interface'
import { concreteModelId } from './model-policy'

/** The execution fields Runtime copies from a manager into a child that left them out. */
export type InheritedExecutionField =
  | 'harness'
  | 'model.provider'
  | 'model.default'
  | 'model.reasoningEffort'

/**
 * The execution fields Runtime copied from a spawning manager into a child profile, keyed by the
 * profile path a manager writes (`model.provider`, not `provider`), so the launch reply names
 * exactly what to write to choose otherwise.
 */
export type InheritedExecution = Readonly<Partial<Record<InheritedExecutionField, string>>>

/** The one execution stage a manager itself runs on: its own fields, else its first seat. */
interface ParentStage {
  readonly harness?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined

function parentStage(parent: AgentProfile): ParentStage {
  const seats = (parent as AgentProfile & { seats?: unknown }).seats
  const first =
    Array.isArray(seats) && typeof seats[0] === 'object' && seats[0] !== null
      ? (seats[0] as Record<string, unknown>)
      : {}
  const harness = text(parent.harness) ?? text(first.harness)
  const provider = text(parent.model?.provider) ?? text(first.provider)
  const model = concreteModelId(text(parent.model?.default) ?? text(first.model))
  const reasoningEffort = text(parent.model?.reasoningEffort) ?? text(first.reasoningEffort)
  return {
    ...(harness === undefined ? {} : { harness }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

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
export function executionDisagreement(
  parent: AgentProfile,
  child: AgentProfile,
): ReadonlyArray<'harness' | 'model.provider' | 'model.default'> {
  const stage = parentStage(parent)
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

/**
 * Fill the execution fields a manager left out of a child profile from the manager's own stage,
 * and say which were filled. Only an omission is filled; a named field always stands.
 *
 * Runtime fills only a child that agrees with its manager on every one of harness, provider and
 * model it names. The child then runs on the manager's own stage, which is known to execute, and
 * the manager's reasoning effort is valid there too. A child that names another harness, provider
 * or model is filled with nothing: which provider serves another model, or which model another
 * harness should run, is not the manager's to guess, and the spawn's own check names each field
 * still missing. The credential source is not copied: it chooses who pays, which the run's own
 * seat policy decides.
 *
 * A child with `seats` is returned unchanged: a seat chain is an explicit execution policy. So is
 * a profile that holds nothing but its `name`: that is a reference a pinning layer resolves (a
 * graph node, a check node), not a profile to complete.
 *
 * With `harness: false` (workers run on a backend with no harness, such as the Router) the harness
 * and reasoning effort are not copied: a harness-less profile is complete there, and the manager's
 * effort belongs to the manager's harness.
 */
export function inheritOmittedExecution(
  parent: AgentProfile,
  child: AgentProfile,
  options: { readonly harness: boolean } = { harness: true },
): { readonly profile: AgentProfile; readonly inherited: InheritedExecution } {
  if (
    (child as AgentProfile & { seats?: unknown }).seats !== undefined ||
    Object.entries(child).every(([key, value]) => key === 'name' || value === undefined) ||
    executionDisagreement(parent, child).length > 0
  ) {
    return { profile: child, inherited: {} }
  }
  const stage = parentStage(parent)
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
  if (Object.keys(inherited).length === 0) return { profile: child, inherited }
  const profile = {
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
  return { profile, inherited }
}

/** The fields `composed` holds that `authored` left out, among those {@link inheritOmittedExecution}
 *  fills: what the spawn reply reports as copied. Comparing the two profiles, rather than threading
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
  ]
  const out: Partial<Record<InheritedExecutionField, string>> = {}
  for (const [path, before, after] of pairs) {
    if (text(before) === undefined && text(after) !== undefined) out[path] = after as string
  }
  return out
}
