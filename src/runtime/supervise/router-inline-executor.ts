import { randomUUID } from 'node:crypto'
import { ValidationError } from '../../errors'
import {
  type RouterChatResult,
  type RouterChatToolsResult,
  routerChatWithTools,
  routerChatWithUsage,
  streamRouterChatWithTools,
  streamRouterChatWithUsage,
} from '../router-client'
import { routerTransportAttemptsFromError } from '../router-http-transport'
import { ModelSilentError } from '../router-sse-chunks'
import { runtimeLimitCount } from '../runtime-limits'
import { cloneTokenUsage, promptCacheTokenClasses, zeroTokenUsage } from '../util'
import { linkAbort } from './abortable'
import { localAbortCancellation } from './executor-local-cancellation'
import { executorObservation, observeModelRequest } from './executor-observation'
import { contentRef } from './executor-outcome'
import { readSeam } from './executor-seams'
import {
  attestRuntimeOwnedExecutor,
  newExecutionAttemptId,
  recordRuntimeOwnedProviderAttemptStart,
  recordRuntimeOwnedProviderModel,
} from './materialization'
import { addResourceSpend } from './resources'
import {
  assertObservedRouterModel,
  routerGenerationOptions,
  routerRequestIdentity,
  routerTransportConfig,
  runRouterTransport,
} from './router-executor-request'
import {
  exactRouterModel,
  routerProfileExecution,
  taskToMessages,
} from './router-profile-execution'
import { createRouterTranscript } from './router-transcript'
import { type RouterSeam, routerSeamKey } from './runtime-seams'
import type {
  Executor,
  ExecutorCancellation,
  ExecutorFactory,
  ExecutorResult,
  Runtime,
  Spend,
} from './types'

