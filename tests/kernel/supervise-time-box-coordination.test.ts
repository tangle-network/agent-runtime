import { describe, expect, it } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { DEADLINE_CHECK_IN_MESSAGE } from '../../src/runtime/supervise/deadline'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { testContinuation } from '../helpers/continuation'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

/** `ok` for an answered call, else what came back instead. */
async function callTool(
  url: string,
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const text = await response.text()
  if (response.status !== 200) return `HTTP ${response.status} ${text}`
  const body = JSON.parse(text) as { error?: { message?: string }; result?: { isError?: boolean } }
  if (body.error) return `error: ${body.error.message}`
  return body.result?.isError ? `tool error: ${text}` : 'ok'
}

const stopped = (signal: AbortSignal) =>
  new Promise<'stopped'>((resolve) => {
    if (signal.aborted) resolve('stopped')
    else signal.addEventListener('abort', () => resolve('stopped'), { once: true })
  })

const isCheckIn = (message: unknown): boolean =>
  typeof message === 'object' &&
  message !== null &&
  (message as { steer?: unknown }).steer === DEADLINE_CHECK_IN_MESSAGE

describe("a manager's own time box", () => {
  it('leaves its coordination credential valid, so the checked-in manager can record and submit', async () => {
    // 2026-10-10, eu-datacenter-power-2030-20261010b:s3: its root time-boxed it at 20 minutes, the
    // box checked it in and kept it running, and its own coordination server refused every call
    // for the 41 minutes it had left, so it could neither record its state nor submit.
    const director = testAgentProfile('director', {
      tools: runtimeToolDeclarations('read_journal', 'submit_result'),
    })
    const outcomes: Record<string, string> = {}
    let checkedIn!: () => void
    const reachedCheckIn = new Promise<void>((resolve) => {
      checkedIn = resolve
    })
    let directorFinished!: () => void
    const directorDone = new Promise<void>((resolve) => {
      directorFinished = resolve
    })
    let rootDrives = 0
    const drive: DriveHarness = async ({
      profile,
      scope,
      coordinationMcpUrl,
      coordinationMcpHeaders,
    }) => {
      const call = (name: string, args: Record<string, unknown>) =>
        callTool(coordinationMcpUrl, coordinationMcpHeaders, name, args)
      if (profile.name === 'root') {
        // The root's later drives are wakes with the director's result; it has nothing to do.
        if (rootDrives++ > 0) return
        outcomes.spawn = await call('spawn_worker', {
          profile: director,
          task: 'write the section',
          budget: { deadlineMs: 500 },
        })
        await directorDone
        return
      }
      outcomes['read before the box'] = await call('read_journal', {})
      outcomes.box = await Promise.race([
        reachedCheckIn.then(() => 'checked in'),
        stopped(scope.signal),
      ])
      outcomes['read after the check-in'] = await call('read_journal', {})
      outcomes['submit after the check-in'] = await call('submit_result', {
        result: { saved: '3 of 5 sections' },
      })
      directorFinished()
    }
    // One steerable session per manager, as a product gives each recursive manager its own.
    const resolveDriveHarness = (): DriveHarness => {
      const harness: DriveHarness = (input) => drive(input)
      harness.deliver = (message) => {
        if (!isCheckIn(message)) return false
        checkedIn()
        return true
      }
      return harness
    }

    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('spawn_worker') }),
      'research',
      {
        budget: { maxTokens: 20_000, maxIterations: 20 },
        perWorker: { maxTokens: 1000, maxIterations: 4 },
        makeLeafAgent: () => ({ name: 'unused', act: async () => undefined }),
        resolveDriveHarness,
        coordination: { authentication: true },
        driverRetry: { enabled: false },
        wake: { debounceMs: 0 },
        journal: new InMemorySpawnJournal(),
        runId: 'time-box-credential',
        deliverable: { check: () => true },
        continuation: testContinuation({ deadline: 1 }),
      },
    )

    expect(outcomes).toEqual({
      spawn: 'ok',
      'read before the box': 'ok',
      box: 'checked in',
      'read after the check-in': 'ok',
      'submit after the check-in': 'ok',
    })
  })
})

