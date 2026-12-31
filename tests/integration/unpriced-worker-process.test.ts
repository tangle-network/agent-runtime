import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { SETTLE_RECORD_FILE } from '../../src/durable/settle-record'
import { renderTopFrame } from '../../src/tui/top-frame'
import { loadTopSnapshot } from '../../src/tui/top-snapshot'
import { compileFixture } from '../helpers/compile-fixture'
import { testAgentProfile } from '../kernel/test-agent-profile'

const execute = promisify(execFile)
let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/unpriced-worker-child.ts')
})
afterAll(async () => {
  await fixture?.dispose()
})

/** The lead's model: it hires one worker, says that it waits, and would then answer. */
async function router() {
  let calls = 0
  let waits = () => {}
  const leadWaits = new Promise<void>((resolve) => {
    waits = resolve
  })
  const server = createServer(async (request, response) => {
    if (request.url === '/lead-waits') {
      await leadWaits
      response.end()
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    const { tools } = JSON.parse(body) as { tools: Array<{ function: { name: string } }> }
    calls += 1
    const hire = {
      name: tools.map((tool) => tool.function.name).find((name) => name.endsWith('spawn_worker')),
      arguments: JSON.stringify({ profile: testAgentProfile('worker'), task: 'Work.' }),
    }
    const message =
      calls === 1
        ? { content: null, tool_calls: [{ id: 'hire', type: 'function', function: hire }] }
        : { content: calls === 2 ? 'I wait.' : 'The answer.' }
    const usage = { prompt_tokens: 3, completion_tokens: 2, cost: 0.001 }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ model: 'fixture-model', choices: [{ message }], usage }))
    if (calls === 2) waits()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls: () => calls,
  }
}

it.each([
  ['checked', { kind: 'winner', out: { content: 'durable result' } }],
  ['unchecked', { kind: 'no-winner', reason: 'budget-exhausted' }],
])(
  'says why a lead got no turn to answer after a worker without a known cost (%s work)',
  async (phase, ending) => {
    const directory = await mkdtemp(join(tmpdir(), 'unpriced-worker-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const { url, calls } = await router()

    await execute(process.execPath, [fixture.path, directory, url, phase], { timeout: 60_000 })

    const runDir = join(directory, 'run')
    const record = JSON.parse(await readFile(join(runDir, SETTLE_RECORD_FILE), 'utf8'))
    expect(record).toMatchObject({
      ...ending,
      dollarLimit:
        "the run's dollar limit of $10 is closed: work under it has no known dollar cost, so the limit cannot be kept. To go on, run again without `maxUsd`, with `maxIterations` or `deadlineMs`, or `maxTokens` where the workers report tokens",
      spentTotal: { usdKnown: false },
    })
    expect(calls(), 'model calls of the lead').toBe(2)
    // The text view prints it whole, at its default width, also below a run that is `done`.
    const frame = renderTopFrame(await loadTopSnapshot(directory, { runDir }))
    for (const sentence of record.dollarLimit.split('. ')) expect(frame).toContain(sentence)
  },
  90_000,
)
