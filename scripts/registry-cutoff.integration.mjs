// The 13.0.0 shape on the real registry. Its release:check passed, then cli-agent-registry 0.15.349
// (published 2026-12-03T09:43:36Z, requiring Interface ^5.10.40) reached npm, and Publish 47086091656
// installed the packed Runtime beside a second Interface copy under it. A scratch consumer of the
// same first-party graph (cli-bridge 2.0.25 ranges cli-agent-registry ^0.15.30) must resolve the
// registry as of the cohort's cutoff in both package managers the release verifiers use, so what
// Publish installs is what the gate installed. Run: node --test scripts/registry-cutoff.integration.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { publishedCompatibilityVersions } from './lib/dependency-contract.mjs'
import { npmCutoffArgs, pnpmCutoffSettings } from './lib/registry-cutoff.mjs'
import { readReleaseCohort } from './release-cohort.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BEFORE_0_15_349 = '2026-12-03T09:30:00Z'
const dependencies = {
  '@tangle-network/agent-interface': '5.10.39',
  '@tangle-network/agent-provider-cli-bridge': '2.0.25',
}
const interfaceKey = /(?:^|\/)node_modules\/@tangle-network\/agent-interface$/

function consumer(name) {
  const dir = mkdtempSync(join(tmpdir(), `registry-cutoff-${name}-`))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: `cutoff-${name}`, private: true, dependencies }, null, 2)}\n`)
  return dir
}

function npmInterfaceVersions(cutoffArgs) {
  const dir = consumer('npm')
  try {
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', ...cutoffArgs],
      { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
    return [...new Set(Object.entries(lock.packages).filter(([path]) => interfaceKey.test(path)).map(([, entry]) => entry.version))].sort()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('npm without a cutoff reproduces the 13.0.0 Publish: a second Interface copy', () => {
  assert.deepEqual(npmInterfaceVersions([]).length > 1, true)
})

test('npm at a cutoff before cli-agent-registry 0.15.349 resolves one Interface copy', () => {
  assert.deepEqual(npmInterfaceVersions(npmCutoffArgs(BEFORE_0_15_349)), ['5.10.39'])
})

test('pnpm at the same cutoff resolves one Interface copy, and refuses a pin newer than it', () => {
  const packageManager = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).packageManager
  const dir = consumer('pnpm')
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ ...manifest, packageManager }, null, 2)}\n`)
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), ['packages: []', ...pnpmCutoffSettings(BEFORE_0_15_349), ''].join('\n'))
    execFileSync('corepack', ['pnpm', 'install', '--lockfile-only', '--ignore-scripts'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
    const lock = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')
    // The lock lists each version under both packages: and snapshots:.
    assert.deepEqual([...new Set([...lock.matchAll(/^ {2}'@tangle-network\/agent-interface@([^'(]+)':$/gmu)].map((m) => m[1]))], ['5.10.39'])

    // Strict: a dependency the cutoff hides fails the install instead of resolving past the cutoff.
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ ...manifest, packageManager,
      dependencies: { ...dependencies, '@tangle-network/cli-agent-registry': '0.15.349' } }, null, 2)}\n`)
    assert.throws(() => execFileSync('corepack', ['pnpm', 'install', '--lockfile-only', '--ignore-scripts'],
      { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the release cohort names the cutoff every release verifier resolves at', () => {
  assert.match(readReleaseCohort().registryCutoff, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.throws(() => pnpmCutoffSettings('2999-01-01T00:00:00Z'), /in the future/)
})

// Sandbox 1.0.813 was published 2026-12-03T08:56:46Z; a cohort cut before it must not select it.
test('the verified Sandbox versions are those published by the cutoff', () => {
  assert.deepEqual(publishedCompatibilityVersions('@tangle-network/sandbox', '^1.0.812', '2026-12-03T08:00:00Z'), ['1.0.812'])
  assert.ok(publishedCompatibilityVersions('@tangle-network/sandbox', '^1.0.812', '2026-12-03T09:00:00Z').includes('1.0.813'))
})
