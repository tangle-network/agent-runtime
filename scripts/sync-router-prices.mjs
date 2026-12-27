#!/usr/bin/env node
/**
 * Generate src/pricing/router-prices.generated.ts from the Router's price catalog, the one source
 * of model prices: tangle-router `pricing/researched-provider-prices.json`. Runtime prices tokens
 * no provider billed (a subscription seat, a harness that reports no cost) from this copy and from
 * nothing else, so a run's API-equivalent cost and the Router's charge for the same tokens agree.
 *
 *   node scripts/sync-router-prices.mjs --router <tangle-router checkout> [--ref origin/main] [--check] [--release-note FILE]
 *   node scripts/sync-router-prices.mjs --max-age-days N
 *
 * `--check` fails when the committed copy differs from the catalog at that ref. `--release-note` also writes
 * `.release-notes/router-prices-sync.md` for the pull request the build-host refresh opens.
 * `--max-age-days` fails when the committed copy was synced from a Router commit older than N days: a release is
 * prepared only after a fresh copy is merged (scripts/prepare-release.mjs). The copy had not been refreshed from
 * 2026-10-07 to 2026-11-28 while the Router refreshed its card every four hours, so every card added in seven weeks
 * was invisible to the Runtime's priceTokens.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CATALOG = 'pricing/researched-provider-prices.json'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(ROOT, 'src', 'pricing', 'router-prices.generated.ts')

const rate = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

/**
 * Model ids as a harness CLI reports them, for the CLIs that drop the vendor's prefix: each is priced as the
 * Router's own id beside it, when the Router prices that id. The Lab's Kimi seat reports `k3.1-pro`; the Router's
 * card is `kimi-k3.1-pro`. A CLI id the Router prices directly is left alone.
 */
export const CLI_ID_ALIASES = { k3: 'kimi-k3', 'k3.1-pro': 'kimi-k3.1-pro' }

const DAY_MS = 86_400_000

/** When a row's price starts, in ms. A row that names no start has always applied. */
function startOf(row) {
  if (row.effectiveFrom == null) return -Infinity
  const at = Date.parse(row.effectiveFrom)
  if (!Number.isFinite(at)) throw new Error(`${row.modelId}: unreadable effectiveFrom ${row.effectiveFrom}`)
  return at
}

function wins(price, prior, when) {
  const inForce = price.startsAt <= when
  if (inForce !== prior.startsAt <= when) return inForce
  if (price.official !== prior.official) return price.official
  // Two providers' prices are no sequence: keep the later start, and the undated one over a dated one.
  if (price.provider !== prior.provider) return prior.startsAt !== -Infinity && (price.startsAt === -Infinity || price.startsAt > prior.startsAt)
  // Two prices that both start later: the nearer one applies first.
  return inForce ? price.startsAt > prior.startsAt : price.startsAt < prior.startsAt
}

/**
 * One price per model id. A row states its rates directly or under `policy` (the rates the Router
 * bills by); a `free` row prices at zero. A model keeps one row per price change, so the price in force at `at` (the
 * catalog commit's date) wins over one that starts later; then the provider's own published price, then the latest
 * start, where a provider's row with no start date is its oldest. Request-size tiers (`policy.tiers`) depend on each
 * request's prompt, which a run total does not keep, so the base rates are used for aggregated receipts.
 */
export function routerPrices(rows, at = Date.now()) {
  const when = typeof at === 'number' ? at : Date.parse(at)
  if (!Number.isFinite(when)) throw new Error(`routerPrices needs the catalog's date, got ${at}`)
  const chosen = new Map()
  for (const row of rows) {
    if (typeof row?.modelId !== 'string' || row.modelId.length === 0) continue
    const source = row.policy ?? row
    const free = row.status === 'free'
    const input = free ? 0 : rate(source.inputPerToken)
    const output = free ? 0 : rate(source.outputPerToken)
    if (input === null || output === null) continue
    const price = {
      provider: row.provider,
      input,
      cachedInput: free ? 0 : rate(source.cachedInputPerToken),
      cacheWrite: free ? 0 : rate(source.cacheWriteInputPerToken),
      output,
      ...(!free && source.tiers?.length ? { tiers: source.tiers } : {}),
      startsAt: startOf(row),
      official: row.authority === 'provider_official',
    }
    const prior = chosen.get(row.modelId)
    if (prior === undefined || wins(price, prior, when)) chosen.set(row.modelId, price)
  }
  for (const [cliId, routerId] of Object.entries(CLI_ID_ALIASES)) {
    if (chosen.has(cliId) || !chosen.has(routerId)) continue
    chosen.set(cliId, chosen.get(routerId))
  }
  return Object.fromEntries([...chosen.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([id, { official: _official, startsAt: _startsAt, ...price }]) => [id, price]))
}

