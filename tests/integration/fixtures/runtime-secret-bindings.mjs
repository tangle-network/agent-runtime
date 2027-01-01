import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  AGENT_PROFILE_MATERIALIZATION_AXES,
  ProxySecretReceiptSchema,
} from '@tangle-network/agent-interface'
import {
  createTangleProvider,
  defaultTangleSandboxCapabilities,
} from '@tangle-network/agent-provider-tangle'
import { supervise } from '@tangle-network/agent-runtime/kernel'
import { Sandbox } from '@tangle-network/sandbox'
import './loopback-name.mjs'

const [mode, certificate, key] = process.argv.slice(2)
const RENEWAL_FAILS = ['renewal-unacknowledged', 'renewal-past-lease']
const REFUSED = ['restart-refused', 'restart-new-key']
const restarts = ['restart', 'restart-unacknowledged', ...REFUSED].includes(mode)
const turnStopped = Promise.withResolvers()
const priorDelivery = ['legacy-store', 'local-claude', 'local-pi', 'trailing-dot'].includes(mode)
const safeFailure = (text) =>
  String(text ?? '')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 600)
const host = 'localhost.localdomain'
const profile = {
  name: 'custody-http',
  harness: 'opencode',
  model: { provider: 'openai', default: 'fixture-model' },
  tools: { agent_runtime_coordination_stop: true },
}
if (mode === 'local-claude') profile.harness = 'claude-code'
if (mode === 'local-pi') profile.harness = 'pi'
if (mode === 'file-turns') profile.tools = { agent_runtime_coordination_submit_result: true }
const callerBinding = {
  envName: 'CALLER_ALIAS',
  secretRef: { kind: 'secret-ref', key: 'CALLER_SECRET' },
  hosts: ['caller.example.com'],
  methods: ['POST'],
  paths: ['/v1/events'],
  presentation: { type: 'header', name: 'X-Api-Key' },
}
const callerDefaults = {
  proxySecrets: [callerBinding],
  env: { AGENT_RUNTIME_COORDINATION_TOKEN_DEBUG: 'caller-debug-kept' },
}
if (mode === 'bound')
  callerDefaults.env.AGENT_RUNTIME_COORDINATION_TOKEN = 'fixture-stale-private-coordination'
const stored = new Map(),
  revisions = new Map(),
  policies = new Map(),
  secretValues = new Set(),
  creates = [],
  sessions = new Map(),
  nativeRuns = new Map(),
  requests = [],
  protocolFailures = [],
  privateTurns = []
const policyRequests = []
const policyAttempts = []
const rawConsent = new Set()
let collisionSnapshot
let baseUrl = '',
  publicUrl = '',
  upstream = '',
  issued = '',
  metadata,
  mcpAccepted = false,
  mcpRefusedWrongBearer = false
let prepared = false,
  publicSessionSafe = true,
  deleteCalls = 0,
  metadataGets = 0,
  updates = 0,
  renewalMisses = 0,
  earlierAccepted = false,
  earlierRefused = false,
  turnCancelled = false,
  fileTurns = 0,
  committedAccepted = false,
  expiredRefusedWhileRetrying = false,
  handoverOverlap = false,
  priorListsToolsAfterRenewal = false,
  expiredHolderStopsManager = false,
  issuedAt = 0
const { promise: committed, resolve: firstCommit } = Promise.withResolvers()
let rekeyBeforeResumedDispatch = false,
  nativeTurns = 0
let proxySecretReceipt,
  proxyDeclarations = [],
  proxyGeneration = 0
let secretRevision = 0
const nextRevision = () => new Date(Date.now() + ++secretRevision).toISOString()
const secretMetadata = (name) => ({
  name,
  createdAt: new Date(0).toISOString(),
  updatedAt: revisions.get(name),
  proxySecrets: policies.get(name),
  ...(rawConsent.has(name) ? { exposeInBox: true } : {}),
})
const capturePolicy = (body, name) => {
  assert.equal(body.proxySecrets?.length, 1)
  assert.equal(body.proxySecrets[0].envName, name)
  assert.equal(body.proxySecrets[0].secretRef.key, name)
  policyAttempts.push(body.proxySecrets)
  return body.proxySecrets
}
const assertPolicyIdentity = () => {
  if (mode === 'fallback') assert.equal(policyRequests.length, 0)
  else if (!policyRequests.length) return false
  for (const request of policyRequests) {
    for (const create of creates.filter((create) =>
      create.proxySecrets?.some((binding) => binding.envName === request[0].envName),
    ))
      assert.deepEqual(
        request.map(({ ttlSeconds: _, ...binding }) => binding),
        create.proxySecrets.filter((binding) => binding.secretRef.key === request[0].secretRef.key),
      )
  }
  return true
}
const answer = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
const read = async (request) => {
  const chunks = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
}
const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}
const close = (server) =>
  new Promise((resolve, reject) => {
    server.closeAllConnections()
    server.close((error) => (error ? reject(error) : resolve()))
  })
