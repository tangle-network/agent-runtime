#!/usr/bin/env node
const { randomUUID, createHash } = require('node:crypto')
const { existsSync } = require('node:fs')
const { readFile, rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--version')) return process.stdout.write('codex-cli fixture\n')
  if (args[0] !== 'exec') throw new Error('Expected codex exec')
  const resumed = args[1] === 'resume'
  const thread = resumed ? args[2] : randomUUID()
  const event = (value) => process.stdout.write(JSON.stringify(value) + '\n')
  event({ type: 'thread.started', thread_id: thread })
  const home = process.env.CODEX_HOME
  const config = await readFile(join(home, 'config.toml'), 'utf8')
  const block = config.split('[mcp_servers.agent-runtime-coordination]')[1]?.split(/\n\[/u)[0]
  const address = block?.match(/^url = (.+)$/mu)?.[1]
  const authorization = block?.match(/Authorization = ("[^"]+")/iu)?.[1]
  if (!address || !authorization)
    throw new Error('Bridge omitted the coordination endpoint or its grant')
  const endpoint = new URL(JSON.parse(address))
  const bearer = JSON.parse(authorization)
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !bearer.startsWith('Bearer ')
  ) {
    throw new Error('Expected only the local coordinator and its disposable grant')
  }
  const call = async (name, parameters) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: bearer, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: randomUUID(),
        method: 'tools/call',
        params: { name, arguments: parameters },
      }),
      signal: AbortSignal.timeout(12_000),
    })
    const envelope = await response.json()
    if (response.status !== 200 || envelope.error || envelope.result?.isError)
      throw new Error('Coordination refused ' + name + ' ' + response.status)
    return envelope.result.structuredContent
  }
  const prompt = args.at(-1)
  let result
  const pending = join(home, thread + '.pending-submission')
  if (resumed && existsSync(pending)) {
    result = JSON.parse(await readFile(pending, 'utf8'))
  } else if (prompt.includes('Lead the paragraph proof')) {
    let worker = await call('spawn_worker', {
      profile: {
        name: 'author',
        harness: 'codex',
        model: { provider: 'offline', default: 'fixture-model' },
        tools: {
          agent_runtime_coordination_read_journal: true,
          agent_runtime_coordination_submit_result: true,
        },
      },
      key: 'paragraph',
      task: 'Author the first paragraph.',
      budget: { maxIterations: 4, maxTokens: 100 },
    })
    const versions = []
    const roundMs = []
    let sentAt
    const faults = Array.from({ length: 3 }, () => randomUUID())
    for (let round = 0; round <= faults.length; round++) {
      const id = worker.workerId
      if (!id) throw new Error('Author admission refused: ' + JSON.stringify(worker))
      const deadline = Date.now() + 12_000
      let observed
      for (;;) {
        observed = await call('observe_agent', { workerId: id, events: false })
        if (observed.status === 'done' && observed.outRef) break
        if (
          observed.error ||
          ['failed', 'cancelled'].includes(observed.status) ||
          Date.now() >= deadline
        )
          throw new Error('Author did not hand in: ' + JSON.stringify(observed))
        await delay(40)
      }
      if (sentAt !== undefined) roundMs.push(Math.round(performance.now() - sentAt))
      versions.push({
        id,
        outRef: observed.outRef,
        output: observed.output,
        continuity: observed.continuity,
      })
      if (round < faults.length) {
        sentAt = performance.now()
        worker = await call('steer_agent', {
          workerId: id,
          instruction: 'Add this missing source reference: cite-' + faults[round],
        })
      }
    }
    const last = versions.at(-1)
    const refused = await call('steer_agent', {
      workerId: last.id,
      instruction: 'Check the paragraph under a different grant.',
    })
    const archived = await call('observe_agent', { outRef: last.outRef })
    result = { versions, faults, roundMs, refused, archived: archived.output }
  } else {
    const session = join(home, thread + '.json')
    const draft = join(process.cwd(), 'source-refs.json')
    const privateState = resumed
      ? JSON.parse(await readFile(session, 'utf8'))
      : { secret: randomUUID(), turns: [] }
    const document = resumed
      ? JSON.parse(await readFile(draft, 'utf8'))
      : { id: randomUUID(), references: [] }
    const journal = await call('read_journal', {})
    if (journal.error) throw new Error('The author lost its coordination access')
    if (resumed) {
      const ref = Array.from(prompt.matchAll(/cite-([a-f0-9-]{36})/gu)).at(-1)?.[1]
      if (!ref || !prompt.includes('All helpers from your previous round have ended.'))
        throw new Error('Missing return instruction or prior-child notice')
      document.references.push(ref)
    }
    privateState.turns.push(prompt)
    await writeFile(session, JSON.stringify(privateState), { flag: resumed ? 'w' : 'wx' })
    await writeFile(draft, JSON.stringify(document), { flag: resumed ? 'w' : 'wx' })
    result = {
      document,
      thread,
      turns: privateState.turns.length,
      readJournal: true,
      ...(resumed
        ? { remembered: privateState.secret }
        : { commitment: createHash('sha256').update(privateState.secret).digest('hex') }),
    }
  }
  // A manager's own explicit submission exercises the active, newly bound MCP authority.
  const submitted = await call('submit_result', { result })
  if (submitted.error === 'open-work') {
    await writeFile(pending, JSON.stringify(result))
    event({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Waiting for the child settlements.' },
    })
  } else {
    if (submitted.retained !== 'this-result')
      throw new Error('Submission refused: ' + JSON.stringify(submitted))
    await rm(pending, { force: true })
    event({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } })
  }
  event({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } })
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
