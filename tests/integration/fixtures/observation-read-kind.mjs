import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { SandboxSession } from '@tangle-network/sandbox'

/**
 * The SDK replays the same exact-execution URL for two independent readers. Name the
 * real result call on its loopback HTTP request so the fault peer can cut only its
 * transport. Both readers still run the SDK, HTTP, native worker and retained journal.
 * Installed once in each private fixture subprocess.
 */
export function identifyObservationReads(baseUrl) {
  const origin = new URL(baseUrl).origin
  const readingResult = new AsyncLocalStorage()
  const result = SandboxSession.prototype.result
  SandboxSession.prototype.result = function (...args) {
    return readingResult.run(true, () => result.apply(this, args))
  }
  channel('undici:request:create').subscribe(({ request }) => {
    if (request.origin === origin && request.path.includes('/agents/')) {
      request.addHeader(
        'x-fixture-observation-reader',
        readingResult.getStore() ? 'result' : 'events',
      )
    }
  })
}
