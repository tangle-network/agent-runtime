import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { supervisePursuit } from '../../src/durable'
import {
  type CoordinationReadAccess,
  type DriveHarness,
  readWorkerSteerAcknowledgement,
  supervisorRunDir,
  workerInboxFileFromEventDir,
  writeWorkerSteer,
} from '../../src/runtime'
import type { Agent, AgentSpec, ExecutorResult } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function jsonRpc(
  url: string,
  method: string,
  params: unknown,
  headers?: Readonly<Record<string, string>>,
) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error(`coordination MCP returned ${response.status}`)
  const body = await response.json()
  if (body.error || body.result?.isError) throw new Error(JSON.stringify(body))
  return body.result as {
    content: { type: string; text: string }[]
    structuredContent?: Record<string, unknown>
  }
}

/** Observe publication without consuming the steer. Then exercise the recipient's first journal read. */
async function readPublishedSteer(
  observation: Promise<CoordinationReadAccess>,
  drive: Parameters<DriveHarness>[0],
  messageId: string,
  text: string,
) {
  const params = { name: 'read_journal', arguments: { kinds: ['lead-message'] } }
  const expected = { entries: [{ event: { type: 'lead-message', message: { messageId, text } } }] }
  const reader = await observation
  await vi.waitFor(
    async () => {
      const page = await jsonRpc(reader.url, 'tools/call', params, reader.headers)
      expect(page.structuredContent).toMatchObject(expected)
    },
    { timeout: 20_000 },
  )
  const page = await jsonRpc(
    drive.coordinationMcpUrl,
    'tools/call',
    params,
    drive.coordinationMcpHeaders,
  )
  expect(page.structuredContent).toMatchObject(expected)
}

/** A worker that settles once its gate opens, so the manager has work to wait for. */
function gatedWorker(gate: Promise<void>): Agent<unknown, unknown> {
  const result: ExecutorResult<unknown> = {
    outRef: 'root-steer:worker',
    out: { worker: 'done' },
    verdict: { valid: true, score: 1 },
    spent: { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 },
  }
  const spec: AgentSpec = {
    profile: testAgentProfile('worker'),
    harness: null,
    executor: {
      runtime: 'root-steer-test-worker',
      execute: () => gate.then((): ExecutorResult<unknown> => result),
      teardown: () => Promise.resolve({ destroyed: true }),
      resultArtifact: () => result,
    },
  }
  return { name: 'worker', act: async () => result.out, executorSpec: spec } as Agent<
    unknown,
    unknown
  > & { executorSpec: AgentSpec }
}

