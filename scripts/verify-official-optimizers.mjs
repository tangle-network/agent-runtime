import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  assertPeerMatchesDevelopmentDependency,
  cohortRange,
  isExactVersionSpec,
  rangeAdmits,
  requiredPackedDevelopmentDependency,
  requiredPackedPackageVersion,
} from './lib/packed-package-test.mjs'
import { installAcrossPropagation } from './lib/npm-registry.mjs'
import { npmCutoffArgs, releaseRegistryCutoff } from './lib/registry-cutoff.mjs'

const gepaVersion = '0.1.4'
const gepaSourceRevision = 'ce5b0d6e3d6af6c6dbec6de2c54536bbb961d309'
const skillOptRevision = '9a4b84873939f1ccbbc90471b37b53861077d81f'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = readJson(join(repoRoot, 'package.json'))
const workspaceAgentEvalVersion = installedPackageVersion(repoRoot, '@tangle-network/agent-eval')
const workspaceAgentInterfaceVersion = installedPackageVersion(
  repoRoot,
  '@tangle-network/agent-interface',
)
const workspaceAgentKnowledgeVersion = installedPackageVersion(
  repoRoot,
  '@tangle-network/agent-knowledge',
)
const workspaceSandboxVersion = installedPackageVersion(repoRoot, '@tangle-network/sandbox')
const workspaceCatalog =
  parseYaml(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'))?.catalog ?? {}
const agentEvalVersion = workspaceAgentEvalVersion
const officialOptimizerEnv = {
  AGENT_EVAL_EXPECTED_BRIDGE_VERSION: agentEvalVersion,
  AGENT_EVAL_EXPECTED_GEPA_VERSION: gepaVersion,
  AGENT_EVAL_EXPECTED_GEPA_REVISION: gepaSourceRevision,
  AGENT_EVAL_EXPECTED_SKILLOPT_REVISION: skillOptRevision,
}
const tempRoot = mkdtempSync(join(tmpdir(), 'agent-runtime-official-'))
// The release check passes the archive it packed; without one this builds and packs its own.
const suppliedTarball = process.argv[2] ? resolve(process.argv[2]) : undefined

assertCohortRange('@tangle-network/agent-eval', agentEvalVersion)
assertCohortRange('@tangle-network/agent-interface', workspaceAgentInterfaceVersion)
assertCohortRange('@tangle-network/sandbox', workspaceSandboxVersion)
assertRuntimeDependencyAdmits('@tangle-network/agent-knowledge', workspaceAgentKnowledgeVersion)

try {
  const python = installWheelPythonPackages(tempRoot)
  run(
    'pnpm',
    ['exec', 'vitest', 'run', 'src/improvement/official-packages.test.ts', '--maxWorkers=1'],
    repoRoot,
    { AGENT_EVAL_TEST_PYTHON: python, ...officialOptimizerEnv },
  )

  const packDir = join(tempRoot, 'pack')
  const appDir = join(tempRoot, 'consumer')
  mkdirSync(packDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })

  if (!suppliedTarball) {
    run('pnpm', ['build'], repoRoot)
    run('pnpm', ['pack', '--pack-destination', packDir], repoRoot)
  }
  const tarballs = readdirSync(packDir).filter((name) => name.endsWith('.tgz'))
  if (!suppliedTarball && tarballs.length !== 1) {
    throw new Error(`expected one Runtime tarball, found ${tarballs.length}`)
  }

  const runtimeTarball = suppliedTarball ?? join(packDir, tarballs[0])
  const unpackDir = join(tempRoot, 'unpack')
  mkdirSync(unpackDir, { recursive: true })
  run('tar', ['-xzf', runtimeTarball, '-C', unpackDir], repoRoot)
  const packedPackageJson = readJson(join(unpackDir, 'package', 'package.json'))
  for (const name of [
    '@tangle-network/agent-eval',
    '@tangle-network/agent-interface',
    '@tangle-network/sandbox',
  ]) {
    assertPeerMatchesDevelopmentDependency(packedPackageJson, name, {
      expectedRange: runtimePeerRange(name),
    })
  }
  const packedAgentEvalVersion = requiredPackedDevelopmentDependency(
    packedPackageJson,
    '@tangle-network/agent-eval',
  )
  const packedAgentInterfaceVersion = requiredPackedDevelopmentDependency(
    packedPackageJson,
    '@tangle-network/agent-interface',
  )
  const packedSandboxVersion = requiredPackedDevelopmentDependency(
    packedPackageJson,
    '@tangle-network/sandbox',
  )
  for (const [name, spec, version] of [
    ['@tangle-network/agent-eval', packedAgentEvalVersion, workspaceAgentEvalVersion],
    ['@tangle-network/agent-interface', packedAgentInterfaceVersion, workspaceAgentInterfaceVersion],
    ['@tangle-network/sandbox', packedSandboxVersion, workspaceSandboxVersion],
    [
      '@tangle-network/agent-knowledge',
      requiredPackedDependency(packedPackageJson, '@tangle-network/agent-knowledge'),
      workspaceAgentKnowledgeVersion,
    ],
  ]) {
    const declaredRange = runtimeDependencyRange(name)
    const valid = isExactVersionSpec(spec)
      ? spec === version && rangeAdmits(declaredRange, version)
      : rangeAdmits(spec, version) && rangeAdmits(declaredRange, version)
    if (!valid) {
      throw new Error(`packed ${name}@${spec} does not admit ${version} within Runtime dependency ${declaredRange}`)
    }
  }
  writeFileSync(
    join(appDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'agent-runtime-official-optimizer-verification',
        private: true,
        type: 'module',
        dependencies: {
          '@tangle-network/agent-eval': packedAgentEvalVersion,
          '@tangle-network/agent-interface': packedAgentInterfaceVersion,
          '@tangle-network/sandbox': packedSandboxVersion,
          '@tangle-network/agent-runtime': `file:${runtimeTarball}`,
        },
      },
      null,
      2,
    )}\n`,
  )
  copyFileSync(
    join(repoRoot, 'scripts', 'verify-official-optimizers-consumer.mjs'),
    join(appDir, 'verify.mjs'),
  )
  await installAcrossPropagation(() =>
    run(
      'npm',
      [
        'install',
        '--strict-peer-deps',
        '--loglevel=error',
        '--ignore-scripts=false',
        '--no-audit',
        '--no-fund',
        '--cache',
        join(tempRoot, 'npm-cache'),
        '--prefer-online',
        ...npmCutoffArgs(releaseRegistryCutoff()),
      ],
      appDir,
    ),
  )

  assertInstalledVersion(appDir, '@tangle-network/agent-runtime', packageJson.version)
  assertInstalledAdmitted(appDir, '@tangle-network/agent-eval', packedAgentEvalVersion)
  assertInstalledAdmitted(
    appDir,
    '@tangle-network/agent-interface',
    packedAgentInterfaceVersion,
  )
  assertInstalledAdmitted(appDir, '@tangle-network/sandbox', packedSandboxVersion)
  assertInstalledAdmitted(
    appDir,
    '@tangle-network/agent-knowledge',
    runtimeDependencyRange('@tangle-network/agent-knowledge'),
  )
  const installedKnowledge = readJson(
    join(appDir, 'node_modules', '@tangle-network', 'agent-knowledge', 'package.json'),
  )
  assertInstalledKnowledgeSharedPeer(installedKnowledge, '@tangle-network/agent-eval', appDir)
  assertInstalledKnowledgeSharedPeer(
    installedKnowledge,
    '@tangle-network/agent-interface',
    appDir,
  )
  run(
    process.execPath,
    ['verify.mjs', 'wheel'],
    appDir,
    { AGENT_EVAL_TEST_PYTHON: python, ...officialOptimizerEnv },
    10 * 60_000,
  )
  const sourcePython = installSourceGepa(tempRoot)
  run(
    process.execPath,
    ['verify.mjs', 'omni'],
    appDir,
    { AGENT_EVAL_TEST_PYTHON: sourcePython, ...officialOptimizerEnv },
    10 * 60_000,
  )
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}

function installWheelPythonPackages(root) {
  const python = createPythonVenv(root, 'wheel-python')
  installPythonRequirements(python, [
    '--only-binary=agent-eval-rpc,gepa',
    `agent-eval-rpc==${agentEvalVersion}`,
    `gepa[full]==${gepaVersion}`,
    `skillopt @ git+https://github.com/microsoft/SkillOpt.git@${skillOptRevision}`,
  ])
  const installed = inspectPythonPackages(python, true)
  assertVersion(installed.bridge, agentEvalVersion, 'agent-eval-rpc Python package')
  assertVersion(installed.gepa, gepaVersion, 'GEPA Python package')
  assertVersion(installed.gepaRevision, null, 'wheel GEPA source revision')
  assertVersion(installed.skilloptRevision, skillOptRevision, 'SkillOpt source revision')
  return python
}

