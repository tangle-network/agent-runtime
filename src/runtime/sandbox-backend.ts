/**
 *
 * Backend-options assembly shared by the loop kernel's `createSandboxForSpec`
 * and the sandbox planner's box creation, so the worker box and the planner box
 * boot identically. Builds the options only — the acquire path (cold-start
 * recovery) lives in the kernel, the planner calls `client.create` directly.
 *
 * @experimental
 */

import type { AgentProfile } from '@tangle-network/agent-interface'
import { ALL_BACKEND_TYPES, type CreateSandboxOptions } from '@tangle-network/sandbox'
import { assertSandboxProfileCompatibility } from './sandbox-profile-compat'
import { assertExecutableAgentProfile, concreteProfileModel } from './supervise/model-policy'

type BackendType = NonNullable<CreateSandboxOptions['backend']>['type']
type BackendOverride = NonNullable<CreateSandboxOptions['backend']>

/**
 * Resolve the backend `type` from the exact profile's declared `harness`.
 *
 * A declared `harness` the sandbox cannot run throws rather than falling
 * through: silently running a `gemini` profile on opencode returns a result
 * that means something other than it appears to, which is worse than no result.
 */
function resolveBackendType(
  profile: AgentProfile,
  override: Partial<BackendOverride> | undefined,
): BackendType {
  const declared = profile.harness
  const selected = ALL_BACKEND_TYPES.find((backend) => backend === declared)
  if (selected === undefined) {
    throw new Error(
      `buildBackendOptions: profile declares harness ${JSON.stringify(declared)}, which the sandbox has no backend for. ` +
        `Runnable harnesses: ${ALL_BACKEND_TYPES.join(', ')}.`,
    )
  }
  if (override?.type !== undefined && override.type !== selected) {
    throw new Error(
      `buildBackendOptions: backend override ${JSON.stringify(override.type)} conflicts with AgentProfile backend ${JSON.stringify(selected)}`,
    )
  }
  return selected
}

/**
 * Build `CreateSandboxOptions` for `profile`, merging `overrides` and setting
 * `backend.profile`. The exact provider and model always ride the create
 * request as separate canonical fields; omitting either lets the sandbox select
 * an ambient default while Runtime records a different executed instrument.
 * Other model/server override fields pass through after identity validation.
 */
export function buildBackendOptions(
  profile: AgentProfile,
  overrides: Partial<CreateSandboxOptions> | undefined,
): CreateSandboxOptions {
  assertExecutableAgentProfile(profile, 'buildBackendOptions')
  assertSandboxProfileCompatibility(profile, 'sandbox backend profile')
  const base = overrides ?? {}
  const overrideBackend = base.backend
  const overrideProvider = overrideBackend?.model?.provider
  const overrideModel = overrideBackend?.model?.model
  const profileProvider = profile.model?.provider?.trim()
  const profileModel = concreteProfileModel(profile)

  if (overrideProvider !== undefined && overrideProvider !== profileProvider) {
    throw new Error(
      `buildBackendOptions: backend provider ${JSON.stringify(overrideProvider)} conflicts with AgentProfile provider ${JSON.stringify(profileProvider)}`,
    )
  }
  if (overrideModel !== undefined && overrideModel !== profileModel) {
    throw new Error(
      `buildBackendOptions: backend model ${JSON.stringify(overrideModel)} conflicts with AgentProfile model ${JSON.stringify(profileModel)}`,
    )
  }

  return {
    ...base,
    backend: {
      type: resolveBackendType(profile, overrideBackend),
      // The Sandbox package lists fewer harnesses than agent-interface. One it cannot run was refused
      // on the line above.
      profile: profile as BackendOverride['profile'],
      model: {
        ...overrideBackend?.model,
        provider: profileProvider,
        model: profileModel,
      },
      ...(overrideBackend?.server ? { server: overrideBackend.server } : {}),
    },
  }
}
