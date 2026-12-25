#!/usr/bin/env node
/**
 * Refresh the committed Router price copy from a Router repository the caller has already fetched.
 *
 * The copy's owner is tangle-router `pricing/researched-provider-prices.json`: each row's cache
 * rates and the git commit those bytes were read from. The served catalog is a different owner.
 * `publishAuthorizingRate` (tangle-router `lib/model-catalog/row-metadata.ts`) deletes
 * `input_cache_read` and `input_cache_write` and publishes the trusted price row, and
 * `lib/model-catalog-price.ts` reads only prompt and completion. The repository is private and
 * is not a published npm package, so a consumer cannot read this card from the registry either.
 *
 *   node scripts/refresh-router-prices.mjs --schedule --router-dir <tangle-router git dir> [--router-ref <ref>] [--runtime <checkout>]
 *   node scripts/refresh-router-prices.mjs --commit-log <schedule log> --runtime <checkout>
 *
 * `--schedule` reads `<ref>:pricing/researched-provider-prices.json` (default ref HEAD) from a local
 * repository, bare or not, and prints either `unchanged` or the new copy with its bytes and their
 * hashes. It fetches nothing and edits nothing, and it needs only node and git: the copy is
 * render()'s own output, which Biome does not format (biome.json), so no installed package is read.
 * The build host fetches the Router with its own git identity and runs both steps; `--commit-log`
 * commits the printed copy with that host's identity and pushes the branch. The host timer
 * (tangle-tools `system-crons/router-price-refresh`) opens and gates the pull request.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { committedSource, render, routerPrices } from './sync-router-prices.mjs'

export const CATALOG = 'pricing/researched-provider-prices.json'
export const GENERATED_PATH = 'src/pricing/router-prices.generated.ts'
export const RELEASE_NOTE_PATH = '.release-notes/router-prices-sync.md'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED = new Set([GENERATED_PATH, RELEASE_NOTE_PATH])

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

const git = (cwd, args, options = {}) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  maxBuffer: 64 << 20,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  ...options,
})

export function branchName(routerSha, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z')
  return `chore/router-prices-sync/${stamp}-${routerSha.slice(0, 7)}`
}

/** The catalog at `ref` in a local Router repository, rendered the way the committed copy is written. */
export function readCatalog(routerDir, ref = 'HEAD') {
  let commit
  try {
    commit = git(routerDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim()
  } catch {
    throw new Error(`${routerDir} holds no commit ${ref}: fetch the Router into it first`)
  }
  const committedAt = git(routerDir, ['show', '-s', '--format=%cI', commit]).trim()
  const rows = JSON.parse(git(routerDir, ['show', `${commit}:${CATALOG}`]))
  const prices = routerPrices(rows, committedAt)
  const source = { repository: 'tangle-network/tangle-router', path: CATALOG, commit, committedAt }
  const text = render(prices, source)
  const note = `type: patch\n---\nModel prices from the Router catalog at ${commit.slice(0, 10)} (committed ${committedAt.slice(0, 10)}): ${Object.keys(prices).length} model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.\n`
  return { commit, committedAt, text, note, count: Object.keys(prices).length }
}

export function unchangedLine(catalog) {
  return `router-price-refresh: unchanged router=${catalog.commit} committedAt=${catalog.committedAt}\n`
}

/** The bytes the schedule prints when the copy differs. Paths are the two files the commit may contain. */
export function scheduleLines(catalog) {
  const files = [[GENERATED_PATH, catalog.text], [RELEASE_NOTE_PATH, catalog.note]]
  const lines = [`router-price-refresh: changed router=${catalog.commit} committedAt=${catalog.committedAt} count=${catalog.count}`]
  for (const [path, text] of files) {
    lines.push(`router-price-refresh-file: ${path} ${Buffer.from(text).toString('base64')}`)
    lines.push(`router-price-refresh-sha256: ${path} ${sha256(text)}`)
  }
  lines.push('router-price-refresh: end', '')
  return lines.join('\n')
}

export function parseScheduleLog(text) {
  let status = null
  const files = new Map()
  const hashes = new Map()
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/u, '')
    const unchanged = /^router-price-refresh: unchanged router=([0-9a-f]{40}) committedAt=(\S+)$/u.exec(line)
    if (unchanged) {
      status = { changed: false, router: unchanged[1], committedAt: unchanged[2] }
      continue
    }
    const changed = /^router-price-refresh: changed router=([0-9a-f]{40}) committedAt=(\S+) count=(\d+)$/u.exec(line)
    if (changed) {
      status = { changed: true, router: changed[1], committedAt: changed[2], count: Number(changed[3]) }
      continue
    }
    const file = /^router-price-refresh-file: (\S+) ([A-Za-z0-9+/=]+)$/u.exec(line)
    if (file) {
      if (!ALLOWED.has(file[1])) throw new Error(`schedule record names an unexpected path: ${file[1]}`)
      files.set(file[1], Buffer.from(file[2], 'base64').toString('utf8'))
      continue
    }
    const hash = /^router-price-refresh-sha256: (\S+) ([0-9a-f]{64})$/u.exec(line)
    if (hash) {
      if (!ALLOWED.has(hash[1])) throw new Error(`schedule record names an unexpected path: ${hash[1]}`)
      hashes.set(hash[1], hash[2])
    }
  }
  if (status === null) throw new Error('schedule record has no router-price-refresh result')
  if (!status.changed) return { ...status, files }
  for (const path of ALLOWED) {
    const body = files.get(path)
    if (body === undefined) throw new Error(`schedule record is missing ${path}`)
    if (hashes.get(path) !== sha256(body)) throw new Error(`schedule record hash does not match ${path}`)
  }
  return { ...status, files }
}

