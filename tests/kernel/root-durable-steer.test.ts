import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { createSteerAcknowledger } from '../../src/runtime/supervise/driver-control-acknowledgers'
import {
  claimWorkerSteerDelivery,
  readWorkerSteerAcknowledgement,
  supervisorRunDir,
  writeWorkerSteer,
} from '../../src/runtime/supervise/run-layout'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { scriptedDriverBrain } from './scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'root-steer-'))
  roots.push(root)
  const runId = 'root-run'
  const runDir = supervisorRunDir(root, runId)
  const options = {
    runId,
    runDir,
    budget: { maxTokens: 10_000, maxIterations: 8 },
    driverRetry: { enabled: false },
    makeWorkerAgent: () => ({ name: 'unused', act: async () => undefined }),
  }
  const write = (operationId: string) =>
    writeWorkerSteer(root, runId, runId, {
      operationId,
      message: 'use the corrected evidence',
      interrupt: true,
    })
  return { root, runId, runDir, options, write }
}
/** The root accepted the steer: it is queued for a root turn, or already answered. */
async function accepted(dir: string, id: string) {
  const until = Date.now() + 5000
  while (Date.now() < until) {
    const ack = readWorkerSteerAcknowledgement(dir, id)
    if (ack && (ack.effect !== 'unknown' || ack.detail.startsWith('queued'))) return ack
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('root steer was not accepted')
}
/** The steer ended consumed by a root turn, named in the acknowledgement. */
const consumed = {
  effect: 'delivered',
  detail: expect.stringMatching(/^the root consumed the steer in /),
}

describe('durable root steering through the existing operation protocol', () => {
  it('folds a queued root correction before the next router turn', async () => {
    const { runDir, options, write } = fixture()
    write('before-first-turn')
    const seen: Array<ReadonlyArray<Record<string, unknown>>> = []
    await superviseForTest(testAgentProfile('root', { harness: 'cli-base' }), 'research', {
      ...options,
      brain: scriptedDriverBrain([{ content: 'done' }], seen),
    })
    expect(JSON.stringify(seen[0])).toContain('use the corrected evidence')
    expect(readWorkerSteerAcknowledgement(runDir, 'before-first-turn')).toMatchObject(consumed)
  })

  it('delivers an external-process retry once during one native invocation', async () => {
    const { root, runId, runDir, options } = fixture()
    const received: unknown[] = []
    let turns = 0
    const driveHarness: DriveHarness = Object.assign(
      async () => {
        turns += 1
        await promisify(execFile)(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            `
        import { writeWorkerSteer } from './src/runtime/supervise/run-layout.ts';
        const args = ${JSON.stringify([root, runId, runId, { operationId: 'native-root', message: 'use the corrected evidence', interrupt: true }])};
        writeWorkerSteer(...args); writeWorkerSteer(...args);
      `,
          ],
          { cwd: process.cwd() },
        )
        await accepted(runDir, 'native-root')
      },
      {
        // The harness inbox answers the sender once its provider accepted the steer.
        deliver: (message: unknown) => {
          received.push(message)
          const { messageId, receipt } = message as {
            messageId: string
            receipt: (receipt: unknown) => void
          }
          receipt({ status: 'consumed', messageId, attemptId: 'harness-turn-1' })
          return true
        },
      },
    )
    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('ask_parent') }),
      'research',
      { ...options, driveHarness },
    )
    expect(turns).toBe(1)
    expect(received).toEqual([
      expect.objectContaining({ steer: 'use the corrected evidence', interrupt: true }),
    ])
    expect(readWorkerSteerAcknowledgement(runDir, 'native-root')).toMatchObject({
      effect: 'delivered',
      detail: 'the root consumed the steer in harness-turn-1',
    })
  })

  it('queues a root steer for the next wake while the native inbox is not ready', async () => {
    const { runDir, options, write } = fixture()
    const received: unknown[] = []
    const tasks: string[] = []
    const driveHarness: DriveHarness = Object.assign(
      async ({ task }: { task: unknown }) => {
        tasks.push(String(task))
        if (tasks.length === 1) await accepted(runDir, 'delayed-root')
      },
      {
        deliver: (message: unknown) => {
          received.push(message)
          return true
        },
        deliverReady: () => false,
      },
    )

    write('delayed-root')
    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('ask_parent') }),
      'research',
      { ...options, driveHarness },
    )
    // The steer is accepted at once and read by the manager's next turn, not the inbox.
    expect(received).toEqual([])
    expect(readWorkerSteerAcknowledgement(runDir, 'delayed-root')).toMatchObject(consumed)
    expect(tasks).toHaveLength(2)
    expect(tasks[1]).toContain('"type":"lead-message"')
    expect(tasks[1]).toContain('use the corrected evidence')
  })

  it('accepts a root steer written in a driver retry gap and delivers it with the next wake', async () => {
    const { runDir, options, write } = fixture()
    let attempt = 0
    let releaseAttemptGap!: () => void
    const attemptGap = new Promise<void>((resolve) => {
      releaseAttemptGap = resolve
    })
    let gapStarted!: () => void
    const gap = new Promise<void>((resolve) => {
      gapStarted = resolve
    })
    const received: unknown[] = []
    const tasks: string[] = []
    const driveHarness: DriveHarness = Object.assign(
      async ({ task }: { task: unknown }) => {
        attempt += 1
        tasks.push(String(task))
        if (attempt === 1) throw new Error('transient startup failure')
      },
      {
        deliver: (message: unknown) => {
          received.push(message)
          return true
        },
      },
    )

    const run = superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('ask_parent') }),
      'research',
      {
        ...options,
        driveHarness,
        driverRetry: { maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0 },
        onDriverAttempt: async (record) => {
          if (record.attempt !== 1) return
          write('retry-gap-root')
          gapStarted()
          await attemptGap
        },
      },
    )
    await gap
    try {
      // No invocation is live in the gap, and the steer is accepted without waiting for one.
      await accepted(runDir, 'retry-gap-root')
    } finally {
      releaseAttemptGap()
      await run
    }
    expect(readWorkerSteerAcknowledgement(runDir, 'retry-gap-root')).toMatchObject(consumed)
    expect(received).toEqual([])
    expect(tasks).toHaveLength(3)
    expect(tasks[2]).toContain('use the corrected evidence')
  })

  it('queues a root steer for the next wake when the native root has no live inbox', async () => {
    const { runDir, options, write } = fixture()
    const tasks: string[] = []
    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('ask_parent') }),
      'research',
      {
        ...options,
        driveHarness: async ({ task }) => {
          tasks.push(String(task))
          if (tasks.length > 1) return
          write('queued-root')
          await accepted(runDir, 'queued-root')
        },
      },
    )
    expect(readWorkerSteerAcknowledgement(runDir, 'queued-root')).toMatchObject(consumed)
    expect(tasks).toHaveLength(2)
    expect(tasks[1]).toContain('use the corrected evidence')
  })

  it('retains an uncertain native delivery instead of retrying a throwing inbox', async () => {
    const { runDir, options, write } = fixture()
    let delivered!: () => void
    const attempted = new Promise<void>((resolve) => {
      delivered = resolve
    })
    let attempts = 0
    const driveHarness: DriveHarness = Object.assign(
      async () => {
        write('throwing-root')
        await attempted
        write('throwing-root')
      },
      {
        deliver: () => {
          attempts += 1
          delivered()
          throw new Error('acceptance response lost')
        },
      },
    )
    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('ask_parent') }),
      'research',
      { ...options, driveHarness },
    )
    expect(attempts).toBe(1)
    expect(readWorkerSteerAcknowledgement(runDir, 'throwing-root')?.effect).toBe('unknown')
  })

  it('never repeats a root instruction claimed before a coordinator interruption', async () => {
    const { runDir, options, write } = fixture()
    const { request } = write('in-doubt-root')
    expect(
      await claimWorkerSteerDelivery(runDir, {
        schemaVersion: 1,
        operationId: request.operationId,
        requestDigest: request.requestDigest,
        worker: request.worker,
        requestedAt: request.at,
        observedAt: request.at,
        effect: 'unknown',
        detail: 'prior delivery interrupted',
      }),
    ).toBe(true)
    const seen: Array<ReadonlyArray<Record<string, unknown>>> = []
    await superviseForTest(testAgentProfile('root', { harness: 'cli-base' }), 'research', {
      ...options,
      brain: scriptedDriverBrain([{ content: 'done' }], seen),
    })
    expect(JSON.stringify(seen)).not.toContain('use the corrected evidence')
    expect(readWorkerSteerAcknowledgement(runDir, 'in-doubt-root')?.effect).toBe('unknown')
  })

  it('recovers the receipt of a dispatched root input without reoffering another claimed steer', async () => {
    const { runDir, runId, write } = fixture()
    const { request } = write('sealed')
    write('unconfirmed')
    // Both requests acquired their durable claims before the first coordinator exited.
    // Its receipt callbacks die with the process.
    const first = await promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
        import { createSteerAcknowledger } from './src/runtime/supervise/driver-control-acknowledgers.ts'
        const received = [];
        const controls = createSteerAcknowledger({
          dir: process.argv[1], ownerId: process.argv[2], now: Date.now,
          coord: {}, deliverRoot: (message) => { received.push(message.messageId); return true }
        });
        await controls.pass('turn');
        process.stdout.write(JSON.stringify(received));
      `,
      runDir,
      runId,
    ])
    expect(JSON.parse(first.stdout).sort()).toEqual(['sealed', 'unconfirmed'])
    const unconfirmed = readWorkerSteerAcknowledgement(runDir, 'unconfirmed')
    expect(unconfirmed?.effect).toBe('unknown')
    expect(readWorkerSteerAcknowledgement(runDir, 'sealed')?.effect).toBe('unknown')

    const resumed = createSteerAcknowledger({
      dir: runDir,
      ownerId: runId,
      now: Date.now,
      coord: {
        steerWorker: async () => {
          throw new Error('unexpected child delivery')
        },
      },
      deliverRoot: () => {
        throw new Error('a prior claim cannot be redelivered')
      },
    })
    await resumed.pass('turn')
    const logged = {
      kind: 'steer' as const,
      messageId: request.operationId,
      text: request.message,
      interrupt: request.interrupt,
    }
    expect(resumed.pendingRootSteer(logged)).toBe(true)
    expect(resumed.pendingRootSteer({ ...logged, kind: 'answer' })).toBe(false)
    expect(resumed.pendingRootSteer({ ...logged, text: 'another message' })).toBe(false)
    expect(resumed.pendingRootSteer({ ...logged, interrupt: false })).toBe(false)
    const { request: ambiguous } = write('ambiguous')
    await claimWorkerSteerDelivery(runDir, {
      schemaVersion: 1,
      operationId: ambiguous.operationId,
      requestDigest: ambiguous.requestDigest,
      worker: ambiguous.worker,
      requestedAt: ambiguous.at,
      observedAt: ambiguous.at,
      effect: 'unknown',
      detail: 'delivery admitted; outcome not yet known',
    })
    expect(resumed.pendingRootSteer({ ...logged, messageId: ambiguous.operationId })).toBe(false)
    await Promise.all([
      resumed.confirmRootSteerInput('sealed', 'exact-execution'),
      resumed.confirmRootSteerInput('sealed', 'exact-execution'),
    ])
    expect(resumed.pendingRootSteer(logged)).toBe(false)
    const ack = readWorkerSteerAcknowledgement(runDir, 'sealed')
    expect(ack).toMatchObject({
      effect: 'delivered',
      deliveryStage: 'offered',
      requestDigest: request.requestDigest,
      messageId: 'sealed',
      interrupted: false,
      detail:
        'the native execution accepted the root steer in its input for exact-execution; this delivery did not interrupt the active step',
    })
    await resumed.confirmRootSteerInput('sealed', 'exact-execution')
    await resumed.pass('final')
    expect(readWorkerSteerAcknowledgement(runDir, 'sealed')).toEqual(ack)
    expect(readWorkerSteerAcknowledgement(runDir, 'unconfirmed')).toEqual(unconfirmed)
  })

  it('expires a late root correction without delivering after the final turn', async () => {
    const { runDir, options, write } = fixture()
    await superviseForTest(testAgentProfile('root', { harness: 'cli-base' }), 'research', {
      ...options,
      brain: async () => {
        write('late-root')
        return { content: 'done', toolCalls: [] }
      },
    })
    expect(readWorkerSteerAcknowledgement(runDir, 'late-root')?.effect).toBe('not_live')
  })
})