export const routerInlineExecutor: ExecutorFactory<unknown> = (spec, ctx) => {
  const seam = readSeam<RouterSeam>(ctx, routerSeamKey, 'router/inline')
  const model = exactRouterModel(spec.profile, 'routerInlineExecutor')
  if (!seam.routerBaseUrl || !seam.routerKey) {
    throw new ValidationError('routerInlineExecutor: RouterSeam.routerBaseUrl + routerKey required')
  }
  const profileExecution = routerProfileExecution(spec.profile, seam, { multiTurn: false })
  const requestIdentity = routerRequestIdentity(ctx)

  const controller = linkAbort(ctx.signal)

  let artifact: ExecutorResult<unknown> | undefined
  // What the leaf was sent and answered, so it settles with its conversation (#1377).
  const transcript = createRouterTranscript()
  const executionId = ctx.node?.nodeId ?? `router-request-${randomUUID()}`
  const attemptId = ctx.node?.attemptId ?? newExecutionAttemptId(executionId)

  let executor!: Executor<unknown>
  executor = attestRuntimeOwnedExecutor(
    {
      runtime: 'router' as Runtime,
      async execute(task, signal): Promise<ExecutorResult<unknown>> {
        const messages = taskToMessages(task, spec, profileExecution.systemPrompt)
        transcript.observe(messages)
        const started = Date.now()
        const linked = linkAbort(signal, controller.signal).signal
        const ask = (identity: typeof requestIdentity) => {
          recordRuntimeOwnedProviderAttemptStart(executor)
          return observeModelRequest(executorObservation(ctx), model, () =>
            runRouterTransport<RouterChatResult | RouterChatToolsResult>(
              'routerInlineExecutor',
              () =>
                seam.tools
                  ? (profileExecution.stream === true
                      ? streamRouterChatWithTools
                      : routerChatWithTools)(
                      routerTransportConfig(seam, model, profileExecution.retry),
                      messages,
                      seam.tools,
                      {
                        ...(profileExecution.temperature !== undefined
                          ? { temperature: profileExecution.temperature }
                          : {}),
                        ...(linked ? { signal: linked } : {}),
                        ...(profileExecution.toolChoice
                          ? { toolChoice: profileExecution.toolChoice }
                          : {}),
                        ...routerGenerationOptions(profileExecution),
                        ...identity,
                      },
                    )
                  : (profileExecution.stream === true
                      ? streamRouterChatWithUsage
                      : routerChatWithUsage)(
                      routerTransportConfig(seam, model, profileExecution.retry),
                      messages,
                      {
                        ...(profileExecution.temperature !== undefined
                          ? { temperature: profileExecution.temperature }
                          : {}),
                        ...(linked ? { signal: linked } : {}),
                        // Only "none" can reach the no-tool path: validation above rejects auto and
                        // required without enabled tools, and "none" is a text-only completion here.
                        ...(profileExecution.toolChoice === 'none' ? { toolChoice: 'none' } : {}),
                        ...routerGenerationOptions(profileExecution),
                        ...identity,
                      },
                    ),
            ),
          )
        }
        // Each silent answer may have cost something that no receipt says.
        let silent = 0
        let closedAttempts = 0
        let r: Awaited<ReturnType<typeof ask>> | undefined
        while (r === undefined) {
          try {
            // A key answers one request once, so a new request has a new key.
            const callId = requestIdentity.callId && `${requestIdentity.callId}:silent:${silent}`
            r = await ask(silent && callId ? { ...requestIdentity, callId } : requestIdentity)
          } catch (error) {
            if (!(error instanceof ModelSilentError)) throw error
            silent += 1
            if (silent >= runtimeLimitCount('same-cause-attempts')) throw error
            closedAttempts += routerTransportAttemptsFromError(error) ?? 1
          }
        }
        if (r.model !== undefined) recordRuntimeOwnedProviderModel(executor, r.model)
        transcript.reply({ content: r.content, toolCalls: 'toolCalls' in r ? r.toolCalls : [] })
        const spent: Spend = {
          ...addResourceSpend(r.resources),
          iterations: 1,
          tokens: r.usage
            ? cloneTokenUsage({
                input: r.usage.input,
                output: r.usage.output,
                ...promptCacheTokenClasses(r.usage.input, r.cache),
              })
            : zeroTokenUsage(),
          usd: r.billedCostUsd ?? 0,
          ...(r.usage && !silent ? {} : { tokensKnown: false }),
          ...(r.billedCostUsd === undefined || silent ? { usdKnown: false } : {}),
          ms: Date.now() - started,
        }
        assertObservedRouterModel(r.model, model, 'routerInlineExecutor')
        const out = {
          content: r.content ?? '',
          ...(r.model !== undefined ? { model: r.model } : {}),
          transportAttempts: closedAttempts + r.transportAttempts,
          ...(r.costUsd !== undefined ? { estimatedCostUsd: r.costUsd } : {}),
          ...(r.cache ? { promptCache: r.cache } : {}),
          ...(r.usage?.reasoning !== undefined ? { reasoningTokens: r.usage.reasoning } : {}),
          ...('toolCalls' in r ? { toolCalls: r.toolCalls } : {}),
          ...(r.reasoning ? { reasoning: r.reasoning } : {}),
          ...(r.finishReason
            ? { finishReason: r.finishReason }
            : 'toolCalls' in r && r.toolCalls.length > 0
              ? { finishReason: 'tool_calls' }
              : {}),
        } as unknown
        artifact = { outRef: contentRef('router', { model, out }), out, spent }
        return artifact
      },
      harnessTranscript: () => transcript.capture(),
      cancel(_request): Promise<ExecutorCancellation> {
        controller.abort('executor cancelled')
        return Promise.resolve(
          localAbortCancellation(
            'the Router chat-completions API exposes no cancel operation; the local request was aborted and the provider may still bill the completion',
          ),
        )
      },
      teardown(_grace): Promise<{ destroyed: boolean }> {
        controller.abort('executor torn down')
        return Promise.resolve({ destroyed: true })
      },
      resultArtifact() {
        if (!artifact) {
          throw new ValidationError('routerInlineExecutor: resultArtifact() read before execute()')
        }
        return { ...artifact, spent: artifact.spent }
      },
    },
    {
      effectiveProfile: spec.profile,
      backend: 'router',
      model: { status: 'known', id: model },
      execution: {
        kind: 'request',
        id: executionId,
      },
      materializer: 'router-prompt-model',
      plan: {
        kind: 'openai-chat-completion',
        model,
        provider: spec.profile.model?.provider ?? null,
        temperature: profileExecution.temperature ?? null,
        tokenLimits: profileExecution.tokenLimits,
        retry: profileExecution.retry ?? null,
        seed: profileExecution.seed ?? null,
        reasoningEffort: profileExecution.reasoningEffort ?? null,
        extraBody: profileExecution.extraBody ?? null,
        tools: seam.tools ?? null,
        toolChoice: profileExecution.toolChoice ?? null,
        systemPrompt: profileExecution.systemPrompt || null,
      },
    },
    {
      attemptId,
      binding: {
        endpoint: seam.routerBaseUrl,
        executionId,
        model,
      },
      descriptor: { kind: 'router-request', transport: 'http', backend: 'router' },
    },
  )
  return executor
}
