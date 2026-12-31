/**
 * The Sandbox service and its harnesses, in a process of their own. The real SDK, provider and
 * coordinator reach it only over HTTP, so a coordinator can die and return while a lead's turn
 * runs on here. No model runs: each scenario is the script of one lead, which reads a note where a
 * harness does, at its next model call.
 *
 * usage: node --import tsx worker-notes-cloud.ts <scenario>; prints its URL
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import {
  AgentRunSteerControlRequestSchema,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { runtimeToolDeclarations } from '../../kernel/test-agent-profile'
import {
  attachments,
  digest,
  encodeFrame,
  localUrl,
  object,
  publicCreateMaterial,
  registry,
  runtimeCapabilities,
  secretProfileReceipt,
} from './uncertain-create-protocol'
import type { CloudState, NoteScenario } from './worker-notes-protocol'

type Fields = Record<string, unknown>
type Frame = { type: string; data: object }
interface Box {
  readonly id: string
  readonly key: string
  readonly backend: Fields
  readonly metadata: unknown
  readonly env: Record<string, string>
  gone?: true
}
interface Run {
  readonly box: Box
  readonly sessionId: string
  readonly executionId: string
  readonly ref: Fields
  readonly backend: Fields
  readonly frames: Frame[]
  readonly readers: Set<ServerResponse>
  /** Notes the harness holds for its next model call. */
  readonly unread: string[]
  /** The harness waits to repeat a failed model call: it takes no note, and its turn runs on. */
  retrying: boolean
  ended: boolean
  done?: true
}

const scenario = process.argv[2] as NoteScenario
const modelLead = scenario.startsWith('model-lead')
const boxes: Box[] = []
const runs: Run[] = []
const receipts = new Map<string, string>()
const coordinators = new Map<string, string>()
const state: CloudState = {
  prompts: [],
  steers: [],
  heard: [],
  endedAt: {},
  seen: {},
  coordinatorStarts: 0,
  awaitingRestart: false,
  awaitingSteer: false,
  cancels: [],
  runs: [],
  failures: [],
  requests: [],
  createdAfterDelete: [],
  waiting: false,
  modelCalls: 0,
}
/** What the harness answers its next notes. It takes every note after these. */
const answers: CloudState['steers'][number]['answer'][] = []
let origin = ''
let steerParked = false
let released = false
const releasedWorkers = new Set<string>()
let heldModelCall = 0
/** Ends the coordination calls still open at a coordinator that another one has replaced. */
let replaced = new AbortController()

const profileOf = (run: Run) => object(run.backend.profile ?? run.box.backend.profile)
const nameOf = (run: Run) => String(profileOf(run).name)
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await delay(10)
}

/** What a coordinator asked of a box. `host` is the coordinator process that asked. */
function note(
  request: IncomingMessage,
  kind: CloudState['requests'][number]['kind'],
  box: Box,
  fresh: boolean,
): void {
  const host = String(request.headers['x-fixture-host'] ?? '')
  const name = String(object(box.backend.profile).name)
  state.requests.push({ host, kind, name, box: box.id, fresh })
}

function emit(run: Run, frame: Frame): void {
  run.frames.push(frame)
  for (const reader of run.readers) reader.write(encodeFrame(frame, run.frames.length))
}
function finish(run: Run, outcome: { text: string } | { error: string }): void {
  const success = 'text' in outcome
  emit(run, {
    type: 'result',
    data: {
      sessionId: run.sessionId,
      executionId: run.executionId,
      success,
      status: success ? 'success' : 'failed',
      ...(success
        ? { finalText: outcome.text }
        : { error: outcome.error, errorCode: 'NATIVE_PROCESS_EXIT', statusCode: 502 }),
      usage: { inputTokens: 3, outputTokens: 2 },
      ...(modelLead ? { totalCostUsd: 0.01 } : {}),
      // Runtime takes a price from a provider as known only with this mark. Sandbox sends none yet.
      ...(modelLead && scenario !== 'model-lead-unmarked-price'
        ? { costProvenance: 'provider-receipt' }
        : {}),
    },
  })
  emit(run, {
    type: 'done',
    data: {
      success,
      status: success ? 'success' : 'failed',
      ...(success ? { outcome: { type: 'completed' } } : {}),
    },
  })
  run.ended = true
  for (const reader of run.readers) reader.end()
}

