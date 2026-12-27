import {
  type AgentInteractiveSessionControlClaim,
  type AgentInteractiveSessionPromptCommand,
  agentInteractiveSessionPromptRequestDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { claimRetainedInteractiveControl } from '../retained-interactive-control'
import type { RetainedInteractiveRunHandle } from '../retained-interactive-types'
import { runAbortable } from './abortable'
import { type createInbox, renderPeerBlock } from './inbox'

/** Submit individual terminal prompts in arrival order. A terminal can acknowledge typing
 *  the prompt, but cannot prove a model consumed it or interrupted its current turn. */
export async function submitInteractivePrompts(input: {
  handle: RetainedInteractiveRunHandle
  inbox: ReturnType<typeof createInbox>
  holderId: (task: unknown) => string
  signal: AbortSignal
}): Promise<void> {
  const { handle, inbox, signal } = input
  // A provider may ignore cancellation or still be journaling an acknowledgement.
  // Observe its eventual settlement without holding the worker open for it.
  const submit = <T>(act: () => Promise<T>) =>
    runAbortable(act, signal, 'interactive prompt submission stopped')
  let control: AgentInteractiveSessionControlClaim | undefined
  while (!signal.aborted) {
    const delivery = inbox.takePrompt()
    if (!delivery) return
    try {
      const { message, wireId } = delivery
      // The mailbox assigns a random mailId after the peer supplies its text. Bind the
      // fence to that envelope and process so replay cannot change the prompt digest.
      const ref = handle.ref
      const mail = message.kind === 'mail' ? message : undefined
      const prompt = mail
        ? renderPeerBlock(
            [mail],
            canonicalCandidateDigest({ ref, envelope: mail.envelope }).slice(-16),
          )
        : inbox.fold([message])
      // A named steer keeps its identity independently of arrival order or concurrent sends.
      // Unnamed callers retain content-based replay. Changed input under one name conflicts
      // through the provider's request digest, which also binds the exact control claim.
      const identity = mail
        ? { mailId: mail.envelope.mailId }
        : wireId === undefined
          ? { prompt }
          : { messageId: wireId }
      const digest = canonicalCandidateDigest({ ref, ...identity })
      const operationId = `interactive-prompt-${digest.slice('sha256:'.length)}`
      control ??= await submit(() =>
        claimRetainedInteractiveControl({ handle, holderId: input.holderId(undefined), signal }),
      )
      const material = { operationId, ref, control, prompt }
      const command: AgentInteractiveSessionPromptCommand = {
        ...material,
        requestDigest: agentInteractiveSessionPromptRequestDigest(material),
      }
      const send = () => handle.sendPrompt(command, { signal })
      let ack = await submit(send)
      if (ack.status === 'unknown' && ack.retryable && !signal.aborted) {
        ack = await submit(send)
      }
      if (ack.status === 'accepted' || ack.status === 'replayed') {
        delivery.queued(operationId)
      } else {
        delivery.unconfirmed(`the interactive prompt returned ${ack.status}`)
      }
    } catch {
      // Losing the response says nothing about the process. Its status controls the
      // worker lifetime. Do not replay an uncertain submission under a new command.
      control = undefined
      delivery.unconfirmed('interactive prompt delivery could not be confirmed')
    }
  }
}
