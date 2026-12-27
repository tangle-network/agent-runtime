import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { SandboxSession } from '@tangle-network/sandbox'

/**
 * The SDK replays the same exact-execution URL for two independent readers. Name the
 * real result call on its loopback HTTP request so the fault peer can cut only its
 * transport. Both readers still run the SDK, HTTP, native worker and retained journal.
 * Only registered fixture origins receive labels. Concurrent capacity drives share the
 * SDK observer, and the last drive restores the original method when it closes.
 */
const origins = new Set()
const readingResult = new AsyncLocalStorage()
const reviewingSandbox = new AsyncLocalStorage()
const reconnectingProvider = new AsyncLocalStorage()
const requests = channel('undici:request:create')
const result = SandboxSession.prototype.result

function identifyRequest({ request }) {
  if (!origins.has(request.origin)) return
  if (reviewingSandbox.getStore()) request.addHeader('x-fixture-review-lookup', '1')
  if (reconnectingProvider.getStore()) request.addHeader('x-fixture-provider-lookup', '1')
  if (request.path.includes('/agents/')) {
    request.addHeader(
      'x-fixture-observation-reader',
      readingResult.getStore() ? 'result' : 'events',
    )
  }
}

/** Label only the public review client's GET, independently of provider execution lookups. */
export function identifyReviewLookups(client) {
  return { get: (...args) => reviewingSandbox.run(true, () => client.get(...args)) }
}

/** Distinguish the actual Tangle provider's reconnect from the SDK's physical wake checks. */
export function identifyProviderLookups(provider) {
  return {
    ...provider,
    get: (...args) => reconnectingProvider.run(true, () => provider.get(...args)),
  }
}

export function identifyObservationReads(baseUrl) {
  const origin = new URL(baseUrl).origin
  if (!origins.size) {
    SandboxSession.prototype.result = function (...args) {
      return readingResult.run(true, () => result.apply(this, args))
    }
    requests.subscribe(identifyRequest)
  }
  origins.add(origin)
  return () => {
    origins.delete(origin)
    if (!origins.size) {
      requests.unsubscribe(identifyRequest)
      SandboxSession.prototype.result = result
    }
  }
}
