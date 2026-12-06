// The Router price copy refreshes from a Router repository the host has already fetched. The schedule reads the
// catalog at the named commit of that repository with node and git alone: no network fetch and no installed package.
// A changed card becomes one commit on its own branch; the same card a second time does not.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'

const CATALOG = 'pricing/researched-provider-prices.json'
const GENERATED_PATH = 'src/pricing/router-prices.generated.ts'
const RELEASE_NOTE_PATH = '.release-notes/router-prices-sync.md'
const SCRIPTS = ['refresh-router-prices.mjs', 'sync-router-prices.mjs']

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

const fixtureGit = (cwd) => {
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'core.hooksPath', '/dev/null')
  git(cwd, 'config', 'user.name', 'Router price refresh test')
  git(cwd, 'config', 'user.email', 'router-price-refresh-test@example.com')
  git(cwd, 'config', 'commit.gpgsign', 'false')
}

const card = (modelId, input) => ({
  modelId,
  provider: 'fixture',
  status: 'priced',
  inputPerToken: input,
  outputPerToken: 2e-6,
  cachedInputPerToken: 1e-7,
  cacheWriteInputPerToken: null,
  authority: 'provider_official',
  effectiveFrom: '2026-01-01T00:00:00Z',
})

/**
 * A Router bare repository with two catalog commits, as the host's own copy is after `git fetch`, and an agent-runtime
 * checkout holding a stale copy and this commit's two scripts, with no node_modules, as the host's clone is.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'router-price-refresh-'))
  const work = join(root, 'router-work')
  mkdirSync(join(work, 'pricing'), { recursive: true })
  fixtureGit(work)
  writeFileSync(join(work, CATALOG), `${JSON.stringify([card('fixture-model', 1e-6)])}\n`)
  git(work, 'add', '--', CATALOG)
  git(work, 'commit', '-q', '-m', 'first card')
  const first = git(work, 'rev-parse', 'HEAD').trim()
  writeFileSync(join(work, CATALOG), `${JSON.stringify([card('fixture-model', 3e-6), card('fixture-next', 4e-6)])}\n`)
  git(work, 'commit', '-q', '-am', 'second card')
  const second = git(work, 'rev-parse', 'HEAD').trim()
  const router = join(root, 'tangle-router.git')
  execFileSync('git', ['clone', '-q', '--bare', work, router])

  const origin = join(root, 'runtime.git')
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin])
  const runtime = join(root, 'runtime')
  mkdirSync(join(runtime, 'src/pricing'), { recursive: true })
  mkdirSync(join(runtime, 'scripts'), { recursive: true })
  for (const name of SCRIPTS) copyFileSync(new URL(`./${name}`, import.meta.url), join(runtime, 'scripts', name))
  writeFileSync(join(runtime, GENERATED_PATH), 'export const ROUTER_PRICE_SOURCE = { commit: \'stale\' } as const\n')
  fixtureGit(runtime)
  git(runtime, 'add', '--', 'scripts', GENERATED_PATH)
  git(runtime, 'commit', '-q', '-m', 'stale copy')
  git(runtime, 'remote', 'add', 'origin', origin)
  git(runtime, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  return { root, router, first, second, runtime, origin }
}

/** The script's public entry, as the host timer runs it. git may use only local repositories. */
function refresh(runtime, args) {
  const result = spawnSync(process.execPath, [join(runtime, 'scripts/refresh-router-prices.mjs'), ...args], {
    cwd: runtime,
    encoding: 'utf8',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('the schedule reads the named Router commit from a local repository and the commit step pushes it once', () => {
  const { root, router, first, second, runtime, origin } = fixture()
  assert.equal(existsSync(join(runtime, 'node_modules')), false)

  const scheduled = refresh(runtime, ['--schedule', '--router-dir', router, '--router-ref', first, '--runtime', runtime])
  assert.equal(scheduled.status, 0, scheduled.stderr)
  assert.match(scheduled.stdout, new RegExp(`^router-price-refresh: changed router=${first} committedAt=\\S+ count=1$`, 'mu'))
  const log = join(root, 'schedule.log')
  writeFileSync(log, scheduled.stdout)

  const committed = refresh(runtime, ['--commit-log', log, '--runtime', runtime])
  assert.equal(committed.status, 0, committed.stderr)
  const line = /^router-price-refresh: committed branch=(\S+) head=([0-9a-f]{40}) router=([0-9a-f]{40})$/mu.exec(committed.stdout)
  assert.ok(line, committed.stdout)
  assert.match(line[1], new RegExp(`^chore/router-prices-sync/\\d{8}T\\d{6}Z-${first.slice(0, 7)}$`, 'u'))
  assert.equal(line[3], first)
  assert.equal(git(origin, 'rev-parse', `refs/heads/${line[1]}`).trim(), line[2])

  // The commit holds the bytes the schedule printed, and they name the commit the schedule was given, not the tip.
  const filed = git(runtime, 'show', `${line[2]}:${GENERATED_PATH}`)
  const printed = /^router-price-refresh-file: src\/pricing\/router-prices\.generated\.ts (\S+)$/mu.exec(scheduled.stdout)
  assert.equal(filed, Buffer.from(printed[1], 'base64').toString('utf8'))
  const source = JSON.parse(/^export const ROUTER_PRICE_SOURCE = (\{[^{}]*\}) as const$/mu.exec(filed)[1])
  assert.deepEqual(source, {
    repository: 'tangle-network/tangle-router',
    path: CATALOG,
    commit: first,
    committedAt: git(router, 'show', '-s', '--format=%cI', first).trim(),
  })
  assert.match(filed, /"fixture-model": \{\n {4}"provider": "fixture",\n {4}"input": 0\.000001,/u)
  assert.equal(filed.includes('fixture-next'), false)
  assert.match(git(runtime, 'show', `${line[2]}:${RELEASE_NOTE_PATH}`), /^type: patch\n---\nModel prices from the Router catalog at /u)
  assert.equal(git(runtime, 'rev-list', '--count', line[2]).trim(), '2')

  // The same card again: the schedule reports unchanged against the new copy, and the old record commits nothing.
  const again = refresh(runtime, ['--schedule', '--router-dir', router, '--router-ref', first, '--runtime', runtime])
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, `router-price-refresh: unchanged router=${first} committedAt=${source.committedAt}\n`)
  const recommitted = refresh(runtime, ['--commit-log', log, '--runtime', runtime])
  assert.equal(recommitted.status, 0, recommitted.stderr)
  assert.equal(recommitted.stdout, `router-price-refresh: unchanged router=${first} committedAt=${source.committedAt}\n`)
  assert.equal(git(runtime, 'rev-list', '--count', 'HEAD').trim(), '2')

  // With no ref the schedule reads the repository's HEAD, the tip the host's fetch moved.
  const tip = refresh(runtime, ['--schedule', '--router-dir', router, '--runtime', runtime])
  assert.equal(tip.status, 0, tip.stderr)
  assert.match(tip.stdout, new RegExp(`^router-price-refresh: changed router=${second} committedAt=\\S+ count=2$`, 'mu'))
})

test('the schedule refuses to run without a Router repository or with a commit it does not hold', () => {
  const { router, runtime } = fixture()
  const missing = refresh(runtime, ['--schedule', '--runtime', runtime])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /--router-dir/u)
  assert.equal(missing.stdout, '')
  const unknown = refresh(runtime, ['--schedule', '--router-dir', router, '--router-ref', 'f'.repeat(40), '--runtime', runtime])
  assert.notEqual(unknown.status, 0)
  assert.equal(unknown.stdout, '')
})
