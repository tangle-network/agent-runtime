import { fork } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExecutorConfig } from '../../../src/runtime/supervise/executor-config'
import { within } from '../../helpers/observable-state'

export const bridgeEntry = process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY

export async function withReturnedWorkerBridge(
  directory: string,
  program: URL,
  work: (seam: Extract<ExecutorConfig, { backend: 'bridge' }>) => Promise<void>,
) {
  const home = join(directory, 'home')
  const workspace = join(directory, 'workspace')
  await Promise.all([mkdir(home), mkdir(workspace)])
  const executable = join(directory, 'codex')
  await copyFile(program, executable)
  await chmod(executable, 0o700)
  const bearer = 'loopback-fixture-only'
  const child = fork(new URL('./returned-worker-bridge.mjs', import.meta.url), [], {
    execArgv: [],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: join(home, '.codex'),
      RUNTIME_BRIDGE_PACKAGE_ENTRY: bridgeEntry,
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_BEARER: bearer,
      BRIDGE_DATA_DIR: join(directory, 'bridge'),
      BRIDGE_BACKENDS: 'codex',
      BRIDGE_TRACE: 'off',
      CODEX_BIN: executable,
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  try {
    const [message] = await within(
      Promise.race([
        once(child, 'message'),
        exited.then(([code]) => {
          throw new Error(`Bridge exited before readiness (${code})`)
        }),
      ]),
      15_000,
      'Bridge listener readiness',
    )
    if (typeof message?.url !== 'string') throw new Error('Bridge supplied no listener')
    await within(
      work({
        backend: 'bridge',
        bridgeUrl: message.url,
        bridgeBearer: bearer,
        cwd: workspace,
        outputFormat: 'json',
      }),
      70_000,
      'Bridge returned hand-ins',
    )
  } finally {
    if (child.connected) child.disconnect()
    const terminate = setTimeout(() => child.kill('SIGTERM'), 1500)
    const kill = setTimeout(() => child.kill('SIGKILL'), 3500)
    try {
      await within(exited, 6000, 'Bridge child exit after shutdown')
    } finally {
      clearTimeout(terminate)
      clearTimeout(kill)
    }
  }
}
