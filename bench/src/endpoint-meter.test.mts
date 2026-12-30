/** The meter between a real HTTP client and a real HTTP endpoint: what it counts, what it leaves unknown, and what it passes. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { meterEndpoint } from './endpoint-meter'

async function endpoint() {
  const seen: Array<{ path: string; key?: string; host?: string; body: string }> = []
  const cancelled: string[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    seen.push({ path: req.url!, key: req.headers.authorization, host: req.headers.host, body: raw })
    const { say, model } = JSON.parse(raw) as { say: string; model: string }
    const usage = { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } }
    if (say === 'refuse') return void res.writeHead(429).end('{}')
    if (say === 'hang') {
      res.once('close', () => cancelled.push(say))
      return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {}\n\n')
    }
    if (say === 'stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ model: 'served-2026-12-01', choices: [{ delta: { content: 'hé' } }] })}\n\n`)
      return void res.end(`data: ${JSON.stringify({ model: 'served-2026-12-01', choices: [], usage: { ...usage, cost: 0.5 } })}\n\ndata: [DONE]\n\n`)
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-tangle-cost-usd': '0.25' })
    res.end(JSON.stringify({ model: model === 'judge' ? 'judge-2026-12-01' : 'served-2026-12-01', provider_model: 'glm-5.3-2026-11-01', ...(say === 'silent' ? {} : { usage: say === 'half' ? { prompt_tokens: 100 } : { ...usage, cost: 0.9 } }) }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, seen, cancelled, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

const ask = (base: string, say: string, model = 'target', signal?: AbortSignal) => {
  const { port, pathname } = new URL(base)
  return fetch(`http://127.0.0.1:${port}/${pathname.slice(1)}/chat/completions?trace=1`, {
    method: 'POST', headers: { authorization: 'Bearer caller-key', 'content-type': 'application/json' }, body: JSON.stringify({ model, say }), signal,
  })
}

test('counts the target\'s own answers, streamed or whole, per task and over the run', async () => {
  const { server, seen, baseUrl } = await endpoint()
  const meter = await meterEndpoint({ target: 'model:target', model: 'target', baseUrl })
  try {
    assert.equal(meter.usage(), undefined)
    const streamed = await (await ask(meter.taskBaseUrl.replace('{task}', 'a_1'), 'stream')).text()
    assert.ok(streamed.includes('hé') && streamed.endsWith('data: [DONE]\n\n'), streamed)
    await (await ask(meter.taskBaseUrl.replace('{task}', 'b_2'), 'whole')).text()
    await (await ask(meter.baseUrl, 'whole', 'judge')).text()
    assert.equal((await ask(meter.baseUrl, 'refuse')).status, 429)
    assert.deepEqual(meter.usage('a_1'), { requests: 1, tokenUsage: { input: 100, output: 7, cached: 40 }, costUsd: null, servedModels: ['served-2026-12-01'] })
    // The charge is the header's, never the provider's figure in the body, which is all a stream carries.
    assert.equal(meter.usage('b_2')?.costUsd, 0.25)
    assert.deepEqual(meter.usage(), { requests: 2, tokenUsage: { input: 200, output: 14, cached: 80 }, costUsd: null, servedModels: ['served-2026-12-01'] })
    // The endpoint sees the caller's request, not the meter's.
    assert.deepEqual(seen[0], { path: '/v1/chat/completions?trace=1', key: 'Bearer caller-key', host: new URL(baseUrl).host, body: '{"model":"target","say":"stream"}' })
  } finally {
    await meter.close()
    server.closeAllConnections()
    server.close()
  }
})

test('keeps a run\'s totals unknown when one answer reported no usage, only half of it, or was cut off, and stops the call upstream', async () => {
  for (const say of ['silent', 'half', 'hang']) {
    const { server, cancelled, baseUrl } = await endpoint()
    const meter = await meterEndpoint({ target: 'model:target', model: 'target', baseUrl })
    try {
      await (await ask(meter.baseUrl, 'whole')).text()
      const stop = new AbortController()
      const answer = await ask(meter.baseUrl, say, 'target', stop.signal)
      if (say === 'hang') {
        stop.abort()
        const deadline = Date.now() + 5_000
        while (!cancelled.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
        assert.deepEqual(cancelled, ['hang'])
      } else await answer.text()
      assert.deepEqual(meter.usage(), { requests: 2, tokenUsage: { ...(say === 'half' ? { input: 200, output: 7 } : { input: 100, output: 7, cached: 40 }), tokensKnown: false }, costUsd: null, servedModels: ['served-2026-12-01'] })
    } finally {
      await meter.close()
      server.closeAllConnections()
      server.close()
    }
  }
})

test('a subscription harness has tokens and the model its provider named, and no price', async () => {
  const { server, baseUrl } = await endpoint()
  const meter = await meterEndpoint({ target: 'profile:opencode/target', model: 'target', baseUrl })
  try {
    await (await ask(meter.baseUrl, 'whole')).text()
    assert.deepEqual(meter.usage(), { requests: 1, tokenUsage: { input: 100, output: 7, cached: 40 }, costUsd: null, servedModels: ['glm-5.3-2026-11-01'] })
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
    assert.equal((await ask(meter.baseUrl, 'whole')).status, 502)
    assert.equal(meter.usage()?.tokenUsage.tokensKnown, false)
  } finally {
    await meter.close()
  }
})
