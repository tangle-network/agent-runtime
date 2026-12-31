/**
 * A supervised run in a process of its own that a test kills, freezes and starts again, beside a
 * Sandbox service that outlives it.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, expect, onTestFinished } from 'vitest'
import { createFileRunContext } from '../../../src/runtime/supervise/run-context'
import type { CloudState, NoteScenario } from '../../integration/fixtures/worker-notes-protocol'
import { compileFixture } from '../compile-fixture'
import { within } from '../observable-state'
import type { AgentLeadHostInput, HostStop } from './agent-lead-host'
import { rowNames } from './row-names'

export const RUN_ID = 'swarm'
/** Off enters through `supervise`, which takes no lock on the folder. */
export const RUN_LOCK = process.env.AGENT_LEAD_RUN_LOCK !== 'off'

let host: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  host = await compileFixture('tests/helpers/durability/agent-lead-host.ts')
})
afterAll(() => host?.dispose())

function watch(child: ChildProcess) {
  let errors = ''
  child.stderr!.on('data', (chunk) => {
    errors += chunk
  })
  const lines: string[] = []
  createInterface({ input: child.stdout! }).on('line', (line) => lines.push(line))
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  )
  return { child, lines, closed, errors: () => errors }
}

export async function swarm(
  scenario: NoteScenario,
  options: Pick<AgentLeadHostInput, 'lead' | 'maxUsd'> = { lead: 'agent' },
) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-lead-restart-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const service = join(import.meta.dirname, '../../integration/fixtures/worker-notes-cloud.ts')
  const cloud = watch(
    spawn(process.execPath, ['--import', 'tsx', service, scenario], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
  onTestFinished(() => void cloud.child.kill('SIGKILL'))
  await within(
    Promise.race([once(cloud.child.stdout!, 'data'), cloud.closed]),
    30_000,
    'the Sandbox service',
  )
  expect(cloud.child.exitCode, cloud.errors()).toBeNull()
  await expect.poll(() => cloud.lines[0]).toBeDefined()
  const url = cloud.lines[0]!
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const state = async () => (await (await fetch(`${url}/fixture/state`)).json()) as CloudState
  /** The rows on record. A host may be writing the last one. */
  const rows = async () => rowNames((await context.journal.loadTree(RUN_ID).catch(() => [])) ?? [])
  const start = (name: string, stop?: HostStop, inside: string[] = []) => {
    const input: AgentLeadHostInput = {
      runId: RUN_ID,
      host: name,
      cloud: url,
      runDir,
      runLock: RUN_LOCK,
      ...options,
      ...(stop ? { stop } : {}),
    }
    const command = [...inside, process.execPath, host.path, JSON.stringify(input)]
    const child = spawn(command[0]!, command.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // A signal to its process group reaches everything in a container.
      detached: true,
    })
    onTestFinished(() => void child.kill('SIGKILL'))
    const watched = watch(child)
    let peak = { rss: 0, heapUsed: 0 }
    child.on('message', (message: { peak: typeof peak }) => {
      peak = message.peak
    })
    return {
      ...watched,
      peak: () => peak,
      async result() {
        const exit = await within(watched.closed, 120_000, `host ${name}`).catch(async (error) => {
          const seen = { rows: await rows(), requests: (await state()).requests }
          throw new Error(`${watched.errors()}\n${JSON.stringify(seen)}`, { cause: error })
        })
        expect(exit, watched.errors()).toEqual({ code: 0, signal: null })
        return JSON.parse(watched.lines.at(-1)!) as HostResult
      },
    }
  }
  return {
    runDir,
    context,
    start,
    state,
    rows,
    /** Let the work end: all of it, or one worker's. */
    release: (worker?: string) =>
      fetch(`${url}/fixture/release${worker === undefined ? '' : `?worker=${worker}`}`),
    /** The lead's model does not answer this call, counted from one. */
    holdModelCall: (call: number) => fetch(`${url}/fixture/hold-model?call=${call}`),
  }
}
export interface HostResult {
  readonly kind: string
  readonly out: unknown
  readonly reason?: string
  readonly error?: unknown
}
export type Swarm = Awaited<ReturnType<typeof swarm>>

/** What one host asked of the boxes, as `kind name`. */
export const asked = async (run: Swarm, host: string, ...kinds: string[]) =>
  (await run.state()).requests
    .filter((request) => request.host === host && kinds.includes(request.kind))
    .map(({ kind, name }) => `${kind} ${name}`)
export const WRITES = ['create', 'dispatch', 'steer', 'cancel', 'delete']

export const isFrozen = (pid: number) =>
  execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).startsWith('T')

/** A process namespace and a hostname of its own, on the same files: what a container gives a host.
 *  Throws where none can start, so a case that needs one fails with the reason. */
export function container(hostname: string): string[] {
  const command =
    `bwrap --dev-bind / / --unshare-user --unshare-uts --hostname ${hostname} --unshare-pid --proc /proc --die-with-parent --`.split(
      ' ',
    )
  const probe = spawnSync(command[0]!, [...command.slice(1), 'true'], { encoding: 'utf8' })
  if (probe.status !== 0)
    throw new Error(`bwrap starts no container here: ${probe.error ?? probe.stderr}`)
  return command
}
