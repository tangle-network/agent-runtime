import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { compileFixture } from '../helpers/compile-fixture'
import { HANG_BOUND_MS } from '../helpers/observable-state'

const exec = promisify(execFile)
const dirs: string[] = []
let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/integration/fixtures/parking-coordinator.ts')
})
afterAll(async () => {
  await fixture?.dispose()
})
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'supervise-parking-'))
  dirs.push(dir)
  return dir
}
async function coordinator(dir: string, mode: string, phase = 'park') {
  try {
    const { stdout, stderr } = await exec(process.execPath, [fixture.path, dir, mode, phase], {
      timeout: HANG_BOUND_MS,
      maxBuffer: 2_000_000,
    })
    expect(stderr).not.toContain('TimeoutOverflowWarning')
    return JSON.parse(stdout.trim().split('\n').at(-1)!)
  } catch (cause) {
    const index = dirs.indexOf(dir)
    if (index !== -1) dirs.splice(index, 1)
    const timing = await readFile(join(dir, 'process-timing.jsonl'), 'utf8').catch(
      () => 'fixture did not reach module entry',
    )
    const error = cause as Error & { stdout?: string; stderr?: string; signal?: string }
    throw new Error(
      `parking ${mode}/${phase} failed; retained ${dir}; signal=${error.signal}\n${timing}\nstdout: ${error.stdout ?? ''}\nstderr: ${error.stderr ?? ''}`,
      { cause },
    )
  }
}
async function events(dir: string) {
  return (await readFile(join(dir, 'spawn-journal.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .flatMap((row) => row.events ?? (row.event ? [row.event] : [row]))
}

describe('durable coordinator parking across real process exits', () => {
  it.each(['pause', 'seat', 'deadline'])(
    'parks a %s wait, releases its process and resumes the recorded run',
    async (mode) => {
      const dir = await directory()
      const parked = await coordinator(dir, mode)
      expect(parked.kind).toBe('parked')
      expect(parked.projection).toEqual({ runId: parked.runId, ...parked.parking })
      expect(parked.parking.reason).toBe(
        mode === 'pause' ? 'paused-root' : mode === 'seat' ? 'seat-wait' : 'deadline',
      )
      expect(Date.parse(parked.parking.wakeAt)).toBeGreaterThan(Date.parse(parked.parking.since))
      expect(existsSync(join(dir, 'supervise.lock'))).toBe(false)
      expect(existsSync(join(dir, 'failure.json'))).toBe(false)
      expect(existsSync(join(dir, 'result.json'))).toBe(false)
      // A process can die after the authoritative event fsync but before publishing its projection.
      await unlink(join(dir, 'parking.json'))
      const early = await coordinator(dir, mode, 'early')
      expect(early.parking.wakeAt).toBe(parked.parking.wakeAt)
      expect(early.projection).toEqual(parked.projection)
      expect((await events(dir)).filter((event) => event.kind === 'run-parked')).toHaveLength(1)
      if (mode !== 'seat')
        expect((await readFile(join(dir, 'drives.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(
          1,
        )
      const resumed = await coordinator(dir, mode, 'resume')
      expect(resumed.kind).toBe('settled')
      expect(resumed.projection).toBeNull()
      expect(resumed.result.tree.root).toBe('parking-proof')
      if (mode === 'deadline') expect(resumed.result.reason).toBe('deadline')
      expect(existsSync(join(dir, 'result.json'))).toBe(true)
      const journal = await events(dir)
      expect(
        journal.filter((event) => event.kind === 'spawned' && event.id === 'parking-proof'),
      ).toHaveLength(1)
      expect(journal.some((event) => event.kind === 'root-reentered')).toBe(true)
      if (mode === 'seat')
        expect(
          journal.some((event) => event.kind === 'seat-segment' && event.phase === 'started'),
        ).toBe(true)
    },
    // Three processes run in sequence. A 20 s whole-test bound fired before the second or third
    // process's own bound under publisher load (1.9 s alone, over 20 s there) and lost its diagnosis.
    3 * HANG_BOUND_MS + 5_000,
  )

  it('keeps the coordinator while its child is active and cancellation settles normally', async () => {
    const dir = await directory()
    const outcome = await coordinator(dir, 'active')
    expect(outcome.kind).toBe('settled')
    expect(outcome.result.reason).toBe('cancelled')
    expect((await events(dir)).some((event) => event.kind === 'run-parked')).toBe(false)
  })

  it('parks when the last active child finishes during an existing long root pause', async () => {
    const dir = await directory()
    const outcome = await coordinator(dir, 'draining')
    expect(outcome.kind).toBe('parked')
    const journal = await events(dir)
    const settled = journal.findIndex(
      (event) => event.kind === 'settled' && event.id !== 'parking-proof',
    )
    const parked = journal.findIndex((event) => event.kind === 'run-parked')
    expect(settled).toBeGreaterThanOrEqual(0)
    expect(parked).toBeGreaterThan(settled)
    expect(existsSync(join(dir, 'result.json'))).toBe(false)
  })

  it('treats another run parking as a driver failure and joins its own active child', async () => {
    const dir = await directory()
    const outcome = await coordinator(dir, 'foreign')
    expect(outcome.kind).toBe('settled')
    expect(outcome.result.kind).toBe('no-winner')
    expect(outcome.result.reason).toBe('driver-failed')
    expect(
      outcome.result.tree.nodes.find((node: { label: string }) => node.label === 'active-work')
        ?.status,
    ).toBe('failed')
    expect(outcome.result.tree.inFlight).toBe(0)
    expect(existsSync(join(dir, 'child-ended'))).toBe(true)
    const journal = await events(dir)
    expect(journal).toContainEqual(
      expect.objectContaining({
        kind: 'settled',
        id: 'parking-proof:s0',
        status: 'down',
        reason: 'root driver failed; no child settle grace configured',
      }),
    )
    expect(journal.some((event) => event.kind === 'run-parked')).toBe(false)
    expect(existsSync(join(dir, 'result.json'))).toBe(true)
  })

  it('reopens an early-cancelled parked run before its historical wake without parking again', async () => {
    const dir = await directory()
    const parked = await coordinator(dir, 'pause')
    expect(parked.kind).toBe('parked')
    const cancelled = await coordinator(dir, 'pause', 'cancel')
    expect(cancelled.kind).toBe('settled')
    expect(cancelled.result.reason).toBe('cancelled')
    const reopened = await coordinator(dir, 'pause', 'reopen')
    expect(Date.now()).toBeLessThan(Date.parse(parked.parking.wakeAt))
    expect(reopened.kind).toBe('settled')
    expect(reopened.projection).toBeNull()
    expect((await events(dir)).filter((event) => event.kind === 'run-parked')).toHaveLength(1)
    expect((await events(dir)).some((event) => event.kind === 'reopened')).toBe(true)
    expect(
      (await readFile(join(dir, 'drives.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).phase),
    ).toEqual(['park', 'reopen'])
  })

  it('keeps receipted effects and their unread outcomes alive during a root pause', async () => {
    const dir = await directory()
    const outcome = await coordinator(dir, 'tool')
    expect(outcome.kind).toBe('settled')
    expect(outcome.result.reason).toBe('cancelled')
    expect(existsSync(join(dir, 'tool-receipt'))).toBe(true)
    expect(await readFile(join(dir, 'tool-finished'), 'utf8')).toBe('finished\n')
    const attempts = (await readFile(join(dir, 'tool-outcome-attempts.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({ receipt: 'slow_effect#1' })
    expect(attempts[1]).toEqual(attempts[0])
    expect((await events(dir)).some((event) => event.kind === 'run-parked')).toBe(false)
    const observer = await readFile(join(dir, 'coordination-log.jsonl'), 'utf8')
    expect(observer).toContain('tool-outcome')
  })

  it('ends a root stop-pause on a durable steer and completes through its normal coordination route', async () => {
    const dir = await directory()
    const outcome = await coordinator(dir, 'steer')
    expect(outcome.kind).toBe('settled')
    expect(['driver-failed', 'cancelled']).not.toContain(outcome.result.reason)
    expect(outcome.steer).toMatchObject({
      effect: 'delivered',
      deliveryStage: 'consumed',
      messageId: 'parking-steer',
    })
    const drives = (await readFile(join(dir, 'drives.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(drives.length).toBeGreaterThanOrEqual(2)
    const reads = (await readFile(join(dir, 'steer-reads.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(reads).toMatchObject([
      {
        entries: [
          {
            event: {
              type: 'lead-message',
              message: {
                messageId: 'parking-steer',
                text: 'Continue after this durable correction.',
              },
            },
          },
        ],
      },
    ])
    const journal = await events(dir)
    expect(journal).toContainEqual(
      expect.objectContaining({ kind: 'paused', id: 'parking-proof', streak: 1 }),
    )
    expect(journal.some((event) => event.kind === 'run-parked')).toBe(false)
  })
})

describe('hosted graph seat parking over a SQL run context', () => {
  let hosted: Awaited<ReturnType<typeof compileFixture>>
  beforeAll(async () => {
    hosted = await compileFixture('tests/integration/fixtures/hosted-seat-parking.ts')
  })
  afterAll(async () => {
    await hosted?.dispose()
  })
  /** The process must exit on its own: a parked run leaves no timer, listener or socket behind. */
  async function host(
    dir: string,
    mode: 'long' | 'short' | 'root-act' | 'gate-held' | 'turned',
    phase: string,
    placement?: 'authored' | 'primary',
  ) {
    const { stdout } = await exec(
      process.execPath,
      [hosted.path, dir, mode, phase, placement ?? 'authored'],
      {
        timeout: HANG_BOUND_MS,
        maxBuffer: 20_000_000,
      },
    )
    return JSON.parse(stdout.trim().split('\n').at(-1)!)
  }
  const parkedRows = (events: Array<{ kind: string }>) =>
    events.filter((event) => event.kind === 'run-parked')

  it.each(['authored', 'primary'] as const)(
    'parks a run on its %s seat, re-parks early and resumes after its reset',
    async (placement) => {
      const dir = await directory()
      const parked = await host(dir, 'long', 'park', placement)
      expect(parked.kind).toBe('parked')
      expect(parked.runId).toBe('hosted-seat-parking')
      expect(parked.parking.reason).toBe('seat-wait')
      const reset = parked.events.find(
        (event: { kind: string; gate?: string }) =>
          event.kind === 'admission-queued' && event.gate === 'seat',
      )
      // The node converts its reset to a wall-clock wait and back across two clock reads.
      expect(
        Math.abs(Date.parse(parked.parking.wakeAt) - Date.parse(reset.resumeAt)),
      ).toBeLessThanOrEqual(50)
      expect(Date.parse(parked.parking.wakeAt) - Date.parse(parked.parking.since)).toBeGreaterThan(
        5 * 60_000,
      )
      expect(parkedRows(parked.events)).toHaveLength(1)
      expect(
        parked.events.some(
          (event: { kind: string; id: string }) =>
            event.kind === 'settled' && event.id !== 'hosted-seat-parking',
        ),
      ).toBe(false)
      expect(existsSync(join(dir, 'parking.json'))).toBe(false)

      const early = await host(dir, 'long', 'early', placement)
      expect(early.kind).toBe('parked')
      expect(early.parking).toEqual(parked.parking)
      expect(early.selections).toBe(0)
      expect(parkedRows(early.events)).toHaveLength(1)

      const resumed = await host(dir, 'long', 'resume', placement)
      expect(resumed.kind).toBe('settled')
      expect(resumed.nodes).toEqual([{ label: 'work', status: 'done' }])
      expect(parkedRows(resumed.events)).toHaveLength(1)
      expect(resumed.seatSegments).toContainEqual(
        expect.objectContaining({
          kind: 'seat-segment',
          phase: 'started',
          seat: 'ready-seat',
          harness: 'opencode',
          provider: 'anthropic',
          model: 'claude-opus-4-1',
        }),
      )
      expect(
        resumed.events.some((event: { kind: string }) => event.kind === 'root-reentered'),
      ).toBe(true)
      expect(
        resumed.events.filter(
          (event: { kind: string; label?: string }) =>
            event.kind === 'spawned' && event.label === 'work',
        ),
      ).toHaveLength(1)
    },
    3 * HANG_BOUND_MS + 5_000,
  )

  it.each(['authored', 'primary'] as const)(
    'resumes a run on its %s seat in a replacement environment after a materialized turn hit its limit',
    async (placement) => {
      const dir = await directory()
      const parked = await host(dir, 'turned', 'park', placement)
      expect(parked.kind, JSON.stringify(parked.events?.slice(-5))).toBe('parked')
      expect(parked.parking.reason).toBe('seat-wait')
      const seated = (rows: Array<{ kind: string; id: string }>, kind: string) =>
        rows.some((row) => row.kind === kind && row.id !== 'hosted-seat-parking')
      // The first seat's turn materialized before its limit ended it.
      expect(seated(parked.materializations, 'materialized'), JSON.stringify(parked)).toBe(true)

      const resumed = await host(dir, 'turned', 'resume', placement)
      expect(resumed.kind, JSON.stringify(resumed)).toBe('settled')
      expect(resumed.nodes, JSON.stringify(resumed.events.slice(-8))).toEqual([
        { label: 'work', status: 'done' },
      ])
      // The replacement environment's turn commits as the next seat segment's materialization.
      expect(
        seated(resumed.materializations, 'seat-materialized'),
        JSON.stringify(resumed.materializations),
      ).toBe(true)
    },
    2 * HANG_BOUND_MS + 5_000,
  )

  /** Where a run ended, for an assertion message: a miss names it instead of only the field. */
  const ended = (outcome: { result?: string; reason?: string; nodes?: unknown }) =>
    JSON.stringify({ result: outcome.result, reason: outcome.reason, nodes: outcome.nodes })
  it('parks a far seat wait only once the root has no request of its own open', async () => {
    const dir = await directory()
    const parked = await host(dir, 'root-act', 'park')
    expect(parked.kind, ended(parked)).toBe('parked')
    expect(parked.parking.reason).toBe('seat-wait')
    const rows = parkedRows(parked.events) as Array<{ kind: string; at: string }>
    expect(rows).toHaveLength(1)
    const requests = (await readFile(join(dir, 'root-requests.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { reachedAt: number; answeredAt: number })
    // The root's one outside request was answered before the handoff, so none outlives the park.
    expect(requests).toHaveLength(1)
    expect(requests[0]!.answeredAt).toBeLessThanOrEqual(Date.parse(rows[0]!.at))
  })

  it('keeps the coordinator while a flow root answers a gate by a far seat wait', async () => {
    const dir = await directory()
    const outcome = await host(dir, 'gate-held', 'park')
    // The gate's reject answer stops the flow while `work` still waits on its far seat reset.
    expect([outcome.kind, outcome.reason], ended(outcome)).toEqual(['settled', 'stopped'])
    const queued = outcome.events.find(
      (event: { kind: string; gate?: string }) =>
        event.kind === 'admission-queued' && event.gate === 'seat',
    )
    expect(queued).toBeDefined()
    const requests = (await readFile(join(dir, 'root-requests.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { reachedAt: number; answeredAt: number })
    expect(requests).toHaveLength(1)
    expect(Date.parse(queued.at)).toBeLessThanOrEqual(requests[0]!.answeredAt)
    // No handoff while the gate's request was open.
    for (const row of parkedRows(outcome.events) as Array<{ at: string }>) {
      expect(Date.parse(row.at)).toBeGreaterThanOrEqual(requests[0]!.answeredAt)
    }
  })

  it('keeps a run whose seat resets within the park floor in its process', async () => {
    const dir = await directory()
    const outcome = await host(dir, 'short', 'park')
    expect(outcome.kind).toBe('settled')
    expect(outcome.reason).toBe('cancelled')
    expect(outcome.selections).toBeGreaterThanOrEqual(1)
    expect(parkedRows(outcome.events)).toHaveLength(0)
    expect(
      outcome.events.some(
        (event: { kind: string; gate?: string }) =>
          event.kind === 'admission-queued' && event.gate === 'seat',
      ),
    ).toBe(true)
  })
})
