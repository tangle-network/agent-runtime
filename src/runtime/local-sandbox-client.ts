/**
 * `localSandboxClient` — the SAME-HOST pseudo-box: a `SandboxClient` whose
 * `create()` MATERIALIZES the profile's stdio MCP servers as local child
 * processes (`materializeLocalMcp`) and whose `streamPrompt` drives a real
 * tool loop (`runBrainLoop` over the router brain) with those live tools.
 *
 * Despite the interface name, this does NOT isolate processes. It is only for
 * author-controlled profiles whose local MCP commands a caller explicitly
 * trusts; user- or model-authored code belongs in a real sandbox. `delete()`
 * kills the children.
 *
 * A per-create profile may change the prompt surface. Permission to start a
 * local MCP process applies only when its full canonical bytes match the fixed
 * constructor profile; a different generated profile is refused.
 *
 * Every model call of a prompt is emitted as one `llm_call`, and a prompt that fails keeps those it
 * made. The cost is known only when the Router billed every call; a catalog price stays a separately
 * labelled estimate. A paid call that a local MCP server makes on its own is not in this bill.
 */

import {
  type AgentProfile,
  type AgentProfileSecurityPolicy,
  canonicalAgentProfileDigest,
} from '@tangle-network/agent-interface'
import type { CreateSandboxOptions, SandboxEvent, SandboxInstance } from '@tangle-network/sandbox'
import { ValidationError } from '../errors'
import type { CodeModeToolsOptions } from './code-mode'
import type { KeyProvider } from './key-provider'
import { assertBoxlessPromptOptions } from './prompt-options'
import { routerBrain } from './router-client'
import { materializeLocalMcp } from './stdio-mcp-client'
import { executableAgentProfileSnapshot } from './supervise/executable-spec'
import {
  enforceTokenLimits,
  profileModelExecutionSettings,
  profileProviderModel,
} from './supervise/model-policy'
import { runBrainLoop, type ToolLoopChat } from './tool-loop'
import type { SandboxClient } from './types'

export interface LocalSandboxClientOptions {
  /** Optional code-mode presentation over the same explicitly trusted MCP tools. */
  codeMode?: true | CodeModeToolsOptions
  /** Router endpoint/auth. The exact per-create profile owns model and loop behavior. */
  router: { baseUrl: string; key: string }
  /** Fallback profile when `create(options)` carries none on `backend.profile`. */
  profile?: AgentProfile
  /** Resolves profile-declared MCP secret names at child-process spawn time. */
  keys?: KeyProvider
  /** Explicit trust decision for the exact `profile` bytes supplied here.
   * Omit to refuse local processes. A permissive policy never transfers to a
   * different per-create profile and provides no host isolation. */
  profileSecurityPolicy?: AgentProfileSecurityPolicy
}

/** A same-host `SandboxClient` adapter with no process isolation. Local MCP is
 * refused unless the caller explicitly supplies a policy that allows it.
 *
 * There is no box, so a per-prompt `backend` or `model` override is refused rather than dropped;
 * other per-prompt options (`timeoutMs`, `context`) are accepted and ignored. */
