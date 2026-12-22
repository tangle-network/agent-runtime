import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { afterEach, describe, expect, it } from 'vitest'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import {
  environmentReader,
  SPAWN_RESOURCE_PATH_MAX_BYTES,
  type SpawnResourceEnvironment,
} from '../../src/mcp/tools/spawn-resource-paths'
import { serveCoordinationMcpForManager } from '../../src/runtime/supervise/coordination-mcp'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, AgentSpec, Executor, UsageEvent } from '../../src/runtime/supervise/types'
import { jsonRpc, wakeInput } from '../helpers/coordination-http'
import { testAgentProfile } from './test-agent-profile'

const sh = promisify(execFile)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
/** Not UTF-8 anywhere it matters: a gzip header, a lone continuation byte, NUL. */
const ARCHIVE = Buffer.concat([
  Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x80, 0xff]),
  Buffer.alloc(60_000, 0xa7),
])
const SPEC = Buffer.from('# Spec\n\nAmounts are exact: 1 000,00 €.\n')

const bases: string[] = []
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })))
})

/** A manager's box: its home, and the empty project folder inside it where a lead does its work. */
async function box() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "spawn files' box-")))
  bases.push(base)
  const home = join(base, 'home')
  const project = join(home, 'workspace')
  await mkdir(join(project, 'spec'), { recursive: true })
  await writeFile(join(project, 'spec', 'SPEC.md'), SPEC)
  await writeFile(join(project, 'src.tar.gz'), ARCHIVE)
  await writeFile(join(base, 'secret'), 'not for children')
  return { base, home, project }
}

/**
 * That box as its provider serves it: commands run by a real shell in `cwd`, output bounded to
 * 16 KiB, and a file API that resolves relative paths from `home` and refuses bytes it cannot
 * return as a string. These are the tangle sandbox provider's rules.
 */
function environment(home: string, cwd = home): SpawnResourceEnvironment {
  return {
    id: 'box-1',
    async read(path) {
      const bytes = await readFile(resolve(home, path))
      const text = bytes.toString('utf8')
      if (!Buffer.from(text, 'utf8').equals(bytes))
        throw new Error('File is not valid UTF-8; request base64 instead')
      if (bytes.length > 4 * 1024 * 1024) throw new Error('file content exceeds its bound')
      return text
    },
    async exec(command) {
      const { stdout, stderr } = await sh('/bin/sh', ['-c', command], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      })
      if (stdout.length > 16_384) throw new Error('exec stdout exceeds its bound')
      return { exitCode: 0, stdout, stderr }
    },
  }
}

/** A worker that restores its files as its instructions say and returns each file's digest. */
function worker(profile: AgentProfile): Agent<unknown, unknown> {
  const digests: Record<string, string> = {}
  const executor: Executor<unknown> = {
    runtime: 'router',
    execute() {
      return (async function* () {
        const dir = await mkdtemp(join(tmpdir(), 'spawn-files-child-'))
        bases.push(dir)
        for (const { path, resource } of profile.resources?.files ?? []) {
          if (resource.kind !== 'inline') continue
          await mkdir(dirname(join(dir, path)), { recursive: true })
          await writeFile(join(dir, path), resource.content)
        }
        const commands = (profile.prompt?.instructions ?? [])
          .flatMap((line) => line.split('\n'))
          .filter((line) => line.startsWith('base64 -d '))
        for (const command of commands) await sh('/bin/sh', ['-c', command], { cwd: dir })
        for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }))
          if (entry.isFile() && !entry.name.endsWith('.b64'))
            digests[entry.name] = sha(await readFile(join(entry.parentPath, entry.name)))
        yield { kind: 'iteration' } as UsageEvent
      })()
    },
    teardown: () => Promise.resolve({ destroyed: true }),
    resultArtifact: () => ({
      outRef: `w:${sha(Buffer.from(JSON.stringify(digests)))}`,
      out: digests,
      verdict: { valid: true, score: 1 },
      spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
    }),
  }
  const spec: AgentSpec = { profile: testAgentProfile('worker'), harness: null, executor }
  return { name: 'worker', act: async () => digests, executorSpec: spec } as Agent<
    unknown,
    unknown
  >
}

