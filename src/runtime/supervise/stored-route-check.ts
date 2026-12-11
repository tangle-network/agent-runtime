import { isRecord } from '@tangle-network/agent-core'
import { jsonDataProblem } from '../../json-data-problem'
import type { RouteWhen } from '../../mcp/tools/coordination-route-contracts'

// A stored check's identity is its declaration, never the bundled function text. Only the
// original check can assert that its input must be a map of named node outputs.
const storedChecks = new WeakMap<object, readonly string[]>()

export function storedGraphCheck<T extends object>(check: T, when: RouteWhen): T {
  const nodes = new Set<string>()
  for (const condition of 'all' in when ? when.all : [when]) {
    if (condition.node !== undefined) nodes.add(condition.node)
  }
  storedChecks.set(check, Object.freeze([...nodes]))
  return check
}

export function isStoredGraphCheck(check: unknown): boolean {
  return typeof check === 'function' && storedChecks.has(check)
}

export function submissionNodes(check: object): readonly string[] | undefined {
  const nodes = storedChecks.get(check)
  return nodes?.length ? nodes : undefined
}

/** A harness can encode the result argument as JSON inside the MCP request. Decode once,
 * only for a named route, and pass the same value to the check and the durable commit. */
export function submittedGraphValue(check: object, value: unknown): unknown {
  if (typeof value !== 'string' || !submissionNodes(check)) return value
  try {
    const decoded: unknown = JSON.parse(value)
    if (isRecord(decoded) && jsonDataProblem(decoded) === undefined) return decoded
  } catch {
    // Let the original check refuse malformed input and count the attempt.
  }
  return value
}
