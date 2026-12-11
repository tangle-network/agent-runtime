#!/usr/bin/env node
/**
 * Two release rules, one classifier (`lib/api-surface.mjs`).
 *
 * Without flags: a change to a consumer-visible package surface must raise that
 * package's version to the level the change implies. `publish.yml` skips a
 * version npm already holds, so an unpaid change never reaches a consumer: the
 * agent-eval peer floor in 0.119.0, and `PursuitProjection` exported at 0.140.0,
 * which npm already held, shipped nowhere.
 *
 *   - Manifest: any field npm copies into the published manifest (below), with
 *     `catalog:` specifiers compared by what they resolve to through
 *     `pnpm-workspace.yaml`; a manifest-only change asks for a higher version.
 *     `workspace:` specifiers move with their sibling's own paid bump, and built
 *     output is not compared.
 *   - Exports: each publishable package commits `api-surface.json`, generated
 *     from its built declarations by `check-api-surface.mjs`. An added export,
 *     optional member, optional parameter, overload or wider parameter type is
 *     additive; a removed or renamed export or member, a value narrowed to a
 *     type, a new required member, a narrowed parameter, a changed arity or
 *     return type, and any shape change the recorded parts cannot explain are
 *     breaking. `requiredBumpLevel` reads the level off the consumer's caret
 *     boundary, one position further right below 1.0.
 *
 * The bump is measured against the LAST PUBLISHED version (the highest stable version
 * served by npm for each package; an immutable tag alone does not prove
 * publication; explicit offline mode uses the conservative base branch), so one unpublished bump absorbs every
 * change until it ships.
 *
 * `--archive` is release admission for a packed archive, documented at
 * `admitArchive`. This file, `check-api-surface.mjs` and `lib/api-surface.mjs`
 * read everything repo-specific from the manifests they inspect and never name
 * one repository, so other repositories run them from a sparse checkout.
 *
 * Usage: pnpm run check:version-bump
 *        node scripts/check-version-bump.mjs --archive <file.tgz> [--consumer <who>] [--as <version>]
 *   PACKAGE_VERSION_BUMP_BASE      base ref (default: the CI base branch, else origin/main, else main)
 *   PACKAGE_VERSION_BUMP_ROOT      repository to inspect (default: this repo)
 *   PACKAGE_VERSION_BUMP_REGISTRY  `0` uses the conservative base version, for an offline run
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LEVEL_RANK,
  compareSurfaces,
  requiredBumpLevel,
  surfaceRecordPath,
  surfaceSeverity,
  versionBumpLevel,
} from './lib/api-surface.mjs'

const repoRoot = resolve(
  process.env.PACKAGE_VERSION_BUMP_ROOT ??
    resolve(dirname(fileURLToPath(import.meta.url)), '..'),
)

/**
 * Every field npm publishes that a consumer reads or resolves against: not `version` (the
 * payment), `devDependencies` or prose. Install-lifecycle scripts run on a consumer's machine.
 */
const CONSUMER_VISIBLE_FIELDS = [
  'name', 'private', 'type', 'main', 'module', 'types', 'typings', 'browser', 'exports', 'imports',
  'typesVersions', 'bin', 'files', 'directories', 'engines', 'os', 'cpu', 'license', 'sideEffects',
  'publishConfig', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundleDependencies', 'bundledDependencies', 'installScripts',
]

/** Fields whose values are `{ [dependency]: specifier }` and so carry `catalog:` indirection. */
const SPECIFIER_FIELDS = new Set(['dependencies', 'optionalDependencies', 'peerDependencies'])

/** Fields npm treats as an unordered set, where a reordering changes nothing. */
const UNORDERED_FIELDS = new Set(['files', 'os', 'cpu'])

/** The scripts npm runs on the CONSUMER's machine when the tarball is installed. */
const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall']

const git = (args, { allowFailure = false } = {}) => {
  try {
    return execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    if (allowFailure) return null
    throw new Error(`git ${args.join(' ')} failed: ${error.stderr || error.message}`)
  }
}

