import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceCheckpointRequestDigest } from '@tangle-network/agent-interface'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { createFileRunContext, createSupervisor } from '../../src/runtime'
import { bindScopeRetainedOwnerProvider } from '../../src/runtime/supervise/retained-scope-owner'

/**
 * Lead 825 / #18746 caller half: a typed Sandbox retention hold must end cleanup on the
 * first DELETE. The checkpoint stays owed (`confirmed: false`); Runtime must not wait out
 * the SDK's retention retry budget or report the delete as done.
 */
it.each([
  {
    reason: 'resume_generation_unconfirmed' as const,
    error: 'Resume generation remains unconfirmed',
  },
  {
    reason: 'snapshot_delete_in_flight' as const,
    error: 'Snapshot deletion already in flight',
  },
])(
  'settles a held checkpoint after the first Sandbox $reason refusal and preserves its source',
  async ({ reason, error }) => {
    const directory = await mkdtemp(join(tmpdir(), 'checkpoint-cleanup-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'retained-checkpoint'
    const environmentId = 'retained-source'
    const snapshotId = 'a'.repeat(64)
    const path = `/v1/sandboxes/${environmentId}`
    const providerCode = 'RESUME_SNAPSHOT_RETAINED'
    const deletes: string[] = []
    const unexpected: string[] = []
    const digest = `sha256:${'b'.repeat(64)}` as const
    const createdAt = new Date(0).toISOString()
    const snapshot = { sandboxId: environmentId, snapshotId, createdAt, tags: [] as string[] }
    const server = createServer(async (req, res) => {
      const route = `${req.method} ${new URL(req.url!, 'http://localhost').pathname}`
      const reply = (status: number, body: unknown) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (req.method === 'DELETE') deletes.push(route)
      if (route === `GET ${path}`) {
        return reply(200, {
          id: environmentId,
          status: 'running',
          filesystemIncarnationId: 'fixture-volume',
          filesystemIncarnationProvenance: 'fresh',
          filesystemIncarnationReadiness: 'ready',
          createdAt,
          capabilities: [],
        })
      }
      if (route === `GET ${path}/runtime/backend`) {
        return reply(200, { type: 'opencode', status: 'running' })
      }
      if (route === `GET ${path}/runtime/capabilities`) {
        return reply(200, {
          schema: 1,
          agentInterface: 'fixture',
          sidecarVersion: 'fixture',
          image: 'fixture',
        })
      }
      if (route === `GET ${path}/snapshots`) {
        return reply(200, { snapshots: snapshot.tags.length ? [snapshot] : [] })
      }
      if (route === `POST ${path}/snapshots`) {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        snapshot.tags = JSON.parse(Buffer.concat(chunks).toString()).tags
        return reply(200, {
          ...snapshot,
          idempotency: { outcome: 'created', requestDigest: digest },
        })
      }
      if (route === `POST ${path}/workspace-operations/lookup`) {
        return reply(
          200,
          snapshot.tags.length
            ? { kind: 'checkpoint', outcome: 'found', state: 'succeeded', result: snapshot }
            : { kind: 'checkpoint', outcome: 'not_found' },
        )
      }
      if (route === `DELETE ${path}/snapshots/${snapshotId}`) {
        // Stay held on every attempt: a one-shot opt-in ends after the first DELETE;
        // a retention retry loop would keep hitting this route until Runtime's timeout.
        return reply(409, {
          code: providerCode,
          reason,
          error,
        })
      }
      if (route === `DELETE ${path}`) return reply(200, { outcome: 'deleted' })
      unexpected.push(route)
      return reply(400, { error: 'Unexpected fixture request' })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    )
    const client = new Sandbox({
      apiKey: 'offline-not-a-secret',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })
    const provider = createTangleProvider({ client })
    const source = {
      provider: provider.name,
      runId,
      environmentId,
      sessionId: 'session',
      executionId: 'execution',
      requestDigest: digest,
    }
    const handle = await provider.workspaceBranching!.forEnvironment(environmentId)
    if (!handle) throw new Error('Missing checkpoint adapter')
    const capture = await handle.checkpoint({
      source,
      idempotencyKey: 'capture',
      requestDigest: workspaceCheckpointRequestDigest({ source }),
    })
    if (capture.status !== 'created') throw new Error(`Unexpected capture status ${capture.status}`)
    const context = createFileRunContext(directory)
    const input = 'completed turn'
    const taskRef = contentAddress(input)
    const identity = {
      provider: provider.name,
      idempotencyKey: 'turn-input',
      turnId: 'turn',
      sessionId: source.sessionId,
      executionId: source.executionId,
    }
    const result = await createSupervisor().run(
      {
        name: 'retained-root',
        async act(_input, scope) {
          bindScopeRetainedOwnerProvider(scope, provider)
          await context.blobs.put(taskRef, input)
          // Replay the settled turn's durable environment and captured checkpoint.
          const rows = [
            { kind: 'execution-input', taskRef },
            { kind: 'execution-admitted', admission: { phase: 'intent', ...identity } },
            {
              kind: 'execution-admitted',
              admission: { phase: 'environment', ...identity, environmentId },
            },
            {
              kind: 'workspace-checkpoint',
              provider: provider.name,
              environmentId,
              checkpoint: capture.checkpoint,
            },
          ] as const
          for (const [i, row] of rows.entries()) {
            await context.journal.appendEvent(runId, {
              ...row,
              id: runId,
              seq: i + 1,
              at: new Date().toISOString(),
            })
          }
          return 'complete'
        },
      },
      input,
      {
        ...context,
        runId,
        resume: false,
        budget: { maxIterations: 4, maxTokens: 100 },
        retainedAtSettlement: 'release',
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind).toBe('winner')
    const rows = await createFileRunContext(directory).journal.loadTree(runId)
    const cleanup = rows?.filter((row) => row.kind === 'workspace-checkpoint-cleanup')
    expect(deletes, JSON.stringify(cleanup)).toEqual([`DELETE ${path}/snapshots/${snapshotId}`])
    expect(unexpected).toEqual([])
    expect(cleanup).toMatchObject([
      {
        environmentId,
        checkpointId: snapshotId,
        confirmed: false,
        refusal: { status: 'retained', reason, providerCode, httpStatus: 409 },
      },
    ])
    expect(rows?.filter((row) => row.kind === 'environment-teardown')).toMatchObject([
      { environmentId, destroyed: false },
    ])
  },
  60_000,
)
