import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { releaseRegistryCutoff } from './registry-cutoff.mjs'

const runtimePackage = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8'),
)

function declaredPeerRange(name) {
  const range = runtimePackage.peerDependencies?.[name]
  if (typeof range !== 'string' || range.length === 0) {
    throw new Error(`Runtime package.json must declare the ${name} peer range`)
  }
  return range
}

function peerFloors(name, range) {
  return range.split('||').map((alternative) => {
    const floor = /^(?:>=|\^)(\d+\.\d+\.\d+)\b/u.exec(alternative.trim())?.[1]
    if (floor === undefined) {
      throw new Error(`cannot derive ${name} compatibility version from ${alternative.trim()}`)
    }
    return floor
  })
}

const sandboxPeerRange = declaredPeerRange('@tangle-network/sandbox')

export { sandboxPeerRange }

function stableVersionTuple(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return match ? match.slice(1).map(Number) : null
}

function compareVersions(left, right) {
  const a = stableVersionTuple(left)
  const b = stableVersionTuple(right)
  if (a === null || b === null) return left.localeCompare(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function rangeAdmitsStable(range, version) {
  const target = stableVersionTuple(version)
  if (target === null) return false
  const order = ([major, minor, patch]) => major * 1_000_000_000_000 + minor * 1_000_000 + patch
  return range.split('||').some((rawClause) => {
    const clause = rawClause.trim()
    const window = /^>=(\d+\.\d+\.\d+)\s+<(\d+\.\d+\.\d+)$/.exec(clause)
    if (window) {
      return order(target) >= order(stableVersionTuple(window[1])) && order(target) < order(stableVersionTuple(window[2]))
    }
    const caret = /^\^(\d+)\.(\d+)\.(\d+)(?:-0)?$/.exec(clause)
    if (!caret) return false
    const floor = caret.slice(1).map(Number)
    if (order(target) < order(floor) || target[0] !== floor[0]) return false
    if (floor[0] > 0) return true
    if (target[1] !== floor[1]) return false
    return floor[1] > 0 ? target[2] >= floor[2] : target[2] === floor[2]
  })
}

/** Versions published by the cohort's registry cutoff, so the gate and Publish select the same set. */
export function publishedCompatibilityVersions(name, range, cutoff = releaseRegistryCutoff()) {
  const raw = execFileSync('npm', ['view', name, 'time', '--json', '--registry=https://registry.npmjs.org'], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  const times = JSON.parse(raw)
  if (times === null || typeof times !== 'object') throw new Error(`npm returned no publish times for ${name}`)
  const until = Date.parse(cutoff)
  const published = Object.entries(times)
    .filter(([version, at]) => version !== 'created' && version !== 'modified' && Date.parse(at) <= until)
    .map(([version]) => version)
  const admitted = published.filter((version) => rangeAdmitsStable(range, version)).sort(compareVersions)
  if (admitted.length === 0) throw new Error(`npm has no ${name} version admitted by ${range} published by ${cutoff}`)

  // Exercise each exact floor and the newest published patch in every admitted minor.
  // Derived from npm as of the cohort's cutoff: a newly published admitted minor is tested once
  // the cutoff moves past it, a cohort change with its own gate.
  const selected = new Set(peerFloors(name, range).filter((floor) => admitted.includes(floor)))
  const newestByMinor = new Map()
  for (const version of admitted) {
    const [major, minor] = stableVersionTuple(version)
    newestByMinor.set(`${major}.${minor}`, version)
  }
  for (const version of newestByMinor.values()) selected.add(version)
  return [...selected].sort(compareVersions)
}

export const sandboxCompatibilityVersions = Object.freeze(
  publishedCompatibilityVersions('@tangle-network/sandbox', sandboxPeerRange),
)

const interfacePeerRange = declaredPeerRange('@tangle-network/agent-interface')
// Each first-party peer is a caret: qualify the floor and the newest published patch of
// every admitted minor, including minors released after Runtime's development pin.
const interfaceCompatibilityVersions = Object.freeze(
  publishedCompatibilityVersions('@tangle-network/agent-interface', interfacePeerRange),
)

const evalPeerRange = declaredPeerRange('@tangle-network/agent-eval')

export { evalPeerRange }
// Each version here is installed from the registry beside the packed Runtime, whose own
// packed Eval is the development pin.
export const evalCompatibilityVersions = Object.freeze(
  publishedCompatibilityVersions('@tangle-network/agent-eval', evalPeerRange).filter(
    (version) => version !== runtimePackage.devDependencies?.['@tangle-network/agent-eval'],
  ),
)

/** The declared range and registry-selected verified versions for each first-party peer. */
export const peerCompatibility = Object.freeze({
  '@tangle-network/agent-interface': Object.freeze({
    expectedRange: interfacePeerRange,
    admittedVersions: interfaceCompatibilityVersions,
  }),
  '@tangle-network/agent-eval': Object.freeze({
    expectedRange: evalPeerRange,
    admittedVersions: evalCompatibilityVersions,
  }),
  '@tangle-network/sandbox': Object.freeze({
    expectedRange: sandboxPeerRange,
    admittedVersions: sandboxCompatibilityVersions,
  }),
})