const fileAtRef = (ref, path) => git(['show', `${ref}:${path}`], { allowFailure: true })

const resolveBase = () => {
  const configured =
    process.env.PACKAGE_VERSION_BUMP_BASE ||
    // The base BRANCH: a pull_request's frozen base sha can stop being the merge parent.
    (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : '')
  // An event with a base branch fails closed before any fallback to the clone's `main`.
  const baselessEvents = new Set(['push', 'workflow_dispatch', 'schedule'])
  if (
    !configured &&
    process.env.GITHUB_ACTIONS &&
    !baselessEvents.has(process.env.GITHUB_EVENT_NAME ?? '')
  ) {
    throw new Error(
      `running in CI on a ${process.env.GITHUB_EVENT_NAME ?? 'unknown'} event with no base ` +
        'branch to compare against. Set GITHUB_BASE_REF (or PACKAGE_VERSION_BUMP_BASE).',
    )
  }
  const candidates = configured ? [configured] : ['origin/main', 'main']
  for (const candidate of candidates) {
    const resolved = git(['rev-parse', '--verify', `${candidate}^{commit}`], { allowFailure: true })
    if (resolved) return { ref: resolved.trim(), label: candidate }
  }
  if (configured) {
    throw new Error(
      `cannot resolve the requested base commit ${configured}. ` +
        'Check out with fetch-depth: 0 so the base is present.',
    )
  }
  return null
}

const globToRegExp = (glob) => {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const body = escaped.replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')
  return new RegExp(`^${body}$`)
}

/** pnpm workspace `packages:` patterns, including `!` exclusions and `**`. */
const workspaceMatcher = (patterns) => {
  const include = []
  const exclude = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue
    const normalized = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
    if (normalized.startsWith('!')) exclude.push(globToRegExp(normalized.slice(1)))
    else include.push(globToRegExp(normalized))
  }
  return (directory) =>
    include.some((pattern) => pattern.test(directory)) &&
    !exclude.some((pattern) => pattern.test(directory))
}

const workspaceAtRef = (ref) => {
  const raw = fileAtRef(ref, 'pnpm-workspace.yaml')
  if (raw === null) return { catalogs: { default: {}, named: {} }, matches: () => false }
  const document = parseYaml(raw) ?? {}
  return {
    catalogs: { default: document.catalog ?? {}, named: document.catalogs ?? {} },
    matches: workspaceMatcher(document.packages ?? []),
  }
}

/** Every manifest publishable from this ref, keyed by NAME so a moved package still compares. */
const manifestsAtRef = (ref, workspace) => {
  const tracked = (git(['ls-tree', '-r', '--name-only', ref]) ?? '')
    .split('\n')
    .filter((path) => path.endsWith('package.json') && !path.includes('node_modules/'))
  const byName = new Map()
  for (const path of tracked) {
    const directory = path === 'package.json' ? '' : dirname(path)
    if (directory !== '' && !workspace.matches(directory)) continue
    const raw = fileAtRef(ref, path)
    if (raw === null) continue
    let manifest
    try {
      manifest = JSON.parse(raw)
    } catch (error) {
      throw new Error(`${path} at ${ref.slice(0, 12)} is not valid JSON: ${error.message}`)
    }
    if (typeof manifest?.name !== 'string') continue
    byName.set(manifest.name, { path, manifest })
  }
  return byName
}

/** The RESOLVED version, so moving a pin between catalogs and literals is silent. */
const resolveSpecifier = (specifier, catalogs, context) => {
  if (typeof specifier !== 'string' || !specifier.startsWith('catalog:')) return specifier
  const name = specifier.slice('catalog:'.length).trim()
  const table = name === '' ? catalogs.default : catalogs.named[name]
  const resolved = table?.[context.dependency]
  if (resolved === undefined) {
    // Fail closed: an unresolvable catalog pin must not compare equal by accident.
    throw new Error(
      `${context.path} ${context.field}.${context.dependency} is "${specifier}" but ` +
        `pnpm-workspace.yaml has no ${name === '' ? 'catalog' : `catalogs.${name}`} entry for it`,
    )
  }
  return String(resolved)
}

