/**
 * Why `value` is not plain JSON data, or undefined when it is. Inspects descriptors instead of
 * invoking accessors; JSON has no getters, symbols, prototypes, sparse arrays, undefined, closures
 * or cycles. Repeated non-cyclic references remain JSON data.
 *
 * This module imports nothing, so a light entry (`/derive`) checks JSON without loading the
 * error taxonomy and the agent-eval root behind it; `assertJsonData` throws its answer.
 */
export function jsonDataProblem(value: unknown, visiting = new Set<object>()): string | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return undefined
  if (!value || typeof value !== 'object' || visiting.has(value))
    return 'expected finite, acyclic JSON data without executable values'
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return 'expected plain JSON objects and arrays'
  visiting.add(value)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (array && keys.length !== value.length + 1) return 'sparse arrays are not canonical JSON'
  for (const key of keys) {
    if (array && key === 'length') continue
    const property = typeof key === 'string' ? descriptors[key] : undefined
    if (!property || !property.enumerable || !('value' in property))
      return 'JSON data cannot contain symbols, hidden properties or accessors'
    if (array && (!/^(0|[1-9]\d*)$/.test(key as string) || Number(key) >= value.length))
      return 'arrays may contain only indexed JSON values'
    const problem = jsonDataProblem(property.value, visiting)
    if (problem !== undefined) return problem
  }
  visiting.delete(value)
  return undefined
}
