import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readWorkerSteerRequests,
  safeWorkerFile,
  supervisorRunDir,
  workerControlLogFile,
  workerInboxFile,
  writeWorkerSteer,
} from '../../src/runtime/supervise/run-layout'
import { runTopApp } from '../../src/tui/top-app'
import { renderTopFrame } from '../../src/tui/top-frame'
import { loadTopSnapshot } from '../../src/tui/top-snapshot'

describe('supervisor top model', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
    roots.length = 0
  })

  it('says where runs from before 0.111 are and what to do with them', () => {
    const root = fixtureRoot()
    mkdirSync(join(root, '.loops', 'supervisor', 'old-run'), { recursive: true })
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      runTopApp({ argv: [root, '--once', '--no-color'] })
      expect(write.mock.calls.join('')).toContain(
        'Runs from before 0.111 are in .loops/supervisor. Move them',
      )
    } finally {
      write.mockRestore()
    }
  })

  it('does not manufacture a worker when the journal root id differs from state.json', () => {
    // state.json and the journal have different producers: the journal's root is the runtime's
    // `runId`, which defaults to a value unrelated to the supervisor id. A guard that only knows
    // state.id lets every driver metered/settled event mint a phantom worker named for the runId —
    // one that never settles, sorts first as RUNNING, and captures steers nothing will read.
    const root = fixtureRoot()
    const dir = supervisorRunDir(root, 'sup-mismatch')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({
        id: 'sup-mismatch',
        status: 'running',
        task: 'root ids disagree',
        workspaceDir: '/repo',
        budget: 2,
      }),
    )
    writeFileSync(
      join(dir, 'spawn-journal.jsonl'),
      `${[
        JSON.stringify({ kind: 'spawned', id: 'supervise', label: 'root', at: 1 }),
        JSON.stringify({
          kind: 'metered',
          id: 'supervise',
          usd: 0.03,
          tokensIn: 300,
          tokensOut: 150,
          at: 2,
        }),
        JSON.stringify({ kind: 'spawned', id: 'w-0', parent: 'supervise', label: 'w-0', at: 3 }),
        JSON.stringify({ kind: 'settled', id: 'w-0', at: 4 }),
      ].join('\n')}\n`,
    )

    const snapshot = loadTopSnapshot(root)
    const view = snapshot.supervisors[0]!
    expect(view.workers.map((w) => w.id)).toEqual(['w-0'])
    // The driver's spend belongs to the driver, not to a fabricated worker row.
    expect(view.workers.some((w) => w.id === 'supervise')).toBe(false)
  })

  it('reads back the control-event log that writeWorkerSteer produced, sanitised label included', () => {
    const root = fixtureRoot()
    const dir = supervisorRunDir(root, 'sup-5-steer')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({
        id: 'sup-5-steer',
        status: 'running',
        task: 'steer round trip',
        workspaceDir: '/repo',
        budget: 1,
        startedAt: '2026-06-28T10:00:00.000Z',
      }),
    )
    // A label whose filename stem differs from the label itself; the reader must still join them.
    const label = 'feat/w 0'
    expect(safeWorkerFile(label)).not.toBe(label)
    writeFileSync(
      join(dir, 'journal.jsonl'),
      JSON.stringify({
        kind: 'spawned',
        id: 'sup-5-steer:s1',
        parent: 'sup-5-steer',
        label,
        runtime: 'inline',
        seq: 1,
        at: '2026-06-28T10:00:01.000Z',
      }),
    )

    const written = writeWorkerSteer(root, 'sup-5-steer', 'sup-5-steer:s1', {
      operationId: 'top-steer-1',
      message: 'narrow the diff',
      source: 'human',
    })
    expect(written.file).toContain(join(dir, 'steers', 'requests'))
    expect(
      readWorkerSteerRequests(dir, 'sup-5-steer:s1').map((request) => request.message),
    ).toEqual(['narrow the diff'])

    const snapshot = loadTopSnapshot(root, Date.parse('2026-06-28T10:00:30.000Z'))
    const worker = snapshot.supervisors[0]?.workers[0]
    expect(worker?.label).toBe(label)
    expect(worker?.eventFile).toBe(workerControlLogFile(dir, 'sup-5-steer:s1'))
    // The inbox file lives in the same directory and must NOT be mistaken for a control log.
    expect(worker?.liveTail.length).toBe(1)
    expect(worker?.liveTail[0]).toContain('narrow the diff')

    const frame = renderTopFrame(snapshot, {
      color: false,
      width: 132,
      height: 48,
      selectedWorkerId: 'sup-5-steer:s1',
      focus: 'workers',
      mode: 'detail',
    })
    expect(frame).toContain('human steer queued delivered=false narrow the diff')
    // The inbox line itself is not a control event and must not surface as one.
    expect(readFileSync(workerInboxFile(root, 'sup-5-steer', 'sup-5-steer:s1'), 'utf8')).toContain(
      'narrow the diff',
    )
  })

  it('reports a journal mid-append as partial-json and a wrong state shape as invalid-state', () => {
    const root = fixtureRoot()
    const dir = supervisorRunDir(root, 'sup-journal')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({
        id: 'sup-journal',
        status: 'running',
        task: 'journal mid-append',
        workspaceDir: '/repo',
        budget: 1,
      }),
    )
    writeFileSync(
      join(dir, 'spawn-journal.jsonl'),
      `${JSON.stringify({
        kind: 'spawned',
        id: 'sup-journal:s1',
        parent: 'sup-journal',
        label: 'w-0',
        at: '2026-06-28T10:00:00.000Z',
      })}\n{"kind":"settl`,
    )
    const shapeDir = supervisorRunDir(root, 'sup-shape')
    mkdirSync(shapeDir, { recursive: true })
    // Valid JSON, wrong shape: distinct from a torn write.
    writeFileSync(join(shapeDir, 'state.json'), JSON.stringify({ id: 'sup-shape' }))

    const snapshot = loadTopSnapshot(root)
    // The resilient read keeps every line that parsed.
    expect(snapshot.supervisors.map((view) => view.id)).toEqual(['sup-journal'])
    expect(snapshot.supervisors[0]!.workers.map((worker) => worker.id)).toEqual(['sup-journal:s1'])
    expect(snapshot.completeness).toBe('partial')
    expect(snapshot.diagnostics).toEqual([
      {
        source: 'journal',
        runId: 'sup-journal',
        path: 'spawn-journal.jsonl',
        reason: 'partial-json',
      },
      {
        source: 'supervisor-state',
        runId: 'sup-shape',
        path: 'state.json',
        reason: 'invalid-state',
      },
    ])
    expect(snapshot.discovered).toBe(2)
    expect(snapshot.loaded).toBe(1)
  })

  function fixtureRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-top-'))
    roots.push(root)
    return root
  }
})
