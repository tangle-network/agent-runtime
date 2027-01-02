import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, cpSync, existsSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scripts = dirname(fileURLToPath(import.meta.url))
const fixtureEnv = { ...process.env, GIT_ALLOW_TEST_IDENTITY: '1', GIT_AUTHOR_NAME: 'Release fixture', GIT_AUTHOR_EMAIL: 'release-fixture@example.invalid', GIT_COMMITTER_NAME: 'Release fixture', GIT_COMMITTER_EMAIL: 'release-fixture@example.invalid', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' }
const run = (command, args, cwd) => execFileSync(command, args, { cwd, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-publication-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('each release qualifier uses a fresh pnpm store after bootstrap, including during packing', (t) => {
  const root = fixture(t)
  const { jobs } = parse(readFileSync(join(scripts, '../.github/workflows/qualify-release.yml'), 'utf8'))
  const stores = new Set()
  for (const name of ['verify', 'verify-agent-bench']) {
    const { steps } = jobs[name]
    const setup = steps.findIndex(step => step.uses?.startsWith('pnpm/action-setup@'))
    const isolate = steps.findIndex(step => step.id === 'private-store')
    const install = steps.findIndex(step => step.run?.includes('pnpm install --frozen-lockfile'))
    assert.ok(setup >= 0 && setup < isolate && isolate < install, name)
    assert.equal(steps[setup].env.PNPM_CONFIG_STORE_DIR, '${{ runner.temp }}/pnpm-bootstrap-store')
    for (const step of steps.slice(isolate + 1)) {
      assert.equal(step.env?.PNPM_CONFIG_STORE_DIR, undefined, `${name} overrides its store`)
    }
    for (const attempt of [1, 2]) {
      const file = join(root, `${name}-${attempt}.env`)
      execFileSync('bash', ['-e', '-c', steps[isolate].run], {
        env: { ...process.env, RUNNER_TEMP: root, GITHUB_ENV: file },
      })
      const [, store] = /^PNPM_CONFIG_STORE_DIR=(.+)$/m.exec(readFileSync(file, 'utf8')) ?? []
      assert.ok(store && dirname(store) === root && existsSync(store) && !stores.has(store), name)
      stores.add(store)
      const actual = execFileSync('pnpm', ['store', 'path'], {
        cwd: join(scripts, '..'), env: { ...process.env, PNPM_CONFIG_STORE_DIR: store }, encoding: 'utf8',
      }).trim()
      assert.ok(actual === store || dirname(actual) === store, actual)
    }
  }
})

test('a named Runtime maintenance archive retains its npm tag with unavailable registry metadata', (t) => {
  const root = fixture(t)
  const source = join(root, 'source')
  const directory = join(root, 'qualified')
  mkdirSync(source)
  mkdirSync(directory)
  const pkg = { name: 'runtime-maintenance-fixture', version: '1.2.3' }
  writeFileSync(join(source, 'package.json'), JSON.stringify(pkg))
  const workflow = parse(readFileSync(join(scripts, '../.github/workflows/publish.yml'), 'utf8'))
  const publisher = workflow.jobs['publish-npm'].steps.find(step => step.name === 'Publish exact Runtime archive').run
  const npmVersion = run('npm', ['--version'], root).split('.').map(Number)
  if (npmVersion[0] !== 11 || npmVersion[1] < 5 || (npmVersion[1] === 5 && npmVersion[2] < 1)) {
    return t.skip('the publishing workflow requires npm 11.5.1 or later on the 11.x line')
  }
  for (const [current, runtime, tag] of [[true, true, 'release-1.2'], [false, true, 'latest'], [true, false, 'latest']]) {
    const needed = 'Needed by: example/consumer'
    writeFileSync(join(source, 'CHANGELOG.md'), `## 1.2.3\n\n${current ? needed : 'Current update.'}\n\n## 1.2.2\n\n${needed}\n`)
    const filename = run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', directory], source)
    const checksum = createHash('sha256').update(readFileSync(join(directory, filename))).digest('hex')
    const result = spawnSync('bash', ['-c', publisher], {
      cwd: root, encoding: 'utf8',
      env: {
        PATH: process.env.PATH, EXPECTED_NAME: pkg.name, EXPECTED_VERSION: pkg.version, EXPECTED_SHA256: checksum,
        PACKAGE_DIRECTORY: directory, LINE_SCOPED_BACKPORTS: String(runtime),
        npm_config_dry_run: 'true', npm_config_offline: 'true', npm_config_cache: join(root, 'empty-cache'),
        npm_config_userconfig: join(root, 'empty-npmrc'), npm_config_loglevel: 'notice',
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stderr.includes(`with tag ${tag} and public access (dry-run)`), result.stderr)
  }
})

test('real npm archives require matching release prose and fully consumed notes', (t) => {
  const root = fixture(t)
  for (const directory of ['scripts', 'package', 'archives', '.release-notes']) mkdirSync(join(root, directory))
  for (const script of ['check-release-archive.mjs', 'release-notes.mjs']) cpSync(join(scripts, script), join(root, 'scripts', script))
  writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: 'runtime-release-fixture', version: '4.0.0', files: ['CHANGELOG.md'] }))
  run('git', ['init', '--initial-branch=main'], root)
  writeFileSync(join(root, 'CHANGELOG.md'), '## 4.0.0\n\nConsumers must handle the changed contract.\n')
  run('git', ['add', 'CHANGELOG.md'], root)
  run('git', ['commit', '-m', 'published source fixture'], root)
  const base = run('git', ['rev-parse', 'HEAD'], root)
  const check = (changelog, expected, compareOrigin = false) => {
    rmSync(join(root, 'archives'), { recursive: true }); mkdirSync(join(root, 'archives'))
    if (changelog === null) rmSync(join(root, 'package/CHANGELOG.md'), { force: true })
    else writeFileSync(join(root, 'package/CHANGELOG.md'), changelog)
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', join(root, 'archives')], join(root, 'package'))
    const env = { ...fixtureEnv, PACKAGE_VERSION_BUMP_BASE: base }
    if (compareOrigin) delete env.PACKAGE_VERSION_BUMP_BASE
    const result = spawnSync(process.execPath, ['scripts/check-release-archive.mjs', 'archives'], { cwd: root, encoding: 'utf8', env })
    assert.equal(result.status === 0, expected, result.stderr)
  }
  check(null, false)
  check('## 3.0.46\n\nOld notes.\n', false)
  check('## 4.0.0\n\n\n## 3.0.46\n\nOld notes.\n', false)
  check('## 4.0.0\n\nConsumers must handle the changed contract.\n', true)
  writeFileSync(join(root, '.release-notes/pending.md'), 'type: major\n---\nPending break.\n')
  check('## 4.0.0\n\nConsumers must handle the changed contract.\n', false)
  rmSync(join(root, '.release-notes/pending.md'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/runtime.ts'), 'export const changed = true\n')
  run('git', ['add', 'src/runtime.ts'], root)
  run('git', ['commit', '-m', 'consumer-visible fixture'], root)
  check('## 4.0.0\n\nConsumers must handle the changed contract.\n', false)
  check('## 4.0.0\n\nConsumers must adopt the new runtime behavior.\n', true)

  const remote = join(fixture(t), 'origin.git')
  run('git', ['init', '--bare', '--initial-branch=main', remote], root)
  run('git', ['remote', 'add', 'origin', remote], root)
  run('git', ['push', 'origin', `${base}:refs/heads/main`], root)
  const publisher = fixture(t)
  run('git', ['clone', remote, publisher], root)
  run('git', ['commit', '--allow-empty', '-m', 'advance upstream'], publisher)
  run('git', ['push', 'origin', 'main'], publisher)
  const advanced = run('git', ['rev-parse', 'HEAD'], publisher)
  const fetchHead = join(root, '.git/FETCH_HEAD')
  writeFileSync(fetchHead, 'preserve this checkout\n')
  check('## 4.0.0\n\nConsumers must handle the changed contract.\n', false, true)
  check('## 4.0.0\n\nConsumers must adopt the new runtime behavior.\n', true, true)
  run('git', ['push', 'origin', 'HEAD:refs/heads/candidate'], root)
  run('git', ['fetch', 'origin', 'candidate'], publisher)
  run('git', ['merge', '--no-edit', 'FETCH_HEAD'], publisher)
  run('git', ['push', 'origin', 'main'], publisher)
  check('## 4.0.0\n\nConsumers must handle the changed contract.\n', true, true)
  assert.equal(readFileSync(fetchHead, 'utf8'), 'preserve this checkout\n')
  assert.throws(() => run('git', ['cat-file', '-e', advanced], root))
})

test('offline tag CLI preserves immutable Git releases and exact runner admission over HTTP', async (t) => {
  const root = fixture(t)
  const repo = join(root, 'source'), remote = join(root, 'origin.git'), bin = join(root, 'bin')
  const canonical = 'https://github.com/tangle-network/agent-runtime.git'
  run('git', ['init', '--bare', remote], root)
  run('git', ['init', '--initial-branch=main', repo], root)
  mkdirSync(join(repo, '.github/workflows'), { recursive: true }); mkdirSync(bin)
  writeFileSync(join(repo, '.github/workflows/qualify-release.yml'), 'jobs:\n  release-source:\n    runs-on: {group: release-fixture}\n')
  writeFileSync(join(repo, 'package.json'), '{"version":"4.0.0"}\n')
  run('git', ['add', '.'], repo)
  run('git', ['commit', '-m', 'release fixture'], repo)
  run('git', ['config', `url.${remote}.insteadOf`, canonical], repo)
  run('git', ['remote', 'add', 'origin', canonical], repo)
  run('git', ['push', '-u', 'origin', 'main'], repo)
  const merged = run('git', ['rev-parse', 'HEAD'], repo)
  let group = { id: 14, name: 'release-fixture', visibility: 'selected', inherited: false, allows_public_repositories: true,
    restricted_to_workflows: true, workflow_restrictions_read_only: false, selected_workflows: ['another/repository/.github/workflows/deploy.yml@refs/heads/main', `tangle-network/agent-runtime/.github/workflows/qualify-release.yml@${merged}`], extra: 'preserved' }
  let scenario = 'normal', reads = 0, writes = 0, testedCommit, receipts = [{ command: 'pnpm run release:check' }]
  const attested = []
  const ref = 'tangle-network/agent-runtime/.github/workflows/qualify-release.yml@refs/tags/v4.0.0'
  const server = createServer(async (request, response) => { try {
    response.setHeader('content-type', 'application/json')
    if (request.url.startsWith('/repos/')) {
      let body = ''; for await (const chunk of request) body += chunk
      const { state, context } = JSON.parse(body)
      attested.push(context)
      response.end(JSON.stringify({ creator: { login: 'drewstone' }, state, context }))
      return
    }
    if (request.url.startsWith('/orgs/tangle-network/actions/runner-groups?')) {
      assert.match(request.url, /visible_to_repository=agent-runtime/)
      response.end(JSON.stringify({ runner_groups: [{ ...group, id: 13, name: 'older-group' }, group] })); return
    }
    assert.equal(request.url, '/orgs/tangle-network/actions/runner-groups/14')
    if (request.method === 'PATCH') {
      let body = ''; for await (const chunk of request) body += chunk
      const update = JSON.parse(body); assert.deepEqual(Object.keys(update), ['selected_workflows'])
      const added = update.selected_workflows.filter((entry) => !group.selected_workflows.includes(entry)); assert.ok(added.length > 0 && added.every((entry) => entry === ref || /qualify-release\.yml@[0-9a-f]{40}$/.test(entry)) && group.selected_workflows.every((entry) => update.selected_workflows.includes(entry)))
      const tagged = run('git', ['tag', '--list'], remote) !== ''
      // As GitHub: no entry for a tag that doesn't exist. The commit's entry has to stand before the tag.
      if (added.includes(ref) && !tagged) { response.writeHead(400).end('{"message":"fixture: no such tag"}'); return }
      if (added.some((entry) => entry !== ref)) assert.equal(tagged, false, 'the commit is admitted before the immutable push')
      writes += 1
      if (scenario === 'denied') { response.writeHead(403).end('{"message":"fixture denied"}'); return }
      group = { ...group, ...update, selected_workflows: update.selected_workflows.toReversed() }
      if (scenario === 'readback') group.extra = 'unexpected change'
    } else if (++reads === 2 && scenario === 'drift') group.extra = 'concurrent owner change'
    response.end(JSON.stringify(group))
  } catch (error) { response.writeHead(500).end(JSON.stringify({ message: error.message })) } }) // an assertion answers, never hangs gh
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  // Real gh performs HTTP and JSON transport; only its endpoint is local to this fixture.
  // One row per receipt, oldest first; the stand-in gate fills in the commit it is asked about.
  const receiptRows = () => receipts.map(({ command, exit = 0 }, index) => JSON.stringify({
    repo: 'github.com/tangle-network/agent-runtime',
    sha: 'ASKED',
    tested_sha: 'TESTED',
    mode: 'install',
    class: 'normal',
    command,
    exit,
    timed_out: false,
    watchdog: false,
    checkout: 'detached',
    merge: 'contains_base', // a detached gate whose head already contained main tested that head itself
    at: `2026-11-07T00:00:0${index}Z`,
    host: 'beelink1',
    gate_id: `beelink1-${String(index).repeat(32)}`,
  })).join('\n')
  writeFileSync(join(bin, 'beelink-gate'), '#!/bin/sh\nprintf "%s\\n" "$RECEIPTS" | sed "s/ASKED/$3/;s/TESTED/${TESTED_COMMIT:-$3}/"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'gh-drew'), '#!/bin/sh\nendpoint="$2"\nshift 2\nclient=$(command -p -v gh || PATH="$FIXTURE_GH_PATH" command -v gh) || exit 127\nexec "$client" api "$FIXTURE_API/$endpoint" "$@"\n', { mode: 0o755 })
  // The offline adapter owns gh-drew. Keep operator shims out of its search path so its real gh
  // client talks directly to the fixture HTTP server using only the synthetic token.
  const clientPath = fixtureEnv.PATH.split(delimiter).filter(dir => !existsSync(join(dir, 'gh-drew')))
  const env = { ...fixtureEnv, PATH: [bin, fixtureEnv.PATH].join(delimiter), FIXTURE_GH_PATH: clientPath.join(delimiter), FIXTURE_API: `http://127.0.0.1:${server.address().port}`,
    GH_TOKEN: 'offline-fixture', GH_ENTERPRISE_TOKEN: 'offline-fixture', GH_CONFIG_DIR: join(root, 'gh-config'), GH_NO_UPDATE_NOTIFIER: '1' }
  let tagError
  const tag = async (...args) => {
    tagError = undefined
    try {
      await promisify(execFile)(process.execPath, [join(scripts, 'tag-release.mjs'), '4.0.0', ...args], {
        cwd: repo, env: { ...env, TESTED_COMMIT: testedCommit ?? '', RECEIPTS: receiptRows() },
      })
      return 0
    }
    catch (error) { tagError = error.stderr; return error.code }
  }
  run('git', ['switch', '-c', 'unmerged'], repo)
  writeFileSync(join(repo, 'change'), 'unmerged bytes\n')
  run('git', ['add', 'change'], repo)
  run('git', ['commit', '-m', 'unmerged fixture'], repo)
  const unmerged = run('git', ['rev-parse', 'HEAD'], repo)
  for (const args of [['--commit', unmerged], ['--commit', merged], ['--commit', merged, '--gate', unmerged], ['--commit', 'main'], ['--commit', merged, 'extra']])
    assert.notEqual(await tag(...args), 0)
  testedCommit = unmerged
  assert.notEqual(await tag('--commit', merged, '--gate', merged), 0, 'a green gate for different tested bytes cannot authorize publication')
  testedCommit = undefined
  assert.deepEqual(attested, [], 'different tested bytes never receive a release status')
  assert.equal(run('git', ['tag', '--list'], remote), '')
  assert.equal(reads, 0, 'invalid releases never reach organization admission')
  run('git', ['switch', 'main'], repo)
  writeFileSync(join(repo, 'package.json'), '{"version":"4.0.1"}\n')
  const reviewedWorkflow = 'jobs:\n  release-source:\n    runs-on: {group: release-fixture, labels: [self-hosted]}\n'
  writeFileSync(join(repo, '.github/workflows/qualify-release.yml'), reviewedWorkflow)
  run('git', ['add', '.'], repo); run('git', ['commit', '-m', 'advance main'], repo); run('git', ['push', 'origin', 'main'], repo)
  const advanced = run('git', ['rev-parse', 'HEAD'], repo)
  writeFileSync(join(repo, 'operator-note'), 'preserve uncommitted work\n')
  assert.notEqual(await tag('--gate', advanced), 0, 'default main version must match')
  const parts = ['package', 'latency', 'suite', 'queues']
  const partReceipts = parts.map((part) => ({ command: `pnpm run release:check:${part}` }))
  for (receipts of [partReceipts.slice(0, 3), [{ command: 'pnpm run release:check' }, { ...partReceipts[2], exit: 1 }]])
    assert.notEqual(await tag('--commit', merged, '--gate', merged), 0, 'a part without a pass, or failed since, proves no release')
  assert.deepEqual(attested, [])
  receipts = [{ command: 'pnpm run release:check', exit: 1 }, ...partReceipts]
  assert.equal(await tag('--commit', merged, '--gate', merged), 0, tagError)
  assert.deepEqual([...new Set(attested)], parts.map((part) => `gate/release-check/${part}`))
  receipts = [{ command: 'pnpm run release:check' }]
  assert.equal(run('git', ['rev-parse', 'v4.0.0^{}'], repo), merged)
  assert.equal(run('git', ['rev-parse', 'refs/heads/main'], remote), advanced)
  assert.equal(run('git', ['cat-file', '-t', 'refs/tags/v4.0.0'], repo), 'tag')
  assert.notEqual(await tag('--commit', merged, '--gate', merged), 0)
  assert.equal(writes, 1)
  const installed = structuredClone(group)
  const resetTag = () => { if (run('git', ['tag', '--list'], remote)) run('git', ['update-ref', '-d', 'refs/tags/v4.0.0'], remote); if (run('git', ['tag', '--list'], repo)) run('git', ['tag', '-d', 'v4.0.0'], repo); reads = 0 }
  resetTag()
  assert.equal(await tag('--commit', merged, '--gate', merged), 0, 'pre-existing exact admission makes no policy write')
  assert.equal(writes, 1); assert.deepEqual(group, installed)
  // Another admitted commit with the same workflow, so that only this release's own entry is missing.
  run('git', ['push', 'origin', `${unmerged}:refs/heads/earlier-release`], repo)
  for (scenario of ['drift', 'denied', 'readback']) {
    resetTag(); group = { ...installed, selected_workflows: [...installed.selected_workflows.filter((entry) => entry !== ref && !entry.endsWith(merged)), ref.replace('refs/tags/v4.0.0', unmerged)] }
    const previousWrites = writes
    assert.notEqual(await tag('--commit', merged, '--gate', merged), 0)
    assert.equal(run('git', ['tag', '--list'], remote), '', 'failed admission publishes no tag')
    assert.equal(writes - previousWrites, scenario === 'drift' ? 0 : 1)
  }
  resetTag(); group = installed; scenario = 'normal'
  writeFileSync(join(repo, 'package.json'), '{"version":"4.0.0"}\n')
  writeFileSync(join(repo, '.github/workflows/qualify-release.yml'), reviewedWorkflow.replace('release-fixture', 'unreviewed-group'))
  run('git', ['add', 'package.json', '.github'], repo); run('git', ['commit', '-m', 'unenrolled divergent qualifier'], repo)
  const divergent = run('git', ['rev-parse', 'HEAD'], repo)
  writeFileSync(join(repo, '.github/workflows/qualify-release.yml'), reviewedWorkflow)
  run('git', ['add', '.github'], repo); run('git', ['commit', '-m', 'reviewed main qualifier'], repo); run('git', ['push', 'origin', 'main'], repo)
  assert.notEqual(await tag('--commit', divergent, '--gate', divergent), 0)
  assert.equal(run('git', ['tag', '--list'], remote), '', 'unenrolled divergent qualifier fails before publication')
  assert.equal(await tag('--gate', run('git', ['rev-parse', 'HEAD'], repo)), 0)
  assert.equal(run('git', ['rev-parse', 'refs/tags/v4.0.0^{}'], remote), run('git', ['rev-parse', 'HEAD'], repo))
  assert.equal(readFileSync(join(repo, 'operator-note'), 'utf8'), 'preserve uncommitted work\n')
  assert.equal(run('git', ['show', 'unmerged:change'], repo), 'unmerged bytes')
})
