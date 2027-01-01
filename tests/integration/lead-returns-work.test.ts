/**
 * A whole run through `supervise`, whose lead holds Runtime tools and hires a worker without naming
 * any for it. The worker gets none, so it can have its work back: a worker with its lead's tools is
 * a manager, whose computer ends with it.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { compileFixture } from '../helpers/compile-fixture'
import { sleepingComputers } from '../helpers/sleeping-computers'

let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/lead-returns-work-child.ts')
}, 60_000)
afterAll(async () => {
  await fixture?.dispose()
})

async function freshDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lead-returns-work-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function runProcess(directory: string, phase: 'whole' | 'killed' | 'resume') {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [fixture.path, directory, phase], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        killSignal: 'SIGTERM',
      })
      let out = ''
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          out += chunk
        })
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal, out }))
    },
  )
}

const said = (out: string) =>
  JSON.parse(out.trim().split('\n').at(-1)!) as {
    kind: string
    hired?: Record<string, unknown>
    returned?: Record<string, unknown>
    reachesTools: boolean
  }

it('gives a worker that was hired without Runtime tools its work back in the same computer', {
  timeout: 90_000,
}, async () => {
  const directory = await freshDirectory()
  const ended = await runProcess(directory, 'whole')
  expect(ended.code, ended.out).toBe(0)
  const { kind, hired, returned, reachesTools } = said(ended.out)
  expect(returned, ended.out).toMatchObject({
    resumed: 'continued',
    priorWorkerId: hired?.workerId,
  })
  expect(returned?.workerId).not.toBe(hired?.workerId)
  // The lead reads at once that this worker has no team, and how to hire one that has.
  expect(hired).toMatchObject({ canLead: false })
  expect(String(hired?.leadNote)).toContain('"agent_runtime_coordination_spawn_worker": true')
  expect(kind).toBe('winner')

  const { service } = sleepingComputers(directory)
  const [first, second, ...more] = service.turns()
  expect(more).toEqual([])
  expect(second).toMatchObject({
    prompt: 'Shorten it.',
    environmentId: first!.environmentId,
    sessionId: first!.sessionId,
    after: first!.executionId,
  })
  // The computer never held a way to the lead's tools, so the later worker finds none of it.
  expect(reachesTools).toBe(false)
  expect(service.computers()).toEqual({})
})

it('goes on with the returned worker, and leaves no computer, after its process was killed', {
  timeout: 90_000,
}, async () => {
  const directory = await freshDirectory()
  const died = await runProcess(directory, 'killed')
  expect(died.signal, died.out).toBe('SIGKILL')
  const { service } = sleepingComputers(directory)
  expect(Object.values(service.computers())).toEqual([
    expect.objectContaining({ name: 'writer', state: 'running' }),
  ])

  const next = await runProcess(directory, 'resume')
  expect(next.code, next.out).toBe(0)
  const { kind, hired, returned } = said(next.out)
  // The same later worker goes on: the lead neither hires nor sends back anything again.
  expect({ kind, hired, returned }, next.out).toEqual({ kind: 'winner' })
  const turns = service.turns()
  expect(turns.map(({ prompt }) => prompt)).toEqual(['Write it.', 'Shorten it.', 'Shorten it.'])
  expect(new Set(turns.map(({ environmentId }) => environmentId)).size).toBe(1)
  expect(service.computers()).toEqual({})
})