const surfaceOf = ({ path, manifest }, catalogs) => {
  const surface = {}
  const withInstallScripts = {
    ...manifest,
    installScripts: Object.fromEntries(
      INSTALL_LIFECYCLE_SCRIPTS.filter((name) => manifest.scripts?.[name] !== undefined).map(
        (name) => [name, manifest.scripts[name]],
      ),
    ),
  }
  for (const field of CONSUMER_VISIBLE_FIELDS) {
    if (!(field in withInstallScripts)) continue
    const value = withInstallScripts[field]
    if (field === 'installScripts' && Object.keys(value).length === 0) continue
    if (SPECIFIER_FIELDS.has(field) && value && typeof value === 'object') {
      surface[field] = Object.fromEntries(
        Object.entries(value).map(([dependency, specifier]) => [
          dependency,
          resolveSpecifier(specifier, catalogs, { path, field, dependency }),
        ]),
      )
    } else if (UNORDERED_FIELDS.has(field) && Array.isArray(value)) {
      // npm reads these as sets. Negations are order-sensitive, so only sort
      // when none is present.
      surface[field] = value.some((entry) => typeof entry === 'string' && entry.startsWith('!'))
        ? value
        : [...value].sort()
    } else {
      surface[field] = value
    }
  }
  return surface
}

const show = (value) => (value === undefined ? '(absent)' : JSON.stringify(value))

/** Report the changed leaves, so a failure names the exact edit to pay for. */
const surfaceChanges = (before, after) => {
  const changes = []
  for (const field of CONSUMER_VISIBLE_FIELDS) {
    const left = before[field]
    const right = after[field]
    if (JSON.stringify(left) === JSON.stringify(right)) continue
    const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value)
    if (isMap(left) && isMap(right)) {
      for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
        if (JSON.stringify(left[key]) === JSON.stringify(right[key])) continue
        changes.push(`${field}.${key}: ${show(left[key])} -> ${show(right[key])}`)
      }
    } else {
      changes.push(`${field}: ${show(left)} -> ${show(right)}`)
    }
  }
  return changes
}

/** The export surface record of one package at one ref, or `null`. */
const surfaceAtRef = (ref, manifestPath) => {
  const recordPath = surfaceRecordPath(dirname(manifestPath))
  const raw = fileAtRef(ref, recordPath)
  if (raw === null) return null
  try {
    return { path: recordPath, surface: JSON.parse(raw) }
  } catch (error) {
    throw new Error(`${recordPath} at ${ref.slice(0, 12)} is not valid JSON: ${error.message}`)
  }
}

/** Rank a level, treating `lower` and `unorderable` as paying nothing. */
const rankOf = (level) => LEVEL_RANK[level] ?? 0

/** True when `candidate` is strictly higher than `reference`. */
const isHigher = (reference, candidate) => rankOf(versionBumpLevel(reference, candidate)) > 0

/** Git tags reserve versions; only registry versions establish what consumers can resolve. */
const registryVersion = (name, registry = 'https://registry.npmjs.org') => {
  if (process.env.PACKAGE_VERSION_BUMP_REGISTRY === '0') return undefined
  return publishedVersions(name, ['--registry', registry]).map(triple).filter(Boolean).sort(order).at(-1)?.join('.')
}

/**
 * Release admission for one packed archive against what npm serves. Refuses:
 *   - a minor over a 1.x+ predecessor: additions ship as a patch
 *     (docs/release-versioning.md);
 *   - a release below its required compatibility bump, or a major over a 1.x+
 *     predecessor that names no incompatibility. Named breaks: a removed,
 *     renamed or narrowed export or member, a new required member, a new
 *     required peer, a peer, Node engine or public-type dependency floor on a
 *     later line. A 0.x -> 1.0 graduation is admitted;
 *   - a version on a line below npm's highest (a major, or `0.minor` below 1.0;
 *     0.353.3 after 1.0.0) unless `--consumer` names who needs it.
 * Both archives use the current emitter; historical record hashes are not recovered.
 * Needs npm and `oxc-parser`, never `yaml`, so sparse callers share the same check. `--as <v>` admits it as <v>.
 */
