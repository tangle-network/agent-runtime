import type { McpToolDescriptor } from './protocol'

/** A bounded, optional model-facing hint from an already granted tool. A hint
 * cannot change the successful result, grant authority, or block execution. */
export function takeToolAdvisory(
  tools: Iterable<McpToolDescriptor>,
  completedTool?: string,
): string | undefined {
  for (const tool of tools) {
    if (tool.name === completedTool || !tool.advisory) continue
    try {
      const hint = tool.advisory(completedTool)
      if (typeof hint !== 'string') continue
      // Buffer.write stops before an incomplete UTF-8 character at the byte limit.
      const bytes = Buffer.allocUnsafe(400)
      const size = bytes.write(hint.trimStart())
      const text = bytes.toString('utf8', 0, size).trimEnd()
      if (text) return `Peer context advisory (informational): ${text}`
    } catch {
      // An optional advisory is not an effect or the tool outcome.
    }
  }
  return undefined
}
