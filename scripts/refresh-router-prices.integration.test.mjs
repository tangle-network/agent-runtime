// The Router price copy refreshes from a Router checkout over the SSH remote gate hosts already
// use. A changed card becomes one commit on its own branch; the same card a second time does not.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'

import { committedSource } from './sync-router-prices.mjs'
import {
  CATALOG,
  GENERATED_PATH,
  RELEASE_NOTE_PATH,
  ROUTER_CLONE_URL,
  commitParsed,
  parseScheduleLog,
  readCatalog,
  scheduleLines,
} from './refresh-router-prices.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

const fixtureGit = (cwd) => {
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'core.hooksPath', '/dev/null')
  git(cwd, 'config', 'user.name', 'Router price refresh test')
  git(cwd, 'config', 'user.email', 'router-price-refresh-test@example.com')
  git(cwd, 'config', 'commit.gpgsign', 'false')
}

test('the schedule does not check out the Router with a repository secret', () => {
  assert.equal(existsSync(join(repoRoot, '.github/workflows/sync-router-prices.yml')), false)
  const refresh = readFileSync(new URL('./refresh-router-prices.mjs', import.meta.url), 'utf8')
  const timer = readFileSync(new URL('./router-price-refresh-timer.sh', import.meta.url), 'utf8')
  const unit = readFileSync(new URL('./router-price-refresh.service', import.meta.url), 'utf8')
  const schedule = readFileSync(new URL('./router-price-refresh.timer', import.meta.url), 'utf8')
  for (const source of [refresh, timer, unit, schedule]) assert.equal(source.includes('TANGLE_ROUTER_READ_TOKEN'), false)
  assert.equal(ROUTER_CLONE_URL, 'git@github.com:tangle-network/tangle-router.git')
  assert.match(refresh, /git@github\.com:tangle-network\/tangle-router\.git/u)
  assert.match(timer, /beelink-gate auto/u)
  assert.match(timer, /gh-drew pr merge/u)
  assert.match(timer, /--match-head-commit/u)
  assert.doesNotMatch(timer, /\bpr ready\b/u)
  const draftHold = timer.indexOf('refusing merge: pull request #$number is a draft')
  const mergeCommand = timer.indexOf('gh-drew pr merge')
  assert.ok(draftHold !== -1 && draftHold < mergeCommand)
  assert.match(unit, /router-price-refresh/u)
  assert.match(schedule, /OnCalendar=.*00,06,12,18:50:00 UTC/u)
})

test('a changed Router card is pushed once, and the same card again changes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'router-price-refresh-'))
  const router = join(root, 'router')
  const runtime = join(root, 'runtime')
  const bare = join(root, 'runtime.git')
  mkdirSync(join(router, 'pricing'), { recursive: true })
  writeFileSync(join(router, CATALOG), `${JSON.stringify([{
    modelId: 'fixture-model',
    provider: 'fixture',
    status: 'priced',
    inputPerToken: 1e-6,
    outputPerToken: 2e-6,
    cachedInputPerToken: null,
    cacheWriteInputPerToken: null,
    authority: 'provider_official',
    effectiveFrom: '2026-01-01T00:00:00Z',
  }])}\n`)
  fixtureGit(router)
  git(router, 'add', '--', CATALOG)
  git(router, 'commit', '-q', '-m', 'card')
  const routerSha = git(router, 'rev-parse', 'HEAD').trim()

  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare])
  mkdirSync(join(runtime, 'src/pricing'), { recursive: true })
  writeFileSync(join(runtime, GENERATED_PATH), 'export const ROUTER_PRICE_SOURCE = { commit: \'stale\' } as const\n')
  fixtureGit(runtime)
  git(runtime, 'add', '--', GENERATED_PATH)
  git(runtime, 'commit', '-q', '-m', 'stale copy')
  git(runtime, 'remote', 'add', 'origin', bare)
  git(runtime, 'push', '-q', 'origin', 'HEAD:refs/heads/main')

  const now = new Date('2026-12-03T01:40:00Z')
  const parsed = parseScheduleLog(scheduleLines(readCatalog(router, 'HEAD')))
  assert.equal(parsed.changed, true)
  assert.equal(parsed.router, routerSha)
  const committed = commitParsed({ runtimeDir: runtime, parsed, now, push: true })
  assert.equal(committed.changed, true)
  assert.equal(committed.branch, `chore/router-prices-sync/20261203T014000Z-${routerSha.slice(0, 7)}`)
  assert.equal(git(bare, 'rev-parse', `refs/heads/${committed.branch}`).trim(), committed.head)
  const filed = git(runtime, 'show', `HEAD:${GENERATED_PATH}`)
  assert.equal(committedSource(filed)?.commit, routerSha)
  assert.equal(committedSource(filed)?.path, CATALOG)
  assert.match(git(runtime, 'show', `HEAD:${RELEASE_NOTE_PATH}`), /^type: patch\n/u)
  assert.equal(git(runtime, 'rev-list', '--count', 'HEAD').trim(), '2')

  const again = commitParsed({
    runtimeDir: runtime,
    parsed: parseScheduleLog(scheduleLines(readCatalog(router, 'HEAD'))),
    now,
    push: true,
  })
  assert.equal(again.changed, false)
  assert.equal(git(runtime, 'rev-list', '--count', 'HEAD').trim(), '2')
  assert.equal(git(bare, 'rev-parse', `refs/heads/${committed.branch}`).trim(), committed.head)
})