const workerProfile = (name: string) => ({
  name,
  harness: 'opencode',
  model: { provider: 'openai', default: 'fixture-model' },
  tools: Object.fromEntries(
    Object.keys(runtimeToolDeclarations('spawn_worker', 'submit_result', 'observe_agent')).map(
      (tool) => [tool, false],
    ),
  ),
})

/** A lead's harness: its model calls, its tool calls, and its coordination calls over HTTP. */
class Lead {
  private parts = 0
  private steps = 0
  constructor(
    readonly run: Run,
    readonly turn: number,
  ) {}

  /** One model call. It starts with every note the harness holds. */
  says(text: string): void {
    this.steps += 1
    for (const message of this.run.unread.splice(0))
      state.heard.push({ turn: this.turn, step: this.steps, message, at: Date.now() })
    this.part({ type: 'text', text }, text)
  }
  /** One tool call that takes as long as `work`. */
  async runs(tool: string, work: () => Promise<unknown>): Promise<void> {
    const callID = `call-${this.parts}`
    this.part({ type: 'tool', tool, callID, state: { status: 'running', input: {} } })
    const output = JSON.stringify((await work()) ?? 'ok')
    this.part({ type: 'tool', tool, callID, state: { status: 'completed', input: {}, output } })
  }
  async call(name: string, args: object): Promise<Fields> {
    const secrets = { ...this.run.box.env, ...object(this.run.backend.runtimeSecrets ?? {}) }
    const [server] = attachments(this.run.backend, secrets as Record<string, string>)
    if (!server) throw new Error('the lead has no coordination server')
    const send = () =>
      fetch(localUrl(server.url), {
        method: 'POST',
        headers: {
          ...server.headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
    let response = await send()
    // No coordinator answers at this address now. The lead makes the same call again until one does.
    while (response.status === 503 && !this.run.ended && !this.run.box.gone) {
      await response.arrayBuffer()
      await delay(50)
      response = await send()
    }
    const reply = object(await response.json())
    const result = object(reply.result ?? {})
    if (!response.ok || reply.error || result.isError)
      throw new Error(`${name} was refused: ${JSON.stringify(reply)}`)
    return object(result.structuredContent)
  }
  async spawn(name: string): Promise<string> {
    const spawned = await this.call('spawn_worker', {
      key: name,
      label: name,
      task: `Do the part called ${name}.`,
      profile: workerProfile(name),
    })
    await until(() => runs.some((run) => nameOf(run) === name))
    return String(spawned.workerId)
  }
  /** What a worker returned, once it has settled; its length when it fills more than one page. */
  async settled(workerId: string): Promise<unknown> {
    for (;;) {
      const seen = await this.call('observe_agent', { workerId, events: false })
      if (seen.status === 'done') {
        const page = seen.outputPage as { totalChars: number } | undefined
        return page?.totalChars ?? object(seen.output).content
      }
      if (seen.status === 'failed' || seen.status === 'cancelled')
        throw new Error(`the worker ended ${JSON.stringify(seen)}`)
      await delay(20)
    }
  }
  async submits(): Promise<void> {
    const reply = await this.call('submit_result', { result: { answer: 'assembled' } })
    if (reply.accepted !== true) throw new Error(`not accepted: ${JSON.stringify(reply)}`)
  }
  /** Submit, and again while the note about a worker that ended is still on its way here. */
  async handsIn(result: object): Promise<void> {
    for (;;) {
      this.says('I submit the answer.')
      const reply = await this.call('submit_result', { result })
      if (reply.accepted === true) return
      if (reply.error !== 'open-work') throw new Error(`not accepted: ${JSON.stringify(reply)}`)
      await this.runs('bash', () => delay(200))
    }
  }
  /** A tool call that is reported only once it has ended. */
  ran(tool: string): void {
    const state = { status: 'completed', input: {}, output: 'ok' }
    this.part({ type: 'tool', tool, callID: `call-${this.parts}`, state })
  }
  private part(fields: Fields, delta?: string): void {
    this.parts += 1
    emit(this.run, {
      type: 'message.part.updated',
      data: {
        part: { id: `${this.run.executionId}:${this.parts}`, ...fields },
        ...(delta === undefined ? {} : { delta }),
      },
    })
  }
}
function end(name: string, error?: string): void {
  const run = runs.find((candidate) => nameOf(candidate) === name)
  if (!run) throw new Error(`no worker ${name}`)
  state.endedAt[name] = Date.now()
  finish(run, error === undefined ? { text: `The ${name} is done.` } : { error })
}
/** A worker's turn ends with an answer that names the box it ran in. */
function endsInItsBox(name: string, padding = ''): void {
  const run = runs.find((candidate) => nameOf(candidate) === name)
  if (!run) throw new Error(`no worker ${name}`)
  answersFromItsBox(run, padding)
}
function answersFromItsBox(run: Run, padding = ''): void {
  state.endedAt[nameOf(run)] = Date.now()
  finish(run, { text: `${nameOf(run)} from ${run.box.id}${padding}` })
}
/** The middle of the lead's turn: it goes on when the test says so. */
async function hold(): Promise<void> {
  state.waiting = true
  await until(() => released)
}
const notes = (count: number) => until(() => state.steers.length >= count)

/** A lead that runs in the coordinator has no turn here, only a model (`leadReply`). */
async function noLeadInABox(): Promise<void> {
  throw new Error('this lead has no box')
}

const scripts: Record<NoteScenario, (lead: Lead) => Promise<void>> = {
  async ends(lead) {
    lead.says('I divide the work.')
    const hull = await lead.spawn('hull')
    await lead.spawn('bracket')
    await lead.runs('bash', async () => {
      end('hull')
      end('bracket', 'the bracket mesh\ndid not converge')
      await notes(1)
    })
    lead.says('Both have ended.')
    await lead.runs('observe_agent', async () => {
      state.seen = await lead.call('observe_agent', { workerId: hull })
    })
    await lead.submits()
  },
  async retry(lead) {
    lead.says('I divide the work.')
    await lead.spawn('hull')
    // The real pause between two tries of a failed model call. A receiver that is not bound yet
    // answers `unsupported`, and it takes notes a moment later.
    answers.push('unsupported')
    await lead.runs('bash', async () => {
      end('hull')
      await notes(1)
      lead.run.retrying = true
      await notes(2)
      lead.run.retrying = false
      await notes(3)
    })
    lead.says('The hull is done.')
    await lead.submits()
  },
  async unknown(lead) {
    if (lead.turn === 2) return lead.submits()
    lead.says('I divide the work.')
    await lead.spawn('hull')
    await lead.spawn('bracket')
    answers.push('unknown')
    await lead.runs('bash', async () => {
      end('hull')
      await notes(1)
    })
    lead.says('I carry on.')
    await lead.runs('bash', async () => {
      end('bracket')
      await notes(2)
    })
    lead.says('I end my turn to wait.')
  },
  async forty(lead) {
    lead.says('I divide the work.')
    const names = Array.from({ length: 40 }, (_, index) => `part-${index}`)
    for (const name of names) await lead.spawn(name)
    await lead.runs('bash', async () => {
      for (const name of names) {
        end(name)
        await delay(20)
      }
      await notes(1)
      // Time enough for more notes, were the next one not to wait for the lead's next model call.
      await delay(3_000)
      state.seen = { duringOneCall: state.steers.length }
    })
    lead.says('I read what came.')
    await lead.runs('bash', () =>
      until(() => names.every((name) => state.steers.some(({ message }) => named(message, name)))),
    )
    lead.says('All forty have ended.')
    await lead.submits()
  },
  async silent(lead) {
    lead.says('I divide the work.')
    await lead.spawn('hull')
    await lead.runs('bash', () => notes(1))
    lead.says('I leave it.')
    await lead.runs('bash', async () => {
      await delay(3_000)
      end('hull')
      await notes(2)
    })
    lead.says('It ended after all.')
    await lead.submits()
  },
  async interrupting(lead) {
    if (lead.turn === 2) return lead.submits()
    lead.says('I divide the work.')
    await lead.spawn('hull')
    await lead.runs('bash', async () => {
      end('hull')
      await delay(2_000)
    })
    lead.says('I end my turn to wait.')
  },
  async parked(lead) {
    lead.says('I start.')
    // Its first answer comes before the native session takes input.
    answers.push('not_live')
    await lead.runs('bash', () => notes(2))
    lead.says('I read what came.')
    await lead.submits()
  },
  async 'silent-worker'(lead) {
    lead.says('I divide the work.')
    await lead.spawn('hull')
    await lead.runs('bash', () =>
      until(() => runs.some((run) => nameOf(run) === 'hull' && run.done)),
    )
    lead.says('The hull is done.')
    await lead.submits()
  },
  async 'silent-lead'(lead) {
    if (lead.turn === 2) {
      // This stream reports a call once it has ended, so the silence after it may be another call.
      lead.ran('bash')
      await delay(QUIET_MS)
      return lead.submits()
    }
    lead.says('I start.')
    await lead.runs('bash', () => delay(QUIET_MS))
    lead.says('I think about')
    await new Promise(() => undefined)
  },
  async restart(lead) {
    lead.says('I divide the work.')
    await lead.spawn('hull')
    await lead.spawn('bracket')
    await lead.runs('bash', async () => {
      end('hull')
      await notes(1)
    })
    lead.says('The hull is done.')
    await lead.runs('bash', async () => {
      state.awaitingRestart = true
      await until(() => state.coordinatorStarts === 2)
      // The returned coordinator reads both turns again before anything else happens.
      await until(() => runs.every((run) => run.ended || run.readers.size > 0))
      await delay(1_500)
      end('bracket')
      await notes(2)
    })
    lead.says('The bracket is done too.')
    await lead.submits()
  },
  async 'two-workers'(lead) {
    lead.says('I divide the work.')
    const hull = await lead.spawn('hull')
    const bracket = await lead.spawn('bracket')
    await lead.runs('bash', hold)
    endsInItsBox('hull')
    endsInItsBox('bracket')
    const parts = [await lead.settled(hull), await lead.settled(bracket)]
    await lead.handsIn({ answer: 'assembled', parts })
  },
  async 'long-turn'(lead) {
    const hull = await lead.spawn('hull')
    for (let step = 0; step < LONG_TURN_EVENTS; step++) {
      lead.says(`${step} ${'x'.repeat(1_000)}`)
      if (step % 100 === 0) await delay(1)
    }
    endsInItsBox('hull', 'y'.repeat(LARGE_RESULT_CHARS))
    const length = await lead.settled(hull)
    await lead.runs('bash', hold)
    await lead.handsIn({ answer: 'assembled', parts: [length] })
  },
  'model-lead-keys': noLeadInABox,
  'model-lead-no-keys': noLeadInABox,
  'model-lead-unmarked-price': noLeadInABox,
}
/** The size of the one long turn and of the one large result. */
const LONG_TURN_EVENTS = 20_000
const LARGE_RESULT_CHARS = 8 * 1024 * 1024
/** Several times the silence bound the test sets. */
const QUIET_MS = 5_000

/** A worker whose model works, goes silent, and finishes when its session is continued. */
async function silentWorker(worker: Lead): Promise<void> {
  if (worker.turn === 1) {
    await worker.runs('bash', () => delay(QUIET_MS))
    worker.says('Next I will')
    await new Promise(() => undefined)
  }
  finish(worker.run, { text: 'The hull is done.' })
  worker.run.done = true
}

interface Message {
  readonly role: string
  readonly content?: string | null
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string
    readonly function: { readonly name: string; readonly arguments: string }
  }>
  readonly tool_call_id?: string
}
/** The lead's next reply. All it knows of its workers is in the conversation it is sent: what its
 *  own calls returned, and what Runtime tells a lead that starts again. */
function leadReply(messages: readonly Message[]) {
  const calls = new Map(
    messages.flatMap(({ tool_calls }) => tool_calls ?? []).map((call) => [call.id, call.function]),
  )
  const workers = new Map<string, { id?: string; result?: string; seenAt?: number }>()
  const wakes = messages.findLastIndex(({ role }) => role === 'user')
  messages.forEach(({ role, content, tool_call_id }, at) => {
    if (role === 'user' && content?.startsWith('RESUME'))
      for (const part of ['hull', 'bracket']) {
        // `- swarm:s0 (hull): done` or `- hull → swarm:s0 (hull)`, and never one it may not repeat.
        const told = content.match(new RegExp(`([^\\s(]+) \\(${part}\\)`))
        const doubt = content.match(new RegExp(`\\(prior attempt [^,]+, ${part}\\)`))
        if (told) workers.set(part, { id: told[1] })
        else if (doubt) workers.set(part, { result: `${part} is in doubt` })
      }
    const call = calls.get(tool_call_id ?? '')
    if (role !== 'tool' || call === undefined) return
    const args = JSON.parse(call.arguments) as { label?: string; workerId?: string }
    const reply = object(JSON.parse(content ?? '{}'))
    if (call.name.endsWith('spawn_worker')) {
      const part = String(args.label)
      if (typeof reply.workerId === 'string') workers.set(part, { id: reply.workerId })
      else workers.set(part, { result: `${part} was refused: ${String(reply.error)}` })
      return
    }
    for (const [part, worker] of workers)
      if (worker.id === args.workerId) {
        worker.seenAt = at
        if (reply.status === 'done') worker.result = outputOf(reply.output)
        else if (['failed', 'cancelled', 'down'].includes(String(reply.status)) || reply.error)
          worker.result = `${part} ended ${JSON.stringify(reply)}`
      }
  })
  for (const part of ['hull', 'bracket'])
    if (!workers.has(part))
      return {
        name: 'spawn_worker',
        args: {
          label: part,
          ...(scenario === 'model-lead-no-keys' ? {} : { key: part }),
          task: `Do the part called ${part}.`,
          profile: workerProfile(part),
        },
      }
  const open = [...workers.values()].filter(({ result }) => result === undefined)
  // Each time it wakes it looks once at every worker it still waits for.
  const next = open.find(({ seenAt }) => (seenAt ?? -1) < wakes)
  if (next !== undefined)
    return { name: 'observe_agent', args: { workerId: next.id, events: false } }
  if (open.length > 0) return { says: 'I end my turn to wait.' }
  const answer = ['hull', 'bracket'].map((part) => workers.get(part)?.result).join(', ')
  state.modelAnswer = answer
  return { says: answer }
}
const outputOf = (output: unknown) =>
  String(typeof output === 'string' ? output : object(output).content)

async function model(input: Fields, response: ServerResponse): Promise<void> {
  state.modelCalls += 1
  if (state.modelCalls === heldModelCall) {
    state.waiting = true
    await until(() => released || response.destroyed)
    if (response.destroyed) return
  }
  const reply = leadReply(input.messages as Message[])
  const call = 'says' in reply ? undefined : reply
  json(response, 200, {
    model: input.model,
    choices: [
      {
        message: {
          content: 'says' in reply ? reply.says : null,
          ...(call === undefined
            ? {}
            : {
                tool_calls: [
                  {
                    id: `model-call-${state.modelCalls}`,
                    type: 'function',
                    function: {
                      name: toolNamed(input.tools, call.name),
                      arguments: JSON.stringify(call.args),
                    },
                  },
                ],
              }),
        },
        finish_reason: call === undefined ? 'stop' : 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, cost: 0.001 },
  })
}
/** A tool by the name the coordinator offers it under. */
function toolNamed(tools: unknown, name: string): string {
  const offered = (tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  const found = offered.find((candidate) => candidate.endsWith(name))
  if (found === undefined) throw new Error(`the lead has no ${name} among ${offered.join(', ')}`)
  return found
}

/** Whether this note names the worker with this label or its id. */
function named(message: string, name: string): boolean {
  const run = runs.findIndex((candidate) => nameOf(candidate) === name)
  return new RegExp(`\\b${name}\\b|:s${run - 1}\\b`).test(message)
}

async function body(request: IncomingMessage): Promise<Fields> {
  let text = ''
  for await (const chunk of request) text += chunk
  return text ? object(JSON.parse(text)) : {}
}
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}
const boxInfo = (box: Box) => ({
  id: box.id,
  status: 'running',
  filesystemIncarnationId: `incarnation-${box.id}`,
  filesystemIncarnationProvenance: 'fresh',
  filesystemIncarnationReadiness: 'ready',
  metadata: box.metadata,
  connection: { runtimeUrl: origin },
  createdAt: new Date().toISOString(),
})

function dispatch(
  box: Box,
  executionId: string,
  input: Fields,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  let run = runs.find((candidate) => candidate.executionId === executionId)
  note(request, 'dispatch', box, run === undefined)
  if (!run) {
    const started: Run = {
      box,
      sessionId: String(input.sessionId),
      executionId,
      ref: object(input.runControlRef),
      backend: input.backend === undefined ? box.backend : object(input.backend),
      frames: [],
      readers: new Set(),
      unread: [],
      retrying: false,
      ended: false,
    }
    run = started
    runs.push(started)
    state.runs.push({ name: nameOf(started), box: box.id, session: started.sessionId })
    emit(started, {
      type: 'execution.started',
      data: { sessionId: started.sessionId, executionId, runControlRef: started.ref },
    })
    if (nameOf(started) === 'root') {
      // The SDK sends a turn's text as base64.
      state.prompts.push(
        (input.parts as Array<{ text: string }>)
          .map(({ text }) => Buffer.from(text, 'base64').toString())
          .join('\n'),
      )
      const lead = new Lead(started, state.prompts.length)
      void scripts[scenario](lead).then(
        () => finish(started, { text: 'The turn is over.' }),
        (error) => {
          // Its box was taken, or its turn stopped, while it was still calling.
          if (started.ended || started.box.gone) return
          state.failures.push(String(error))
          finish(started, { error: String(error) })
        },
      )
    }
  }
  if (modelLead && run.frames.length === 1) {
    const worker = run
    const name = nameOf(worker)
    void until(() => released || releasedWorkers.has(name) || worker.ended).then(() => {
      if (!worker.ended) answersFromItsBox(worker)
    })
  }
  if (scenario === 'silent-worker' && nameOf(run) === 'hull' && run.frames.length === 1) {
    const turn = runs.filter((candidate) => nameOf(candidate) === 'hull').length
    void silentWorker(new Lead(run, turn))
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end(encodeFrame(run.frames[0]!, 1))
}
function read(run: Run, since: number, response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  response.flushHeaders()
  run.frames.slice(since).forEach((frame, index) => {
    response.write(encodeFrame(frame, since + index + 1))
  })
  if (run.ended) return void response.end()
  run.readers.add(response)
  response.once('close', () => run.readers.delete(response))
}
function steer(run: Run, input: Fields, response: ServerResponse): void {
  const request = AgentRunSteerControlRequestSchema.parse(input)
  if ('modelChange' in request) throw new Error('no scenario changes a model')
  if (canonicalCandidateDigest(run.ref) !== canonicalCandidateDigest(request.run))
    throw new Error('the note names another execution')
  const answer = run.ended || run.retrying ? 'not_live' : (answers.shift() ?? 'queued')
  if (answer === 'queued') run.unread.push(request.message)
  state.steers.push({
    operationId: request.operationId,
    message: request.message,
    interrupt: request.interrupt === true,
    answer,
    at: Date.now(),
  })
  json(response, 200, {
    operationId: request.operationId,
    run: request.run,
    requestDigest: canonicalCandidateDigest(request),
    status: answer,
  })
}

async function runtime(
  box: Box,
  path: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const input = request.method === 'POST' ? await body(request) : {}
  if (path === '/backend') return json(response, 200, { type: box.backend.type })
  if (path === '/capabilities') return json(response, 200, runtimeCapabilities)
  if (path === '/messages/turns') return void response.writeHead(204).end()
  if (path === '/agents/sessions') {
    return json(response, 200, { id: input.sessionId, status: 'running' })
  }
  const prepare = path.match(/^\/agents\/sessions\/([^/]+)\/public-profile-revisions\/prepare$/)
  if (prepare) {
    const receipt = secretProfileReceipt(input.backend)
    receipts.set(`${box.id}:${decodeURIComponent(prepare[1]!)}`, receipt)
    return json(response, 200, {
      workspacePlanDigest: digest(publicCreateMaterial(input.backend)),
      executorReceipt: receipt,
      conflicts: [],
    })
  }
  if (path === '/agents/run/stream' && scenario === 'parked') {
    // The turn's input is sealed, and nothing can steer it until this dispatch answers.
    state.awaitingSteer = true
    await until(() => steerParked)
  }
  if (path === '/agents/run/stream')
    return dispatch(box, String(request.headers['x-execution-id']), input, request, response)
  const named = path.match(/^\/agents\/sessions\/([^/]+?)(\/steer)?$/)
  const observed = path.match(/^\/agents\/run\/([^/]+)\/events$/)
  if (named || observed || path === '/agents/events') {
    const id = decodeURIComponent((named ?? observed)?.[1] ?? '')
    const execution = observed ? id : url.searchParams.get('executionId')
    const run = named
      ? runs.findLast((candidate) => candidate.sessionId === id)
      : runs.find((candidate) => candidate.executionId === execution)
    if (!run) return json(response, 404, { error: { message: 'no such execution' } })
    if (named?.[2]) {
      note(request, 'steer', run.box, true)
      return steer(run, input, response)
    }
    if (!named) {
      note(request, 'read', run.box, !run.ended)
      return read(run, Number(url.searchParams.get('since') ?? 0), response)
    }
    return json(response, 200, {
      id: run.sessionId,
      status: run.ended ? 'completed' : 'running',
      activeExecutionId: run.executionId,
      latestExecutionId: run.executionId,
      runControlRef: run.ref,
    })
  }
  if (path === '/agents/run/cancel') {
    const run = object(input.run)
    const current = runs.find((candidate) => candidate.executionId === run.executionId)
    const live = current !== undefined && !current.ended
    note(request, 'cancel', box, live)
    if (live) {
      state.cancels.push(nameOf(current))
      finish(current, { error: 'cancelled' })
    }
    return json(response, 200, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      run,
      status: 'accepted',
      effect: live ? 'cancelled' : 'not_live',
    })
  }
  // This service keeps no files, snapshots or measurements.
  return json(response, 501, {
    error: { code: 'CAPABILITY_UNSUPPORTED', message: `the fixture has no ${path}` },
  })
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url!, origin)
  if (url.pathname === '/fixture/state') return json(response, 200, state)
  if (url.pathname === '/fixture/steer-parked') {
    steerParked = true
    return json(response, 200, {})
  }
  if (url.pathname === '/fixture/hold-model') {
    heldModelCall = Number(url.searchParams.get('call'))
    return json(response, 200, {})
  }
  if (url.pathname === '/model/v1/chat/completions') return model(await body(request), response)
  if (url.pathname === '/fixture/release') {
    const worker = url.searchParams.get('worker')
    if (worker === null) released = true
    else releasedWorkers.add(worker)
    return json(response, 200, {})
  }
  // The coordinator's public address is this service's, so it outlives the coordinator's process.
  if (url.pathname === '/fixture/coordinator') {
    const { key, target } = await body(request)
    coordinators.set(String(key), String(target))
    state.coordinatorStarts += 1
    replaced.abort()
    replaced = new AbortController()
    return json(response, 200, {})
  }
  const coordination = url.pathname.match(/^\/coordination\/([^/]+)/)
  if (coordination) {
    const target = new URL(coordinators.get(coordination[1]!)!)
    const headers = new Headers()
    for (const name of ['authorization', 'content-type', 'accept'])
      if (typeof request.headers[name] === 'string') headers.set(name, request.headers[name])
    const sent = request.method === 'POST' ? { body: JSON.stringify(await body(request)) } : {}
    const { signal } = replaced
    const forwarded = await fetch(new URL(url.pathname + url.search, target), {
      method: request.method,
      headers,
      signal,
      ...sent,
    })
      .then(async (reply) => ({
        status: reply.status,
        type: reply.headers.get('content-type') ?? 'application/json',
        bytes: Buffer.from(await reply.arrayBuffer()),
      }))
      .catch(() => undefined)
    // The coordinator died, or another took its place, before it answered.
    if (!forwarded) return json(response, 503, { error: { message: 'no coordinator' } })
    response.writeHead(forwarded.status, { 'content-type': forwarded.type })
    return void response.end(forwarded.bytes)
  }
  if (url.pathname === '/v1/capabilities') return json(response, 200, {})
  if (url.pathname === '/v1/backends') {
    const [sample] = registry.backends
    return json(response, 200, {
      ...registry,
      backends: ['pi', 'opencode', 'kimi-code'].map((type) => ({ ...sample, type })),
    })
  }
  if (url.pathname === '/v1/sandboxes' && request.method === 'POST') {
    const input = await body(request)
    const key = String(request.headers['idempotency-key'])
    let box = boxes.find((candidate) => candidate.key === key)
    const fresh = box === undefined
    if (!box) {
      box = {
        id: `box-${boxes.length + 1}`,
        key,
        backend: object(input.backend),
        metadata: input.metadata,
        env: object(input.env ?? {}) as Record<string, string>,
      }
      boxes.push(box)
    }
    note(request, 'create', box, fresh)
    // Sandbox spends a create key with its box: it answers no second box and not the deleted one.
    if (box.gone) {
      state.createdAfterDelete.push(String(object(box.backend.profile).name))
      const message = "The keyed create's recorded project is unavailable; use a new key"
      return json(response, 409, {
        error: { code: 'CREATION_RESULT_UNAVAILABLE', message, retryable: false },
      })
    }
    return json(response, 200, boxInfo(box))
  }
  const match = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)(?:\/runtime)?(\/.*)?$/)
  const box = boxes.find((candidate) => candidate.id === match?.[1])
  if (!match || !box) return json(response, 503, { error: { message: 'not in this fixture' } })
  if (match[2] !== undefined) return runtime(box, match[2], url, request, response)
  if (request.method === 'DELETE') {
    note(request, 'delete', box, box.gone !== true)
    box.gone = true
    return json(response, 200, { id: box.id, outcome: 'destroyed', removal: 'complete' })
  }
  if (box.gone) return json(response, 404, { error: { message: 'gone' } })
  return json(response, 200, boxInfo(box))
}

const server = createServer((request, response) => {
  route(request, response).catch((error) => {
    state.failures.push(`${request.method} ${request.url}: ${String(error)}`)
    if (response.headersSent) response.destroy()
    else json(response, 500, { error: { message: String(error) } })
  })
})
server.keepAliveTimeout = 0
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no HTTP address')
  origin = `http://127.0.0.1:${address.port}`
  process.stdout.write(`${origin}\n`)
})
