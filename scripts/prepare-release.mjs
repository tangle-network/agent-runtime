#!/usr/bin/env node
/** Prepare merged feature notes and derived artifacts for one release.
 * Usage: pnpm run release:prepare [--amend-unpublished] [--backport-for owner/repo]
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readReleaseNotes } from './release-notes.mjs'

const { values } = parseArgs({ options: {
  'amend-unpublished': { type: 'boolean' },
  'backport-for': { type: 'string' },
} })
const amend = values['amend-unpublished']
const consumer = values['backport-for']
if (consumer !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(consumer))
  throw new Error('--backport-for requires an owner/repo consumer')
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packagePath = resolve(repoRoot, 'package.json')
const raw = readFileSync(packagePath, 'utf8')
const { name, version: current } = JSON.parse(raw)
const notes = readReleaseNotes()
if (notes.length === 0) throw new Error('no pending .release-notes/*.md entries')
// A release ships the Router price copy it holds: refuse one synced from a Router commit older than three days, so
// no card added in between stays invisible to priceTokens after the release (scripts/sync-router-prices.mjs).
execFileSync(process.execPath, [join(repoRoot, 'scripts', 'sync-router-prices.mjs'), '--max-age-days', '3'], { stdio: 'inherit' })

const rank = { patch: 0, minor: 1, major: 2 }
const level = notes.reduce((best, note) => rank[note.type] > rank[best] ? note.type : best, 'patch')
const parsed = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
if (!parsed) throw new Error(`cannot bump non-stable version ${current}`)
const bump = (from, level) => {
  let [major, minor, patch] = from.split('.').map(Number)
  if (level === 'major') { major += 1; minor = 0; patch = 0 }
  else if (level === 'minor') { minor += 1; patch = 0 }
  else patch += 1
  return `${major}.${minor}.${patch}`
}
const registry = 'https://registry.npmjs.org'
const metadata = await fetch(`${registry}/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(15_000) })
if (!metadata.ok) throw new Error(`cannot read ${name} release history: HTTP ${metadata.status}`)
const order = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}
const published = Object.keys((await metadata.json()).versions ?? {})
const stable = published.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(order)
// The publisher's release-M.m dist-tag follows this same major/minor line.
const linePrefix = `${parsed[1]}.${parsed[2]}.`
const previous = consumer ? stable.filter(v => v.startsWith(linePrefix)).at(-1) : stable.at(-1)
if (consumer && level !== 'patch') throw new Error('a maintenance release must remain on its patch line')
if (!previous) throw new Error(`cannot determine the published predecessor of ${name}`)
const remoteTags = execFileSync('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], { cwd: repoRoot, encoding: 'utf8' })
const localTags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: repoRoot, encoding: 'utf8' })
const occupied = new Set([...published,
  ...[...remoteTags.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)(?:\^\{\})?$/gm)].map((m) => m[1]),
  ...localTags.trim().split('\n').map((tag) => tag.slice(1))])
const required = bump(previous, level)
let version = order(current, required) >= 0 ? current : required
if (amend) version = current
else while (occupied.has(version)) version = bump(version, 'patch')
const absorbing = version === current
const changelogPath = resolve(repoRoot, 'CHANGELOG.md')
const changelog = readFileSync(changelogPath, 'utf8')
if (absorbing) {
  const response = await fetch(`${registry}/${encodeURIComponent(name)}/${version}`, { signal: AbortSignal.timeout(15_000) })
  if (response.status !== 404 || occupied.has(version) || order(version, required) < 0 ||
      !changelog.startsWith(`## ${version}\n\n`) || !changelog.includes(`\n## ${previous}\n`))
    throw new Error('current preparation must be unpublished, untagged, documented and pay for the pending notes')
}

const run = (script) => {
  console.log(`\n$ pnpm run ${script}`)
  execFileSync('pnpm', ['run', script], { cwd: repoRoot, stdio: 'inherit' })
}

// Publish admission reads the level off the packed archive, not the notes; read it here before writing.
run('build')
const packed = mkdtempSync(join(tmpdir(), 'release-prepare-'))
try {
  execFileSync('pnpm', ['pack', '--pack-destination', packed], { cwd: repoRoot, stdio: 'ignore' })
  const archive = join(packed, readdirSync(packed).find((file) => file.endsWith('.tgz')))
  const admission = ['scripts/check-version-bump.mjs', '--archive', archive, '--cohort-dependencies', '--as', version, '--consumer', consumer ?? 'its CHANGELOG']
  console.log(execFileSync(process.execPath, admission, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim())
} catch (error) {
  const hint = level !== 'major' && /needs a major bump/.test(error.stderr) ? '\nAdd a "type: major" release note that names this break (docs/release-versioning.md rule 2).' : ''
  throw new Error(`${String(error.stderr || error.message).trim()}${hint}`)
} finally {
  rmSync(packed, { recursive: true, force: true })
}

// The cohort archives the clean source commit; qualify it before generating release files.
run('release:cohort')

if (!/^\s*"version":/m.test(raw)) throw new Error('could not locate the version field in package.json')
writeFileSync(packagePath, raw.replace(/^(\s*"version":\s*)"[^"]+"/m, (_match, prefix) => `${prefix}"${version}"`))
console.log(`package.json: ${current} -> ${version} (${level})`)

const entries = notes.map((note) => note.text).join('\n\n')
const neededBy = consumer && `Needed by: ${consumer}`
const body = neededBy && !(absorbing && changelog.split(/^## /m)[1]?.split('\n').includes(neededBy))
  ? `${neededBy}\n\n${entries}` : entries
writeFileSync(changelogPath, absorbing
  ? changelog.replace(`## ${version}\n\n`, `## ${version}\n\n${body}\n\n`)
  : `## ${version}\n\n${body}\n\n${changelog}`)
console.log(`CHANGELOG.md: consumed ${notes.length} release note(s)`)

const canonicalPath = resolve(repoRoot, 'docs/canonical-api.md')
const canonicalRaw = readFileSync(canonicalPath, 'utf8')
const banner = /^> \*\*Version \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.\*\*$/m
if (!banner.test(canonicalRaw)) throw new Error(`could not locate the version banner in ${canonicalPath}`)
writeFileSync(canonicalPath, canonicalRaw.replace(banner, `> **Version ${version}.**`))

for (const note of notes) rmSync(resolve(repoRoot, '.release-notes', note.name))

run('generate:testing-fixture')
run('docs:api')
run('api:surface')

console.log(['', `Prepared ${version}. Next:`, '  git add -A && git commit -m "chore(release): prepare <version>"',
  '  open the release PR, gate it with `pnpm run release:check`, merge it, then tag the main tip:',
  `  node scripts/tag-release.mjs ${version} --commit <merged-sha> --gate <gated-sha>`].join('\n'))
