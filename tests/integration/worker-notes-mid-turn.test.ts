/**
 * A lead heard that a worker had ended only after its own turn, at its next wake. When its harness
 * reads messages inside a running turn, the news now reaches that turn.
 *
 * The coordinator and the Sandbox service each run in a process of their own, and the coordinator
 * reaches the lead only through the real SDK and provider over HTTP.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, onTestFinished } from 'vitest'
import {
  readWorkerSteerAcknowledgement,
  supervisorRunDir,
  writeWorkerSteer,
} from '../../src/runtime'
import type { CloudState, CoordinatorInput, NoteScenario } from './fixtures/worker-notes-protocol'

function start(script: string, argument: string) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, 'fixtures', script), argument],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let errors = ''
  child.stderr.on('data', (chunk) => {
    errors += chunk
  })
  onTestFinished(() => void child.kill('SIGKILL'))
  return { child, line: firstLine(child), errors: () => errors }
}
async function firstLine(child: ChildProcess): Promise<string | undefined> {
  for await (const line of createInterface({ input: child.stdout! })) return line
  return undefined
}

async function acknowledgements(runDir: string) {
  return (await readFile(join(runDir, 'coordination-log.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => JSON.parse(line).event.acknowledgement ?? [])
}

async function run(scenario: NoteScenario, options: Partial<CoordinatorInput> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'worker-notes-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cloud = await start('worker-notes-cloud.ts', scenario).line
  const read = async () => (await (await fetch(`${cloud}/fixture/state`)).json()) as CloudState
  const runDir = join(directory, 'run')
  const input = JSON.stringify({
    runId: scenario,
    runDir,
    cloud,
    harness: 'pi',
    ...options,
  })
  let coordinator = start('worker-notes-coordinator.ts', input)
  if (scenario === 'restart') {
    await expect.poll(async () => (await read()).awaitingRestart, { timeout: 40_000 }).toBe(true)
    // A process killed before it has written what the lead took would send that note again.
    await expect.poll(() => acknowledgements(runDir), { timeout: 10_000 }).toHaveLength(1)
    coordinator.child.kill('SIGKILL')
    await once(coordinator.child, 'exit')
    coordinator = start('worker-notes-coordinator.ts', input)
  }
  if (scenario === 'parked') await steerBeforeLive(runDir, cloud!, read)
  const printed = await coordinator.line
  const state = await read()
  expect(state.failures, JSON.stringify(state.steers, null, 1)).toEqual([])
  expect(printed, coordinator.errors()).toBeDefined()
  expect(JSON.parse(printed!)).toMatchObject({ kind: 'winner', out: { answer: 'assembled' } })
  return { ...state, runDir }
}

const STEER = { operationId: 'steer-1', message: 'Use the metric drawing.', interrupt: false }

/** Send a root steer while the turn is accepted and not live, and let the turn start after it waits. */
async function steerBeforeLive(runDir: string, cloud: string, read: () => Promise<CloudState>) {
  const said = () =>
    readWorkerSteerAcknowledgement(supervisorRunDir(runDir, 'parked'), STEER.operationId)?.detail
  await expect.poll(async () => (await read()).awaitingSteer, { timeout: 40_000 }).toBe(true)
  writeWorkerSteer(runDir, 'parked', 'parked', STEER)
  await expect.poll(said, { timeout: 20_000 }).toContain('it takes no message yet')
  await fetch(`${cloud}/fixture/steer-parked`)
  await expect.poll(said, { timeout: 20_000, interval: 20 }).toContain('returned not_live')
}

const timeout = 90_000

it('tells a lead inside its running turn who ended, how, and where the result is, in one note', {
  timeout,
}, async () => {
  const { prompts, steers, heard, seen, runDir } = await run('ends', { debounceMs: 30_000 })
  expect(steers).toHaveLength(1)
  expect(steers[0]).toMatchObject({ answer: 'queued', interrupt: false })
  const [header, failed, finished, ...more] = steers[0]!.message.split('\n')
  expect(header).toBe(
    '[WORKER NOTE] News of your workers, sent while you work. Your task has not changed.',
  )
  expect(failed).toMatch(
    /^- ends:s1 \(bracket\) failed: .*mesh did not converge.*observe_agent \{"workerId":"ends:s1"\}\.$/,
  )
  expect(finished).toMatch(
    /^- ends:s0 \(hull\) finished.*observe_agent \{"workerId":"ends:s0"\}\.$/,
  )
  expect(more).toEqual([])
  // Its next model call read the note, and it read the result and submitted in the same turn.
  expect(heard).toMatchObject([{ turn: 1, step: 2 }])
  expect(seen).toMatchObject({ status: 'done' })
  expect(prompts).toHaveLength(1)
  // The run's log says when the turn took the note, and that the accepted result covers it.
  const acknowledged = await acknowledgements(runDir)
  expect(acknowledged).toMatchObject([
    { by: 'queued', messageId: steers[0]!.operationId, attempt: 1, workers: expect.any(Array) },
    { by: 'result-accepted', workers: acknowledged[0]?.workers },
  ])
})

it('sends a note again under a new operation id while the harness retries its model call', {
  timeout,
}, async () => {
  const { prompts, steers, heard } = await run('retry')
  expect(steers.map(({ answer }) => answer)).toEqual(['unsupported', 'not_live', 'queued'])
  expect(new Set(steers.map(({ operationId }) => operationId)).size).toBe(3)
  expect(heard).toHaveLength(1)
  expect(prompts).toHaveLength(1)
})