describe("a worker's clock during a provider pause", () => {
  it('moves its deadline by the pause, so a reset inside its box lets it finish', async () => {
    // frontier-schur-growth-director-20261213a s3 was stopped by its deadline after 2,842 s paused
    // on HTTP 429: the pause counted against its box as if it had been working.
    const director = testAgentProfile('director', {
      tools: runtimeToolDeclarations('submit_result'),
    })
    const outcomes: Record<string, string> = {}
    let directorDrives = 0
    let directorFinished!: () => void
    const directorDone = new Promise<void>((resolve) => {
      directorFinished = resolve
    })
    let rootDrives = 0
    const journal = new InMemorySpawnJournal()
    const drive: DriveHarness = async ({ profile, coordinationMcpUrl, coordinationMcpHeaders }) => {
      const call = (name: string, args: Record<string, unknown>) =>
        callTool(coordinationMcpUrl, coordinationMcpHeaders, name, args)
      if (profile.name === 'root') {
        if (rootDrives++ > 0) return
        outcomes.spawn = await call('spawn_worker', {
          profile: director,
          task: 'write the section',
          budget: { deadlineMs: 1_000 },
        })
        // A director stopped by its deadline never runs again; the root stops waiting after 4 s.
        await Promise.race([directorDone, new Promise((resolve) => setTimeout(resolve, 4_000))])
        return
      }
      directorDrives += 1
      if (directorDrives === 1) {
        // The provider's limit resets 1.2 s from now, past the director's 1 s box.
        throw Object.assign(new Error('HTTP 429: rate limit reached'), {
          status: 429,
          resetAt: Date.now() + 1_200,
        })
      }
      outcomes.submit = await call('submit_result', { result: { saved: 'all sections' } })
      directorFinished()
    }

    await superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('spawn_worker') }),
      'research',
      {
        budget: { maxTokens: 20_000, maxIterations: 20 },
        perWorker: { maxTokens: 1000, maxIterations: 4 },
        makeLeafAgent: () => ({ name: 'unused', act: async () => undefined }),
        resolveDriveHarness: () => drive,
        coordination: { authentication: true },
        driverRetry: { maxAttempts: 3, initialBackoffMs: 0, maxBackoffMs: 0 },
        wake: { debounceMs: 0 },
        journal,
        runId: 'pause-moves-deadline',
        deliverable: { check: () => true },
        continuation: testContinuation({ deadline: 1 }),
      },
    )

    // The pause moved the director's deadline to 2 s (its box again past its granted deadline).
    expect(outcomes).toEqual({ spawn: 'ok', submit: 'ok' })
    expect(directorDrives).toBe(2)
    const settled = ((await journal.loadTree('pause-moves-deadline')) ?? []).filter(
      (event) => event.kind === 'settled' && event.id !== 'pause-moves-deadline',
    )
    expect(settled).toMatchObject([{ status: 'done' }])
    // The journal shows the move: the director's pause row, in the tree it owns, carries its
    // deadline past the granted one.
    const tree = (await journal.loadTree('pause-moves-deadline')) ?? []
    const spawned = tree.find(
      (event) => event.kind === 'spawned' && event.id !== 'pause-moves-deadline',
    )
    const owned = spawned?.kind === 'spawned' ? spawned.ownedTreeRoot : undefined
    expect(owned).toEqual(expect.any(String))
    const nested = (await journal.loadTree(owned as string)) ?? []
    const paused = nested.find((event) => event.kind === 'paused')
    expect(paused).toMatchObject({ deadlineAt: expect.any(String) })
    const movedTo = Date.parse((paused as { deadlineAt: string }).deadlineAt)
    // The granted deadline is 1 s after the grant; the pause moved it by about its 1 s box again.
    const granted = tree.find(
      (event) => event.kind === 'admission-granted' && event.id !== 'pause-moves-deadline',
    )
    const grantedDeadline =
      granted?.kind === 'admission-granted' && typeof granted.deadlineAt === 'string'
        ? Date.parse(granted.deadlineAt)
        : Date.parse((spawned as { at: string }).at) + 1_000
    expect(movedTo - grantedDeadline).toBeGreaterThan(500)
  }, 20_000)
})