type Launch = Record<string, string>
interface Report {
  readonly workerId?: string
  readonly reason?: string
  readonly issues?: ReadonlyArray<{ path: string; message: string }>
  readonly resourcesFromPath?: ReadonlyArray<Record<string, unknown>>
}

/** Launch every worker at once through a real manager's coordination server and wait for each. */
async function launch(
  launches: readonly unknown[],
  source:
    | { spawnResourceRoot: string }
    | { spawnResourceReader: ReturnType<typeof environmentReader> },
) {
  const blobs = new InMemoryResultBlobStore()
  const outputs: unknown[] = []
  let reports: Report[] = []
  const root: Agent<unknown, unknown> = {
    name: 'lead',
    async act(_task, scope) {
      const { handle, controls } = await serveCoordinationMcpForManager({
        scope,
        blobs,
        makeWorkerAgent: worker,
        perWorker: { maxIterations: 1, maxTokens: 10 },
        toolNames: ['spawn_worker'],
        ...source,
      })
      try {
        reports = await Promise.all(
          launches.map(async (resources, index) => {
            const response = await jsonRpc(handle.url, 'tools/call', {
              name: 'spawn_worker',
              // Its own task: a manager's identical call is a retry and joins the first one.
              arguments: {
                profile: { ...testAgentProfile('worker'), resources },
                task: `build ${index}`,
              },
            })
            expect(response.error).toBeUndefined()
            return JSON.parse(response.result.content[0].text)
          }),
        )
        const started = reports.filter((report) => report.workerId !== undefined).length
        while (outputs.length < started)
          for (const event of (await controls.awaitWake(wakeInput()))?.events ?? []) {
            const { status, outRef } = event as unknown as { status?: string; outRef?: string }
            if (status === undefined) continue
            expect(event).toMatchObject({ status: 'done', outRef: expect.any(String) })
            outputs.push(await blobs.get(outRef ?? ''))
          }
      } finally {
        await handle.close()
      }
      return 'done'
    },
  }
  const result = await createSupervisor<unknown, unknown>().run(root, 'hand files to workers', {
    budget: { maxIterations: 100, maxTokens: 100_000 },
    runId: 'spawn-files',
    journal: new InMemorySpawnJournal(),
    blobs,
    executors: createExecutorRegistry(),
  })
  // A throw inside the lead is the run's failure, never a rejected promise.
  expect(result).toMatchObject({ kind: 'winner' })
  expect(reports).toHaveLength(launches.length)
  return { reports, outputs }
}

const files = (mounts: Launch) => ({
  files: Object.entries(mounts).map(([path, from]) => ({
    path,
    resource: { kind: 'inline', name: path, path: from },
  })),
})

const sources = {
  'its own environment': (home: string) => ({
    spawnResourceReader: environmentReader(environment(home)),
  }),
  'a host directory': (home: string) => ({ spawnResourceRoot: home }),
}

