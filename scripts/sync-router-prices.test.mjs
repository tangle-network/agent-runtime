// The Router price copy: a harness CLI id is priced as its vendor's own id, the copy carries its Router commit's
// date, and a release is refused a copy older than its limit.
import assert from 'node:assert/strict'
import { test } from 'vitest'

import { readFileSync } from 'node:fs'

import { CLI_ID_ALIASES, committedSource, render, routerPrices, staleCopy } from './sync-router-prices.mjs'

const card = (modelId, provider, input, output) => ({ modelId, provider, status: 'priced', inputPerToken: input, outputPerToken: output, cachedInputPerToken: null, cacheWriteInputPerToken: null })

test('a harness CLI id is priced as its vendor id, and only when the Router prices that id', () => {
  const priced = routerPrices([card('kimi-k3.1-pro', 'moonshot', 3e-6, 1.5e-5), card('glm-5.3', 'zai', 1.4e-6, 4.4e-6)])
  assert.deepEqual(priced['k3.1-pro'], priced['kimi-k3.1-pro'])
  assert.equal('k3' in priced, false, 'kimi-k3 has no card here, so no price is invented for its CLI id')
  const direct = routerPrices([card('k3', 'kimi-code', 1e-6, 1e-5), card('kimi-k3', 'moonshot', 3e-6, 1.5e-5)])
  assert.equal(direct.k3.provider, 'kimi-code', 'a CLI id the Router prices directly keeps its own card')
  assert.deepEqual(Object.keys(CLI_ID_ALIASES), ['k3', 'k3.1-pro'])
})

test('a model with a dated price change is copied at the price in force on the catalog date', () => {
  // Both pairs as the Router listed them on 2026-12-24. Dates compared as text put the undated Argon row last, so the
  // copy priced it at half of what the Router charged, and put the 2027 Flash price in force before it began.
  const official = (id, input, output, effectiveFrom) => ({ ...card(id, 'google', input, output), authority: 'provider_official', ...(effectiveFrom ? { effectiveFrom } : {}) })
  const rows = [
    official('gemini-4-argon', 2e-6, 1e-5),
    official('gemini-4-argon', 4e-6, 2e-5, '2026-12-01T00:00:00.000Z'),
    official('gemini-3.8-flash', 7.5e-7, 3.75e-6, '2026-10-01T00:00:00.000Z'),
    official('gemini-3.8-flash', 1.5e-6, 7.5e-6, '2027-01-01T00:00:00.000Z'),
  ]
  const inputs = (at, order = rows) => { const p = routerPrices(order, at); return [p['gemini-4-argon'].input, p['gemini-3.8-flash'].input] }
  assert.deepEqual(inputs('2026-11-30T23:00:00Z'), [2e-6, 7.5e-7])
  assert.deepEqual(inputs('2026-12-24T06:13:42-08:00'), [4e-6, 7.5e-7])
  assert.deepEqual(inputs('2026-12-24T06:13:42-08:00', [...rows].reverse()), [4e-6, 7.5e-7])
  assert.deepEqual(inputs('2027-01-01T00:00:00Z'), [4e-6, 1.5e-6])
})

test('the copy carries the date of the Router commit it was synced from', () => {
  const source = { repository: 'tangle-network/tangle-router', path: 'pricing/researched-provider-prices.json', commit: 'a'.repeat(40), committedAt: '2026-11-28T20:00:00-08:00' }
  const text = render({ 'glm-5.4': { provider: 'zai', input: 1.4e-6, cachedInput: 2.6e-7, cacheWrite: 0, output: 4.4e-6 } }, source)
  assert.deepEqual(committedSource(text), source)
  // The committed copy is render()'s output byte for byte, with nothing reformatting it, and names its Router commit.
  const file = readFileSync(new URL('../src/pricing/router-prices.generated.ts', import.meta.url), 'utf8')
  const committed = committedSource(file)
  assert.match(committed?.commit ?? '', /^[0-9a-f]{40}$/u)
  const prices = JSON.parse(file.slice(file.indexOf('= {\n', file.indexOf('ROUTER_TOKEN_PRICES')) + 2))
  assert.equal(file, render(prices, committed))
  assert.equal(committedSource('// no source line here\nexport const ROUTER_TOKEN_PRICES = {} as const\n'), null)
})

test('a release is refused a copy older than its limit, or one with no Router commit date', () => {
  const now = Date.parse('2026-11-29T00:00:00Z'), day = 86_400_000
  // The copy as committed from 2026-10-07 to 2026-11-28: no date, because the script did not record one.
  assert.match(staleCopy({ commit: 'b'.repeat(40) }, { now, maxAgeDays: 3 }), /no Router commit date/u)
  assert.match(staleCopy({ committedAt: '2026-10-08T02:44:02Z' }, { now, maxAgeDays: 3 }), /days old, past 3/u)
  assert.equal(staleCopy({ committedAt: new Date(now - 2 * day).toISOString() }, { now, maxAgeDays: 3 }), null)
  assert.match(staleCopy({ committedAt: new Date(now - 4 * day).toISOString() }, { now, maxAgeDays: 3 }), /run node scripts\/sync-router-prices\.mjs/u)
})