const installProxyReceipt = () => {
  const now = Date.now()
  proxySecretReceipt = proxyDeclarations?.length
    ? ProxySecretReceiptSchema.parse({
        protocolVersion: 1,
        sandboxId: 'sandbox-custody',
        generation: ++proxyGeneration,
        status: 'installed',
        proxyAcknowledged: true,
        materializationAcknowledged: true,
        bindings: proxyDeclarations.map((binding, i) => ({
          envName: binding.envName,
          secretRef: binding.secretRef,
          grant: {
            protocolVersion: 1,
            grantId: `fixture-grant-${proxyGeneration}-${i}`,
            sandboxId: 'sandbox-custody',
            epoch: `fixture-epoch-${creates.length}`,
            identity: {
              tenantId: 'fixture-tenant',
              issuerId: 'fixture-issuer',
              secretId: binding.secretRef.key,
              revision: revisions.get(binding.secretRef.key) ?? 'external-fixture-revision',
            },
            scope: Object.fromEntries(
              ['hosts', 'methods', 'paths']
                .filter((key) => binding[key] !== undefined)
                .map((key) => [key, binding[key]]),
            ),
            presentation: binding.presentation,
            placeholderFormat: binding.placeholderFormat ?? 'opaque',
            issuedAt: new Date(now).toISOString(),
            expiresAt: new Date(
              now +
                Math.min(
                  binding.ttlSeconds ?? 3600,
                  policies.get(binding.secretRef.key)?.[0]?.ttlSeconds ?? 3600,
                ) *
                  1000,
            ).toISOString(),
          },
        })),
      })
    : undefined
}
const info = () => ({
  id: 'sandbox-custody',
  status: 'running',
  filesystemIncarnationId: '11111111-1111-4111-8111-111111111111',
  filesystemIncarnationProvenance: 'fresh',
  filesystemIncarnationReadiness: 'ready',
  createdAt: new Date(0).toISOString(),
  metadata,
  ...(proxySecretReceipt ? { proxySecretReceipt } : {}),
  connection: {
    runtimeUrl: `${baseUrl}/runtime`,
    authToken: 'fixture-control-token',
    edgeStatus: 'ready',
  },
})
const sessionInfo = (id) => ({
  id,
  status: nativeRuns.get(id)?.status ?? 'queued',
  ...(nativeRuns.get(id) ?? {}),
  backendType: profile.harness,
  createdAt: new Date(0).toISOString(),
})
const tls = createTlsServer(
  { cert: readFileSync(certificate), key: readFileSync(key) },
  async (request, response) => {
    try {
      const forwarded = await fetch(upstream, {
        method: request.method,
        headers: {
          authorization: request.headers.authorization ?? '',
          'content-type': 'application/json',
        },
        body: JSON.stringify(await read(request)),
      })
      answer(response, forwarded.status, await forwarded.json())
    } catch {
      answer(response, 502, { error: 'local forwarding failed' })
    }
  },
)
/**
 * A lead whose harness hands in a file: before each turn Runtime revokes the bearer of the last one.
 * Its box holds the first one, and the secret store answers every later value with 503.
 */