export function localSandboxClient(opts: LocalSandboxClientOptions): SandboxClient {
  const defaultProfile =
    opts.profile === undefined
      ? undefined
      : executableAgentProfileSnapshot(opts.profile, 'localSandboxClient default profile')
  const router = Object.freeze({ ...opts.router })
  if (opts.profileSecurityPolicy?.allowLocalMcp && defaultProfile === undefined) {
    throw new ValidationError(
      'localSandboxClient: allowLocalMcp requires a fixed author-controlled profile; dynamic profiles need a real sandbox',
    )
  }
  const trustedProfileDigest =
    opts.profileSecurityPolicy?.allowLocalMcp && defaultProfile !== undefined
      ? canonicalAgentProfileDigest(defaultProfile)
      : undefined
  let seq = 0
  return {
    async create(options?: CreateSandboxOptions): Promise<SandboxInstance> {
      const profile = executableAgentProfileSnapshot(
        (options?.backend as { profile?: AgentProfile } | undefined)?.profile ?? defaultProfile,
        'localSandboxClient',
      )
      const profileModel = profileProviderModel(profile)
      const model = profileModel!
      const settings = profileModelExecutionSettings(profile, 'localSandboxClient')
      const policyApplies =
        opts.profileSecurityPolicy !== undefined &&
        (!opts.profileSecurityPolicy.allowLocalMcp ||
          (trustedProfileDigest !== undefined &&
            canonicalAgentProfileDigest(profile) === trustedProfileDigest))
      // Materialize NOW: a declared server that cannot boot fails the create,
      // not the first prompt — matching the real sandbox backend, where a box
      // whose MCP cannot start never comes up.
      const mcp = await materializeLocalMcp(profile, {
        ...(opts.keys ? { keys: opts.keys } : {}),
        ...(policyApplies ? { profileSecurityPolicy: opts.profileSecurityPolicy } : {}),
      })
      const brain: ToolLoopChat = routerBrain(
        {
          routerBaseUrl: router.baseUrl,
          routerKey: router.key,
          model,
          ...(settings.retry !== undefined ? { retry: settings.retry } : {}),
          ...enforceTokenLimits(settings.tokenLimits, 'router', 'localSandboxClient').applied,
          ...(settings.stream !== undefined ? { stream: settings.stream } : {}),
        },
        {
          ...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
          ...(settings.seed !== undefined ? { seed: settings.seed } : {}),
          ...(settings.toolChoice !== undefined ? { toolChoice: settings.toolChoice } : {}),
          ...(settings.extraBody !== undefined ? { extraBody: settings.extraBody } : {}),
          ...(profile.model?.reasoningEffort
            ? { reasoningEffort: profile.model.reasoningEffort }
            : {}),
        },
      )
      const system = [profile.prompt?.systemPrompt, ...(profile.prompt?.instructions ?? [])]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join('\n\n')
      const id = `local-${seq++}`
      return {
        id,
        async *streamPrompt(
          message: string,
          popts?: { signal?: AbortSignal },
        ): AsyncGenerator<SandboxEvent> {
          assertBoxlessPromptOptions(popts, 'localSandboxClient')
          let estimatedCostUsd = 0
          let sawEstimatedCost = false
          let billedCostUsd = 0
          let everyTurnBilled = true
          const calls: SandboxEvent[] = []
          const chat: ToolLoopChat = async (messages, tools) => {
            // Unknown until its reply says otherwise: a call that fails may still be charged.
            const call: Record<string, unknown> = {
              model,
              // Record the full offered set so a `tools.enforced` contract gate on this trace can
              // tell "offered nothing" from "the offered set was never recorded" (review finding on
              // rows 13/14).
              tools: tools.map((tool) => tool.function.name),
              tokensKnown: false,
              costKnown: false,
            }
            calls.push({ type: 'llm_call', data: call } as unknown as SandboxEvent)
            const r = await brain(messages, tools)
            if (r.usage)
              Object.assign(call, {
                tokensKnown: true,
                tokensIn: r.usage.input,
                tokensOut: r.usage.output,
              })
            const { costUsd, costProvenance } = r
            if (costProvenance === 'billing-receipt' && costUsd !== undefined) {
              billedCostUsd += costUsd
              Object.assign(call, { costKnown: true, costUsd, costProvenance })
            } else everyTurnBilled = false
            if (costProvenance === 'catalog-estimate' && costUsd !== undefined) {
              estimatedCostUsd += costUsd
              sawEstimatedCost = true
              call.estimatedCostUsd = costUsd
            }
            return r
          }
          let r: Awaited<ReturnType<typeof runBrainLoop>>
          try {
            r = await runBrainLoop({
              chat,
              tools: mcp.tools,
              ...(opts.codeMode ? { codeMode: opts.codeMode } : {}),
              ...(popts?.signal ? { signal: popts.signal } : {}),
              execute: (name, args) => mcp.call(name, args),
              initialMessages: [
                ...(system ? [{ role: 'system', content: system }] : []),
                { role: 'user', content: message },
              ],
              maxTurns: settings.maxTurns ?? 0,
              hooks: { stopBefore: () => popts?.signal?.aborted === true },
            })
          } finally {
            yield* calls
          }
          // The totals of the calls above: measured tokens only when every turn reported them, and a
          // bill only when the Router charged every turn. The catalog estimate never becomes
          // SandboxEvent.costUsd.
          const cost =
            r.turns > 0 && everyTurnBilled
              ? { costUsd: billedCostUsd, costKnown: true, costProvenance: 'billing-receipt' }
              : { costKnown: false, ...(sawEstimatedCost ? { estimatedCostUsd } : {}) }
          yield {
            type: 'result',
            data: {
              finalText: r.final,
              ...(r.tokensKnown === false
                ? { tokensKnown: false }
                : { tokenUsage: { inputTokens: r.usage.input, outputTokens: r.usage.output } }),
              ...cost,
            },
          } as unknown as SandboxEvent
        },
        async delete(): Promise<void> {
          await mcp.close()
        },
      } as unknown as SandboxInstance
    },
  }
}
