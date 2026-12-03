import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cancelRun,
  readRunCancellation,
  readRunCancelRequest,
  writeRunCancellation,
} from '../src/runtime/supervise/run-cancellation'
import { readWorkerSteerRequests, writeWorkerSteer } from '../src/runtime/supervise/run-layout'

// Disco places a live run's directory on the root disk and leaves one link at the run root in the
// runs directory (disco #4443): every reader and writer reaches the run through that link.
const SETTING = 'AGENT_RUNTIME_LINKED_RUN_ROOTS'
const cleanups: string[] = []
const saved = process.env[SETTING]
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (saved === undefined) delete process.env[SETTING]
  else process.env[SETTING] = saved
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linked-run-root-'))
  cleanups.push(dir)
  return dir
}

/** A run root in `runs/` that links to `<placement>/<id>`, as disco's live placement leaves it. */
function linkedRun(id: string): { placement: string; runRoot: string; live: string } {
  const placement = tempDir()
  const runs = tempDir()
  const live = join(placement, id)
  mkdirSync(live)
  const runRoot = join(runs, id)
  symlinkSync(live, runRoot, 'dir')
  return { placement, runRoot, live }
}

const acknowledgement = (operationId: string) => ({
  operationId,
  effect: 'cancel_requested' as const,
  requestedAt: '2026-12-02T23:00:00.000Z',
  observedAt: '2026-12-02T23:00:01.000Z',
  detail: 'abort issued',
})

describe('a run root reached through the configured placement link', () => {
  it('cancels, steers and reads back its records through the link', () => {
    const { placement, runRoot, live } = linkedRun('run-live')
    process.env[SETTING] = placement

    cancelRun(runRoot, 'cancel-1', { source: 'test', operator: 'traces-disk' })
    expect(readRunCancelRequest(runRoot)?.operationId).toBe('cancel-1')
    writeRunCancellation(runRoot, acknowledgement('cancel-1'))
    expect(readRunCancellation(runRoot, 'cancel-1')?.effect).toBe('cancel_requested')

    writeWorkerSteer(runRoot, 'run-live', 'run-live', {
      operationId: 'steer-1',
      message: 'inspect',
      eventDir: runRoot,
    })
    expect(readWorkerSteerRequests(runRoot).map((request) => request.operationId)).toEqual([
      'steer-1',
    ])
    // The records landed on the placement disk, behind the link.
    expect(readdirSync(live).length).toBeGreaterThan(0)
  })

  it('still refuses a link below the run root', () => {
    const { placement, runRoot } = linkedRun('run-below')
    process.env[SETTING] = placement
    const outside = tempDir()
    symlinkSync(outside, join(runRoot, 'cancellations'), 'dir')

    expect(() => cancelRun(runRoot, 'cancel-2', { source: 'test', operator: 't' })).toThrow(
      /symbolic link/u,
    )
    expect(readdirSync(outside)).toEqual([])
  })

  it('refuses a run root link whose target is outside the configured placement', () => {
    const { runRoot } = linkedRun('run-elsewhere')
    process.env[SETTING] = tempDir()

    expect(() => readRunCancelRequest(runRoot)).toThrow(/symbolic link/u)
  })

  it('refuses every linked run root when the setting is unset', () => {
    const { runRoot } = linkedRun('run-unset')
    delete process.env[SETTING]

    expect(() => readRunCancelRequest(runRoot)).toThrow(/symbolic link/u)
  })
})
