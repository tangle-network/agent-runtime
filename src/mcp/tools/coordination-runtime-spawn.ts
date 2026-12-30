import { errMessage } from '../../runtime/supervise/error-message'
import type { SpawnAdmission } from './coordination-contracts'
import type { ContinuityMode } from './coordination-messages'

/** What a keyed runtime spawn (a flow's entry or route, a map's item or join) became. */
export type RuntimeSpawnOutcome =
  /** `committed`: the key already has a durable done result; no new execution ran. */
  | {
      readonly workerId: string
      readonly committed: boolean
      /** How a started worker continued, and what a requested resume could not keep. */
      readonly continuity?: ContinuityMode
      readonly note?: string
    }
  /** The key and its one replacement both have a prior worker started without a terminal receipt. */
  | { readonly inDoubt: true }
  | { readonly refused: string; readonly code?: string }

/**
 * Admit one keyed runtime spawn. A key whose prior worker is in doubt (started in a dead process
 * with no terminal receipt) is re-admitted once under `<key>#2`, the replacement key the
 * `spawn_worker` contract names; a replacement that is in doubt too is reported, never retried.
 */
export async function admitRuntimeSpawn(
  admitSpawn: (input: SpawnAdmission) => Promise<unknown>,
  input: SpawnAdmission & { readonly key: string },
): Promise<RuntimeSpawnOutcome> {
  for (const key of [input.key, `${input.key}#2`]) {
    let response: unknown
    try {
      response = await admitSpawn({ ...input, key })
    } catch (error) {
      return { refused: errMessage(error) }
    }
    const started = response as Partial<
      Record<'workerId' | 'resumed' | 'error' | 'reason' | 'continuity' | 'continuityNote', unknown>
    >
    if (typeof started.workerId === 'string') {
      const { continuity, continuityNote } = started
      return {
        workerId: started.workerId,
        committed: started.resumed === 'completed',
        ...(continuity === 'fresh' || continuity === 'resume' ? { continuity } : {}),
        ...(typeof continuityNote === 'string' ? { note: continuityNote } : {}),
      }
    }
    if (started.error !== 'in-doubt') {
      return {
        refused: typeof started.reason === 'string' ? started.reason : 'spawn refused',
        ...(typeof started.error === 'string' ? { code: started.error } : {}),
      }
    }
  }
  return { inDoubt: true }
}
