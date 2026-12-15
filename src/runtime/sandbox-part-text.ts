import { recordValue } from '../record-value'

/** The live and session replay envelopes put the same part at different depths. */
export function sandboxPart(data: Record<string, unknown>) {
  return recordValue(data.part) ?? recordValue(recordValue(data.properties)?.part)
}

export function assistantPart(data: Record<string, unknown>, part: Record<string, unknown>) {
  const envelope = recordValue(data.properties) ?? data
  const role = part.role ?? recordValue(envelope.info)?.role
  return (role === undefined || role === 'assistant') && (part.type ?? 'text') === 'text'
}

export function partTextKey(part: Record<string, unknown>): string | undefined {
  // A provider can rotate messageID mid-sentence. The part id is stable in its session.
  if (typeof part.id !== 'string' || !part.id) return undefined
  const session = typeof part.sessionID === 'string' ? part.sessionID : ''
  return JSON.stringify([session, part.type, part.role, part.id])
}

export function partSnapshotText(part: Record<string, unknown>): string | undefined {
  if (typeof part.text === 'string') return part.text
  return typeof part.content === 'string' ? part.content : undefined
}

/**
 * A sampled frame's delta covers only the last token. Its snapshot includes all updates
 * since our last observation. Keep one string per native part for this turn.
 */
export function partIncrement(
  data: Record<string, unknown>,
  part: Record<string, unknown>,
  history: Map<string, string> | undefined,
): string | undefined {
  const delta = data.delta ?? recordValue(data.properties)?.delta
  const chunk = typeof delta === 'string' ? delta : undefined
  const snapshot = partSnapshotText(part)
  if (!history) return chunk ?? snapshot
  const key = partTextKey(part)
  if (key === undefined) return chunk ?? snapshot
  const previous = history.get(key) ?? ''
  if (snapshot === undefined) {
    if (chunk) history.set(key, previous + chunk)
    return chunk
  }
  if (!snapshot || snapshot === previous) return undefined
  history.set(key, snapshot)
  // A subsequent commentary item can reuse the same id with unrelated text.
  return snapshot.startsWith(previous) ? snapshot.slice(previous.length) : snapshot
}