describe('supervisePursuit root steering', () => {
  it.each([false, true])(
    'consumes an admitted root steer with explicit event directory=%s',
    async (explicitEventDir) => {
      const root = mkdtempSync(join(tmpdir(), 'pursuit-root-steer-'))
      roots.push(root)
      const runId = 'public-root-steer'
      const operationId = 'public-root-steer-1'
      const eventDir = explicitEventDir ? join(root, 'flat-events') : supervisorRunDir(root, runId)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })

      const steerOptions = {
        operationId,
        message: 'use the admitted root correction',
        interrupt: true,
        ...(explicitEventDir ? { eventDir } : {}),
      }
      const tasks: string[] = []
      const rendered: string[] = []
      const driveHarness: DriveHarness = async ({ coordinationMcpUrl, task }) => {
        tasks.push(task)
        if (tasks.length === 1) {
          const admitted = writeWorkerSteer(root, runId, runId, steerOptions)
          expect(admitted.replayed).toBe(false)
          expect(writeWorkerSteer(root, runId, runId, steerOptions).replayed).toBe(true)
          await vi.waitFor(
            () => {
              expect(readWorkerSteerAcknowledgement(eventDir, operationId)?.detail).toContain(
                'queued in the root inbox',
              )
            },
            { timeout: 20_000 },
          )
          const reply = await jsonRpc(coordinationMcpUrl, 'tools/call', {
            name: 'spawn_worker',
            arguments: { profile: testAgentProfile('worker'), task: 'work', label: 'worker' },
          })
          expect(JSON.parse(reply.content[0]!.text)).toEqual(reply.structuredContent)
          rendered.push(...reply.content.slice(1).map((block) => block.text))
          release()
          return
        }
        await jsonRpc(coordinationMcpUrl, 'tools/call', {
          name: 'stop',
          arguments: {},
        })
      }

      await supervisePursuit(
        testAgentProfile('public-root-steer', {
          harness: 'codex',
          tools: runtimeToolDeclarations('spawn_worker', 'stop'),
        }),
        'drive the root',
        {
          pursuitId: 'pursuit:public-root-steer',
          runId,
          runDir: root,
          ...(explicitEventDir ? { steerDir: eventDir } : {}),
          budget: { maxIterations: 8, maxTokens: 10_000 },
          perWorker: { maxIterations: 1, maxTokens: 10 },
          driverRetry: { enabled: false },
          driveHarness,
          makeWorkerAgent: () => gatedWorker(gate),
        },
      )

      expect(rendered).toEqual([
        `[SUPERVISOR OPERATION] ${JSON.stringify(operationId)}\n[SUPERVISOR] ${steerOptions.message}`,
      ])
      expect(tasks.slice(1).some((task) => task.includes(steerOptions.message))).toBe(false)
      expect(readWorkerSteerAcknowledgement(root, operationId)).toBeUndefined()
      expect(readWorkerSteerAcknowledgement(eventDir, operationId)).toMatchObject({
        effect: 'delivered',
        deliveryStage: 'offered',
        interrupted: false,
        messageId: operationId,
      })
      const acknowledgedRetry = writeWorkerSteer(root, runId, runId, steerOptions)
      expect(acknowledgedRetry.replayed).toBe(true)
      expect(acknowledgedRetry.acknowledgement?.effect).toBe('delivered')
      const projected = readFileSync(workerInboxFileFromEventDir(eventDir, runId), 'utf8')
        .trim()
        .split('\n')
      expect(projected).toHaveLength(1)
      expect(JSON.parse(projected[0]!)).toMatchObject({
        operationId,
        message: steerOptions.message,
      })
      if (explicitEventDir)
        expect(existsSync(join(supervisorRunDir(root, runId), 'steers'))).toBe(false)
    },
  )

  it('delivers a root steer the manager read in its journal, so submit_result is not refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pursuit-read-steer-'))
    roots.push(root)
    const runId = 'read-root-steer'
    const operationId = 'read-root-steer-1'
    const message = 'cite the official host'
    const reader = Promise.withResolvers<CoordinationReadAccess>()
    const submissions: unknown[] = []
    const { result } = await supervisePursuit(
      testAgentProfile(runId, {
        harness: 'codex',
        tools: runtimeToolDeclarations('read_journal', 'submit_result'),
      }),
      'read the journal, then submit',
      {
        coordination: { authentication: true, onReadReady: reader.resolve },
        pursuitId: `pursuit:${runId}`,
        runId,
        runDir: root,
        budget: { maxIterations: 4, maxTokens: 10_000 },
        driverRetry: { enabled: false },
        makeWorkerAgent: () => gatedWorker(Promise.resolve()),
        deliverable: { check: (out: unknown) => (out as { answer?: string })?.answer === 'done' },
        continuation: testContinuation({ deadline: 1 }),
        driveHarness: async (drive) => {
          writeWorkerSteer(root, runId, runId, { operationId, message })
          await readPublishedSteer(reader.promise, drive, operationId, message)
          const submission = await jsonRpc(
            drive.coordinationMcpUrl,
            'tools/call',
            {
              name: 'submit_result',
              arguments: { result: { answer: 'done' } },
            },
            drive.coordinationMcpHeaders,
          )
          submissions.push(submission.structuredContent)
        },
      },
    )
    // Before the fix the steer stayed queued after the read: `{ accepted: false, error: 'open-work' }`.
    expect(result).toMatchObject({ kind: 'winner', out: { answer: 'done' } })
    expect(submissions).toEqual([expect.objectContaining({ accepted: true, stop: true })])
    expect(
      readWorkerSteerAcknowledgement(supervisorRunDir(root, runId), operationId),
    ).toMatchObject({
      effect: 'delivered',
      deliveryStage: 'consumed',
    })
  })

  it('tells the sender at the read, so a turn that then fails does not turn a read steer into not_live', async () => {
    // agent-learning-notes-20261109a: the root read eight steers in its journal during one 4 h turn
    // that ended by time limit, and every sender was told the manager never read the message.
    const root = mkdtempSync(join(tmpdir(), 'pursuit-read-then-fail-'))
    roots.push(root)
    const runId = 'read-then-fail'
    const operationId = 'read-then-fail-1'
    const eventDir = supervisorRunDir(root, runId)
    const message = 'the check failed at stage 2'
    const reader = Promise.withResolvers<CoordinationReadAccess>()
    const seen: unknown[] = []
    await supervisePursuit(
      testAgentProfile(runId, { harness: 'codex', tools: runtimeToolDeclarations('read_journal') }),
      'read the journal, then fail',
      {
        coordination: { authentication: true, onReadReady: reader.resolve },
        pursuitId: `pursuit:${runId}`,
        runId,
        runDir: root,
        budget: { maxIterations: 4, maxTokens: 10_000 },
        driverRetry: { enabled: false },
        makeWorkerAgent: () => gatedWorker(Promise.resolve()),
        driveHarness: async (drive) => {
          writeWorkerSteer(root, runId, runId, { operationId, message })
          await readPublishedSteer(reader.promise, drive, operationId, message)
          await vi.waitFor(
            () => {
              expect(readWorkerSteerAcknowledgement(eventDir, operationId)).toMatchObject({
                effect: 'delivered',
                deliveryStage: 'consumed',
              })
            },
            { timeout: 20_000 },
          )
          seen.push(readWorkerSteerAcknowledgement(eventDir, operationId)?.effect)
          throw new Error('Execution exceeded its time limit of 240 minutes')
        },
      },
    ).catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes('Execution exceeded its time limit'))
        throw error
    })
    expect(seen).toEqual(['delivered'])
    expect(readWorkerSteerAcknowledgement(eventDir, operationId)).toMatchObject({
      effect: 'delivered',
      deliveryStage: 'consumed',
      detail: `the root consumed the steer in ${runId}#attempt-1`,
    })
  })
})