/**
 * Commit a parsed schedule onto a new branch of `runtimeDir` and push it.
 * A record whose bytes are already committed reports unchanged and does not push.
 */
export function commitParsed({ runtimeDir, parsed, now = new Date(), remote = 'origin', push = true }) {
  if (!parsed.changed) return { changed: false, router: parsed.router, committedAt: parsed.committedAt }
  const generated = parsed.files.get(GENERATED_PATH)
  const note = parsed.files.get(RELEASE_NOTE_PATH)
  const source = committedSource(generated)
  if (source?.commit !== parsed.router) throw new Error('schedule record does not name its router commit')
  if (!note.startsWith('type: patch\n')) throw new Error('schedule record note is not a patch release note')
  mkdirSync(dirname(join(runtimeDir, GENERATED_PATH)), { recursive: true })
  mkdirSync(dirname(join(runtimeDir, RELEASE_NOTE_PATH)), { recursive: true })
  writeFileSync(join(runtimeDir, GENERATED_PATH), generated)
  writeFileSync(join(runtimeDir, RELEASE_NOTE_PATH), note)
  const dirty = git(runtimeDir, ['status', '--porcelain', '--', GENERATED_PATH, RELEASE_NOTE_PATH]).trim()
  if (dirty === '') return { changed: false, router: parsed.router, committedAt: parsed.committedAt }
  const branch = branchName(parsed.router, now)
  git(runtimeDir, ['switch', '-c', branch])
  git(runtimeDir, ['add', '--', GENERATED_PATH, RELEASE_NOTE_PATH])
  git(runtimeDir, ['commit', '-m', `chore(pricing): copy the Router price card at ${parsed.router.slice(0, 10)}`])
  const head = git(runtimeDir, ['rev-parse', 'HEAD']).trim()
  if (push) git(runtimeDir, ['push', remote, `HEAD:refs/heads/${branch}`])
  return { changed: true, branch, head, router: parsed.router, committedAt: parsed.committedAt }
}

function schedule(runtimeRoot, routerDir, ref) {
  const catalog = readCatalog(routerDir, ref)
  const currentPath = join(runtimeRoot, GENERATED_PATH)
  const current = existsSync(currentPath) ? readFileSync(currentPath, 'utf8') : ''
  process.stdout.write(current === catalog.text ? unchangedLine(catalog) : scheduleLines(catalog))
}

function commitLog(logPath, runtimeDir) {
  const parsed = parseScheduleLog(readFileSync(logPath, 'utf8'))
  const result = commitParsed({ runtimeDir, parsed })
  if (!result.changed) {
    process.stdout.write(`router-price-refresh: unchanged router=${result.router} committedAt=${result.committedAt}\n`)
    return
  }
  process.stdout.write(`router-price-refresh: committed branch=${result.branch} head=${result.head} router=${result.router}\n`)
}

function main(argv) {
  const value = (name) => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : null
  }
  if (argv.includes('--schedule')) {
    const routerDir = value('--router-dir')
    if (!routerDir) throw new Error('usage: refresh-router-prices.mjs --schedule --router-dir <tangle-router git dir> [--router-ref <ref>]')
    schedule(value('--runtime') ?? ROOT, resolve(routerDir), value('--router-ref') ?? 'HEAD')
    return
  }
  if (argv.includes('--commit-log')) {
    const logPath = value('--commit-log')
    const runtimeDir = value('--runtime') ?? ROOT
    if (!logPath || !runtimeDir) throw new Error('usage: refresh-router-prices.mjs --commit-log <file> --runtime <checkout>')
    commitLog(logPath, runtimeDir)
    return
  }
  throw new Error('usage: refresh-router-prices.mjs --schedule --router-dir <tangle-router git dir> | --commit-log <file> --runtime <checkout>')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
