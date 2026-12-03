import { join } from 'node:path'
import type { CampaignStorage, SearchCellResult } from '@tangle-network/agent-eval/campaign'
import type { SubscriptionTurnPrice } from '../runtime/supervise/contracts/accounting'

type SubscriptionAttemptPhase =
  | { phase: 'dispatching' }
  | { phase: 'paused'; closed: boolean; empty: boolean; resumeAt: number; paidCalls: string[] }
  | { phase: 'expired'; result: SearchCellResult }

/** A paused invocation can be resumed or settled at expiry. Both compete on the same journal
 * offset before dispatch or settlement, so an expiry cannot race a resumed provider call. */
export function subscriptionAttempt(storage: CampaignStorage, dir: string, runId: string) {
  const stem = join(dir, 'attempts', runId.replace(/[^A-Za-z0-9_-]/gu, '.'))
  const phaseFile = `${stem}.subscription-state.jsonl`
  const turnFile = `${stem}.subscription.jsonl`
  const read = (path: string) => {
    const text = storage.read(path)
    if (text === undefined && storage.exists(path))
      throw new Error(`cannot read search attempt ${path}`)
    return text ?? ''
  }
  const phases = read(phaseFile)
  const last = phases.trimEnd().split('\n').at(-1)
  const current = last
    ? (JSON.parse(last) as SubscriptionAttemptPhase & { runId: string })
    : undefined
  if (current && current.runId !== runId) throw new Error(`wrong search attempt in ${phaseFile}`)
  let phaseBytes = Buffer.byteLength(phases)
  const previous = read(turnFile)
  let turnBytes = Buffer.byteLength(previous)
  const turns = new Map<string, SubscriptionTurnPrice>()
  for (const line of previous.split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as { id: string; receipt: SubscriptionTurnPrice }
    turns.set(row.id, row.receipt)
  }
  return {
    current,
    turns,
    advance(next: SubscriptionAttemptPhase): boolean {
      const bytes = storage.append(phaseFile, `${JSON.stringify({ runId, ...next })}\n`, phaseBytes)
      if (bytes === undefined) return false
      phaseBytes = bytes
      return true
    },
    record(id: string, receipt: SubscriptionTurnPrice): void {
      const prior = turns.get(id)
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(receipt))
          throw new Error(`subscription receipt changed during replay: ${id}`)
        return
      }
      const bytes = storage.append(turnFile, `${JSON.stringify({ id, receipt })}\n`, turnBytes)
      if (bytes === undefined) throw new Error('concurrent subscription attempt writer')
      turnBytes = bytes
      turns.set(id, receipt)
    },
  }
}