function installSourceGepa(root) {
  const python = createPythonVenv(root, 'source-python')
  installPythonRequirements(python, [
    '--only-binary=agent-eval-rpc',
    `agent-eval-rpc==${agentEvalVersion}`,
    `gepa[full] @ git+https://github.com/gepa-ai/gepa.git@${gepaSourceRevision}`,
  ])
  const installed = inspectPythonPackages(python, false)
  assertVersion(installed.bridge, agentEvalVersion, 'source GEPA agent-eval-rpc package')
  assertVersion(installed.gepa, gepaVersion, 'source GEPA package version')
  assertVersion(installed.gepaRevision, gepaSourceRevision, 'GEPA source revision')
  return python
}

function createPythonVenv(root, name) {
  const expected = readFileSync(join(repoRoot, '.python-version'), 'utf8').trim()
  const basePython = process.env.PYTHON ?? (process.env.MISE_DATA_DIR
    ? run('mise', ['which', 'python'], repoRoot).trim()
    : process.platform === 'win32' ? 'python' : 'python3')
  const version = run(
    basePython,
    ['-c', 'import platform; print(platform.python_version())'],
    repoRoot,
    { PYTHONNOUSERSITE: '1' },
  ).trim()
  if (version !== expected && !version.startsWith(`${expected}.`)) {
    throw new Error(`official optimizer verification requires Python ${expected}, found ${version}`)
  }

  const venvDir = join(root, name)
  run(basePython, ['-m', 'venv', venvDir], repoRoot, { PYTHONNOUSERSITE: '1' })
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python')
}

