#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  assertFirstPartyRangeSpecs,
  assertPeerMatchesDevelopmentDependency,
  assertPublishableDependencySpecs,
  assertSingleRegistryInstall,
  createStrictNodeConsumerTsconfig,
  rangeAdmits,
  requiredPackedDevelopmentDependency,
} from './lib/packed-package-test.mjs'
import {
  evalCompatibilityVersions,
  peerCompatibility,
  sandboxCompatibilityVersions,
} from './lib/dependency-contract.mjs'
import { pnpmCutoffSettings } from './lib/registry-cutoff.mjs'
import { assertReleaseCohortArtifacts, readReleaseCohort } from './release-cohort.mjs'

const PACKAGES = {
  agentInterface: '@tangle-network/agent-interface',
  agentEval: '@tangle-network/agent-eval',
  agentKnowledge: '@tangle-network/agent-knowledge',
  agentRuntime: '@tangle-network/agent-runtime',
}
const PACKAGE_NAMES = Object.values(PACKAGES)
const SANDBOX_PACKAGE = '@tangle-network/sandbox'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
if (args[0] === '--') args.shift()
const { values } = parseArgs({
  args,
  options: {
    'agent-interface-repo': { type: 'string' },
    'agent-eval-repo': { type: 'string' },
    'agent-knowledge-repo': { type: 'string' },
    'agent-runtime-repo': { type: 'string' },
    'sandbox-repo': { type: 'string' },
    'sandbox-archive': { type: 'string' },
    'cohort-manifest': { type: 'string' },
    'keep-temp': { type: 'boolean', default: false },
    report: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
})

if (values.help) {
  process.stdout.write(
    [
      'Usage: pnpm run verify:cohort -- [options]',
      '',
      'Options:',
      '  --agent-interface-repo <path>  Clean agent-sdk Git checkout',
      '  --agent-eval-repo <path>       Clean agent-eval Git checkout',
      '  --agent-knowledge-repo <path>  Clean agent-knowledge Git checkout',
      '  --agent-runtime-repo <path>    Clean agent-runtime Git checkout',
      '  --sandbox-repo <path>          Clean ADC Git checkout for the pending Sandbox release',
      '  --sandbox-archive <path>       Newest matrix Sandbox archive or a prerelease at that base',
      '  --cohort-manifest <path>       Require dependency versions and commits from this manifest',
      '  --keep-temp                    Retain the generated archives and consumer',
      '  --report <path>                Also write the verified cohort report to this file',
      '',
      'Repository paths default to sibling checkouts next to agent-runtime.',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const sourceRepos = {
  [PACKAGES.agentInterface]: resolve(
    values['agent-interface-repo'] ?? join(repoRoot, '..', 'agent-sdk'),
  ),
  [PACKAGES.agentEval]: resolve(
    values['agent-eval-repo'] ?? join(repoRoot, '..', 'agent-eval'),
  ),
  [PACKAGES.agentKnowledge]: resolve(
    values['agent-knowledge-repo'] ?? join(repoRoot, '..', 'agent-knowledge'),
  ),
  [PACKAGES.agentRuntime]: resolve(values['agent-runtime-repo'] ?? repoRoot),
}
if (values['sandbox-repo'] && values['sandbox-archive']) {
  throw new Error('Choose either --sandbox-repo or --sandbox-archive')
}
// Consumers resolve npm as of the cohort's cutoff, so this run and Publish install the same graph.
const registryCutoff = readReleaseCohort(values['cohort-manifest']).registryCutoff
const tempRoot = mkdtempSync(join(tmpdir(), 'agent-package-cohort-'))
const artifactsDir = join(tempRoot, 'artifacts')
const packageManagerBin = join(tempRoot, 'bin')
mkdirSync(artifactsDir, { recursive: true })
mkdirSync(packageManagerBin, { recursive: true })

try {
  captured(
    'corepack',
    ['enable', '--install-directory', packageManagerBin, 'pnpm'],
    repoRoot,
  )
  const artifacts = []
  const artifactsByIdentity = new Map()

  const agentInterface = buildAndPack({
    packageName: PACKAGES.agentInterface,
    sourceRepo: sourceRepos[PACKAGES.agentInterface],
    packageDirectory: 'packages/agent-interface',
    localPackages: [],
  })
  registerArtifact(agentInterface)
  artifacts.push(agentInterface)

  const agentEval = buildAndPack({
    packageName: PACKAGES.agentEval,
    sourceRepo: sourceRepos[PACKAGES.agentEval],
    localPackages: [agentInterface],
  })
  registerArtifact(agentEval)
  artifacts.push(agentEval)

  const agentKnowledge = buildAndPack({
    packageName: PACKAGES.agentKnowledge,
    sourceRepo: sourceRepos[PACKAGES.agentKnowledge],
    localPackages: [agentInterface, agentEval],
  })
  registerArtifact(agentKnowledge)
  artifacts.push(agentKnowledge)

  const agentRuntime = buildAndPack({
    packageName: PACKAGES.agentRuntime,
    sourceRepo: sourceRepos[PACKAGES.agentRuntime],
    localPackages: [agentInterface, agentEval, agentKnowledge],
  })
  registerArtifact(agentRuntime)
  artifacts.push(agentRuntime)

  if (values['cohort-manifest']) {
    assertReleaseCohortArtifacts(artifacts, readReleaseCohort(values['cohort-manifest']))
  }

  assertCohortPackageContracts({
    agentInterface,
    agentEval,
    agentKnowledge,
    agentRuntime,
  })
  const sandboxCandidate = values['sandbox-repo']
    ? buildAndPack({
        packageName: SANDBOX_PACKAGE,
        sourceRepo: resolve(values['sandbox-repo']),
        packageDirectory: 'products/sandbox/sdk',
        buildWorkspaceDependencies: true,
        verifyDist: true,
      })
    : values['sandbox-archive']
      ? useSandboxArchive(values['sandbox-archive'])
    : packRegistrySandbox(sandboxCompatibilityVersions.at(-1))
  const latestSandboxVersion = sandboxCompatibilityVersions.at(-1)
  if (
    sandboxCandidate.version !== latestSandboxVersion &&
    !sandboxCandidate.version.startsWith(`${latestSandboxVersion}-`)
  ) {
    throw new Error(
      `Sandbox candidate is ${sandboxCandidate.version}, expected ${latestSandboxVersion} or its prerelease`,
    )
  }
  if (!rangeAdmits(agentRuntime.packageJson.peerDependencies?.[SANDBOX_PACKAGE], sandboxCandidate.version)) {
    throw new Error(`Runtime peer does not admit Sandbox candidate ${sandboxCandidate.version}`)
  }
  registerArtifact(sandboxCandidate)
  const consumer = verifyConsumer(artifacts, sandboxCandidate)

  process.stdout.write('Packed package cohort verified.\n')
  for (const artifact of artifacts) {
    process.stdout.write(
      `${artifact.name}@${artifact.version} commit=${artifact.sourceCommit} sha256=${artifact.sha256} archive=${basename(artifact.path)}\n`,
    )
  }
  const report = {
    registryCutoff,
    packages: artifacts.map(({ name, version, sourceCommit, sha256 }) => ({
      name,
      version,
      sourceCommit,
      sha256,
    })),
    sandboxCandidate: {
      name: sandboxCandidate.name,
      version: sandboxCandidate.version,
      sourceCommit: sandboxCandidate.sourceCommit,
      sha256: sandboxCandidate.sha256,
    },
    consumer,
  }
  process.stdout.write(`${JSON.stringify(report)}\n`)
  if (values.report) {
    const reportPath = resolve(values.report)
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(`Cohort report written to ${reportPath}\n`)
  }

  function registerArtifact(artifact) {
    const identity = `${artifact.name}@${artifact.version}`
    const existing = artifactsByIdentity.get(identity)
    if (existing && existing.sha256 !== artifact.sha256) {
      throw new Error(
        `${identity} was packed with two byte-distinct archives: ${existing.sha256} and ${artifact.sha256}`,
      )
    }
    artifactsByIdentity.set(identity, artifact)
  }
} finally {
  if (values['keep-temp']) {
    process.stdout.write(`Packed cohort files retained at ${tempRoot}\n`)
  } else {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function buildAndPack({
  packageName,
  sourceRepo,
  packageDirectory = '.',
  localPackages = [],
  buildWorkspaceDependencies = false,
  verifyDist = false,
}) {
  assertCleanGitCheckout(sourceRepo, packageName)
  const sourceCommit = captured('git', ['rev-parse', 'HEAD'], sourceRepo).trim()
  const buildRoot = join(tempRoot, 'build', packageName.replace('@tangle-network/', ''))
  mkdirSync(buildRoot, { recursive: true })
  const sourceArchive = join(tempRoot, `${packageName.replace('@tangle-network/', '')}.tar`)
  captured('git', ['archive', '--format=tar', '--output', sourceArchive, sourceCommit], sourceRepo)
  captured('tar', ['-xf', sourceArchive, '-C', buildRoot], sourceRepo)

  const buildDir = resolve(buildRoot, packageDirectory)
  if (buildDir !== buildRoot && !buildDir.startsWith(`${buildRoot}${sep}`)) {
    throw new Error(`${packageName} package directory escapes its source archive`)
  }
  const packagePath = join(buildDir, 'package.json')
  if (!existsSync(packagePath)) {
    throw new Error(`${packageName} has no package.json at ${packageDirectory}`)
  }
  const packageText = readFileSync(packagePath, 'utf8')
  const packageJson = JSON.parse(packageText)
  if (packageJson.name !== packageName) {
    throw new Error(`${sourceRepo} contains ${packageJson.name}, expected ${packageName}`)
  }

  const workspaceRoot = findPnpmWorkspaceRoot(buildDir, buildRoot)
  const ignoreAncestorWorkspace = workspaceRoot === undefined

  if (localPackages.length > 0) {
    const overrides = {
      ...(packageJson.pnpm?.overrides ?? {}),
      ...Object.fromEntries(
        localPackages.map((artifact) => [artifact.name, `file:${artifact.path}`]),
      ),
    }
    if (workspaceRoot) {
      captured(
        'corepack',
        [
          'pnpm',
          'config',
          'set',
          '--location=project',
          '--json',
          'overrides',
          JSON.stringify(overrides),
        ],
        workspaceRoot,
      )
    } else {
      packageJson.pnpm = { ...(packageJson.pnpm ?? {}), overrides }
      writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)
    }
  }

  captured(
    'corepack',
    [
      'pnpm',
      ...(ignoreAncestorWorkspace ? ['--ignore-workspace'] : []),
      'install',
      '--no-frozen-lockfile',
      '--ignore-scripts',
    ],
    buildDir,
    {
      HUSKY: '0',
    },
  )
  assertArchiveDependencies(
    buildDir,
    localPackages,
    `${packageName} build`,
    ignoreAncestorWorkspace,
  )
  if (buildWorkspaceDependencies) {
    if (!workspaceRoot) {
      throw new Error(`${packageName} requires a pnpm workspace to build its dependencies`)
    }
    captured(
      'corepack',
      ['pnpm', '--filter', `${packageName}...`, 'build'],
      workspaceRoot,
    )
  } else {
    captured(
      'corepack',
      ['pnpm', ...(ignoreAncestorWorkspace ? ['--ignore-workspace'] : []), 'run', 'build'],
      buildDir,
    )
  }
  if (verifyDist) {
    captured('corepack', ['pnpm', 'run', 'verify-dist'], buildDir)
  }

  writeFileSync(packagePath, packageText)
  const before = new Set(readdirSync(artifactsDir))
  if (packageText.includes('catalog:')) {
    captured(
      'corepack',
      [
        'pnpm',
        ...(ignoreAncestorWorkspace ? ['--ignore-workspace'] : []),
        'pack',
        '--pack-destination',
        artifactsDir,
      ],
      buildDir,
      { npm_config_ignore_scripts: 'true' },
    )
  } else {
    captured(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', artifactsDir],
      buildDir,
    )
  }
  const created = readdirSync(artifactsDir).filter(
    (name) => name.endsWith('.tgz') && !before.has(name),
  )
  if (created.length !== 1) {
    throw new Error(`${packageName} produced ${created.length} archives, expected exactly one`)
  }

  const artifact = inspectArchive({
    packageName,
    expectedVersion: packageJson.version,
    sourceCommit,
    archivePath: join(artifactsDir, created[0]),
  })
  return { ...artifact, sourcePackageManager: packageJson.packageManager }
}

function useSandboxArchive(sourcePath) {
  const archivePath = resolve(sourcePath)
  if (!existsSync(archivePath)) throw new Error(`Sandbox archive is missing: ${archivePath}`)
  const destination = join(artifactsDir, basename(archivePath))
  copyFileSync(archivePath, destination)
  return inspectArchive({
    packageName: SANDBOX_PACKAGE,
    sourceCommit: null,
    archivePath: destination,
  })
}

function packRegistrySandbox(version) {
  const before = new Set(readdirSync(artifactsDir))
  captured(
    'npm',
    ['pack', `${SANDBOX_PACKAGE}@${version}`, '--ignore-scripts', '--json', '--pack-destination', artifactsDir],
    repoRoot,
  )
  const created = readdirSync(artifactsDir).filter(
    (name) => name.endsWith('.tgz') && !before.has(name),
  )
  if (created.length !== 1) {
    throw new Error(`${SANDBOX_PACKAGE}@${version} produced ${created.length} archives, expected one`)
  }
  return inspectArchive({
    packageName: SANDBOX_PACKAGE,
    expectedVersion: version,
    sourceCommit: null,
    archivePath: join(artifactsDir, created[0]),
  })
}

function inspectArchive({ packageName, expectedVersion, sourceCommit, archivePath }) {
  const extractedDir = join(tempRoot, 'extracted', packageName.replace('@tangle-network/', ''))
  mkdirSync(extractedDir, { recursive: true })
  captured('tar', ['-xzf', archivePath, '-C', extractedDir], repoRoot)
  const extractedPackageDir = join(extractedDir, 'package')
  const packedPackageJson = JSON.parse(
    readFileSync(join(extractedPackageDir, 'package.json'), 'utf8'),
  )
  if (
    packedPackageJson.name !== packageName ||
    (expectedVersion !== undefined && packedPackageJson.version !== expectedVersion)
  ) {
    throw new Error(
      `${packageName} archive identity changed: ${packedPackageJson.name}@${packedPackageJson.version}`,
    )
  }
  assertPublishableDependencySpecs(packedPackageJson)
  assertFirstPartyRangeSpecs(packedPackageJson)

  return {
    name: packageName,
    version: packedPackageJson.version,
    sourceCommit,
    sha256: sha256File(archivePath),
    path: archivePath,
    extractedPackageDir,
    packageJson: packedPackageJson,
  }
}

function findPnpmWorkspaceRoot(startDirectory, sourceRoot) {
  let directory = startDirectory
  while (true) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) return directory
    if (directory === sourceRoot) return undefined
    directory = dirname(directory)
  }
}

function verifyConsumer(artifacts, sandboxCandidate) {
  // Every Sandbox version runs with the packed Eval. Each earlier Eval minor that Runtime's
  // peer window admits runs from the registry beside the newest verified Sandbox.
  const latestSandboxVersion = sandboxCompatibilityVersions.at(-1)
  const sandboxVersions = sandboxCandidate.version === latestSandboxVersion
    ? sandboxCompatibilityVersions
    : [...sandboxCompatibilityVersions, sandboxCandidate.version]
  const consumers = [
    ...sandboxVersions.map((sandboxVersion) =>
      verifyConsumerFor(artifacts, { sandboxVersion, sandboxCandidate }),
    ),
    ...evalCompatibilityVersions.map((registryEvalVersion) =>
      verifyConsumerFor(artifacts, {
        sandboxVersion: latestSandboxVersion,
        registryEvalVersion,
        sandboxCandidate,
      }),
    ),
  ]
  return {
    install: 'pnpm install --frozen-lockfile',
    packageCount: artifacts.length,
    sandboxVersions,
    registryEvalVersions: evalCompatibilityVersions,
    exactArchiveResolution: consumers.every(({ exactArchiveResolution }) => exactArchiveResolution),
    publicImportCount: consumers.reduce(
      (total, { publicImportCount }) => total + publicImportCount,
      0,
    ),
    proposals: consumers.map(({ sandboxVersion, evalVersion, proposal }) => ({
      sandboxVersion,
      evalVersion,
      proposal,
    })),
  }
}

function verifyConsumerFor(cohortArtifacts, { sandboxVersion, registryEvalVersion, sandboxCandidate }) {
  const appDir = join(
    tempRoot,
    `consumer-sandbox-${sandboxVersion.replaceAll('.', '-')}${
      registryEvalVersion ? `-eval-${registryEvalVersion.replaceAll('.', '-')}` : ''
    }`,
  )
  mkdirSync(appDir, { recursive: true })
  // A registry Eval replaces the packed one, so the archive checks below cover the rest.
  const coreArtifacts = registryEvalVersion
    ? cohortArtifacts.filter((artifact) => artifact.name !== PACKAGES.agentEval)
    : cohortArtifacts
  const packedSandbox = sandboxCandidate.version === sandboxVersion ? sandboxCandidate : undefined
  const artifacts = packedSandbox ? [...coreArtifacts, packedSandbox] : coreArtifacts
  const byName = new Map(artifacts.map((artifact) => [artifact.name, artifact]))
  const runtime = byName.get('@tangle-network/agent-runtime')
  if (!runtime) throw new Error('Runtime artifact is missing')
  // pnpm can omit the source's toolchain field when packing the published manifest.
  const packageManager = runtime.sourcePackageManager
  if (typeof packageManager !== 'string' || !packageManager.startsWith('pnpm@')) {
    throw new Error('Runtime source must pin pnpm for the packed consumer')
  }

  const fileSpecs = Object.fromEntries(
    artifacts.map((artifact) => [artifact.name, archiveFileSpec(appDir, artifact.path)]),
  )
  const runtimePeers = Object.fromEntries(
    Object.entries(runtime.packageJson.peerDependencies ?? {}).filter(
      ([name]) => !byName.has(name) && name !== '@tangle-network/sandbox',
    ),
  )
  const typescriptVersion = requiredPackedDevelopmentDependency(
    runtime.packageJson,
    'typescript',
  )
  const nodeTypesVersion = requiredPackedDevelopmentDependency(
    runtime.packageJson,
    '@types/node',
  )
  writeFileSync(
    join(appDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'packed-agent-cohort-consumer',
        private: true,
        type: 'module',
        packageManager,
        dependencies: {
          ...fileSpecs,
          ...runtimePeers,
          ...(packedSandbox ? {} : { [SANDBOX_PACKAGE]: sandboxVersion }),
          ...(registryEvalVersion ? { [PACKAGES.agentEval]: registryEvalVersion } : {}),
        },
        devDependencies: {
          '@types/node': nodeTypesVersion,
          typescript: typescriptVersion,
        },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(
    join(appDir, 'pnpm-workspace.yaml'),
    ['packages: []', 'autoInstallPeers: true', 'strictPeerDependencies: true',
      ...pnpmCutoffSettings(registryCutoff), ''].join('\n'),
  )
  captured(
    'corepack',
    [
      'pnpm',
      'config',
      'set',
      '--location=project',
      '--json',
      'overrides',
      JSON.stringify(fileSpecs),
    ],
    appDir,
  )
  writeFileSync(
    join(appDir, 'tsconfig.json'),
    `${JSON.stringify(createStrictNodeConsumerTsconfig({ outputDirectory: 'dist' }), null, 2)}\n`,
  )
  copyFileSync(
    join(repoRoot, 'scripts', 'fixtures', 'packed-cohort-consumer.ts'),
    join(appDir, 'consumer.ts'),
  )

  captured(
    'corepack',
    ['pnpm', 'install', '--lockfile-only', '--ignore-scripts'],
    appDir,
  )
  rmSync(join(appDir, 'node_modules'), { recursive: true, force: true })
  captured(
    'corepack',
    ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'],
    appDir,
  )

  const dependencyTree = JSON.parse(
    captured(
      'corepack',
      ['pnpm', 'list', '--json', '--depth', 'Infinity'],
      appDir,
    ),
  )
  const resolved = collectTargetDependencies(dependencyTree, [
    ...artifacts.map(({ name }) => name),
    ...(registryEvalVersion ? [PACKAGES.agentEval] : []),
  ])
  for (const artifact of artifacts) {
    const occurrences = resolved.get(artifact.name) ?? []
    if (occurrences.length === 0) {
      throw new Error(`consumer did not resolve ${artifact.name}`)
    }
    const physicalPaths = new Set()
    for (const occurrence of occurrences) {
      assertArchiveResolution(artifact, occurrence, 'consumer')
      assertSamePackageFiles(artifact, occurrence.path)
      physicalPaths.add(realpathSync(occurrence.path))
    }
    const directPackage = join(appDir, 'node_modules', ...artifact.name.split('/'))
    if (!existsSync(directPackage)) {
      throw new Error(`consumer has no direct installation for ${artifact.name}`)
    }
    assertSamePackageFiles(artifact, directPackage)
    physicalPaths.add(realpathSync(directPackage))
    if (physicalPaths.size !== 1) {
      throw new Error(
        `consumer installed ${physicalPaths.size} physical copies of ${artifact.name}`,
      )
    }
  }

  const installedSandbox = JSON.parse(
    readFileSync(
      join(appDir, 'node_modules', '@tangle-network', 'sandbox', 'package.json'),
      'utf8',
    ),
  )
  if (installedSandbox.version !== sandboxVersion) {
    throw new Error(
      `consumer resolved @tangle-network/sandbox@${installedSandbox.version}, expected ${sandboxVersion}`,
    )
  }
  const evalVersion = registryEvalVersion
    ? assertSingleRegistryInstall(appDir, resolved, PACKAGES.agentEval, registryEvalVersion)
    : byName.get(PACKAGES.agentEval)?.version

  const publicImportCount = verifyPublicImports(appDir, artifacts)
  captured(
    'corepack',
    ['pnpm', 'exec', 'tsc', '-p', 'tsconfig.json'],
    appDir,
  )
  const proposalOutput = captured(process.execPath, ['dist/consumer.js'], appDir)
    .trim()
    .split('\n')
  const proposalReport = proposalOutput.find((line) =>
    line.startsWith('PACKED_COHORT_PROPOSAL='),
  )
  if (!proposalReport) {
    throw new Error(`packed proposal produced no report:\n${proposalOutput.join('\n')}`)
  }
  const proposal = JSON.parse(proposalReport.slice('PACKED_COHORT_PROPOSAL='.length))
  return {
    sandboxVersion,
    evalVersion,
    install: 'pnpm install --frozen-lockfile',
    packageCount: artifacts.length,
    publicImportCount,
    exactArchiveResolution: true,
    proposal,
  }
}

function verifyPublicImports(appDir, artifacts) {
  let imported = 0
  for (const artifact of artifacts) {
    for (const [subpath, target] of Object.entries(artifact.packageJson.exports ?? {})) {
      const importTarget =
        typeof target === 'string'
          ? target
          : target && typeof target === 'object'
            ? target.import
            : undefined
      if (typeof importTarget !== 'string') continue
      const specifier = subpath === '.' ? artifact.name : artifact.name + subpath.slice(1)
      captured(
        process.execPath,
        ['--input-type=module', '--eval', `await import(${JSON.stringify(specifier)})`],
        appDir,
      )
      imported += 1
    }
  }
  if (imported < artifacts.length) throw new Error(`only ${imported} public imports were exercised`)
  return imported
}

function assertArchiveDependencies(directory, artifacts, context, ignoreAncestorWorkspace) {
  if (artifacts.length === 0) return
  const dependencyTree = JSON.parse(
    captured(
      'corepack',
      [
        'pnpm',
        ...(ignoreAncestorWorkspace ? ['--ignore-workspace'] : []),
        'list',
        '--json',
        '--depth',
        'Infinity',
      ],
      directory,
    ),
  )
  const resolved = collectTargetDependencies(dependencyTree)
  for (const artifact of artifacts) {
    const occurrences = resolved.get(artifact.name) ?? []
    if (occurrences.length === 0) {
      throw new Error(`${context} did not resolve ${artifact.name}`)
    }
    for (const occurrence of occurrences) {
      assertArchiveResolution(artifact, occurrence, context)
    }
  }
}

function assertArchiveResolution(artifact, occurrence, context) {
  if (occurrence.version !== artifact.version) {
    throw new Error(
      `${context} resolved ${artifact.name}@${occurrence.version}, expected ${artifact.version}`,
    )
  }
  if (
    typeof occurrence.resolved !== 'string' ||
    occurrence.resolved.startsWith('http:') ||
    occurrence.resolved.startsWith('https:') ||
    !occurrence.resolved.includes(basename(artifact.path))
  ) {
    throw new Error(
      `${context} did not resolve ${artifact.name}@${artifact.version} from ${basename(artifact.path)}: ${String(occurrence.resolved)}`,
    )
  }
}

function collectTargetDependencies(dependencyTree, packageNames = PACKAGE_NAMES) {
  const targets = new Map(packageNames.map((name) => [name, []]))
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, dependency] of Object.entries(node[section] ?? {})) {
        if (targets.has(name)) targets.get(name).push(dependency)
        visit(dependency)
      }
    }
  }
  for (const root of dependencyTree) visit(root)
  return targets
}

function assertSamePackageFiles(artifact, installedPath) {
  if (typeof installedPath !== 'string' || !existsSync(installedPath)) {
    throw new Error(`${artifact.name} has no installed package path: ${String(installedPath)}`)
  }
  const expected = packageFileManifest(artifact.extractedPackageDir)
  const actual = packageFileManifest(realpathSync(installedPath))
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${artifact.name}@${artifact.version} installed files differ from archive ${artifact.sha256}`,
    )
  }
}

function packageFileManifest(root) {
  const entries = []
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(directory, entry.name)
      const relativePath = relative(root, path).split(sep).join('/')
      if (entry.isDirectory()) {
        visit(path)
      } else if (entry.isSymbolicLink()) {
        entries.push([relativePath, `link:${readlinkSync(path)}`])
      } else if (entry.isFile()) {
        entries.push([relativePath, sha256File(path)])
      } else {
        throw new Error(`unsupported package file at ${path}`)
      }
    }
  }
  visit(root)
  return entries.sort(([left], [right]) => left.localeCompare(right))
}

function assertCohortPackageContracts({
  agentInterface,
  agentEval,
  agentKnowledge,
  agentRuntime,
}) {
  assertExactDependency(agentEval, agentInterface)
  assertExactDependency(agentRuntime, agentKnowledge)
  assertSharedContractPeer(agentKnowledge, agentInterface)
  assertSharedContractPeer(agentKnowledge, agentEval)
  assertSharedContractPeer(agentRuntime, agentInterface)
  assertSharedContractPeer(agentRuntime, agentEval)
  assertPeerMatchesDevelopmentDependency(
    agentRuntime.packageJson,
    '@tangle-network/sandbox',
    peerCompatibility['@tangle-network/sandbox'],
  )
}

function assertExactDependency(owner, dependency) {
  // A first-party dependency is declared as a range, so the check is admission
  // rather than equality. The packed install below still proves the tree
  // resolves one physical copy.
  const declared = owner.packageJson.dependencies?.[dependency.name]
  if (declared === dependency.version) return
  if (rangeAdmits(declared, dependency.version)) return
  throw new Error(
    `${owner.name} requires ${dependency.name}@${declared}, packed ${dependency.version}`,
  )
}

function assertRequiredPeer(owner, dependency) {
  if (!owner.packageJson.peerDependencies?.[dependency.name]) {
    throw new Error(`${owner.name} must declare ${dependency.name} as a required peer`)
  }
  if (owner.packageJson.peerDependenciesMeta?.[dependency.name]?.optional) {
    throw new Error(`${owner.name} cannot make ${dependency.name} optional`)
  }
}

function assertSharedContractPeer(owner, dependency) {
  if (owner.packageJson.dependencies?.[dependency.name] !== undefined) {
    throw new Error(`${owner.name} must not nest ${dependency.name} as a runtime dependency`)
  }
  // Check each packed manifest against the consumer's selected versions before installing it.
  const window = peerCompatibility[dependency.name]
  assertPeerMatchesDevelopmentDependency(owner.packageJson, dependency.name, {
    expectedRange: owner.name === PACKAGES.agentRuntime
      ? window?.expectedRange
      : owner.packageJson.peerDependencies?.[dependency.name],
    admittedVersions: [dependency.version, ...(window?.admittedVersions ?? [])],
  })
  assertRequiredPeer(owner, dependency)
}

function assertCleanGitCheckout(sourceRepo, packageName) {
  if (!existsSync(join(sourceRepo, '.git'))) {
    throw new Error(`${packageName} source is not a Git checkout: ${sourceRepo}`)
  }
  const changes = captured(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=no'],
    sourceRepo,
  ).trim()
  if (changes) {
    throw new Error(`${packageName} source has tracked changes:\n${changes}`)
  }
}

function archiveFileSpec(from, archivePath) {
  const path = relative(from, archivePath).split(sep).join('/')
  return `file:${path.startsWith('.') ? path : `./${path}`}`
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function captured(command, args, cwd, extraEnv = {}) {
  return run(command, args, cwd, extraEnv, 'pipe')
}

function run(command, args, cwd, extraEnv, stdio) {
  const env = {
    ...process.env,
    PATH: `${packageManagerBin}${delimiter}${process.env.PATH ?? ''}`,
    ...extraEnv,
  }
  delete env.FORCE_COLOR
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env,
    stdio,
    timeout: 15 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(
      [
        `command failed: ${command} ${args.join(' ')}`,
        result.error?.message,
        typeof result.stdout === 'string' ? result.stdout.trim() : '',
        typeof result.stderr === 'string' ? result.stderr.trim() : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  return typeof result.stdout === 'string' ? result.stdout : ''
}
