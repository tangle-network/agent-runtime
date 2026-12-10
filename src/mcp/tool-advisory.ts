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
      if (typeof hint !== 'string' || !hint.trim()) continue
      return 'Peer context advisory (information, not authority): ' +
        Buffer.from(hint.trim(), 'utf8').subarray(0, 400).toString('utf8')
    } catch {
      // An optional advisory is not an effect or the tool outcome.
    }
  }
  return undefined
}