const triple = (version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)
const order = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const lineOf = ([major, minor]) => (major >= 1 ? [major, 0, 0] : [0, minor, 0])
const floorOf = (range) =>
  String(range ?? '').split('||').map((alternative) => /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(alternative))
    .filter(Boolean).map((m) => [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)]).sort(order)[0]
const laterLine = (before, after) => {
  const [from, to] = [floorOf(before), floorOf(after)]
  return from !== undefined && to !== undefined && order(lineOf(to), lineOf(from)) > 0
}
const declarations = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? (entry.name === 'node_modules' ? [] : declarations(join(directory, entry.name)))
    : /\.d\.[cm]?ts$/.test(entry.name) ? [join(directory, entry.name)] : [])

const unpack = (archive, directory) => {
  mkdirSync(directory, { recursive: true })
  execFileSync('tar', ['-xzf', archive, '-C', directory])
  const root = join(directory, 'package')
  // Nothing is installed beside an archive; a dependency whose heritage an interface reads is fetched once for both.
  execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'check-api-surface.mjs'), '--write', '.'],
    { env: { ...process.env, API_SURFACE_ROOT: root, API_SURFACE_DEPENDENCIES: join(dirname(directory), 'dependencies'),
      ...(dependencyCutoff && { API_SURFACE_DEPENDENCY_CUTOFF: dependencyCutoff }) },
      stdio: ['ignore', 'ignore', 'inherit'] })
  // Packages whose types a consumer compiles against through these declarations.
  const imports = new Set(declarations(root).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*['"]([^'"./][^'"]*)['"]/g)]
      .map(([, spec]) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/'))))
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'))
  return { manifest: read('package.json'), surface: read('api-surface.json'), imports }
}

const breaksOf = (before, after) => {
  const changes = compareSurfaces(before.surface, after.surface)
  const [was, is] = [before.manifest, after.manifest]
  const breaks = ['removed', 'narrowed', 'changed'].flatMap((kind) => changes[kind].map((change) => `export ${kind}: ${change}`))
  for (const [name, range] of Object.entries(is.peerDependencies ?? {})) {
    const previous = was.peerDependencies?.[name]
    const required = is.peerDependenciesMeta?.[name]?.optional !== true
    if ((required && (previous === undefined || was.peerDependenciesMeta?.[name]?.optional === true)) || laterLine(previous, range))
      breaks.push(`peer ${name} ${previous ?? '(none)'} -> ${range}`)
  }
  if (is.engines?.node && (!was.engines?.node || laterLine(was.engines.node, is.engines.node))) breaks.push(`engines.node ${was.engines.node} -> ${is.engines.node}`)
  for (const field of ['dependencies', 'optionalDependencies'])
    for (const [name, range] of Object.entries(is[field] ?? {}))
      if (after.imports.has(name) && laterLine(was[field]?.[name], range)) breaks.push(`public-type dependency ${name} ${was[field][name]} -> ${range}`)
  return { breaks, additive: [...changes.added, ...changes.extended, ...changes.widened] }
}

const npm = (args, timeout = 120_000) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout })
const publishedVersions = (name, registry) => {
  try {
    return [JSON.parse(npm(['view', name, 'versions', '--json', ...registry]))].flat()
  } catch (error) {
    if (/E404/.test(String(error.stderr))) return []
    throw new Error(`cannot read ${name} versions from npm: ${String(error.stderr || error.message).trim()}`)
  }
}

