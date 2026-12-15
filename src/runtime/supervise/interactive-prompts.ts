import {
  type AgentInteractiveSessionPromptCommand,
  agentInteractiveSessionPromptRequestDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { claimRetainedInteractiveControl } from '../retained-interactive-control'
import type { RetainedInteractiveRunHandle } from '../retained-interactive-types'
import type { createInbox } from './inbox'

/** Submit individual terminal prompts in arrival order. A terminal can acknowledge typing
 *  the prompt, but cannot prove a model consumed it or interrupted its current turn. */
export async function submitInteractivePrompts(input: {
  handle: RetainedInteractiveRunHandle
  inbox: ReturnType<typeof createInbox>
  holderId: (task: unknown) => string
  signal: AbortSignal
}): Promise<void> {
  const { handle, inbox, signal } = input
  while (!signal.aborted) {
    const delivery = inbox.takePrompt()
    if (!delivery) return
    try {
      const prompt = inbox.fold([delivery.message])
      // A named steer keeps its identity independently of arrival order or concurrent sends.
      // Unnamed callers retain content-based replay. Changed input under one name conflicts
      // through the provider's request digest, which also binds the exact control claim.
      const operationId = `interactive-prompt-${canonicalCandidateDigest({
        ref: handle.ref,
        ...(delivery.wireId === undefined ? { prompt } : { messageId: delivery.wireId }),
      }).slice('sha256:'.length)}`
      const control = await claimRetainedInteractiveControl({
        handle,
        holderId: input.holderId(undefined),
        signal,
      })
      const material = { operationId, ref: handle.ref, control, prompt }
      const command: AgentInteractiveSessionPromptCommand = {
        ...material,
        requestDigest: agentInteractiveSessionPromptRequestDigest(material),
      }
      signal.throwIfAborted()
      let ack = await handle.sendPrompt(command, { signal })
      if (ack.status === 'unknown' && ack.retryable && !signal.aborted) {
        ack = await handle.sendPrompt(command, { signal })
      }
      if (ack.status === 'accepted' || ack.status === 'replayed') {
        delivery.queued(operationId)
      } else {
        delivery.unconfirmed(`the interactive prompt returned ${ack.status}`)
      }
    } catch (error) {
      delivery.unconfirmed('interactive prompt delivery could not be confirmed')
      throw error
    }
  }
}