/** Why a copy synced from `source` is too old to release with, or null when it is fresh enough. Pure. */
export function staleCopy(source, { now = Date.now(), maxAgeDays }) {
  const at = Date.parse(String(source?.committedAt ?? ''))
  if (!Number.isFinite(at)) {
    return 'the committed copy names no Router commit date: run node scripts/sync-router-prices.mjs --router <tangle-router checkout>, merge the copy, then prepare the release'
  }
  const ageDays = (now - at) / DAY_MS
  if (ageDays > maxAgeDays) {
    return `the Router price copy is ${ageDays.toFixed(1)} days old, past ${maxAgeDays}: run node scripts/sync-router-prices.mjs --router <tangle-router checkout>, merge the copy, then prepare the release`
  }
  return null
}

/**
 * The source the committed copy names. The copy is render()'s output byte for byte, which Biome does not reformat
 * (biome.json leaves the generated file out), so the declaration is the JSON object render() writes. Each key sits on
 * its own line, so a refresh changes value lines and never an `export` line.
 */
export function committedSource(text) {
  const match = /^export const ROUTER_PRICE_SOURCE = (\{[^{}]*\}) as const$/mu.exec(text)
  if (match === null) return null
  try { return JSON.parse(match[1]) } catch { return null }
}

export function render(prices, source) {
  return `// Generated by scripts/sync-router-prices.mjs from ${source.repository} ${source.path} at ${source.commit}.
// Do not edit: run the script against the Router to change a price. USD per token.
import type { RouterTokenPrice } from './router-prices'

/** The Router catalog file and commit these prices were copied from. */
export const ROUTER_PRICE_SOURCE = ${JSON.stringify(source, null, 2)} as const

/** USD per token for each model id the Router prices. */
export const ROUTER_TOKEN_PRICES: Readonly<Record<string, RouterTokenPrice>> = ${JSON.stringify(prices, null, 2)}
`
}

function main(argv) {
  const value = (name, fallback) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : fallback }
  if (argv.includes('--max-age-days')) {
    const maxAgeDays = Number(value('--max-age-days', '3'))
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) throw new Error('--max-age-days takes a non-negative number of days')
    const why = staleCopy(committedSource(readFileSync(TARGET, 'utf8')), { maxAgeDays })
    if (why !== null) { process.stderr.write(`${why}\n`); process.exitCode = 1 } else process.stdout.write(`the Router price copy is at most ${maxAgeDays} days old\n`)
    return
  }
  const router = value('--router', process.env.TANGLE_ROUTER_DIR)
  if (!router) throw new Error('usage: sync-router-prices.mjs --router <tangle-router checkout> [--ref origin/main] [--check]')
  const ref = value('--ref', 'origin/main')
  const git = (...args) => execFileSync('git', ['-C', resolve(router), ...args], { encoding: 'utf8', maxBuffer: 64 << 20 })
  const commit = git('rev-parse', ref).trim()
  const committedAt = git('show', '-s', '--format=%cI', commit).trim()
  const rows = JSON.parse(git('show', `${commit}:${CATALOG}`))
  const prices = routerPrices(rows, committedAt)
  const text = render(prices, { repository: 'tangle-network/tangle-router', path: CATALOG, commit, committedAt })
  if (argv.includes('--check')) {
    const current = readFileSync(TARGET, 'utf8')
    if (current !== text) {
      process.stderr.write(`${TARGET} differs from ${CATALOG} at ${commit}; run scripts/sync-router-prices.mjs --router ${router}\n`)
      process.exitCode = 1
    }
    return
  }
  writeFileSync(TARGET, text)
  const note = value('--release-note', null)
  if (note !== null) {
    writeFileSync(note, `type: patch\n---\nModel prices from the Router catalog at ${commit.slice(0, 10)} (committed ${committedAt.slice(0, 10)}): ${Object.keys(prices).length} model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.\n`)
  }
  process.stdout.write(`wrote ${Object.keys(prices).length} model prices from ${commit} (${committedAt})\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
