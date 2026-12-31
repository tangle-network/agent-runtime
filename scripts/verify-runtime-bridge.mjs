// Runtime against one real CLI Bridge and one real Claude Code, from pinned sources to deleted scratch.
//
// tests/integration/runtime-failure-bridge.md says what the cases prove. This command supplies what they need: the
// Bridge at a commit, installed from its own lockfile, and the Claude executable at an npm integrity. No case starts
// inference, and no login or key of this machine reaches one. It qualifies these two pins with this checkout, and
// replaces neither the repository gate nor a release check.
//
// `--final-json` installs only the Bridge and runs only the case that holds the two final-JSON decoders together. It
// starts no agent program and no container: the Bridge serves one backend, whose binary is this repository's
// native-failure-protocol.cjs, and the Claude archive is never fetched.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BRIDGE = {
  repository: 'https://github.com/drewstone/cli-bridge.git',
  commit: '5c82600e27a19f61f2fa02598742b6b838e1ce85',
}
// Two plain strings: check-model-execution-boundary has to read where a fetch goes.
const CLAUDE_ARCHIVE =
  'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.358.tgz'
const CLAUDE_INTEGRITY =
  'sha512-hJzq7K+oWwLZAe6VlpCAvk2WE3ZQKybzSveBE3a+9VD5ICQHkoc+J5wu1aiabJuTafMImHES9i9CQYI6LfF1KA=='
const TESTS = ['tests/integration/runtime-failure-bridge.test.ts']
const FINAL_JSON_CASE = 'settles one final message the same way on the Bridge and the provider path'

const args = process.argv.slice(2)
const finalJsonOnly = args.length === 1 && args[0] === '--final-json'
if (args.length > 0 && !finalJsonOnly)
  throw new Error('verify:runtime-bridge takes no argument but --final-json')
if (process.platform !== 'linux' || process.arch !== 'x64')
  throw new Error('verify:runtime-bridge runs on linux x64, the platform of its pinned Claude executable')

const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'runtime-bridge-'))
const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort(new Error(signal)))

/** Only what a build needs. HOME is scratch, so no native login, npm token or provider key is in reach. */
const env = {
  PATH: process.env.PATH,
  HOME: join(scratch, 'home'),
  TMPDIR: join(scratch, 'tmp'),
  LANG: 'C.UTF-8',
  CI: '1',
}

const run = (command, args, options = {}) =>
  new Promise((done, fail) => {
    spawn(command, args, { cwd: scratch, env, stdio: 'inherit', signal: stop.signal, ...options })
      .once('error', fail)
      .once('close', (code, signal) =>
        code === 0 ? done() : fail(new Error(`${command} ${args[0]} ended with ${signal ?? code}`)),
      )
  })

async function installBridge() {
  const bridge = join(scratch, 'bridge')
  mkdirSync(bridge)
  const git = (...args) => run('git', args, { cwd: bridge })
  await git('init', '--quiet')
  // The commit id is the checksum of the whole tree: git refuses content that does not hash to it.
  await git('fetch', '--quiet', '--depth', '1', BRIDGE.repository, BRIDGE.commit)
  await git('checkout', '--quiet', '--detach', BRIDGE.commit)
  await run('pnpm', ['--filter', '@tangle-network/cli-bridge', 'install', '--frozen-lockfile'], {
    cwd: bridge,
  })
  return pathToFileURL(join(bridge, 'index.mjs')).href
}

async function installClaude() {
  const response = await fetch(CLAUDE_ARCHIVE, { signal: stop.signal })
  if (!response.ok) throw new Error(`${CLAUDE_ARCHIVE} answered ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (integrity !== CLAUDE_INTEGRITY)
    throw new Error(`${CLAUDE_ARCHIVE} is ${integrity}, not ${CLAUDE_INTEGRITY}`)
  const archive = join(scratch, 'claude.tgz')
  writeFileSync(archive, bytes)
  await run('tar', ['-xzf', archive, 'package/claude'])
  const executable = join(scratch, 'package', 'claude')
  chmodSync(executable, 0o755)
  return executable
}

try {
  mkdirSync(env.HOME)
  mkdirSync(env.TMPDIR)
  const [entry, claude] = await Promise.all([
    installBridge(),
    finalJsonOnly ? undefined : installClaude(),
  ])
  const report = join(scratch, 'report.json')
  await run(
    join(root, 'node_modules/.bin/vitest'),
    [
      'run',
      ...TESTS,
      ...(finalJsonOnly ? ['--testNamePattern', FINAL_JSON_CASE] : []),
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${report}`,
    ],
    {
      cwd: root,
      env: {
        ...env,
        RUNTIME_BRIDGE_PACKAGE_ENTRY: entry,
        ...(claude ? { RUNTIME_BRIDGE_NATIVE_CLAUDE_BIN: claude } : {}),
      },
    },
  )
  // Vitest exits 0 when every case was skipped, which would prove nothing.
  const { numTotalTests, numPassedTests: passed } = JSON.parse(readFileSync(report, 'utf8'))
  const wanted = finalJsonOnly ? 1 : numTotalTests
  if (!(wanted > 0 && passed === wanted))
    throw new Error(`verify:runtime-bridge needs every case to pass: ${passed} of ${wanted} did`)
  console.log(
    finalJsonOnly
      ? `verify:runtime-bridge: the final-JSON case passed alone, Bridge ${BRIDGE.commit}`
      : `verify:runtime-bridge: ${passed} cases passed, none skipped, Bridge ${BRIDGE.commit}`,
  )
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