const fileOutputLead = (provider) => ({
  deliverable: { check: (value) => value?.custody === 'complete' },
  continuation: {
    maxBarren: 5,
    failures: 'verbatim',
    panel: 'off',
    bar: 'off',
    profile: {
      id: 'file-turns',
      opening: 'The checked result is still due.',
      plan: 'Submit the checked result.',
      rules: 'Use the provided coordination tool.',
      headings: {
        failures: 'Failures',
        protected: 'Passing',
        changed: 'Changes',
        findings: 'Findings',
        bar: 'Bar',
        plan: 'Plan',
        rules: 'Rules',
      },
    },
  },
  driveHarnessMaterialization: {
    name: 'file-turns',
    axes: AGENT_PROFILE_MATERIALIZATION_AXES,
  },
  driveHarness: Object.assign(
    async (drive) => {
      if (++fileTurns === 1) {
        const name = `AGENT_RUNTIME_COORDINATION_TOKEN_${'F'.repeat(24)}`
        const policy = {
          proxySecrets: [
            {
              envName: name,
              secretRef: { kind: 'secret-ref', key: name },
              hosts: [host],
              presentation: { type: 'bearer' },
            },
          ],
        }
        let revision
        await drive.coordinationBindCredential(async (headers) => {
          const value = headers.Authorization.slice(7)
          const receipt =
            revision === undefined
              ? await provider.secrets.create(name, value, policy)
              : await provider.secrets.update(name, value, {
                  ...policy,
                  expectedUpdatedAt: revision,
                })
          revision = receipt.updatedAt.toISOString()
        })
        return
      }
      const submitted = await fetch(drive.coordinationMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${issued}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'file',
          method: 'tools/call',
          params: { name: 'submit_result', arguments: { result: { custody: 'complete' } } },
        }),
      })
      mcpAccepted = submitted.status === 200
    },
    { withFileOutput: (submission, accept) => accept(submission, () => {}) },
  ),
})
const api = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://fixture').pathname
  requests.push(`${request.method} ${path}`)
  try {
    const body = await read(request)
    if (path === '/fixture/coordination') {
      upstream = body.upstream
      return answer(response, 200, { ready: true })
    }
    if (path === '/fixture/hold-after-commit') {
      firstCommit()
      return
    }
    if (path === '/v1/backends')
      return answer(response, 200, {
        timestamp: new Date(0).toISOString(),
        backends: [...new Set(['opencode', 'codex', profile.harness])].map((type) => ({
          type,
          name: type,
          description: 'Actual HTTP protocol fixture; no model',
          callerCredentialOnly: false,
          capabilities: {
            streaming: true,
            toolUse: true,
            reasoning: false,
            multimodal: false,
            imageInput: false,
            contextWindow: 100000,
            mcp: true,
            runtimeAttachments: { mcp: true },
            sessions: true,
            configurable: true,
            interactions: [],
          },
        })),
      })
    if (path === '/v1/secrets' && request.method === 'GET') {
      metadataGets++
      return answer(response, 200, { secrets: [...stored.keys()].map(secretMetadata) })
    }
    if (path === '/v1/secrets' && request.method === 'POST') {
      assert.match(body.name, /^AGENT_RUNTIME_COORDINATION_TOKEN_[A-F0-9]{24}$/)
      const policy = capturePolicy(body, body.name)
      secretValues.add(body.value)
      if (!issued) [issued, issuedAt] = [body.value, Date.now()]
      if (['quiescent-rebind', 'rekey-conflict'].includes(mode) && !stored.has(body.name)) {
        stored.set(body.name, 'fixture-prior-quiescent-value')
        revisions.set(body.name, nextRevision())
      }
      if (['raw-policy-conflict', 'raw-policy-absent'].includes(mode) && !stored.has(body.name)) {
        stored.set(body.name, 'fixture-prior-raw-owner-value')
        revisions.set(body.name, nextRevision())
        if (mode === 'raw-policy-conflict') policies.set(body.name, policy)
        rawConsent.add(body.name)
        collisionSnapshot = {
          name: body.name,
          value: stored.get(body.name),
          policy: structuredClone(policies.get(body.name)),
          revision: revisions.get(body.name),
        }
      }
      if (stored.has(body.name))
        return answer(response, 409, { code: 'CONFLICT', message: 'secret exists' })
      if (mode === 'create-refused')
        return answer(response, 400, {
          code: 'INVALID_REQUEST',
          message: 'fixture refused before persistence',
        })
      stored.set(body.name, body.value)
      policyRequests.push(policy)
      policies.set(body.name, policy)
      revisions.set(body.name, nextRevision())
      if (mode === 'uncertain-create')
        return answer(response, 400, {
          code: 'INVALID_REQUEST',
          message: 'receipt lost after persistence',
        })
      return answer(response, 200, {
        secret: secretMetadata(body.name),
      })
    }
    if (path.startsWith('/v1/secrets/') && request.method === 'PUT') {
      const name = decodeURIComponent(path.slice('/v1/secrets/'.length))
      const policy = capturePolicy(body, name)
      const installedBefore = structuredClone(proxySecretReceipt)
      assert.equal(stored.has(name), true)
      if (mode === 'rekey-conflict' || body.expectedUpdatedAt !== revisions.get(name))
        return answer(response, 409, { code: 'CONFLICT', message: 'revision changed' })
      const prior = stored.get(name)
      secretValues.add(body.value)
      // Sandbox stores, then re-keys holders: a miss leaves the value stored and the fence moved.
      if (
        (mode === 'renewal-unacknowledged' && !renewalMisses) ||
        (mode === 'renewal-past-lease' && Date.now() < issuedAt + 2600) ||
        (['restart-unacknowledged', ...REFUSED].includes(mode) && nativeTurns < 2) ||
        ['file-turns', 'renewal-refused'].includes(mode)
      ) {
        renewalMisses++
        stored.set(name, body.value)
        revisions.set(name, nextRevision())
        assert.deepEqual(proxySecretReceipt, installedBefore)
        if (mode === 'renewal-refused')
          return answer(response, 409, {
            code: 'INVALID_STATE',
            message: 'every holder refused the new value: its grant lapsed',
          })
        return answer(response, 503, {
          code: 'UNAVAILABLE',
          message: `Secret ${name} is stored but live re-key was not acknowledged by sandbox-fixture`,
        })
      }
      if (['renewal', 'stale-holder'].includes(mode)) {
        const accepted = async (value) => {
          const response = await fetch(publicUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${value}`, 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'handover', method: 'tools/list' }),
          })
          return response.status === 200
        }
        handoverOverlap = (await accepted(prior)) && (await accepted(body.value))
      }
      stored.set(name, body.value)
      policyRequests.push(policy)
      policies.set(name, policy)
      revisions.set(name, nextRevision())
      updates++
      if (proxyDeclarations.some((binding) => binding.secretRef.key === name)) {
        const acknowledgedAt = Date.now()
        installProxyReceipt()
        assert.ok(proxySecretReceipt.generation > installedBefore.generation)
        assert.equal(proxySecretReceipt.bindings.length, proxyDeclarations.length)
        for (const { secretRef, grant } of proxySecretReceipt.bindings) {
          assert.equal(
            grant.identity.revision,
            revisions.get(secretRef.key) ?? 'external-fixture-revision',
          )
          assert.ok(Date.parse(grant.issuedAt) >= acknowledgedAt)
          assert.ok(Date.parse(grant.expiresAt) > Date.now())
          const ttl = policies.get(secretRef.key)?.[0]?.ttlSeconds
          if (ttl !== undefined)
            assert.ok(Date.parse(grant.expiresAt) - Date.parse(grant.issuedAt) <= ttl * 1000)
          assert.ok(
            installedBefore.bindings.every((prior) => prior.grant.grantId !== grant.grantId),
          )
        }
      }
      return answer(response, 200, {
        secret: secretMetadata(name),
      })
    }
    if (path.startsWith('/v1/secrets/') && request.method === 'DELETE') {
      deleteCalls++
      if (mode === 'delete-unavailable')
        return answer(response, 503, { code: 'UNAVAILABLE', message: 'fixture store restarts' })
      if (mode === 'delete-refused')
        return answer(response, 403, { code: 'FORBIDDEN', message: 'fixture refuses revocation' })
      const name = decodeURIComponent(path.slice('/v1/secrets/'.length))
      if (mode === 'delete-conflict') {
        stored.set(name, 'fixture-newer-owner-value')
        revisions.set(name, nextRevision())
      }
      if (
        stored.has(name) &&
        new URL(request.url, 'http://fixture').searchParams.get('expectedUpdatedAt') !==
          revisions.get(name)
      )
        return answer(response, 409, { code: 'CONFLICT', message: 'revision changed' })
      const existed = stored.delete(name)
      if (existed) revisions.delete(name)
      return answer(
        response,
        existed ? 200 : 404,
        existed ? { success: true } : { code: 'NOT_FOUND', message: 'secret absent' },
      )
    }
    if (path === '/v1/sandboxes' && request.method === 'POST') {
      creates.push(body)
      metadata = body.metadata
      proxyDeclarations = structuredClone(body.proxySecrets ?? [])
      installProxyReceipt()
      return answer(response, 200, info())
    }
    if (path === '/v1/sandboxes/sandbox-custody' && request.method === 'DELETE')
      return answer(response, 200, {
        id: 'sandbox-custody',
        outcome: 'destroyed',
        removal: 'complete',
      })
    if (path === '/v1/sandboxes/sandbox-custody') return answer(response, 200, info())
    if (path.endsWith('/capabilities'))
      return answer(response, 200, {
        schema: 1,
        agentInterface: '0.49.0',
        sidecarVersion: 'fixture',
        image: 'fixture',
        dispatch: { runControlRef: restarts, executionIdOnAdmission: restarts },
        cancel: {
          canonicalRunCancellation: restarts,
          digestBound: restarts,
          idempotent: restarts,
        },
        runs: { executionScopedStatus: restarts, eventReplay: restarts },
        interactions: { responseDedupe: false },
      })
    if (path.endsWith('/backend')) return answer(response, 200, { type: profile.harness })
    if (path.endsWith('/agents/sessions') && request.method === 'POST') {
      if (mode === 'fallback')
        publicSessionSafe &&=
          body.backend.metadata.profileSecretIsolation === true &&
          body.backend.runtimeSecrets === undefined
      sessions.set(body.sessionId, body.backend)
      return answer(response, 200, sessionInfo(body.sessionId))
    }
    if (/\/public-profile-revisions\/prepare$/.test(path)) {
      assert.equal(body.secret, true)
      assert.equal(body.backend.metadata.profileSecretIsolation, true)
      assert.match(body.expectedPublicProfileRequestDigest, /^sha256:[a-f0-9]{64}$/)
      prepared = true
      return answer(response, 200, {
        workspacePlanDigest: `sha256:${'e'.repeat(64)}`,
        executorReceipt: `hmac-sha256:${'f'.repeat(64)}`,
        conflicts: [],
      })
    }
    const selectedSession = path.match(/\/agents\/sessions\/([^/]+)$/)
    if (selectedSession) {
      const id = decodeURIComponent(selectedSession[1])
      return sessions.has(id) || nativeRuns.has(id)
        ? answer(response, 200, sessionInfo(id))
        : answer(response, 404, { code: 'NOT_FOUND', message: 'session absent' })
    }
    if (path.endsWith('/messages/turns')) {
      response.writeHead(204)
      response.end()
      return
    }
    const replay = path.match(/\/agents\/run\/([^/]+)\/events$/)
    if (restarts && (replay || path.endsWith('/agents/events'))) {
      const executionId =
        replay?.[1] ?? new URL(request.url, baseUrl).searchParams.get('executionId')
      const run = [...nativeRuns.values()].find(
        (candidate) => candidate.executionId === executionId,
      )
      assert.ok(run)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (run.status === 'running') {
        response.write(run.frames)
        await turnStopped.promise
        response.end(run.ending)
        return
      }
      response.end(run.frames)
      return
    }
    if (REFUSED.includes(mode) && path.endsWith('/agents/run/cancel')) {
      const run = [...nativeRuns.values()].find(
        (candidate) => candidate.executionId === body.run.executionId,
      )
      const live = run?.status === 'running'
      if (live) {
        turnCancelled = true
        run.status = 'cancelled'
        run.frames += run.ending
        turnStopped.resolve()
      }
      const { operationId, requestDigest } = body
      const effect = live ? 'cancelled' : 'not_live'
      return answer(response, 200, {
        operationId,
        requestDigest,
        run: body.run,
        status: 'accepted',
        effect,
      })
    }
    if (path.endsWith('/agents/run/stream')) {
      const backend = { ...creates.at(-1).backend, ...body.backend }
      const attachment = backend.runtimeAttachments.mcp['agent-runtime-coordination']
      const reference = attachment.headers.Authorization
      assert.equal(reference.kind, 'secret-ref')
      assert.equal(reference.format, 'bearer')
      const value =
        stored.get(reference.key) ??
        backend.runtimeSecrets?.[reference.key] ??
        (priorDelivery ? creates.at(-1).env?.[reference.key] : undefined)
      assert.equal(typeof value, 'string')
      if (priorDelivery) secretValues.add(value)
      if (mode === 'fallback') {
        issued = value
        secretValues.add(value)
        privateTurns.push(body)
        assert.equal(prepared, true)
        assert.equal(backend.metadata.profileSecretIsolation, true)
        assert.equal(JSON.stringify([...sessions.values()]).includes(value), false)
      }
      const rpc = async (authorization) => {
        const result = await fetch(attachment.url, {
          method: 'POST',
          headers: { Authorization: authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: restarts
              ? {
                  name: 'submit_result',
                  arguments: { result: { answer: 'custody-resume-delivered' } },
                }
              : { name: 'stop', arguments: { reason: 'HTTP custody proof complete' } },
          }),
        })
        return { status: result.status, body: await result.json() }
      }
      if (restarts) {
        const executionId = request.headers['x-execution-id'] ?? body.executionId
        const sse = (frames, since = 0) =>
          frames
            .map(
              ([event, data], index) =>
                `id: ${since + index + 1}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            )
            .join('')
        const common = { sessionId: body.sessionId, executionId }
        const started = ['execution.started', { ...common, runControlRef: body.runControlRef }]
        const run = {
          executionId,
          activeExecutionId: executionId,
          latestExecutionId: executionId,
          runControlRef: body.runControlRef,
        }
        if (REFUSED.includes(mode) && nativeTurns === 1) {
          // This turn is at work when its box presents the earlier bearer, which has run out or
          // has an unknown key. It ends only when it is cancelled.
          const failed = { success: false, status: 'failed' }
          const error = { error: 'cancelled', errorCode: 'NATIVE_PROCESS_EXIT', statusCode: 502 }
          const usage = { inputTokens: 1, outputTokens: 1 }
          const ending = [
            ['result', { ...common, ...failed, ...error, usage }],
            ['done', { ...common, ...failed }],
          ]
          const frames = sse([started])
          nativeRuns.set(body.sessionId, {
            ...run,
            status: 'running',
            frames,
            ending: sse(ending, 1),
          })
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(frames)
          const until = mode === 'restart-refused' ? issuedAt + 3100 : Date.now() + 200
          await delay(Math.max(0, until - Date.now()))
          const { status } = await rpc(`Bearer ${issued}`)
          earlierRefused = status === 401
          nativeTurns++
          return
        }
        if (nativeTurns) {
          const unacknowledged = mode === 'restart-unacknowledged'
          if (!unacknowledged) {
            assert.ok(updates > 0)
            assert.notEqual(value, issued)
            rekeyBeforeResumedDispatch = true
          }
          // Its proxy sends what it was last given: no re-key of the new value reached it.
          const accepted = await rpc(`Bearer ${unacknowledged ? issued : value}`)
          assert.equal(accepted.status, 200)
          assert.notEqual(accepted.body.result?.isError, true)
          earlierAccepted = unacknowledged
        }
        nativeTurns++
        const frames = sse([
          started,
          [
            'result',
            {
              ...common,
              success: true,
              status: 'success',
              response: '{"answer":"turn-complete"}',
              usage: { inputTokens: 1, outputTokens: 1 },
            },
          ],
          ['done', { ...common, success: true, status: 'success', outcome: { type: 'completed' } }],
        ])
        nativeRuns.set(body.sessionId, { ...run, status: 'completed', frames })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(frames)
        return
      }
      if (['renewal', 'stale-holder', 'renewal-refused', ...RENEWAL_FAILS].includes(mode)) {
        const list = async (value) => {
          const listed = await fetch(attachment.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${value}`, 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'held', method: 'tools/list' }),
          })
          const tools = (await listed.json().catch(() => null))?.result?.tools ?? []
          return listed.status === 200 && tools.some((tool) => tool.name === 'stop')
        }
        const deadline = Date.now() + 20_000
        if (mode === 'renewal-refused') {
          priorListsToolsAfterRenewal = await list(issued)
          // The bearer of 3 s is offered a successor after 1.5 s and again a second later.
          while ((renewalMisses < 2 || Date.now() < issuedAt + 3300) && Date.now() < deadline)
            await delay(20)
          expiredHolderStopsManager =
            !(await list(issued)) && !(await list(stored.get(reference.key)))
        }
        if (mode === 'renewal-past-lease') {
          while (Date.now() < issuedAt + 1700) await delay(20)
          expiredRefusedWhileRetrying = !(await list(issued))
        }
        while (!renewalMisses && RENEWAL_FAILS.includes(mode) && Date.now() < deadline)
          await delay(20)
        if (RENEWAL_FAILS.includes(mode)) committedAccepted = await list(stored.get(reference.key))
        if (mode !== 'renewal-refused') {
          while (!updates && Date.now() < deadline) await delay(20)
          assert.ok(updates > 0)
          if (mode !== 'renewal-past-lease') priorListsToolsAfterRenewal = await list(issued)
        }
        if (mode === 'stale-holder') {
          while (Date.now() < issuedAt + 4500) await delay(20)
          expiredHolderStopsManager =
            !(await list(issued)) && !(await list(stored.get(reference.key)))
        }
      }
      const refused = await rpc('Bearer fixture-invalid-bearer')
      mcpRefusedWrongBearer = refused.status === 401
      const accepted = await rpc(`Bearer ${stored.get(reference.key) ?? value}`)
      mcpAccepted =
        accepted.status === 200 && !accepted.body.error && accepted.body.result?.isError !== true
      const executionId = request.headers['x-execution-id'] ?? body.executionId
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(
        `event: result\ndata: ${JSON.stringify({ success: true, status: 'success', executionId, response: 'HTTP boundary complete', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } })}\n\nevent: done\ndata: {"outcome":{"type":"completed"}}\n\n`,
      )
      return
    }
    answer(response, 404, { code: 'NOT_FOUND', message: 'fixture route absent' })
  } catch (error) {
    protocolFailures.push({
      path,
      cause: safeFailure(error instanceof Error ? error.message : error),
    })
    answer(response, 500, {
      code: 'SERVER_ERROR',
      message:
        error instanceof assert.AssertionError
          ? 'fixture assertion failed'
          : 'fixture operation failed',
    })
  }
})
try {
  const tlsPort = await listen(tls)
  baseUrl = `http://${['local-claude', 'local-pi'].includes(mode) ? host : '127.0.0.1'}:${await listen(api)}`
  publicUrl = `https://${host}:${tlsPort}/coordination`
  const capabilities = defaultTangleSandboxCapabilities(profile.harness)
  delete capabilities.retainedControl
  delete capabilities.nativeContinuation
  capabilities.streaming = { live: true, replay: false, detach: false, turnIdempotency: false }
  capabilities.sessions = { continue: false, list: false, messages: false }
  const Client = mode === 'legacy-store' ? (await import('legacy-sandbox')).Sandbox : Sandbox
  const createProvider = ['legacy-store', 'legacy-fenced'].includes(mode)
    ? (await import('legacy-provider')).createTangleProvider
    : createTangleProvider
  const provider = createProvider({
    client: new Client({
      apiKey: 'fixture-api-key',
      baseUrl,
      platformUrl: baseUrl,
      trustLocalCliAuth: false,
      directExec: false,
    }),
    capabilities,
  })
  if (mode === 'create-unanswered') {
    // The store has the row, and its answer is lost behind the client's own retries.
    const create = provider.secrets.create.bind(provider.secrets)
    let lost = false
    provider.secrets.create = async (...args) => {
      const receipt = await create(...args)
      if (lost) return receipt
      lost = true
      throw Object.assign(new Error('the answer of the store was lost'), { status: 503 })
    }
  }
  if (restarts) {
    let firstDiagnostic = ''
    const directory = await mkdtemp(join(tmpdir(), 'runtime-custody-resume-'))
    const helper = fileURLToPath(new URL('./runtime-secret-resume.mjs', import.meta.url))
    const args = ['--dns-result-order=ipv4first', helper, baseUrl, publicUrl, directory, mode]
    const child = spawn(process.execPath, [...args, 'first'], { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stderr.on('data', (chunk) => {
      firstDiagnostic += chunk.toString()
    })
    child.stdout.resume()
    const exited = new Promise((resolve) => child.once('exit', resolve))
    let resumed
    // The test stops this fixture with SIGTERM when its test ends; the coordinators go with it.
    process.once('SIGTERM', () => {
      for (const each of [child, resumed]) if (each?.exitCode === null) each.kill('SIGKILL')
      process.exit(143)
    })
    try {
      await Promise.race([
        committed,
        exited.then(() => {
          throw new Error(
            `first coordinator exited before committing: ${safeFailure(firstDiagnostic)}`,
          )
        }),
      ])
      assert.equal(stored.size, 1)
      const originalPolicy = structuredClone([...policies.values()][0])
      child.kill('SIGKILL')
      await exited
      await delay(1200)
      // The resumed coordinator's exit is the event, as the first one's is above.
      const resuming = promisify(execFile)(process.execPath, [...args, 'resume'])
      resumed = resuming.child
      const { stdout } = await resuming.catch((error) => {
        throw new Error(`resumed coordinator failed: ${safeFailure(error.stderr)}`)
      })
      const ended = JSON.parse(stdout.trim().split('\n').at(-1))
      assert.equal(ended.resumed, true, `the resumed lead ended: ${safeFailure(ended.failure)}`)
      // The same authority with what is left of this process's deadline, not the first one's.
      const [{ ttlSeconds: replayedTtl, ...replayed }] = policyAttempts.at(-1)
      const [{ ttlSeconds: originalTtl, ...original }] = originalPolicy
      assert.deepEqual(replayed, original)
      assert.ok(
        replayedTtl > 0 && replayedTtl < originalTtl,
        `lifetimes ${JSON.stringify(policyAttempts.map(([each]) => each.ttlSeconds))}`,
      )
      console.log(
        JSON.stringify({
          resumed: true,
          priorProcessKilledAfterCommit: true,
          rekeyBeforeResumedDispatch,
          earlierAccepted,
          earlierRefused,
          turnCancelled,
          failedAttempts: ended.failedAttempts,
          renewalMissed: renewalMisses > 0,
          issuerPolicyPreserved: assertPolicyIdentity(),
          originalRootAuthorityReplayed: true,
          creates: creates.length,
          nativeTurns,
          updates,
          stored: stored.size,
          noRawCreate: creates.every((body) =>
            [...secretValues].every((value) => !JSON.stringify(body).includes(value)),
          ),
        }),
      )
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await rm(directory, { recursive: true, force: true })
    }
  } else {
    let settled = false,
      rejected = false,
      resultKind,
      resultReason,
      stopReason,
      secretsLeft,
      resultNamesNoValue,
      failureText
    try {
      for (let run = 0; run < (mode === 'namespace' ? 2 : 1); run++) {
        mcpAccepted = false
        mcpRefusedWrongBearer = false
        const result = await supervise(
          profile,
          'Exercise credential custody over the actual HTTP boundary.',
          {
            runId: `runtime-secret-bindings-${mode}`,
            backend: {
              backend: 'provider',
              provider,
              ...(['bound', 'prefix-env', 'renewal'].includes(mode)
                ? { defaults: callerDefaults }
                : {}),
            },
            budget: {
              maxIterations: 4,
              maxTokens: 1000,
              ...(['explicit-ttl', 'unbounded', 'long-ttl'].includes(mode)
                ? {}
                : { deadlineMs: 10000 }),
            },
            perWorker: { maxIterations: 1, maxTokens: 100 },
            driverRetry: ['file-turns', 'create-unanswered'].includes(mode)
              ? { maxAttempts: 3, initialBackoffMs: 10, maxBackoffMs: 10 }
              : { enabled: false },
            ...(mode === 'file-turns' ? fileOutputLead(provider) : {}),
            finalizer: () => (mcpAccepted ? { custody: 'complete' } : undefined),
            coordination: {
              authentication:
                mode === 'long-ttl'
                  ? { ttlMs: 2 ** 33 }
                  : mode === 'explicit-ttl'
                    ? { ttlMs: 10000 }
                    : mode === 'renewal'
                      ? { ttlMs: 4000 }
                      : mode === 'renewal-unacknowledged'
                        ? { ttlMs: 6000 }
                        : mode === 'renewal-past-lease'
                          ? {
                              ttlMs: 1500,
                              signingKeys: { activeKeyId: 'k', keys: { k: 'k'.repeat(48) } },
                            }
                          : ['stale-holder', 'renewal-refused'].includes(mode)
                            ? {
                                ttlMs: mode === 'stale-holder' ? 4000 : 3000,
                                signingKeys: { activeKeyId: 'k', keys: { k: 'k'.repeat(48) } },
                              }
                            : true,
              publicUrl: ({ port }) => {
                upstream = `http://127.0.0.1:${port}/coordination`
                return mode === 'http-remote'
                  ? publicUrl.replace('https:', 'http:')
                  : mode === 'trailing-dot'
                    ? publicUrl.replace(host, `${host}.`)
                    : ['fallback', 'local-claude', 'local-pi'].includes(mode)
                      ? upstream
                      : publicUrl
              },
            },
          },
        )
        resultKind = result.kind
        resultReason = result.reason
        stopReason = result.continuation?.stopReason
        secretsLeft = result.secretsLeft
        resultNamesNoValue = [...secretValues].every(
          (value) => !JSON.stringify(result).includes(value),
        )
        failureText = safeFailure(result.error?.message)
        settled = result.kind === 'winner' && result.out?.custody === 'complete'
        rejected = result.kind === 'no-winner' && result.reason === 'driver-failed'
        if (!settled) break
      }
    } catch (error) {
      rejected = true
      failureText = safeFailure(error instanceof Error ? error.message : error)
    }
    const noRawCreate = creates.every((create) =>
      [...secretValues].every((value) => !JSON.stringify(create).includes(value)),
    )
    const namesValid = creates.every((create) => {
      const bindings = (create.proxySecrets ?? []).filter((binding) =>
        binding.envName.startsWith('AGENT_RUNTIME_COORDINATION_TOKEN_'),
      )
      return (
        (mode === 'fallback' || (bindings.length === 1 && create.secrets?.length === 0)) &&
        bindings.every(
          (binding) =>
            /^AGENT_RUNTIME_COORDINATION_TOKEN_[A-F0-9]{24}$/.test(binding.envName) &&
            binding.secretRef.key === binding.envName &&
            binding.ttlSeconds === undefined &&
            binding.hosts.length === 1 &&
            binding.hosts[0] === host &&
            binding.presentation.type === 'bearer',
        )
      )
    })
    let callerDefaultsPreserved = false
    if (mode === 'renewal') {
      assert.ok(policyRequests[0][0].ttlSeconds > 4 && policyRequests[0][0].ttlSeconds <= 10)
      assert.ok(policyRequests.length >= 2)
      assert.deepEqual(policyRequests.at(-1), policyRequests[0])
    }
    if (['explicit-ttl', 'unbounded', 'long-ttl'].includes(mode))
      assert.equal(policyRequests[0][0].ttlSeconds, undefined)
    if (['bound', 'prefix-env', 'renewal'].includes(mode) && creates.length) {
      assert.equal(creates.length, 1)
      assert.equal(Object.hasOwn(creates[0].env, 'AGENT_RUNTIME_COORDINATION_TOKEN'), false)
      assert.equal(creates[0].env.AGENT_RUNTIME_COORDINATION_TOKEN_DEBUG, 'caller-debug-kept')
      assert.equal(JSON.stringify(creates).includes('fixture-stale-private-coordination'), false)
      assert.deepEqual(
        creates[0].proxySecrets.find((binding) => binding.envName === callerBinding.envName),
        callerBinding,
      )
      callerDefaultsPreserved = true
    }
    console.log(
      JSON.stringify({
        mode,
        issuerPolicyPreserved: assertPolicyIdentity(),
        rootLifetimeOutlivesLease: ['renewal', 'stale-holder'].includes(mode),
        unrelatedDeclarationPreserved: callerDefaultsPreserved,
        legacyCoordinationEnvNormalized: mode === 'bound' && callerDefaultsPreserved,
        prefixEnvPreserved: callerDefaultsPreserved,
        settled,
        rejected,
        resultKind,
        resultReason,
        stopReason,
        secretsLeft,
        resultNamesNoValue,
        failureText,
        protocolFailures,
        mcpAccepted,
        mcpRefusedWrongBearer,
        noRawCreate,
        namesValid,
        distinctCredentialNames: new Set(
          creates.flatMap((create) =>
            (create.proxySecrets ?? []).map((binding) => binding.envName),
          ),
        ).size,
        creates: creates.length,
        stored: stored.size,
        deleteCalls,
        metadataGets,
        prepared,
        publicSessionSafe,
        privateTurns: privateTurns.length,
        updates,
        fileTurns,
        handoverOverlap,
        priorListsToolsAfterRenewal,
        expiredHolderStopsManager,
        renewalMisses,
        committedAccepted,
        expiredRefusedWhileRetrying,
        distinctStoredRenewals: secretValues.size,
        secretPosts: requests.filter((request) => request === 'POST /v1/secrets').length,
        legacyStorePortAbsent: provider.secrets === undefined,
        foreignRawRowPreserved:
          Boolean(collisionSnapshot) &&
          stored.get(collisionSnapshot.name) === collisionSnapshot.value &&
          JSON.stringify(policies.get(collisionSnapshot.name)) ===
            JSON.stringify(collisionSnapshot.policy) &&
          revisions.get(collisionSnapshot.name) === collisionSnapshot.revision &&
          rawConsent.has(collisionSnapshot.name),
        unownedCleanupDebtReported:
          Boolean(collisionSnapshot) && rejected && failureText?.includes('cleanup'),
        legacyOwnedReferencePreserved:
          priorDelivery &&
          creates[0]?.backend.runtimeAttachments.mcp['agent-runtime-coordination'].headers
            .Authorization.key === 'AGENT_RUNTIME_COORDINATION_TOKEN',
        legacyDeliveryPreserved:
          priorDelivery &&
          mcpAccepted &&
          secretValues.size === 1 &&
          creates.length === 1 &&
          [...secretValues].every((value) => Object.values(creates[0].env).includes(value)),
        legacyFencedDeliveryPreserved:
          mode === 'legacy-fenced' &&
          mcpAccepted &&
          noRawCreate &&
          creates[0]?.secrets?.some(
            (binding) => binding.host === host && binding.name === policyRequests[0][0].envName,
          ) &&
          policyRequests[0][0].ttlSeconds > 0,
      }),
    )
  }
} finally {
  await Promise.all([close(api), close(tls)])
}
