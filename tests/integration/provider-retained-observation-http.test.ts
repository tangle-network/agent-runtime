import { spawn } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import { createFileRunContext } from '../../src/runtime'
import {
  type Executables,
  ProcessFixture,
  prepareExecutables,
} from './fixtures/uncertain-create-harness'
import {
  capacityTimeline,
  nativeEventFile,
  object,
  readRecords,
  type Scenario,
} from './fixtures/uncertain-create-protocol'

// Bundling and real processes are CPU-bound; waits end on their events, and this bounds a hang.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

let bundle: string
let executables: Executables
beforeAll(async () => {
  ;({ bundle, executables } = await prepareExecutables())
})
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true })
})

// Sandbox refuses placement for an outage paced by Retry-After, from the first read of each phase
// a capacity case names: acquisition's environment reads, and observation's event and exact-result
// reads after dispatch. The observer's executor gets its own window, which opens at the first
// refusal the SDK's own retries pass on. A window longer than the outage recovers the same
// execution: the runtime keeps reading until its window ends, which is after the outage however
// long the SDK retried first. A shorter window ends the execution down on the refusal in either
// phase. Release qualification also measures the no-deadline default through the real observer.
const capacityWindowMs = 12_000
const capacityOutage = { ms: 6_000, retryAfterSeconds: 1, phases: ['acquisition', 'observation'] }