it('never repeats a note whose delivery is unknown, and leaves its events to the next wake', {
  timeout,
}, async () => {
  const { prompts, steers } = await run('unknown')
  expect(steers.map(({ answer, message }) => [answer, message.match(/unknown:s\d/)?.[0]])).toEqual([
    ['unknown', 'unknown:s0'],
    ['queued', 'unknown:s1'],
  ])
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('unknown:s0')
  expect(prompts[1]).not.toContain('unknown:s1')
})

it('gives a lead with forty workers one note for each of its own steps', {
  timeout,
}, async () => {
  const { prompts, steers, seen } = await run('forty')
  expect(seen).toEqual({ duringOneCall: 1 })
  expect(steers.length).toBeLessThanOrEqual(2)
  for (const { message } of steers) expect(message.split('\n').length).toBeLessThanOrEqual(12)
  expect(prompts).toHaveLength(1)
})

it('names a silent worker once, and not while Runtime saves what it left', {
  timeout,
}, async () => {
  const { steers, endedAt, closingAt } = await run('silent', {
    heartbeatMs: 1_500,
    stallAfterMs: 1_000,
  })
  const silent = steers.filter(
    ({ answer, message }) =>
      answer === 'queued' && message.includes('(hull) has shown no activity for'),
  )
  expect(silent.filter(({ at }) => at < endedAt.hull!)).toHaveLength(1)
  // The worker is done here, and only the deletion of its box is still open.
  expect(closingAt).toBeGreaterThanOrEqual(endedAt.hull!)
  expect(silent.filter(({ at }) => at >= closingAt!)).toEqual([])
  expect(steers.at(-1)?.message).toContain('(hull) finished')
})

it('keeps the wake after the turn for a harness that would cut its work short to read a message', {
  timeout,
}, async () => {
  const { prompts, steers } = await run('interrupting', { harness: 'kimi-code' })
  expect(steers).toEqual([])
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('interrupting:s0')
})

it('carries on after its coordinator is killed, and tells the running turn only what is new', {
  timeout,
}, async () => {
  const { prompts, steers, coordinatorStarts } = await run('restart')
  expect(coordinatorStarts).toBe(2)
  // The lead's turn outlived the process that started it.
  expect(prompts).toHaveLength(1)
  expect(steers.map(({ message }) => message.match(/restart:s\d/g))).toEqual([
    expect.arrayContaining(['restart:s0']),
    expect.arrayContaining(['restart:s1']),
  ])
  expect(steers[1]?.message).not.toContain('restart:s0')
})

it('hands a steer that arrived before the turn was live to that turn, and says why it waited', {
  timeout,
}, async () => {
  const { prompts, steers, heard, runDir } = await run('parked')
  // The refused operation keeps its answer, so the second offer has an id of its own.
  expect(steers.map(({ operationId, answer }) => [operationId, answer])).toEqual([
    ['steer-1', 'not_live'],
    ['steer-1#2', 'queued'],
  ])
  expect(heard).toMatchObject([
    { turn: 1, step: 2, message: expect.stringContaining(STEER.message) },
  ])
  expect(prompts).toHaveLength(1)
  expect(
    readWorkerSteerAcknowledgement(supervisorRunDir(runDir, 'parked'), STEER.operationId),
  ).toMatchObject({ effect: 'delivered', deliveryStage: 'queued', messageId: 'steer-1#2' })
})

it('continues a worker whose model went silent, in its session, and waits for its long quiet tool', {
  timeout,
}, async () => {
  const { cancels, runs, prompts } = await run('silent-worker', { modelSilenceSeconds: 1.5 })
  const hull = runs.filter(({ name }) => name === 'hull')
  expect(cancels).toEqual(['hull'])
  expect(hull).toEqual([hull[0], hull[0]])
  expect(prompts).toHaveLength(1)
})

it('continues a worker whose model went silent before its first tool call', {
  timeout,
}, async () => {
  const { cancels, runs, prompts, runDir } = await run('silent-start', {
    openToolSilenceSeconds: 2,
  })
  const hull = runs.filter(({ name }) => name === 'hull')
  // Nothing has shown that this stream reports a tool when it starts, so it got the time of a tool.
  expect(cancels).toEqual(['hull'])
  expect(hull).toEqual([hull[0], hull[0]])
  expect(prompts).toHaveLength(1)
  expect(await readFile(join(runDir, 'spawn-journal.jsonl'), 'utf8')).toContain(
    'the turn sent nothing for 2000 ms, and its stream has not shown whether a tool runs',
  )
})

it('drives a lead again when its model went silent, and takes no hidden tool for a silent model', {
  timeout,
}, async () => {
  const { cancels, runs, prompts, runDir } = await run('silent-lead', { modelSilenceSeconds: 1.5 })
  expect(cancels).toEqual(['root'])
  expect(prompts).toHaveLength(2)
  expect(new Set(runs.map(({ session }) => session)).size).toBe(1)
  // The retry loop counts a cause by its text, so the text holds the limit and no measured time.
  expect(await readFile(join(runDir, 'spawn-journal.jsonl'), 'utf8')).toContain(
    'the model sent nothing for 1500 ms with no tool call open',
  )
})