function installPythonRequirements(python, requirements) {
  run(
    python,
    [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--quiet',
      '--index-url=https://pypi.org/simple',
      '--no-cache-dir',
      ...requirements,
    ],
    repoRoot,
    {},
    10 * 60_000,
  )
}

function inspectPythonPackages(python, includeSkillOpt) {
  return JSON.parse(
    run(
      python,
      [
        '-c',
        `
import json
from importlib.metadata import distribution, version

gepa = distribution("gepa")
gepa_direct = json.loads(gepa.read_text("direct_url.json") or "{}")
${
  includeSkillOpt
    ? `skillopt = distribution("skillopt")
skillopt_direct = json.loads(skillopt.read_text("direct_url.json") or "{}")`
    : 'skillopt_direct = {}'
}
print(json.dumps({
    "bridge": version("agent-eval-rpc"),
    "gepa": version("gepa"),
    "gepaRevision": gepa_direct.get("vcs_info", {}).get("commit_id"),
    "skilloptRevision": skillopt_direct.get("vcs_info", {}).get("commit_id"),
}))
`,
      ],
      repoRoot,
    ).trim(),
  )
}

function assertInstalledVersion(appDir, packageName, expected) {
  const actual = installedPackageVersion(appDir, packageName)
  assertVersion(actual, expected, `installed ${packageName}`)
}

function assertInstalledAdmitted(appDir, packageName, range) {
  const actual = installedPackageVersion(appDir, packageName)
  if (range !== actual && !rangeAdmits(range, actual)) {
    throw new Error(`installed ${packageName}@${actual} is outside its declared range ${range}`)
  }
}

function runtimeDependencyRange(packageName) {
  const declared = packageJson.dependencies?.[packageName] ?? packageJson.devDependencies?.[packageName]
  const spec = declared === 'catalog:' ? workspaceCatalog[packageName] : declared
  if (typeof spec !== 'string' || spec.length === 0) {
    throw new Error(`Runtime has no dependency declaration for ${packageName}`)
  }
  return cohortRange(spec)
}

function runtimePeerRange(packageName) {
  const range = packageJson.peerDependencies?.[packageName]
  if (typeof range !== 'string' || range.length === 0) {
    throw new Error(`Runtime package.json must declare the ${packageName} peer range`)
  }
  return range
}

function assertCohortRange(packageName, installedVersion) {
  const peerRange = runtimePeerRange(packageName)
  assertRuntimeDependencyAdmits(packageName, installedVersion)
  if (!rangeAdmits(peerRange, installedVersion)) {
    throw new Error(`installed ${packageName}@${installedVersion} is outside its peer range ${peerRange}`)
  }
}

function assertRuntimeDependencyAdmits(packageName, installedVersion) {
  const range = runtimeDependencyRange(packageName)
  if (!rangeAdmits(range, installedVersion)) {
    throw new Error(
      `installed ${packageName}@${installedVersion} is outside Runtime dependency ${range}`,
    )
  }
}

function installedPackageVersion(root, packageName) {
  const packageJson = readJson(join(root, 'node_modules', ...packageName.split('/'), 'package.json'))
  if (typeof packageJson.version !== 'string' || packageJson.version.length === 0) {
    throw new Error(`installed ${packageName} has no version`)
  }
  return packageJson.version
}

function requiredPackedDependency(packageJson, packageName) {
  return requiredPackedPackageVersion(
    packageJson.dependencies?.[packageName],
    packageName,
    packageJson.name,
  )
}

function assertInstalledKnowledgeSharedPeer(packageJson, packageName, appDir) {
  if (packageJson.dependencies?.[packageName] !== undefined) {
    throw new Error(`installed Agent Knowledge must not nest ${packageName} as a runtime dependency`)
  }
  requiredPackedDevelopmentDependency(packageJson, packageName)
  assertPeerMatchesDevelopmentDependency(packageJson, packageName, {
    expectedRange: packageJson.peerDependencies?.[packageName],
    admittedVersions: [installedPackageVersion(appDir, packageName)],
  })
}

function assertVersion(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label} must be ${expected}, found ${String(actual)}`)
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd, env = {}, timeout = 5 * 60_000) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  })
  if (result.error || result.status !== 0) {
    throw new Error(
      [
        `command failed: ${command} ${args.join(' ')}`,
        result.error?.message,
        result.stdout?.trim(),
        result.stderr?.trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  return result.stdout
}