const admitArchive = (archive, consumer, asVersion) => {
  const work = mkdtempSync(join(tmpdir(), 'release-admission-'))
  try {
    const candidate = unpack(resolve(archive), join(work, 'candidate'))
    const { name } = candidate.manifest, version = asVersion ?? candidate.manifest.version
    const target = triple(version)
    // A prerelease (a develop snapshot) leaves no consumer's caret range.
    if (!target) return `${name}@${version} is a prerelease; admission covers stable releases`
    const registry = candidate.manifest.publishConfig?.registry ? ['--registry', candidate.manifest.publishConfig.registry] : []
    const published = publishedVersions(name, registry)
    if (published.includes(version)) return `${name}@${version} is already published; nothing to admit`
    const stable = published.map(triple).filter(Boolean).sort(order)
    const refusals = []
    const highest = stable.at(-1)
    if (highest && order(lineOf(target), lineOf(highest)) < 0 && !consumer)
      refusals.push(`${name}@${version} is on a line superseded by ${highest.join('.')}; release it only for a named consumer (--consumer <who>).`)
    const previous = stable.filter((item) => order(item, target) < 0).at(-1)
    let verdict = previous ? `over ${previous.join('.')}` : 'as a first publication'
    if (previous && previous[0] >= 1 && target[0] === previous[0] && target[1] > previous[1])
      refusals.push(`${name}@${version} is a minor over ${previous.join('.')}; 1.x+ releases move patch unless they break: publish ${previous[0]}.${previous[1]}.${previous[2] + 1}.`)
    if (previous) {
      const from = previous.join('.')
      const tarball = npm(['pack', `${name}@${from}`, '--pack-destination', work, '--silent', ...registry]).trim().split('\n').at(-1)
      const { breaks, additive } = breaksOf(unpack(join(work, tarball), join(work, 'previous')), candidate)
      const paid = versionBumpLevel(from, version)
      const required = requiredBumpLevel(breaks.length > 0 ? 'breaking' : additive.length > 0 ? 'additive' : 'none', from)
      if (rankOf(paid) < rankOf(required)) refusals.push(`${name}@${version} needs a ${required} bump over ${from}: ${breaks.join('; ')}`)
      if (previous[0] >= 1 && paid === 'major' && breaks.length === 0)
        refusals.push(`${name}@${version} is a major over ${from} but names no incompatibility; publish ${from.replace(/\d+$/, (patch) => Number(patch) + 1)}. Additive since ${from}: ${additive.length}`)
      if (breaks.length > 0) verdict = `over ${from}: ${breaks.slice(0, 10).join('; ')}`
    }
    if (refusals.length > 0) throw new Error(refusals.join('\n'))
    return `${name}@${version} admitted ${verdict}${consumer ? ` for ${consumer}` : ''}`
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const flag = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1]?.replace(/^--.*/, '') : undefined
// Sparse consumers can continue to compare against the current registry without a Runtime cohort.
const dependencyCutoff = process.argv.includes('--cohort-dependencies')
  ? (await import('./lib/registry-cutoff.mjs')).releaseRegistryCutoff() : undefined
if (flag('--archive') !== undefined) {
  try {
    process.stdout.write(`${admitArchive(flag('--archive'), flag('--consumer'), flag('--as'))}\n`)
    process.exit(0)
  } catch (error) {
    process.stderr.write(`Release refused.\n${error.message}\n`)
    process.exit(1)
  }
}
const { parse: parseYaml } = await import('yaml')

const base = resolveBase()
if (base === null) {
  process.stdout.write('No base ref to compare against; version-bump check does not apply.\n')
  process.exit(0)
}

const head = git(['rev-parse', 'HEAD']).trim()
const mergeBase = git(['merge-base', base.ref, head], { allowFailure: true })?.trim()
if (!mergeBase) {
  throw new Error(`${base.label} (${base.ref.slice(0, 12)}) shares no history with HEAD`)
}

const baseLabel = `${base.label} (${mergeBase.slice(0, 12)})`

if (mergeBase === head) {
  process.stdout.write(`No commits ahead of ${baseLabel}; nothing to compare for a version bump.\n`)
  process.exit(0)
}

const baseWorkspace = workspaceAtRef(mergeBase)
const headWorkspace = workspaceAtRef(head)
const baseManifests = manifestsAtRef(mergeBase, baseWorkspace)
const headManifests = manifestsAtRef(head, headWorkspace)

// What a consumer can ALREADY resolve, per package name. The base branch's
// version is not that: main routinely carries a bump that has not shipped, and
// one unpublished bump absorbs every consumer-visible change until it does.
const releasedFrom = 'the npm registry'
const releasedVersionOf = (name) => registryVersion(name,
  (headManifests.get(name) ?? baseManifests.get(name))?.manifest.publishConfig?.registry)

const publishable = (entry) => entry !== undefined && entry.manifest.private !== true
const failures = []
const inspected = []

// The union: a package that STOPS being publishable is itself a consumer-visible
// change, so it cannot be dropped from the comparison by the flag that hides it.
const names = [
  ...new Set(
    [...baseManifests.entries(), ...headManifests.entries()]
      .filter(([name]) => publishable(baseManifests.get(name)) || publishable(headManifests.get(name)))
      .map(([name]) => name),
  ),
].sort()

for (const name of names) {
  const baseEntry = baseManifests.get(name)
  const headEntry = headManifests.get(name)
  if (!baseEntry || !headEntry) {
    inspected.push(headEntry ? `${headEntry.path}: new publishable package at ${headEntry.manifest.version}`
      : `${name}: removed from the workspace; nothing left to version`)
    continue
  }
  const context = {
    path: headEntry.path,
    name,
    baseVersion: baseEntry.manifest.version,
    headVersion: headEntry.manifest.version,
  }

  const changes = surfaceChanges(
    surfaceOf(baseEntry, baseWorkspace.catalogs),
    surfaceOf(headEntry, headWorkspace.catalogs),
  )

  const baseRecord = surfaceAtRef(mergeBase, baseEntry.path)
  const headRecord = surfaceAtRef(head, headEntry.path)
  if (headRecord === null) {
    // Fail closed rather than pass a package whose symbols nothing states. A
    // missing record is indistinguishable from a surface that never changes.
    failures.push({
      ...context,
      changes,
      missingRecord: surfaceRecordPath(dirname(headEntry.path)),
    })
    continue
  }
  // A record appearing for the first time states the surface as it already is,
  // so there is nothing yet to have changed against.
  const exportChanges =
    baseRecord === null
      ? { added: [], removed: [], narrowed: [], widened: [], changed: [], extended: [] }
      : compareSurfaces(baseRecord.surface, headRecord.surface)
  const severity = surfaceSeverity(exportChanges)
  const exportLines = [
    ...exportChanges.removed.map((change) => `export removed: ${change}`),
    ...exportChanges.narrowed.map((change) => `export narrowed: ${change}`),
    ...exportChanges.changed.map((change) => `export shape changed: ${change}`),
    ...exportChanges.extended.map((change) => `export extended: ${change}`),
    ...exportChanges.added.map((change) => `export added: ${change}`),
    ...exportChanges.widened.map((change) => `export kind changed: ${change}`),
  ]

  if (changes.length === 0 && exportLines.length === 0) {
    inspected.push(`${headEntry.path}: consumer surface unchanged at ${headEntry.manifest.version}`)
    continue
  }

  // Measure the bump against the last PUBLISHED version. When the base already
  // carries a bump nobody can resolve yet, that bump pays for this change too;
  // when the base's version is on the registry, it pays for nothing.
  const releasedVersion = releasedVersionOf(name)
  const absorbing =
    releasedVersion !== undefined && isHigher(releasedVersion, baseEntry.manifest.version)
  const comparisonVersion = absorbing ? releasedVersion : baseEntry.manifest.version

  // The manifest rule asks only for a higher version; the export rule asks for a
  // level. The stronger of the two governs.
  const exportLevel = requiredBumpLevel(severity, comparisonVersion)
  const manifestLevel = changes.length > 0 ? 'patch' : 'none'
  const requiredLevel = rankOf(exportLevel) >= rankOf(manifestLevel) ? exportLevel : manifestLevel
  const paidLevel = versionBumpLevel(comparisonVersion, headEntry.manifest.version)
  // On 1.x+ a release moves patch unless it breaks: a minor, or a major with no
  // break, moves every consumer's version for nothing (docs/release-versioning.md).
  const overBump = !comparisonVersion.startsWith('0.') && paidLevel !== 'patch' && rankOf(paidLevel) > rankOf(requiredLevel)

  if (!overBump && rankOf(paidLevel) >= rankOf(requiredLevel)) {
    inspected.push(
      `${headEntry.path}: ${changes.length} manifest and ${exportLines.length} export change(s) ` +
        `needing a ${requiredLevel} bump, paid for by ` +
        `${comparisonVersion} -> ${headEntry.manifest.version} (${paidLevel})` +
        (absorbing ? ` — ${comparisonVersion} is the last published version (${releasedFrom})` : ''),
    )
    continue
  }
  failures.push({
    ...context,
    comparisonVersion,
    absorbing,
    changes: [...changes, ...exportLines],
    requiredLevel,
    paidLevel,
    severity,
    overBump,
  })
}

if (failures.length > 0) {
  const lines = ['A consumer-visible change must ship under a higher version.', '']
  for (const failure of failures) {
    if (failure.missingRecord) {
      lines.push(
        `${failure.path} (${failure.name}) publishes entry points but ${failure.missingRecord} ` +
          'does not exist, so a change to its exported symbols cannot be seen here.',
        '  Generate it with: pnpm run build && pnpm run api:surface',
        '',
      )
      continue
    }
    const move = `moves ${failure.comparisonVersion} -> ${failure.headVersion}`
    if (failure.overBump) {
      const patch = failure.comparisonVersion.replace(/\d+$/, (n) => Number(n) + 1)
      lines.push(`${failure.path} (${failure.name}) ${move}, a ${failure.paidLevel} bump, but its change needs only a ${failure.requiredLevel}: publish ${patch}.`, '')
      continue
    }
    const versionState = failure.comparisonVersion === failure.headVersion ? `still declares ${failure.headVersion}`
      : rankOf(failure.paidLevel) === 0 ? `${move}, which is not higher` : `${move}, only a ${failure.paidLevel} bump`
    const severityLabel = failure.severity === 'none' ? 'manifest-only' : failure.severity
    lines.push(
      `${failure.path} (${failure.name}) ${versionState}, but against ${baseLabel} it makes ` +
        `${severityLabel === 'additive' ? 'an' : 'a'} ${severityLabel} change needing a ` +
        `${failure.requiredLevel} bump:`,
    )
    if (failure.absorbing) {
      lines.push(
        `  measured against the last published version ${failure.comparisonVersion} ` +
          `(${releasedFrom}); the base declares ${failure.baseVersion}, which is not published yet`,
      )
    }
    for (const change of failure.changes) lines.push(`  ${change}`)
    lines.push('')
  }
  // The repository's own version command, so this file names no repository.
  const rootManifest = JSON.parse(fileAtRef(head, 'package.json') ?? '{}')
  const bumpCommand =
    rootManifest.scripts?.['release:prepare'] === undefined
      ? '  set "version" in package.json'
      : '  pnpm run release:prepare <next-version>   (root package)'
  lines.push(
    'A version already on the registry cannot be corrected by re-tagging — publish.yml',
    'skips it — so this change would never reach a consumer.',
    '',
    'Bump the version in the same pull request:',
    bumpCommand,
    'and add the CHANGELOG entry that says what a consumer must do differently.',
  )
  process.stderr.write(`${lines.join('\n')}\n`)
  process.exit(1)
}

process.stdout.write(
  `${[
    `Consumer-visible package surfaces carry their version bumps (against ${baseLabel}).`,
    ...inspected.map((line) => `  ${line}`),
  ].join('\n')}\n`,
)
