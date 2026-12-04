import { AsyncLocalStorage } from 'node:async_hooks'
import type { SubscriptionTurnPrice } from './contracts/accounting'

type TurnObserver = (id: string, receipt: SubscriptionTurnPrice) => void
const observers = new AsyncLocalStorage<TurnObserver>()

/** Attribute local executor receipts to the dispatch that opened this asynchronous scope. */
export function observeSubscriptionUsage<T>(
  observe: TurnObserver,
  dispatch: () => Promise<T>,
): Promise<T> {
  return observers.run(observe, dispatch)
}

export function recordSubscriptionUsage(id: string, receipt: SubscriptionTurnPrice): void {
  observers.getStore()?.(id, receipt)
}
