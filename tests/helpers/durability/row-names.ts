import type { SpawnEvent } from '../../../src/runtime/supervise/types'

/** `lead:execution-admitted-intent`, `hull:settled`: whose row it is and its kind. */
export function rowNames(events: readonly SpawnEvent[], labels = new Map<string, string>()) {
  return events.map((event) => {
    if (event.kind === 'spawned')
      labels.set(event.id, event.parent === undefined ? 'lead' : event.label)
    const kind =
      event.kind === 'execution-admitted' ? `${event.kind}-${event.admission.phase}` : event.kind
    return 'id' in event ? `${labels.get(event.id) ?? event.id}:${kind}` : kind
  })
}
