/**
 * What a benchmark's target endpoint answered, counted on the wire.
 *
 * A publisher's runner calls the target through this loopback proxy, which passes every byte through unchanged and
 * counts each answer's own `usage`, the Router's price for it (its `x-tangle-cost-usd` header) and the
 * model that served it. A publisher that drops these, estimates them, or keeps them without saying whether every call
 * reported cannot then turn an unknown into a number. Requests for another model, a judge's, are passed and not counted.
 * No key, prompt or answer is kept.
 */
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { RunRecord } from '@tangle-network/agent-eval'

export interface EndpointUsage {
  /** Calls for the target model. */
  requests: number
  /** The sum over answered calls; `tokensKnown: false` when any call was cut off, failed upstream or reported no usage. */
  tokenUsage: RunRecord['tokenUsage']
  /** What the Router charged for the answered calls; null when any answer carried no price, or the target has none. */
  costUsd: number | null
  /** The distinct models the endpoint reported serving, in the order first seen. */
  servedModels: string[]
}

export interface EndpointMeter {
  /** The base URL the publisher's runner calls instead of the endpoint's own. */
  baseUrl: string
  /** The same, for a runner that starts one process per task: `{task}` stands for a URL-safe task key. */
  taskBaseUrl: string
  usage(taskKey?: string): EndpointUsage | undefined
  close(): Promise<void>
}

interface Answer {
  input?: number
  output?: number
  cached?: number
  reasoning?: number
  costUsd?: number
  models: string[]
}

type Json = Record<string, unknown>
const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
const measured = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
const parse = (text: string): Json | undefined => {
  try { return object(JSON.parse(text)) } catch { return undefined }
}

/** Chat Completions and Responses answers, whole or streamed. The last `usage` of a stream is its total. */
function readAnswer(text: string, streamed: boolean, costHeader: unknown, router: boolean): Answer {
  const frames = streamed ? text.split('\n').filter((line) => line.startsWith('data:')).map((line) => parse(line.slice(5))) : [parse(text)]
  let usage: Json | undefined
  const models = new Set<string>()
  for (const frame of frames) {
    const body = object(frame?.response) ?? frame
    usage = object(body?.usage) ?? usage
    // A Bridge answers with the requested harness/model; only its `provider_model(s)` name what served.
    const served = router ? [body?.model] : [body?.provider_model, body?.provider_models].flat()
    for (const model of served) if (typeof model === 'string' && model) models.add(model)
  }
  const prompt = object(usage?.prompt_tokens_details) ?? object(usage?.input_tokens_details)
  const completion = object(usage?.completion_tokens_details) ?? object(usage?.output_tokens_details)
  return {
    input: measured(usage?.prompt_tokens) ?? measured(usage?.input_tokens),
    output: measured(usage?.completion_tokens) ?? measured(usage?.output_tokens),
    cached: measured(prompt?.cached_tokens),
    reasoning: measured(completion?.reasoning_tokens),
    // The Router sets this header only for an exact charge. The `usage.cost` of a body can be the provider's own figure
    // (a cached answer charged 0 still holds it), and a subscription harness's is not a bill, so neither is read.
    costUsd: router && typeof costHeader === 'string' && costHeader ? measured(Number(costHeader)) : undefined,
    models: [...models],
  }
}

/** `undefined` marks a call that was cut off or failed upstream. An answer that names one counter adds it, and stays incomplete. */
function total(answers: Array<Answer | undefined>): EndpointUsage {
  const known = answers.filter((answer): answer is Answer => answer !== undefined && (answer.input ?? 0) + (answer.output ?? 0) > 0)
  const sum = (field: 'input' | 'output' | 'cached' | 'reasoning' | 'costUsd') => known.reduce((value, answer) => value + (answer[field] ?? 0), 0)
  const every = (field: 'input' | 'output' | 'cached' | 'reasoning' | 'costUsd') => known.length > 0 && known.every((answer) => answer[field] !== undefined)
  const complete = known.length === answers.length && every('input') && every('output')
  return {
    requests: answers.length,
    tokenUsage: {
      input: sum('input'), output: sum('output'),
      ...(every('cached') && { cached: sum('cached') }),
      ...(every('reasoning') && { reasoning: sum('reasoning') }),
      ...(!complete && { tokensKnown: false as const }),
    },
    costUsd: complete && every('costUsd') ? sum('costUsd') : null,
    servedModels: [...new Set(answers.flatMap((answer) => answer?.models ?? []))],
  }
}

export async function meterEndpoint(endpoint: { target: string; baseUrl: string; model: string }): Promise<EndpointMeter> {
  const upstream = new URL(endpoint.baseUrl)
  const router = endpoint.target.startsWith('model:')
  const calls: Array<{ task?: string; answer?: Answer }> = []
  const server = createServer((req, res) => {
    const [, task, path = '/'] = /^(?:\/tasks\/([^/]+))?(\/.*)$/.exec(req.url ?? '/') ?? []
    const { connection: _connection, ...headers } = req.headers
    let call: typeof calls[number] | undefined
    const forward = (upstream.protocol === 'https:' ? httpsRequest : httpRequest)({
      protocol: upstream.protocol, hostname: upstream.hostname.replace(/^\[|\]$/g, ''), port: upstream.port, method: req.method, path,
      headers: { ...headers, host: upstream.host, 'accept-encoding': 'identity' },
    }, (answer) => {
      const status = answer.statusCode ?? 502
      const { connection: _closed, 'keep-alive': _idle, ...passed } = answer.headers
      res.writeHead(status, passed)
      res.flushHeaders()
      const body: Buffer[] = []
      answer.on('data', (chunk: Buffer) => { if (call) body.push(chunk) })
      answer.on('end', () => {
        if (!call) return
        // A refused request used nothing.
        if (status >= 400 && status < 500) calls.splice(calls.indexOf(call), 1)
        else if (status < 300) {
          call.answer = readAnswer(Buffer.concat(body).toString('utf8'),
            String(answer.headers['content-type']).includes('event-stream'), answer.headers['x-tangle-cost-usd'], router)
        }
      })
      answer.on('error', () => res.destroy())
      answer.pipe(res)
    })
    forward.on('error', (error) => {
      if (res.headersSent) return void res.destroy()
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `the benchmark endpoint did not answer: ${error.message}` } }))
    })
    // A runner that gives up on a call stops it upstream too.
    res.on('close', () => { if (!res.writableFinished) forward.destroy() })
    const body: Buffer[] = []
    req.on('data', (chunk: Buffer) => body.push(chunk))
    req.on('end', () => {
      const asked = req.method === 'POST' && /\/(?:completions|responses)$/.test(path.split('?')[0]!)
        ? parse(Buffer.concat(body).toString('utf8')) : undefined
      if (asked?.model === endpoint.model) calls.push(call = { task })
      forward.end()
    })
    req.pipe(forward, { end: false })
  })
  // A harness turn can take hours, and a runner's pooled connection can sit idle between turns.
  Object.assign(server, { requestTimeout: 0, keepAliveTimeout: 30 * 60_000 })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const base = `${upstream.pathname.replace(/\/$/, '')}${upstream.search}`
  return {
    baseUrl: `${origin}${base}`,
    taskBaseUrl: `${origin}/tasks/{task}${base}`,
    usage(taskKey) {
      const own = taskKey === undefined ? calls : calls.filter((call) => call.task === taskKey)
      return own.length ? total(own.map((call) => call.answer)) : undefined
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
