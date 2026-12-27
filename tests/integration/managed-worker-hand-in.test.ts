import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { createFileRunContext, supervise } from '../../src/runtime'
import { bridgeEntry, withReturnedWorkerBridge } from './fixtures/returned-worker-bridge'
import { waitForState } from '../helpers/observable-state'
import { type Executables, prepareExecutables, type ProcessFixture, rootId, withFixture } from './fixtures/uncertain-create-harness'
import { object, type ServiceState } from './fixtures/uncertain-create-protocol'

let bundle: string
let executables: Executables
beforeAll(async () => { ({ bundle, executables } = await prepareExecutables()) })
afterAll(async () => { if (bundle) await rm(bundle, { recursive: true, force: true }) })

async function until(fixture: ProcessFixture, description: string, condition: (state: ServiceState) => boolean) {
  let latest: ServiceState | undefined
  try {
    await waitForState(fixture.directory, async () => {
      latest = await fixture.state()
      if (latest.failures.length) throw new Error(latest.failures.join('; '))
      if (condition(latest)) return true
      const result = fixture.outcomes().at(-1)
      if (result) throw new Error('Coordinator ended: ' + JSON.stringify(result).slice(-2500))
      return false
    }, AbortSignal.timeout(35_000))
  } catch (error) {
    const last = latest?.requests.slice(-8).map(({ kind, name, status }) => ({ kind, name, status }))
    throw new Error(description + ': ' + JSON.stringify(last), { cause: error })
  }
  return latest!
}

it.each(['managed-hand-in', 'managed-owner-loss'] as const)('returns a coordinating document author with its original grant (%s)', async (scenario) => {
  await withFixture(scenario, executables, async (fixture) => {
    const loss = scenario === 'managed-owner-loss'
    await fixture.control({ finish: true, holdRevisedHandIn: !loss, refuseFirstReviewResume: !loss })
    await fixture.resume()
    const first = await until(fixture, 'the lead reads the original hand-in', (state) =>
      state.requests.some((row) => row.kind === 'lead-read-first') &&
      state.requests.some((row) => row.kind === (loss ? 'stop' : 'review-stop-held') &&
        row.environmentId === state.boxes.find((box) => object(box.backend.profile).name === 'author')?.id))
    const author = first.boxes.find((box) => object(box.backend.profile).name === 'author')!
    const lead = first.boxes.find((box) => object(box.backend.profile).name === 'root')!
    const original = first.requests.find((row) => row.kind === 'lead-read-first')!
    const pin = object(first.requests.find((row) => row.kind === 'grant-pinned' && row.environmentId === author.id)?.pin)
    expect(pin.id).toEqual(expect.any(String))
    expect(first.requests.some((row) => row.kind === 'early-hand-in-refused')).toBe(true)
    if (loss) {
      await fixture.control({ probeManagedEndpoint: lead.id })
      expect((await fixture.state()).requests.findLast((row) => row.kind === 'managed-endpoint-probe')).toMatchObject({ environmentId: lead.id, accepted: true })
      await fixture.killCoordinator()
      await fixture.control({ probeManagedEndpoint: lead.id, inspectManagedGrant: author.id })
      const afterLoss = await fixture.state()
      const checked = afterLoss.requests.findLast((row) => row.kind === 'inspected-managed-grant')!
      expect(checked.pinned).toMatchObject({ id: pin.id })
      expect(Date.parse(String(checked.expiresAt))).toBeGreaterThan(Date.now())
      expect(afterLoss.requests.findLast((row) => row.kind === 'managed-endpoint-probe')).toMatchObject({ accepted: false })
      expect(afterLoss.lost).not.toContain(author.id)
      await fixture.resume()
      await fixture.control({ managedLeadMayFinish: true })
    } else {
      // The native lead has the accepted result while the computer's stop request is blocked.
      expect(first.requests.some((row) => row.kind === 'stop' && row.environmentId === author.id)).toBe(false)
      await fixture.control({ releaseRevisedHandIn: true })
      const resumed = await until(fixture, 'the original author uses the new coordination scope', (state) =>
        state.requests.some((row) => row.kind === 'returned-author-read'))
      const end = resumed.requests.find((row) => row.kind === 'returned-author-read')!
      expect(end).toMatchObject({ environmentId: author.id, toldChildrenEnded: true, denial: { outcome: 'unknown-worker', delivered: false } })
      expect(resumed.requests.filter((row) => row.kind === 'resume-capacity-refused')).toMatchObject([{ environmentId: author.id }])
      const turns = resumed.runs.filter((run) => run.environmentId === author.id)
      expect(turns).toHaveLength(2)
      expect(turns[1]!.sessionId).toBe(turns[0]!.sessionId)
      expect(turns[1]!.executionId).not.toBe(turns[0]!.executionId)
      expect(resumed.requests.filter((row) => row.kind === 'mcp-call' && row.executionId === turns[1]!.executionId && row.name === 'read_journal')).toMatchObject([{ status: 200 }])
      const priorChild = resumed.requests.find((row) => row.kind === 'early-hand-in-refused')!.childId
      expect(end.childId).toBe(priorChild)
      const successor = resumed.requests.find((row) => row.kind === 'lead-returned-draft')!
      const partial = await fixture.events()
      expect(partial.filter((row) => row.kind === 'settled' && row.id === successor.workerId)).toEqual([])
      expect(partial).toContainEqual(expect.objectContaining({ kind: 'spawned', parent: rootId, id: successor.workerId, successorOf: original.workerId, budget: { maxIterations: 12, maxTokens: 600 } }))
      await fixture.control({ managedSecondMaySubmit: true })
    }
    const ended = await until(fixture, 'the lead and its grant finish', () => fixture.outcomes().some((row) => row.kind === 'settled'))
    const result = object(object(fixture.outcomes().at(-1)!.result).result)
    expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner' })
    const deletion = ended.requests.findIndex((row) => row.kind === 'delete' && row.environmentId === author.id)
    const revocation = ended.requests.findIndex((row) => row.kind === 'grant-deleted' && row.name === pin.name)
    expect(deletion).toBeGreaterThan(-1)
    expect(revocation).toBeGreaterThan(deletion)
    expect(ended.lost.filter((id) => id === author.id)).toHaveLength(1)
    if (!loss) {
      const output = object(object(result.out).delivered)
      expect(output.text).toBe(String(object(original.result).text) + ' Page 4.')
      expect(createHash('sha256').update(String(output.remembered)).digest('hex')).toBe(object(original.result).commitment)
      const successor = ended.requests.find((row) => row.kind === 'lead-returned-draft')!
      const events = await fixture.events()
      const settled = events.filter((row) => row.kind === 'settled' && [original.workerId, successor.workerId].includes(row.id))
      expect(settled).toHaveLength(2)
      expect(settled[1]).toMatchObject({ status: 'done', spent: { tokens: { input: 3, output: 2 } } })
      expect(ended.requests.filter((row) => row.kind === 'grant-pinned' && row.environmentId === author.id)).toHaveLength(1)
      expect(ended.requests.filter((row) => row.kind === 'grant-presented' && row.environmentId === author.id)
        .every((row) => object(row.pin).id === pin.id)).toBe(true)
    }
  }, { coordinator: false })
}, 120_000)