/** Record each phase the observer reaches; the test asserts it exits naturally after observing. */
async function observeInProcess(fixture: ProcessFixture, windowMs?: number) {
  const child = spawn(
    process.execPath,
    [
      resolve('tests/integration/fixtures/provider-observation-process.mjs'),
      fixture.directory,
      fixture.url,
      ...(windowMs === undefined ? [] : [String(windowMs)]),
    ],
    {
      env: { PATH: process.env.PATH, HOME: fixture.directory },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  )
  onTestFinished(() => void child.kill('SIGKILL'))
  let phase = 'startup',
    stdout = '',
    stderr = ''
  const phases: Array<{ phase: string; at: number }> = []
  const arm = (next: string) => {
    phase = next
    phases.push({ phase, at: Date.now() })
  }
  child.stdout.on('data', (data) => {
    stdout += String(data)
  })
  child.stderr.on('data', (data) => {
    stderr += String(data)
  })
  arm('startup')
  return new Promise((resolve) => {
    child.on('error', (error) => {
      stderr += String(error)
    })
    child.on('message', (message) => {
      const record = object(message)
      if (record.phase === 'ready' && phase === 'startup') {
        arm('observation')
        child.send('start')
      } else if (record.phase === 'observed' && phase === 'observation') arm('natural-exit')
      else {
        stderr += `unexpected observer phase: ${JSON.stringify(message)}`
        child.kill('SIGKILL')
      }
    })
    child.once('close', (code, signal) => {
      resolve({ code, signal, phase, phases, stdout, stderr })
    })
  })
}

it.each<Scenario>([
  'json-observation-429',
  'json-observation-long-success',
  'json-observation-long-stream-retry-success',
  'json-observation-long-result-retry-success',
  'json-observation-long-capacity-success',
  'json-observation-long-failed',
])(
  'preserves exact retained outcome and exits after real SDK HTTP/native/File observation (%s)',
  async (scenario) => {
    const fixture = await ProcessFixture.start(scenario, executables, { coordinator: false })
    const capacityCase = scenario === 'json-observation-long-capacity-success'
    let passed = false
    try {
      await fixture.control({
        finish: true,
        ...(capacityCase ? { capacityOutage } : {}),
      })
      const context = createFileRunContext(join(fixture.directory, 'run'))
      const waitsForWindow = capacityCase || scenario === 'json-observation-429'
      const exit = await observeInProcess(fixture, waitsForWindow ? capacityWindowMs : undefined)
      await writeFile(join(fixture.directory, 'observer-process-exit.json'), JSON.stringify(exit))
      expect(exit, JSON.stringify(exit)).toMatchObject({
        code: 0,
        signal: null,
        phase: 'natural-exit',
      })
      const { delivered, budget } = JSON.parse(
        await readFile(join(fixture.directory, 'observed.json'), 'utf8'),
      )
      if (capacityCase) {
        const { requests } = await fixture.state()
        const diagnostic = JSON.stringify({
          delivered,
          requests: capacityTimeline(requests),
          phases: exit.phases,
        })
        expect(object(delivered).kind, diagnostic).toBe('done')
      }
      await fixture.wait('actual native process closed', async () =>
        (await fixture.state()).requests.some((row) => row.kind === 'json-worker-closed'),
      )
      const events = (await context.journal.loadTree('http-observation'))!
      const state = await fixture.state()
      if (capacityCase) {
        for (const phase of capacityOutage.phases) {
          const at = (kind: string) =>
            state.requests.filter((row) => row.kind === kind && row.phase === phase)
          expect(at('capacity-http-error').length).toBeGreaterThan(3)
          expect(at('capacity-recovered')[0]).toMatchObject({
            environmentId: state.runs[0]!.environmentId,
            elapsedMs: expect.any(Number),
          })
          expect(Number(at('capacity-recovered')[0]!.elapsedMs)).toBeGreaterThanOrEqual(
            capacityOutage.ms,
          )
        }
        expect(events.filter((row) => row.kind === 'driver-attempt' && row.record.error)).toEqual(
          [],
        )
      }
      if (scenario === 'json-observation-long-stream-retry-success') {
        const subscriptions = state.requests.filter((r) => r.kind === 'events' && !r.exactResult)
        expect(state.requests.filter((r) => r.kind === 'subscription-timeout')).toHaveLength(1)
        expect(subscriptions.length).toBeGreaterThan(1)
        expect(new Set(subscriptions.map((r) => r.executionId))).toEqual(
          new Set([state.runs[0]!.executionId]),
        )
      }
      expect(state.failures).toEqual([])
      expect(state.runs).toHaveLength(1)
      expect(state.requests.filter((row) => row.kind === 'cancel')).toEqual([])
      expect(budget).toMatchObject(
        scenario === 'json-observation-429'
          ? { tokensLeft: 200, reservedTokens: 0, committedTokens: 0, tokensKnown: false }
          : { tokensLeft: 195, reservedTokens: 0, committedTokens: 5, tokensKnown: true },
      )
      expect(state.requests.filter((row) => row.kind === 'delete')).toHaveLength(
        scenario === 'json-observation-429' ? 0 : 1,
      )
      expect(state.lost).toHaveLength(scenario === 'json-observation-429' ? 0 : 1)
      const run = state.runs[0]!
      const processes = readRecords(join(fixture.directory, 'json-worker-processes.jsonl'))
      expect(processes).toHaveLength(1)
      expect(processes[0]).toMatchObject({ executionId: run.executionId, sessionId: run.sessionId })
      expect(state.requests.filter((row) => row.kind === 'dispatch')).toHaveLength(1)
      expect(events.filter((row) => row.kind === 'execution-input')).toHaveLength(1)
      expect(
        events.filter(
          (row) => row.kind === 'execution-admitted' && row.admission.phase === 'dispatched',
        ),
      ).toHaveLength(1)
      expect(
        state.requests.some(
          (row) => row.kind === 'exact-result-handshake' && row.executionId === run.executionId,
        ),
      ).toBe(true)
      const results = events.filter((row) => row.kind === 'execution-result')
      if (scenario === 'json-observation-429') {
        const refusals = state.requests.filter(
          (row) => row.kind === 'exact-result-http-error' && row.status === 429,
        )
        expect(refusals.length).toBeGreaterThan(1)
        expect(refusals.every((row) => row.executionId === run.executionId)).toBe(true)
        expect(results).toHaveLength(0)
        const floor = events.find((row) => row.kind === 'reconciled')
        expect(floor).toMatchObject({
          retainedPendingCause: 'unobservable',
          spent: { tokensKnown: false },
        })
        expect(object(delivered)).toMatchObject({
          kind: 'down',
          retainedExecution: 'pending',
          failure: { code: 'retained-unobservable', providerCode: 'RETAINED_RESULT_READ_FAILED' },
        })
        const failureText = JSON.stringify(delivered)
        expect(failureText).toContain('exact observation temporarily unavailable')
        expect(failureText).not.toContain('stream remained open after its exact result')
        expect(JSON.stringify(events)).not.toContain('provider_quota_exhausted')
      } else {
        if (scenario === 'json-observation-long-result-retry-success') {
          expect(
            state.requests.filter((row) => row.kind === 'exact-result-http-error'),
          ).toHaveLength(1)
          expect(JSON.stringify(delivered)).not.toContain('exact-result read failed')
        }
        const bytes = await readFile(
          join(fixture.directory, nativeEventFile(run.executionId)),
          'utf8',
        )
        expect(bytes.match(/^id: /gm)).toHaveLength(1032)
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({
          spent: { tokens: { input: 3, output: 2 }, usdKnown: false },
        })
        expect(results[0]!.spent.tokensKnown).not.toBe(false)
        const out = object(await context.blobs.get(results[0]!.outRef))
        const nativeEvents = out.events as Array<{ type: string; data: unknown }>
        expect(nativeEvents.some((event) => event.type === 'message.part.updated')).toBe(true)
        if (scenario.endsWith('success')) expect(out).not.toHaveProperty('outcome')
        else
          expect(out.outcome).toMatchObject({
            status: 'failed',
            error: 'native process exited 7',
            failure: { kind: 'work', code: 'native-process-exit' },
          })
        if (scenario.endsWith('failed'))
          expect(results[0]).toHaveProperty('outcome.failure', {
            kind: 'work',
            code: 'native-process-exit',
          })
        expect(object(delivered).kind).toBe(scenario.endsWith('success') ? 'done' : 'down')
      }
      expect(() => process.kill(Number(processes[0]!.pid), 0)).toThrow(
        expect.objectContaining({ code: 'ESRCH' }),
      )
      passed = true
    } finally {
      await fixture.close()
      if (passed) await rm(fixture.directory, { recursive: true, force: true })
      else console.error('Retained observation proof artifacts:', fixture.directory)
    }
  },
)

const fullPlacementWindows = process.env.RUNTIME_FULL_PLACEMENT_WINDOWS === '1'
const expectedDefaultWindowMs = 10 * 60_000

it.each(['acquisition', 'observation'])(
  'ends the execution down on the placement refusal when a %s outage outlasts its window',
  async (phase) => {
    const checkDefault = fullPlacementWindows && phase === 'acquisition'
    const fixture = await ProcessFixture.start(
      'json-observation-long-capacity-success',
      executables,
      { coordinator: false },
    )
    let passed = false
    try {
      await fixture.control({
        finish: true,
        capacityOutage: {
          ms: checkDefault ? expectedDefaultWindowMs + 60_000 : 30_000,
          retryAfterSeconds: 1,
          phases: [phase],
        },
      })
      const exit = await observeInProcess(fixture, checkDefault ? undefined : 3_000)
      expect(exit, JSON.stringify(exit)).toMatchObject({
        code: 0,
        signal: null,
        phase: 'natural-exit',
      })
      const { delivered } = JSON.parse(
        await readFile(join(fixture.directory, 'observed.json'), 'utf8'),
      )
      expect(object(delivered).kind).toBe('down')
      expect(JSON.stringify(delivered)).toContain('No host has capacity for this sandbox')
      const state = await fixture.state()
      const kinds = (kind: string) => state.requests.filter((row) => row.kind === kind)
      const refusals = kinds('capacity-http-error')
      expect(refusals.length).toBeGreaterThan(0)
      expect(refusals.every((row) => row.phase === phase)).toBe(true)
      if (checkDefault) {
        const elapsed = Date.parse(refusals.at(-1)!.at) - Date.parse(refusals[0]!.at)
        expect(elapsed).toBeGreaterThanOrEqual(expectedDefaultWindowMs)
      }
      expect(kinds('capacity-recovered')).toEqual([])
      expect(state.failures).toEqual([])
      expect(state.runs).toHaveLength(1)
      expect(kinds('create')).toHaveLength(1)
      expect(kinds('dispatch')).toHaveLength(1)
      passed = true
    } finally {
      await fixture.close()
      if (passed) await rm(fixture.directory, { recursive: true, force: true })
      else console.error('Retained observation proof artifacts:', fixture.directory)
    }
  },
  fullPlacementWindows ? expectedDefaultWindowMs + 120_000 : undefined,
)
