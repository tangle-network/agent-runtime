import { types } from 'node:util'
import { replaySlice } from '../../durable/replay-slice'
import { isStoredList } from '../../durable/stored-list'
import { ValidationError } from '../../errors'

/** Deeply detach and freeze untrusted data at a runtime decision boundary. The clone prevents the
 * caller from mutating it later; the freeze prevents downstream code from mutating the snapshot.
 * Strings are immutable, so the snapshot shares the caller's strings instead of copying them. */
export function detachedSnapshot<T>(value: T, context: string): T {
  return deepFreeze(detachedCopy(value, context))
}

/** Capture private data before queueing, even when validation will yield. The copy shares the
 * caller's strings, so its cost is the value's objects and never its text. */
export function detachedCopy<T>(value: T, context: string): T {
  try {
    return cloneSharingStrings(value)
  } catch (error) {
    throw new ValidationError(`${context}: input must be structured-cloneable`, { cause: error })
  }
}

/** Large executor outputs need a frozen snapshot before passing them to an external store. */
export async function evidenceSnapshot(value: unknown): Promise<unknown> {
  const slice = replaySlice()
  const copy = detachedCopy(value, 'executor evidence')
  if (!copy || typeof copy !== 'object') return copy
  await slice()
  const seen = new Set<object>()
  for (const child of Object.values(copy)) {
    const pending = slice()
    if (pending) await pending
    if (!Array.isArray(child) || isStoredList(child)) continue
    for (const event of child) {
      deepFreeze(event, seen)
      const yielded = slice()
      if (yielded) await yielded
    }
  }
  return deepFreeze(copy, seen)
}

/** Detach a value from its caller and freeze it, without the `ValidationError` framing
 *  {@link detachedSnapshot} adds. For a boundary that has already validated its input. */
export function detachedFrozen<T>(value: T): T {
  return deepFreeze(cloneSharingStrings(value))
}

/**
 * `structuredClone` that shares strings instead of copying them.
 *
 * `structuredClone` copies every string, and a copied string buys no isolation: only objects and
 * arrays can change through a shared reference. A spawned profile passes several boundaries, and
 * each one kept its own copy: a child profile that mounts a 5.3 MB file packet was held four times
 * per spawned child, and a hosted coordinator ran out of heap after 37 spawns. A finished turn is
 * larger still: its events name one tool output up to three times, so copying a 600 MB turn needed
 * 1.8 GB before it could be stored.
 *
 * Plain objects and arrays are walked here, keeping shared references and cycles. Every other
 * value (a Date, a Map, a view, a class instance, a proxy, a function) goes to `structuredClone`
 * itself, which copies or refuses it exactly as before. A stored list cannot change, so it is shared.
 */
function cloneSharingStrings<T>(value: T): T {
  const copies = new Map<object, unknown>()
  // A worklist, not recursion: a deeply nested transcript must not end the stack.
  const pending: Array<[source: object, target: object]> = []
  const copy = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') {
      return typeof node === 'function' || typeof node === 'symbol' ? structuredClone(node) : node
    }
    if (isStoredList(node)) return node
    const known = copies.get(node)
    if (known !== undefined) return known
    const plain =
      !types.isProxy(node) &&
      (Array.isArray(node) || Object.getPrototypeOf(node) === Object.prototype)
    const target: unknown = !plain
      ? structuredClone(node)
      : Array.isArray(node)
        ? new Array(node.length)
        : {}
    copies.set(node, target)
    if (plain) pending.push([node, target as object])
    return target
  }
  const root = copy(value)
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [source, target] = next
    for (const key of Object.keys(source)) {
      const item = copy((source as Record<string, unknown>)[key])
      // Plain assignment to `__proto__` would set the prototype instead of the field.
      if (key === '__proto__')
        Object.defineProperty(target, key, {
          value: item,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      else (target as Record<string, unknown>)[key] = item
    }
  }
  return root as T
}

/**
 * Replace each string in a freshly parsed JSON value with an equal string already in `pool`, and
 * add the new ones. One recovery pass parses every interrupted child's profile from its own blob,
 * so children that carry the same file packet would otherwise hold one copy each. The value is
 * updated in place, so it must belong to the caller; frozen objects are left as they are.
 */
export function shareParsedStrings<T>(value: T, pool: Map<string, string>): T {
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || Object.isFrozen(node)) return
    if (isStoredList(node)) return
    if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype) return
    const target = node as Record<string, unknown>
    for (const key of Object.keys(target)) {
      const item = target[key]
      if (typeof item !== 'string') {
        visit(item)
        continue
      }
      const shared = pool.get(item)
      if (shared === undefined) pool.set(item, item)
      else target[key] = shared
    }
  }
  visit(value)
  return value
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  // `Object.freeze` throws `TypeError: Cannot freeze array buffer views with elements` on any
  // non-empty TypedArray or Buffer, so binary inside a payload must be handed back untouched
  // rather than frozen. Its bytes are already detached by the `structuredClone` above.
  if (
    value === null ||
    typeof value !== 'object' ||
    ArrayBuffer.isView(value) ||
    isStoredList(value) ||
    seen.has(value)
  ) {
    return value
  }
  seen.add(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen)
  return Object.freeze(value)
}
