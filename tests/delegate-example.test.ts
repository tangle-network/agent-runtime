/**
 * The supervisor authors a worker over HTTP. The worker executes the example's write_file,
 * returns its result through the same stream transport and settles against the disk oracle.
 * Both models live only in this process, regardless of the caller's Router configuration.
 */
import { once } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { fileDeliverable, makeWriteFileBackend, scratchTarget } from '../examples/delegate/shared'
import { delegate, supervisorInstructions } from '../src/runtime/index'
import { runtimeToolDeclarations, testAgentProfile } from './kernel/test-agent-profile'

const routerKey = 'loopback-delegation-only'
const supervisorModel = 'scripted-supervisor'
const workerModel = 'scripted-writer'

interface Completion {
  stream: boolean
  model: string
  tools: Array<{ function: { name: string } }>
  messages: Array<{ role: string; tool_call_id?: string; content?: unknown }>
}

function reply(
  response: ServerResponse,
  model: string,
  answer: string | { name: string; args: Record<string, unknown> },
) {
  const frame = (delta: object, finish_reason: string | null = null) => {
    const choices = [{ index: 0, delta, finish_reason }]
    response.write(`data: ${JSON.stringify({ model, choices })}\n\n`)
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  frame({ role: 'assistant' })
  if (typeof answer === 'string') {
    frame({ content: answer })
    frame({}, 'stop')
  } else {
    const { name, args } = answer
    const call = { index: 0, id: name, type: 'function', function: { name, arguments: '{' } }
    frame({ tool_calls: [call] })
    frame({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args).slice(1) } }] })
    frame({}, 'tool_calls')
  }
  const usage = { prompt_tokens: 11, completion_tokens: 3, cost_usd: 0 }
  response.end(`data: ${JSON.stringify({ model, choices: [], usage })}\n\ndata: [DONE]\n\n`)
}

describe('delegate example', () => {
  it('fails loud without a supervisor brain or router (offline)', async () => {
    const supervisorProfile = testAgentProfile('offline-delegator', {
      harness: 'cli-base',
      model: { provider: 'tangle-router', default: supervisorModel },
    })
    await expect(
      delegate('do something', {
        backend: { backend: 'router', routerBaseUrl: 'http://127.0.0.1:9/v1', routerKey },
        supervisorProfile,
        router: undefined as never,
      }),
    ).rejects.toThrow(/router|brain/)
  })

  it('authors a worker that delivers the file and conserves streamed usage', async () => {
    const { workDir, target, targetAbs } = scratchTarget()
    const task = `Write hello to ${target} using write_file, then reply DONE.`
    const supervisorProfile = testAgentProfile('file-delegator', {
      harness: 'cli-base',
      model: { provider: 'tangle-router', default: supervisorModel, metadata: { stream: true } },
      tools: runtimeToolDeclarations('spawn_worker'),
      prompt: { systemPrompt: supervisorInstructions() },
    })
    const profile = testAgentProfile('file-writer', {
      harness: 'cli-base',
      model: {
        provider: 'tangle-router',
        default: workerModel,
        metadata: { stream: true, maxTurns: 4 },
      },
      // A leaf must decline its parent's right to spawn further workers.
      tools: { write_file: true, agent_runtime_coordination_spawn_worker: false },
      prompt: { systemPrompt: task },
    })
    let supervisorTurns = 0
    let workerTurns = 0
    const errors: string[] = []
    const server = createServer(async (req, res) => {
      try {
        expect(req.method).toBe('POST')
        expect(req.url).toBe('/v1/chat/completions')
        expect(req.headers.authorization === `Bearer ${routerKey}`).toBe(true)
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = JSON.parse(raw) as Completion
        expect(body.stream).toBe(true)
        if (body.model === supervisorModel) {
          supervisorTurns++
          expect(supervisorTurns).toBeLessThanOrEqual(3)
          if (supervisorTurns === 1) {
            expect(body.tools.map((tool) => tool.function.name)).toContain('spawn_worker')
            reply(res, body.model, { name: 'spawn_worker', args: { profile, task } })
          } else {
            if (supervisorTurns === 2) {
              const receipt = body.messages.find(
                (message) => message.tool_call_id === 'spawn_worker',
              )
              expect(receipt?.role).toBe('tool')
              expect(JSON.parse(String(receipt?.content))).toMatchObject({
                workerId: expect.any(String),
                assignmentId: expect.any(String),
              })
            }
            reply(res, body.model, 'Waiting for the file check.')
          }
          return
        }
        expect(body.model).toBe(workerModel)
        expect(body.tools.map((tool) => tool.function.name)).toEqual(['write_file'])
        workerTurns++
        if (workerTurns === 1) {
          reply(res, body.model, { name: 'write_file', args: { path: target, content: 'hello' } })
        } else {
          expect(workerTurns).toBe(2)
          expect(body.messages.at(-1)).toMatchObject({
            role: 'tool',
            tool_call_id: 'write_file',
            content: `wrote 5 bytes to ${target}`,
          })
          reply(res, body.model, 'DONE')
        }
      } catch (error) {
        errors.push(String(error))
        res.writeHead(400).end('Unexpected delegation request')
      }
    })
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback address')
      const router = { routerBaseUrl: `http://127.0.0.1:${address.port}/v1`, routerKey }
      const result = await delegate(task, {
        backend: makeWriteFileBackend({ workDir, ...router }),
        supervisorProfile,
        router,
        deliverable: fileDeliverable(targetAbs, target),
        budget: { maxIterations: 40, maxTokens: 20_000 },
      })
      expect(errors).toEqual([])
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      expect(workerTurns).toBe(2)
      expect(readFileSync(targetAbs, 'utf8')).toBe('hello')
      const turns = supervisorTurns + workerTurns
      expect(result.spentTotal.tokens).toMatchObject({ input: 11 * turns, output: 3 * turns })
      expect(result.spentTotal.usd).toBe(0)
    } finally {
      server.closeAllConnections()
      server.close()
      rmSync(workDir, { force: true, recursive: true })
    }
  }, 30_000)
})