it.skipIf(!bridgeEntry)('returns the same coordinating Bridge author three times', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'managed-author-bridge-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'managed-document'
  const runDir = join(directory, 'run')
  await withReturnedWorkerBridge(directory, new URL('./fixtures/managed-hand-in-codex.cjs', import.meta.url), async (backend) => {
    const result = await supervise({
      name: 'lead', harness: 'codex', model: { provider: 'openai', default: 'fixture-model' },
      tools: {
        agent_runtime_coordination_spawn_worker: true,
        agent_runtime_coordination_steer_agent: true,
        agent_runtime_coordination_observe_agent: true,
        agent_runtime_coordination_submit_result: true,
      },
    }, 'Lead the paragraph proof.', {
      runId, runDir, backend, driverBackend: backend,
      budget: { maxIterations: 50, maxTokens: 2500, deadlineMs: 60_000 },
      perWorker: { maxIterations: 4, maxTokens: 100 }, workerSlots: 3, maxDepth: 2,
      deliverable: {
        describe: 'Four versions of the paragraph with their source references.',
        check: (value) => typeof value === 'object' && value !== null && 'versions' in value && Array.isArray(value.versions) && value.versions.length === 4,
      },
      coordination: {
        publicUrl: ({ port, actorId }) => `http://127.0.0.1:${port}/coordination/${encodeURIComponent(actorId)}`,
        authentication: { signingKeys: { activeKeyId: 'fixture', keys: { fixture: 'disposable-local-signing-'.repeat(3) } } },
      },
      driverRetry: { enabled: false }, wake: { heartbeatMs: 0, debounceMs: 0 },
      signal: AbortSignal.timeout(60_000),
    })
    if (result.kind !== 'winner') throw new Error('Bridge lead failed: ' + JSON.stringify(result).slice(0, 5000))
    const { versions, faults } = object(result.out)
    if (!Array.isArray(versions) || !Array.isArray(faults)) throw new Error('Missing returned paragraphs')
    expect(faults).toHaveLength(3)
    expect(new Set(faults).size).toBe(3)
    expect(versions).toHaveLength(4)
    expect(new Set(versions.map((row) => row.id)).size).toBe(4)
    expect(new Set(versions.map((row) => row.outRef)).size).toBe(4)
    const original = versions[0].output
    const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
    for (const [round, version] of versions.entries()) {
      expect(version.output).toMatchObject({
        document: { id: original.document.id, references: faults.slice(0, round) },
        thread: original.thread, turns: round + 1, readJournal: true,
      })
      if (round === 0) continue
      expect(createHash('sha256').update(version.output.remembered).digest('hex')).toBe(original.commitment)
      expect(events).toContainEqual(expect.objectContaining({ kind: 'spawned', id: version.id, successorOf: versions[round - 1].id }))
    }
  })
}, 90_000)