describe.each(Object.entries(sources))('spawn_worker reads files from %s', (_name, source) => {
  it('starts every worker two leads lost on 2026-12-21, with the exact bytes', async () => {
    const { home, project } = await box()
    const lost: Launch[] = [
      { 'SPEC.md': `${project}/spec/SPEC.md` },
      { 'SPEC.md': 'spec/SPEC.md' },
      { 'src.tar.gz': `${project}/src.tar.gz`, 'SPEC.md': `${project}/spec/SPEC.md` },
      { 'src.tar.gz': 'src.tar.gz', 'SPEC.md': 'spec/SPEC.md' },
      { 'src.tar.gz': 'workspace/src.tar.gz', 'SPEC.md': 'workspace/spec/SPEC.md' },
    ]
    const launches = lost.flatMap((mounts) => Array.from({ length: 4 }, () => files(mounts)))
    const { reports, outputs } = await launch(launches, source(home))
    expect(reports.filter((report) => report.workerId === undefined)).toEqual([])
    expect(outputs).toHaveLength(20)
    const withArchive = outputs.filter((out) => Object.hasOwn(out as object, 'src.tar.gz'))
    expect(withArchive).toHaveLength(12)
    for (const out of withArchive)
      expect(out).toEqual({ 'src.tar.gz': sha(ARCHIVE), 'SPEC.md': sha(SPEC) })
    expect(reports.at(-1)?.resourcesFromPath).toEqual([
      {
        at: 'files[0].resource',
        path: 'workspace/src.tar.gz',
        byteLength: ARCHIVE.length,
        sha256: sha(ARCHIVE),
        readFrom: `${project}/src.tar.gz`,
        mountedAs: 'src.tar.gz.b64',
      },
      expect.objectContaining({ readFrom: `${project}/spec/SPEC.md`, sha256: sha(SPEC) }),
    ])
    // Encoding an archive leaves nothing behind in the lead's workspace.
    expect((await readdir(home)).sort()).toEqual(['workspace'])
  })

  it('refuses what is outside, and each refusal names a call that works', async () => {
    const { base, home, project } = await box()
    await symlink(join(base, 'secret'), join(project, 'link'))
    await mkdir(join(home, 'other', 'spec'), { recursive: true })
    await writeFile(join(home, 'other', 'spec', 'SPEC.md'), 'another spec')
    await writeFile(join(project, 'big.txt'), Buffer.alloc(SPAWN_RESOURCE_PATH_MAX_BYTES + 1, 0x61))
    await writeFile(
      join(project, 'big.bin'),
      Buffer.alloc(SPAWN_RESOURCE_PATH_MAX_BYTES - 1, 0xff),
    )
    const cases: Array<[unknown, string[]]> = [
      [files({ f: '/etc/hosts' }), ['outside your workspace', `Copy the file into ${home}`]],
      [files({ f: '../secret' }), ['outside your workspace', `Copy the file into ${home}`]],
      [files({ f: 'workspace/link' }), [`resolves to ${base}/secret`, 'outside your workspace']],
      [files({ f: 'absent.md' }), ['does not exist', `Relative paths start at ${home}`]],
      [files({ f: `${project}/absent.md` }), ['does not exist']],
      [files({ f: 'spec/SPEC.md' }), ['Pass one of', `${project}/spec/SPEC.md`]],
      [files({ f: 'workspace/spec' }), ['not a regular file', 'archive']],
      [files({ f: 'workspace/big.txt' }), ['at most 4194304 bytes', 'split']],
      [files({ f: 'workspace/big.bin' }), ['at most 3145728 bytes', 'split']],
      [
        { skills: [{ kind: 'inline', name: 's', path: 'workspace/src.tar.gz' }] },
        ['skills holds only text', 'resources.files'],
      ],
    ]
    const { reports } = await launch(
      cases.map(([resources]) => resources),
      source(home),
    )
    for (const [index, [, fragments]] of cases.entries()) {
      expect(reports[index]?.workerId).toBeUndefined()
      for (const fragment of fragments) expect(reports[index]?.reason).toContain(fragment)
    }
    expect(JSON.stringify(reports)).not.toContain('not for children')

    // One refusal names every bad file, so one retry fixes the call.
    const both = files({ a: '/etc/hosts', b: 'absent.md', c: `${project}/spec/SPEC.md` })
    const twice = await launch([both], source(home))
    expect(twice.reports[0]?.issues?.map((issue) => issue.path)).toEqual([
      'resources.files[0].resource',
      'resources.files[1].resource',
    ])
  })
})

describe('spawn_worker and the environment it reads from', () => {
  it('reads paths from the folder a lead works in when the file API starts above it', async () => {
    const { home, project } = await box()
    await writeFile(join(home, 'above.md'), 'kept')
    const { reports } = await launch(
      [files({ f: 'spec/SPEC.md' }), files({ f: 'above.md' }), files({ f: '.sidecar/token' })],
      { spawnResourceReader: environmentReader(environment(home, project)) },
    )
    expect(reports[0]?.resourcesFromPath?.[0]).toMatchObject({ sha256: sha(SPEC) })
    expect(reports[1]?.workerId).toBeDefined()
    expect(reports[2]?.reason).toContain('control tree')
  })

  it('says how to call again when the environment cannot be asked', async () => {
    const { home, project } = await box()
    const { read } = environment(home)
    const { reports } = await launch(
      [files({ f: `${project}/spec/SPEC.md` }), files({ f: 'workspace/spec/SPEC.md' })],
      {
        spawnResourceReader: environmentReader({
          id: 'box-1',
          read,
          exec: () => Promise.reject(new Error('Sidecar is restarting')),
        }),
      },
    )
    expect(reports[0]?.reason).toMatch(/Sidecar is restarting.*Call again/u)
    expect(reports[1]?.workerId).toBeDefined()
  })
})
