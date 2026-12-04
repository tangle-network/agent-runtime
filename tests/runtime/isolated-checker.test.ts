import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SandboxInstance } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import { type IsolatedCheckBox, runIsolatedCheck } from '../../src/runtime/isolated-checker'

describe('isolated checker refusal', () => {
  it('refuses unavailable hosts or invalid protected trees without running the command', async () => {
    const result = await runIsolatedCheck({
      workspaceRoot: '/runtime-checker-missing-workspace',
      tree: '/runtime-checker-missing-workspace/run',
      command: ['/bin/sh', '-c', 'echo must-not-run'],
    })
    expect(result.succeeded).toBe(false)
    if (!result.succeeded) expect(result.reason).toBe('refused')
  })
})

describe('isolated checker digest-image environment', () => {
  /**
   * A digest image whose PATH differs from the old forced `/usr/bin:/bin` (#18620).
   * The fixture applies this only when spawnExact inherits the box runtime.
   */
  const IMAGE_PATH = '/usr/local/bin:/usr/bin:/bin'
  const IMAGE_PYTHON_VERSION = '3.12.12'

  it('keeps a digest image PATH and declared ENV when the check runs in its box', async () => {
    const tree = await mkdtemp(join(tmpdir(), 'runtime-check-image-path-'))
    const bytes = Buffer.from('judged artifact\n')
    await writeFile(join(tree, 'artifact.txt'), bytes)
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    const spawns: Array<{
      executable: string
      args: string[]
      env?: Record<string, string>
      inheritEnv?: boolean
    }> = []

    const completed = (stdout: string, exitCode = 0) => ({
      async *logs() {
        yield { type: 'stdout' as const, data: stdout }
      },
      wait: async () => exitCode,
      status: async () => ({ exitSignal: undefined as string | undefined }),
      kill: async () => {},
    })

    const box = {
      id: 'digest-image-check-box',
      resources: { memoryMB: 2048 },
      createReceipt: () => ({
        outcome: 'created',
        ownerContext: 'isolated',
        injectedSecrets: [],
      }),
      egress: { get: async () => ({ policy: { mode: 'blocked' } }) },
      fs: {
        uploadDir: async () => {},
        upload: async () => {},
      },
      process: {
        async spawnExact(
          executable: string,
          args: string[],
          options: {
            cwd: string
            env?: Record<string, string>
            inheritEnv?: boolean
          },
        ) {
          spawns.push({
            executable,
            args,
            env: options.env,
            inheritEnv: options.inheritEnv,
          })
          if (executable === 'find') {
            return completed(`${digest.slice('sha256:'.length)}  ./artifact.txt\n`)
          }
          // Mirror sidecar inheritEnv: image ENV is present only when inheriting.
          const imageEnv =
            options.inheritEnv === false
              ? {}
              : { PATH: IMAGE_PATH, PYTHON_VERSION: IMAGE_PYTHON_VERSION }
          const childEnv = { ...imageEnv, ...options.env }
          if (executable === '/bin/sh' && args[0] === '-c') {
            const script = args[1] ?? ''
            if (script.includes('PATH=') || script.includes('PYTHON_VERSION')) {
              return completed(
                [
                  `PATH=${childEnv.PATH ?? 'unset'}`,
                  `PYTHON_VERSION=${childEnv.PYTHON_VERSION ?? 'unset'}`,
                  `command_v_python3=${childEnv.PATH?.includes('/usr/local/bin') ? '/usr/local/bin/python3' : 'missing'}`,
                ].join('\n'),
              )
            }
          }
          throw new Error(`Unexpected executable ${executable} ${args.join(' ')}`)
        },
      },
      delete: async () => {},
    } as unknown as SandboxInstance

    try {
      const result = await runIsolatedCheck({
        workspaceRoot: tree,
        tree,
        command: [
          '/bin/sh',
          '-c',
          'printf "PATH=%s\\nPYTHON_VERSION=%s\\ncommand_v_python3=%s\\n" "$PATH" "${PYTHON_VERSION:-unset}" "$(command -v python3 2>/dev/null || echo missing)"',
        ],
        box: {
          client: {
            getIdentity: async () => ({ customerId: 'checker-account' }),
            createIsolated: async (options) => {
              expect(options.environment).toContain('python@sha256:')
              return box
            },
          },
          builderAccounts: ['builder-account'],
          environment:
            'docker.io/library/python@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b',
          resources: { memoryMB: 2048 },
        },
      })

      expect(result.succeeded).toBe(true)
      if (!result.succeeded) throw new Error(result.diagnostic)
      expect(result.value.stdout).toContain(`PATH=${IMAGE_PATH}`)
      expect(result.value.stdout).toContain(`PYTHON_VERSION=${IMAGE_PYTHON_VERSION}`)
      expect(result.value.stdout).toContain('command_v_python3=/usr/local/bin/python3')

      const checkSpawn = spawns.find(
        (spawn) => spawn.executable === '/bin/sh' && spawn.args[0] === '-c',
      )
      expect(checkSpawn).toBeDefined()
      expect(checkSpawn?.inheritEnv).toBe(true)
      expect(checkSpawn?.env).not.toHaveProperty('PATH')
      expect(checkSpawn?.env?.HOME).toBe('/tmp')
      expect(checkSpawn?.env?.LANG).toBe('C')
    } finally {
      await rm(tree, { recursive: true, force: true })
    }
  })
})
