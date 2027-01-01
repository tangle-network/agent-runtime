import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { modelHasSnapshot } from '@tangle-network/agent-eval'
import {
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { createCliBridgeProvider } from '@tangle-network/agent-provider-cli-bridge'
import { describe, expect, it } from 'vitest'
import { FileObserverJournal, projectPursuit, superviseGraphPursuit } from '../../src/durable/index'
import { aggregateProviderModelEvidence } from '../../src/durable/spawn-journal/provider-model-evidence'
import type { RuntimeFailureCause } from '../../src/index'
import {
  type Agent,
  type AgentGraph,
  aggregateProviderModelRosterEvidence,
  type BridgeSeam,
  canonicalObservedModelParts,
  captureBoundHarnessTranscript,
  connectRemoteSupervisor,
  createExecutor,
  createExecutorRegistry,
  createFileRunContext,
  createSupervisor,
  FileResultBlobStore,
  FileSpawnJournal,
  harnessTranscriptArtifact,
  loadSpawnForest,
  materializeTreeView,
  observedModelHasSnapshot,
  promptHandle,
  replaySpawnTree,
  runGraph,
  type SpawnEvent,
  serveCoordinationMcp,
  workerFromBackend,
} from '../../src/runtime/index'
import { supervisedTreeModelForDispatch } from '../../src/runtime/loop-dispatch'
import { mergeObservedModelIdentity } from '../../src/runtime/model-identity'
import { bridgeUpstreamError } from '../../src/runtime/supervise/bridge-protocol'
import { testContinuation } from '../helpers/continuation'
import { finalJsonCases } from './fixtures/final-json-cases'

// The qualifier supplies the PUBLIC entry of an installed, exact qualified cli-bridge artifact.
// Without it these are explicitly skipped paired proofs, never evidence of native qualification.
const bridgeEntry = process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY
interface PublicBridge {
  loadConfig(env: Record<string, string>): Record<string, unknown>
  startServer(options: {
    config: Record<string, unknown>
    handleSignals: false
    quiet: true
  }): Promise<{ url: string; close(): Promise<void> }>
}
const profile = {
  name: 'native-worker',
  harness: 'claude-code' as const,
  model: { provider: 'anthropic', default: 'protocol-fixture-model' },
  prompt: { systemPrompt: 'Run the disposable native protocol fixture.' },
}
const budget = { maxIterations: 20, maxTokens: 10000, deadlineMs: 20000 }
const graph: AgentGraph = {
  nodes: [{ id: 'native-worker', profile }],
  edges: [],
  entry: [{ node: 'native-worker', task: 'Return the protocol fixture result.' }],
  budget,
  deliverable: { check: () => true },
}

async function paired(kind: string, scenario: Record<string, unknown> = {}) {
  if (!bridgeEntry)
    throw new Error('set RUNTIME_BRIDGE_PACKAGE_ENTRY to the installed public Bridge entry')
  const bridge = (await import(/* @vite-ignore */ bridgeEntry)) as PublicBridge
  const directory = await mkdtemp(join(tmpdir(), 'runtime-failure-bridge-'))
  const executable = join(directory, 'native-protocol.cjs')
  await copyFile(
    fileURLToPath(new URL('./fixtures/native-failure-protocol.cjs', import.meta.url)),
    executable,
  )
  await chmod(executable, 0o700)
  await writeFile(join(directory, 'native-case.json'), JSON.stringify({ kind, ...scenario }))
  const bearer = 'disposable-local-protocol-fixture-token'
  try {
    const server = await bridge.startServer({
      config: {
        ...bridge.loadConfig({
          BRIDGE_DATA_DIR: join(directory, 'bridge'),
          BRIDGE_BACKENDS: 'claude',
          BRIDGE_BEARER: bearer,
          BRIDGE_TRACE: 'off',
          CLAUDE_BIN: executable,
        }),
        port: 0,
      },
      handleSignals: false,
      quiet: true,
    })
    return {
      directory,
      backend: {
        backend: 'bridge' as const,
        bridgeUrl: server.url,
        bridgeBearer: bearer,
        cwd: directory,
        outputFormat: 'json' as const,
      },
      async close() {
        await server.close()
        await rm(directory, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

function providerIdentityWorker(
  fixture: Awaited<ReturnType<typeof paired>>,
  requested: string,
  tap?: typeof fetch,
): Agent<unknown, unknown> {
  return Object.assign(
    { name: 'native-worker', act: async () => 'unused' },
    {
      executorSpec: {
        profile: { ...profile, model: { provider: 'anthropic', default: requested } },
        harness: null,
        executorFactory: createExecutor({
          backend: 'provider',
          provider: createCliBridgeProvider({
            baseUrl: fixture.backend.bridgeUrl,
            bearerToken: fixture.backend.bridgeBearer,
            defaultModel: `claude-code/anthropic/${requested}`,
            ...(tap ? { fetch: tap } : {}),
          }),
          defaults: { workspace: { cwd: { base: 'host', path: fixture.directory } } },
          destroyOnSettle: false,
        }),
      },
    },
  )
}

/** Every model that the Bridge's frames name as the one that answered, however deep the frame holds it. */
function servedModelsIn(value: unknown): unknown[] {
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, held]) =>
    key === 'provider_models' && Array.isArray(held) ? held : servedModelsIn(held),
  )
}

async function waitForPid(directory: string): Promise<number> {
  const end = Date.now() + 10000
  while (Date.now() < end) {
    try {
      const pid = Number(await readFile(join(directory, 'native.pid'), 'utf8'))
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid native process PID')
      return pid
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await sleep(10)
  }
  throw new Error('native process did not start before the bounded deadline')
}

type GuardCause = 'not_authenticated' | 'api_key_selected' | 'subscription_unverified'
type GuardWire = NonNullable<RuntimeFailureCause['remediation']> & {
  type: 'subscription_required'
  status: 403
  provider_dispatch: 'not_started'
}

// This separate fixture delegates metadata to a real installed native binary. It never emits
// native status/model frames, and refuses every argument list that could start inference.
async function subscriptionPair(cause: GuardCause) {
  const native = process.env.RUNTIME_BRIDGE_NATIVE_CLAUDE_BIN
  if (!bridgeEntry || !native)
    throw new Error(
      'require qualified RUNTIME_BRIDGE_PACKAGE_ENTRY and RUNTIME_BRIDGE_NATIVE_CLAUDE_BIN',
    )
  await access(native)
  const bridge = (await import(/* @vite-ignore */ bridgeEntry)) as PublicBridge
  const directory = await mkdtemp(join(tmpdir(), 'runtime-subscription-bridge-'))
  const previous = { ...process.env }
  let server: Awaited<ReturnType<PublicBridge['startServer']>> | undefined
  const close = async () => {
    try {
      await server?.close()
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
      Object.assign(process.env, previous)
      await rm(directory, { recursive: true, force: true })
    }
  }
  try {
    const home = join(directory, 'home')
    const workspace = join(directory, 'workspace')
    await Promise.all([
      mkdir(join(home, '.claude'), { recursive: true }),
      mkdir(join(workspace, '.claude'), { recursive: true }),
    ])
    for (const key of [
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ])
      delete process.env[key]
    process.env.HOME = home
    const attempted = join(directory, 'inference-attempted')
    const metadata = join(directory, 'native-metadata')
    const wrapper = join(directory, 'claude-readonly')
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    await writeFile(
      wrapper,
      `#!/bin/sh
readonly_status() {
  while [ "$#" -gt 3 ]; do
    case "$1" in --setting-sources|--settings) shift; [ "$#" -gt 0 ] || return 1; shift ;; *) return 1 ;; esac
  done
  [ "$#" -eq 3 ] && [ "$1" = auth ] && [ "$2" = status ] && [ "$3" = --json ]
}
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  printf 'version\\n' >> ${quote(metadata)}
elif readonly_status "$@"; then
  printf 'status\\n' >> ${quote(metadata)}
else
  printf attempted >> ${quote(attempted)}
  exit 125
fi
exec ${quote(native)} "$@"
`,
      { mode: 0o700 },
    )
    const bearer = 'disposable-native-status-bridge-token'
    server = await bridge.startServer({
      config: {
        ...bridge.loadConfig({
          BRIDGE_DATA_DIR: join(directory, 'bridge'),
          BRIDGE_BACKENDS: 'claude',
          BRIDGE_BEARER: bearer,
          BRIDGE_TRACE: 'off',
          CLAUDE_BIN: wrapper,
          BRIDGE_SUBSCRIPTIONS_ONLY: '1',
        }),
        port: 0,
      },
      handleSignals: false,
      quiet: true,
    })
    const url = server.url
    const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }
    const catalog = await fetch(`${url}/v1/models`, { headers }).then((response) => response.json())
    expect(
      catalog.data.find((row: { id: string }) => row.id === 'claude-code/opus').authentication
        .status,
    ).toBe('signed_out')
    expect(await readFile(metadata, 'utf8')).toContain('status\n')
    if (cause === 'api_key_selected')
      await writeFile(
        join(workspace, '.claude', 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_API_KEY: 'public-project-api-canary' } }),
      )
    if (cause === 'subscription_unverified')
      process.env.ANTHROPIC_AUTH_TOKEN = 'public-native-bearer-canary'
    return {
      directory,
      workspace,
      close,
      backend: {
        backend: 'bridge' as const,
        bridgeUrl: url,
        bridgeBearer: bearer,
        cwd: workspace,
        outputFormat: 'json' as const,
      },
      async refusal(): Promise<GuardWire> {
        const request = (stream: boolean) =>
          fetch(`${url}/v1/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: 'claude-code/opus',
              cwd: workspace,
              stream,
              ...(stream ? { run_id: `wire-${cause}` } : {}),
              messages: [{ role: 'user', content: 'Admission must refuse before inference.' }],
            }),
          })
        const response = await request(false)
        expect(response.status).toBe(403)
        const body = await response.text()
        const { error } = JSON.parse(body) as { error: GuardWire }
        expect(error).toMatchObject({
          type: 'subscription_required',
          status: 403,
          cause,
          provider_dispatch: 'not_started',
          harness: 'claude-code',
          provider: 'anthropic',
        })
        expect(error.fix.length).toBeGreaterThan(0)
        expect(error.fix.length).toBeLessThanOrEqual(256)
        // Runtime's normal driver uses SSE. Exercise its shared non-2xx decoder with the actual
        // public server response too, rather than fabricating an HTTP server or error object.
        const decoded = bridgeUpstreamError(
          body,
          'actual public Bridge HTTP refusal',
          response.status,
        )
        expect(decoded).toMatchObject({
          status: 403,
          upstreamCode: 'subscription_required',
          providerDispatch: 'not_started',
          remediation: wireRemediation(error),
        })
        const streamed = await request(true)
        expect(streamed.status).toBe(200)
        const frames = (await streamed.text())
          .split('\n')
          .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
          .map((line) => JSON.parse(line.slice(6)))
        expect(
          frames.find((frame) => frame.error?.type === 'subscription_required')?.error,
        ).toEqual(error)
        return error
      },
      async assertNoDispatch() {
        await expect(readFile(attempted)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(metadata, 'utf8')).toContain('status\n')
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

const subscriptionProfile = { ...profile, model: { provider: 'anthropic', default: 'opus' } }
const rootedSubscriptionGraph: AgentGraph = {
  nodes: [
    {
      id: 'native-root',
      profile: {
        ...subscriptionProfile,
        name: 'native-root',
        tools: { agent_runtime_coordination_spawn_worker: true },
      },
    },
    { id: 'native-worker', profile: subscriptionProfile },
  ],
  edges: [
    {
      kind: 'delegates',
      from: 'native-root',
      to: 'native-worker',
      directive: promptHandle('delegates/worker-brief/v1'),
    },
  ],
  budget,
  deliverable: { describe: 'Deliver the worker result.', check: () => true },
}

function wireRemediation(wire: GuardWire) {
  return { cause: wire.cause, fix: wire.fix, harness: wire.harness, provider: wire.provider }
}

describe.skipIf(!bridgeEntry)(
  'Runtime failure projection through an installed real Bridge server',
  () => {
    it.each([
      'ordinary',
      'recovered',
      'incomplete',
      'mismatched-binding',
      'unsupported-identity',
      'default-reader',
    ] as const)(
      'retains trusted provider native capture on the %s path without a provider filesystem reader',
      async (mode) => {
        const fixture = await paired('capture')
        const runId = `provider-native-${mode}`
        const context = createFileRunContext(join(fixture.directory, 'provider-run'))
        const calls: Parameters<NonNullable<BridgeSeam['harnessTranscript']>>[0][] = []
        const headers = { authorization: `Bearer ${fixture.backend.bridgeBearer}` }
        const capture: NonNullable<BridgeSeam['harnessTranscript']> = async (request) => {
          calls.push(request)
          if (!request.controlRef) throw new Error('missing exact provider control reference')
          const response = await fetch(
            `${fixture.backend.bridgeUrl}/v1/runs/${request.controlRef.runId}`,
            { headers, signal: request.signal },
          )
          const terminal = await response.json()
          expect(terminal).toMatchObject({
            terminal: true,
            requestDigest: request.controlRef.requestDigest,
          })
          const sessions = await fetch(`${fixture.backend.bridgeUrl}/v1/sessions?limit=2`, {
            headers,
            signal: request.signal,
          }).then((value) => value.json())
          const session = sessions.data.find((row: { id?: string }) => row.id === request.sessionId)
          // The Bridge names the session it keeps open; the capture below proves the transcript carries that id.
          expect(session).toMatchObject({
            backend: 'claude-code',
            run_id: request.controlRef.runId,
            internal_session_id: expect.any(String),
          })
          expect(request.cwd).toBe(fixture.directory)
          expect(request.runs).toEqual([
            { runId: request.controlRef.runId, requestDigest: request.controlRef.requestDigest },
          ])
          const captured = await captureBoundHarnessTranscript({
            harness: request.harness,
            nativeSessionId: session.internal_session_id,
            binding: {
              kind: 'bridge',
              sessionId: request.sessionId,
              nativeSessionId: session.internal_session_id,
              profileDigest:
                mode === 'mismatched-binding' ? `sha256:${'0'.repeat(64)}` : request.profileDigest,
              node: request.node,
              runs: request.runs,
            },
            files: [
              { path: 'native-transcript.jsonl', nativeSessionId: session.internal_session_id },
            ],
            read: async () => readFile(join(fixture.directory, 'native-transcript.jsonl')),
            parse: (text) => ({
              nativeSessionId: JSON.parse(text).nativeSessionId,
              children: [],
              integrity: { truncated: false, unparsedRecords: 0, gaps: [] },
            }),
            signal: request.signal,
          })
          return mode === 'incomplete' && captured.status === 'captured'
            ? {
                ...captured,
                coverageComplete: false,
                missing: ['fixture intentionally withholds completeness'],
              }
            : captured
        }
        const factory = () =>
          createExecutor({
            backend: 'provider',
            provider: createCliBridgeProvider({
              baseUrl: fixture.backend.bridgeUrl,
              bearerToken: fixture.backend.bridgeBearer,
              ...(mode === 'unsupported-identity'
                ? {}
                : { defaultModel: 'claude-code/anthropic/protocol-fixture-model' }),
            }),
            defaults: { workspace: { cwd: { base: 'host', path: fixture.directory } } },
            destroyOnSettle: false,
            ...(mode === 'default-reader' ? {} : { harnessTranscript: capture }),
          })
        const worker = (): Agent<unknown, unknown> =>
          Object.assign(
            { name: 'native-worker', act: async () => 'unused' },
            { executorSpec: { profile, harness: null, executorFactory: factory() } },
          )
        const root: Agent<unknown, unknown> = {
          name: 'capture-owner',
          act: async (_task, scope) => {
            if (scope.view.inFlight > 0) await scope.next()
            const child = scope.spawn(worker(), 'Return the protocol fixture result.', {
              key: 'only',
              label: 'native-worker',
              budget: { maxIterations: 2, maxTokens: 1000 },
            })
            if (!child.ok) throw new Error('native worker was not admitted')
            if (child.prior?.state === 'completed') return child.prior.settled.out
            const settled = await scope.next()
            if (settled?.kind !== 'done') throw new Error('native worker did not settle')
            return settled.out
          },
        }
        const common = {
          runId,
          budget,
          rootIdentity: {
            profileDigest: canonicalCandidateDigest({ name: root.name }),
            taskDigest: canonicalCandidateDigest('capture-task'),
          },
        }
        try {
          if (mode === 'recovered') {
            let lost = false
            const journal = context.journal
            await createSupervisor<unknown, unknown>()
              .run(root, 'capture-task', {
                ...context,
                ...common,
                journal: {
                  beginTree: journal.beginTree.bind(journal),
                  loadTree: journal.loadTree.bind(journal),
                  appendEvent: async (id: string, event: SpawnEvent) => {
                    await journal.appendEvent(id, event)
                    if (
                      !lost &&
                      event.kind === 'execution-admitted' &&
                      event.admission.phase === 'dispatched'
                    ) {
                      lost = true
                      throw new Error('durable dispatch acknowledgement lost')
                    }
                  },
                },
              })
              .catch((error: unknown) =>
                expect(error).toMatchObject({
                  message: expect.stringContaining('durable state unavailable'),
                }),
              )
            expect(lost).toBe(true)
          }
          // A fresh factory/provider reads the original admitted execution on recovery.
          const result = await createSupervisor<unknown, unknown>().run(root, 'capture-task', {
            ...createFileRunContext(join(fixture.directory, 'provider-run')),
            ...common,
            ...(mode === 'recovered' ? { recoverExecutor: factory() } : {}),
          })
          expect(result.kind).toBe('winner')
          const events = (await context.journal.loadTree(runId)) ?? []
          const leaf = events.find((event) => event.kind === 'settled' && event.id !== runId)
          if (leaf?.kind !== 'settled') throw new Error('native child has no Scope settlement')
          const success = mode === 'ordinary' || mode === 'recovered' || mode === 'incomplete'
          if (success) {
            expect(calls.length).toBeGreaterThan(0)
            expect(calls[0]!.node?.rootId).toBe(runId)
            expect(calls[0]!.profileDigest).toBe(canonicalAgentProfileDigest(profile))
            if (leaf.harnessTranscript?.status !== 'available')
              throw new Error('native transcript did not reach Scope/CAS')
            expect(leaf.harnessTranscript.coverageComplete).toBe(mode !== 'incomplete')
            const artifact = await harnessTranscriptArtifact(leaf.harnessTranscript, context.blobs)
            expect(artifact?.binding?.node?.nodeId).toBe(leaf.id)
            expect(artifact?.files[0]?.content).toContain('actual-native-file-canary')
          } else {
            expect(leaf.harnessTranscript).toMatchObject({
              status: 'unavailable',
              reason: mode === 'default-reader' ? 'unsupported-environment' : 'capture-failed',
            })
            if (mode !== 'mismatched-binding') expect(calls).toHaveLength(0)
          }
          expect(
            (await readFile(join(fixture.directory, 'native-capture-launches.jsonl'), 'utf8'))
              .trim()
              .split('\n'),
          ).toHaveLength(1)
        } finally {
          await fixture.close()
        }
      },
      60000,
    )
    it.each([
      { kind: 'model', code: 'request-rejected', providerCode: 'MODEL_NOT_FOUND', exitCode: 7 },
      { kind: 'auth', code: 'credential-refused', providerCode: 'SEAT_NOT_LOGGED_IN', exitCode: 9 },
    ])(
      'preserves $kind refusal through result, durable journals and cold readers',
      async (scenario) => {
        const fixture = await paired(scenario.kind)
        const runDir = join(fixture.directory, 'runtime')
        const runId = `native-${scenario.kind}`
        try {
          const result = await superviseGraphPursuit(graph, {
            backend: fixture.backend,
            runDir,
            runId,
            pursuitId: runId,
            perWorker: { maxIterations: 1, maxTokens: 1000 },
            driverRetry: { enabled: false },
          })
          expect(result.result.result).toMatchObject({
            kind: 'no-winner',
            reason: 'all-children-down',
          })
          const node = result.result.result.tree.nodes.find(
            (node) => node.label === 'native-worker',
          )
          expect(node, JSON.stringify(result.result)).toBeDefined()
          const failure = node!.failure
          expect(failure).toMatchObject({
            code: scenario.code,
            owner: 'caller',
            providerCode: scenario.providerCode,
          })
          expect(failure?.providerCode).not.toBe('config')
          expect(failure).not.toHaveProperty('fixCommand')
          expect(
            JSON.parse(await readFile(join(fixture.directory, 'native-exit.json'), 'utf8')),
          ).toMatchObject({ exitCode: scenario.exitCode })
          const journal = new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl'))
          const events = await journal.loadTree(runId)
          if (!events) throw new Error('actual Bridge execution produced no Runtime journal')
          expect(
            events.find((event) => event.id === node!.id && event.kind === 'settled'),
          ).toMatchObject({ failure })
          const replay = await replaySpawnTree(
            journal,
            new FileResultBlobStore(join(runDir, 'blobs')),
            runId,
          )
          expect(replay.find((settled) => settled.handle.id === node!.id)).toMatchObject({
            kind: 'down',
            failure,
          })
          expect(
            materializeTreeView(events).nodes.find((recorded) => recorded.id === node!.id)?.failure,
          ).toEqual(failure)
          const observer = new FileObserverJournal(result.observerPath, runId)
          expect(
            projectPursuit(await observer.read()).nodes.find((recorded) => recorded.id === node!.id)
              ?.failure,
          ).toEqual(failure)
          expect(
            result.pursuit.nodes.find((recorded) => recorded.id === node!.id)?.failure,
          ).toEqual(failure)
          const persisted = JSON.parse(await readFile(result.settlePath, 'utf8'))
          expect(
            persisted.tree.nodes.find((recorded: { id: string }) => recorded.id === node!.id)
              .failure,
          ).toEqual(failure)
          // Re-persist actual execution history in the supported pre-field format. A reason alone
          // remains unknown; no native diagnosis is reconstructed by reading its prose.
          const legacy = new FileSpawnJournal(join(fixture.directory, 'legacy.jsonl'))
          await legacy.beginTree(runId, new Date().toISOString())
          for (const event of events) {
            if (event.kind === 'settled' || event.kind === 'cancelled') {
              const { failure: _failure, infra: _infra, ...old } = event
              await legacy.appendEvent(runId, old)
            } else await legacy.appendEvent(runId, event)
          }
          const old = await replaySpawnTree(
            legacy,
            new FileResultBlobStore(join(runDir, 'blobs')),
            runId,
          )
          expect(old.find((settled) => settled.handle.id === node!.id)).toMatchObject({
            failure: { code: 'unknown', owner: 'unknown' },
          })
        } finally {
          await fixture.close()
        }
      },
      60000,
    )

    it('reads the same typed native refusal through protected HTTP tree and observe', async () => {
      const fixture = await paired('auth')
      const runId = 'native-http-reader'
      const journal = new FileSpawnJournal(join(fixture.directory, 'http-spawn.jsonl'))
      const blobs = new FileResultBlobStore(join(fixture.directory, 'http-blobs'))
      let checked = false
      let exercise: Promise<void> | undefined
      const root: Agent<unknown, unknown> = {
        name: 'native-reader-owner',
        async act(_task, scope) {
          const makeWorkerAgent = workerFromBackend(fixture.backend)
          const mcp = await serveCoordinationMcp({
            scope,
            blobs,
            makeWorkerAgent,
            perWorker: { maxIterations: 1, maxTokens: 1000 },
            toolNames: ['spawn_worker'],
            authentication: true,
            identity: { runId, actorId: scope.view.root },
          })
          try {
            exercise = (async () => {
              const spawned = scope.spawn(makeWorkerAgent(profile), 'Return the protocol result.', {
                label: 'native-worker',
                budget: { maxIterations: 1, maxTokens: 1000 },
              })
              if (!spawned.ok) throw new Error(`native spawn refused: ${spawned.reason}`)
              const settled = await scope.next()
              expect(settled).toMatchObject({
                kind: 'down',
                failure: { providerCode: 'SEAT_NOT_LOGGED_IN' },
              })
              if (settled?.kind !== 'down')
                throw new Error('native auth refusal did not settle down')
              const reader = await connectRemoteSupervisor({
                url: mcp.readOnly.url,
                protectedHeaders: mcp.readOnly.headers,
              })
              try {
                expect(
                  (await reader.tree()).nodes.find((node) => node.id === spawned.handle.id)
                    ?.failure,
                ).toEqual(settled.failure)
                expect((await reader.observe(spawned.handle.id)).agent.failure).toEqual(
                  settled.failure,
                )
                const denied = await fetch(mcp.control.url, {
                  method: 'POST',
                  headers: { ...mcp.readOnly.headers, 'content-type': 'application/json' },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
                })
                expect(denied.status).toBe(401)
                checked = true
              } finally {
                await reader.close()
              }
            })()
            await exercise
            return { checked }
          } finally {
            await mcp.close()
          }
        },
      }
      try {
        const result = await createSupervisor().run(
          root,
          {},
          { budget, runId, journal, blobs, executors: createExecutorRegistry() },
        )
        await exercise
        expect(checked, JSON.stringify(result)).toBe(true)
      } finally {
        await fixture.close()
      }
    }, 60000)

    it('keeps caller cancellation typed and confirms the native process is gone', async () => {
      const fixture = await paired('abort')
      const abort = new AbortController()
      let running: ReturnType<typeof superviseGraphPursuit> | undefined
      try {
        running = superviseGraphPursuit(graph, {
          backend: fixture.backend,
          runDir: join(fixture.directory, 'cancelled'),
          runId: 'native-cancelled',
          pursuitId: 'native-cancelled',
          signal: abort.signal,
          perWorker: { maxIterations: 1, maxTokens: 1000 },
          driverRetry: { enabled: false },
        })
        const pid = await waitForPid(fixture.directory)
        process.kill(pid, 0)
        abort.abort(new Error('integration caller cancellation'))
        const result = await running
        expect(
          result.result.result.tree.nodes.find((node) => node.label === 'native-worker')?.failure,
        ).toMatchObject({ code: 'aborted', owner: 'caller' })
        try {
          process.kill(pid, 0)
          throw new Error('cancelled native process is still alive')
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe('ESRCH')
        }
      } finally {
        abort.abort(new Error('integration cleanup'))
        await running?.catch(() => undefined)
        await fixture.close()
      }
    }, 60000)

    // Bridge settles its own path and Runtime settles the provider path, each with its own copy of
    // one rule. The same native messages through both hold the copies together.
    it('settles one final message the same way on the Bridge and the provider path', async () => {
      const fixture = await paired('ordinary')
      try {
        const provider = createCliBridgeProvider({
          baseUrl: fixture.backend.bridgeUrl,
          bearerToken: fixture.backend.bridgeBearer,
          defaultModel: 'claude-code/anthropic/protocol-fixture-model',
          // An open session holds one of the Bridge's four places, and every case starts another.
          closeNativeSessionsOnDestroy: true,
        })
        const backends = {
          bridge: fixture.backend,
          provider: {
            backend: 'provider' as const,
            provider,
            outputFormat: 'json' as const,
            defaults: { workspace: { cwd: { base: 'host' as const, path: fixture.directory } } },
          },
        }
        for (const [index, [rule, message, settles]] of finalJsonCases.entries()) {
          await writeFile(
            join(fixture.directory, 'native-case.json'),
            JSON.stringify({ kind: 'ordinary', result: message }),
          )
          const settled = await Promise.all(
            Object.entries(backends).map(async ([path, backend]) => {
              const runId = `final-json-${index}-${path}`
              const { result } = await runGraph(graph, {
                backend,
                runId,
                runDir: join(fixture.directory, runId),
                perWorker: { maxIterations: 2, maxTokens: 1000 },
                driverRetry: { enabled: false },
              })
              return result.kind === 'winner'
                ? (result.out as Record<string, unknown>)['native-worker']
                : undefined
            }),
          )
          // `response_format: json_object` names an object, so the Bridge refuses a list.
          expect(settled, rule).toEqual([Array.isArray(settles) ? undefined : settles, settles])
        }
      } finally {
        await fixture.close()
      }
    }, 240_000)

    // A session that stays open holds one of the Bridge's four places until it is closed.
    it('gives every agent in turn a place, after one that failed and one that was cancelled', async () => {
      const fixture = await paired('ordinary')
      try {
        const backend = {
          backend: 'provider' as const,
          provider: createCliBridgeProvider({
            baseUrl: fixture.backend.bridgeUrl,
            bearerToken: fixture.backend.bridgeBearer,
            defaultModel: 'claude-code/anthropic/protocol-fixture-model',
            closeNativeSessionsOnDestroy: true,
          }),
          outputFormat: 'json' as const,
          defaults: { workspace: { cwd: { base: 'host' as const, path: fixture.directory } } },
        }
        const answered = { kind: 'ordinary', result: '{"delivered":true}' }
        const turns = [answered, { kind: 'model' }, { kind: 'abort' }, answered, answered, answered]
        const endings: string[] = []
        for (const [index, turn] of turns.entries()) {
          await writeFile(join(fixture.directory, 'native-case.json'), JSON.stringify(turn))
          await rm(join(fixture.directory, 'native.pid'), { force: true })
          const abort = new AbortController()
          const runId = `place-${index}`
          const running = runGraph(graph, {
            backend,
            runId,
            runDir: join(fixture.directory, runId),
            signal: abort.signal,
            perWorker: { maxIterations: 1, maxTokens: 1000 },
            driverRetry: { enabled: false },
          })
          // Every agent starts its process, so none of them only waited for a place.
          const pid = await waitForPid(fixture.directory)
          if (turn.kind === 'abort') abort.abort(new Error('integration caller cancellation'))
          endings.push((await running).result.kind)
          expect(() => process.kill(pid, 0), `the process of turn ${index} is gone`).toThrow()
        }
        expect(endings).toEqual(['winner', 'no-winner', 'no-winner', 'winner', 'winner', 'winner'])
      } finally {
        await fixture.close()
      }
    }, 180_000)

    it('does not promote a worker-authored failure field into Runtime authority', async () => {
      const fixture = await paired('success')
      try {
        const result = await superviseGraphPursuit(graph, {
          backend: fixture.backend,
          runDir: join(fixture.directory, 'success'),
          runId: 'native-success',
          pursuitId: 'native-success',
          perWorker: { maxIterations: 1, maxTokens: 1000 },
          driverRetry: { enabled: false },
        })
        expect(result.result.result.kind).toBe('winner')
        expect(result.pursuit.runs.every((run) => run.failure === undefined)).toBe(true)
        expect(
          result.result.result.tree.nodes.find((node) => node.label === 'native-worker')?.failure,
        ).toBeUndefined()
      } finally {
        await fixture.close()
      }
    }, 60000)
  },
)

describe.skipIf(!bridgeEntry)(
  'Runtime subscription guard through a genuine native status process',
  () => {
    it.each(['not_authenticated', 'api_key_selected', 'subscription_unverified'] as const)(
      'preserves %s root refusal through HTTP/SSE, settle record and cold observer replay',
      async (cause) => {
        const fixture = await subscriptionPair(cause)
        const runId = `subscription-root-${cause}`
        try {
          const wire = await fixture.refusal()
          const result = await superviseGraphPursuit(rootedSubscriptionGraph, {
            backend: fixture.backend,
            driverBackend: fixture.backend,
            continuation: testContinuation({ deadline: Date.now() + budget.deadlineMs }),
            runDir: join(fixture.directory, 'runtime'),
            runId,
            pursuitId: runId,
            perWorker: { maxIterations: 1, maxTokens: 1000 },
            driverRetry: { enabled: false },
          })
          const terminal = result.result.result
          expect(terminal, JSON.stringify(terminal)).toMatchObject({
            kind: 'no-winner',
            reason: 'driver-failed',
          })
          if (terminal.kind !== 'no-winner' || terminal.reason !== 'driver-failed')
            throw new Error(
              `native root admission selected a different lifecycle outcome: ${JSON.stringify(terminal)}`,
            )
          const failure = terminal.error.failure
          expect(failure).toMatchObject({
            code: 'credential-refused',
            owner: 'caller',
            providerCode: 'subscription_required',
            remediation: wireRemediation(wire),
          })
          expect(failure).not.toHaveProperty('fixCommand')
          expect(terminal.tree.nodes.filter((node) => node.id !== terminal.tree.root)).toEqual([])
          expect(terminal.spentTotal).toMatchObject({ tokens: { input: 0, output: 0 }, usd: 0 })
          expect(terminal.spentTotal.tokensKnown).not.toBe(false)
          expect(terminal.spentTotal.usdKnown).not.toBe(false)
          const run = result.pursuit.runs.find((recorded) => recorded.runId === runId)
          expect(run).toMatchObject({ status: 'done', error: terminal.error.message, failure })
          const persisted = JSON.parse(await readFile(result.settlePath, 'utf8'))
          expect(persisted).toEqual(JSON.parse(JSON.stringify(terminal)))
          expect(persisted.error.failure).toEqual(failure)
          const cold = projectPursuit(
            await new FileObserverJournal(result.observerPath, runId).read(),
          )
          expect(cold.runs).toEqual(result.pursuit.runs)
          expect(cold.runs.find((recorded) => recorded.runId === runId)?.failure).toEqual(failure)
          await fixture.assertNoDispatch()
        } finally {
          await fixture.close()
        }
      },
      60000,
    )

    it('keeps the producer remedy on a settled child and protected HTTP tree/observe readers', async () => {
      const fixture = await subscriptionPair('api_key_selected')
      const runId = 'subscription-http-reader'
      const journal = new FileSpawnJournal(join(fixture.directory, 'http-spawn.jsonl'))
      const blobs = new FileResultBlobStore(join(fixture.directory, 'http-blobs'))
      let checked = false
      let exercise: Promise<void> | undefined
      try {
        const wire = await fixture.refusal()
        const root: Agent<unknown, unknown> = {
          name: 'subscription-reader-owner',
          async act(_task, scope) {
            const makeWorkerAgent = workerFromBackend(fixture.backend)
            const mcp = await serveCoordinationMcp({
              scope,
              blobs,
              makeWorkerAgent,
              perWorker: { maxIterations: 1, maxTokens: 1000 },
              toolNames: ['spawn_worker'],
              authentication: true,
              identity: { runId, actorId: scope.view.root },
            })
            try {
              exercise = (async () => {
                const spawned = scope.spawn(
                  makeWorkerAgent(subscriptionProfile),
                  'Admission must refuse before inference.',
                  {
                    label: 'native-worker',
                    budget: { maxIterations: 1, maxTokens: 1000 },
                  },
                )
                if (!spawned.ok) throw new Error(`native spawn refused: ${spawned.reason}`)
                const settled = await scope.next()
                expect(settled).toMatchObject({
                  kind: 'down',
                  failure: {
                    code: 'credential-refused',
                    providerCode: 'subscription_required',
                    remediation: wireRemediation(wire),
                  },
                })
                if (settled?.kind !== 'down')
                  throw new Error('native guard refusal did not settle down')
                const reader = await connectRemoteSupervisor({
                  url: mcp.readOnly.url,
                  protectedHeaders: mcp.readOnly.headers,
                })
                try {
                  expect(
                    (await reader.tree()).nodes.find((node) => node.id === spawned.handle.id)
                      ?.failure,
                  ).toEqual(settled.failure)
                  expect((await reader.observe(spawned.handle.id)).agent.failure).toEqual(
                    settled.failure,
                  )
                  checked = true
                } finally {
                  await reader.close()
                }
              })()
              await exercise
              return { checked }
            } finally {
              await mcp.close()
            }
          },
        }
        const result = await createSupervisor().run(
          root,
          {},
          {
            budget,
            runId,
            journal,
            blobs,
            executors: createExecutorRegistry(),
          },
        )
        await exercise
        expect(checked, JSON.stringify(result)).toBe(true)
        await fixture.assertNoDispatch()
      } finally {
        await fixture.close()
      }
    }, 60000)
  },
)

describe('bridge executor capacity refusals', () => {
  // The exact body cli-bridge emits for ExecutorSaturatedError (routes/chat-completions.ts):
  // counters are flat on the error, `executor` names the semaphore.
  const saturatedBody = JSON.stringify({
    error: {
      type: 'executor_saturated',
      capacity: true,
      provider_dispatch: 'not_started',
      status: 429,
      executor: 'host',
      in_flight: 4,
      max: 4,
      queued: 2,
      deadline_ms: 60000,
      retry_after_ms: 4000,
      message: 'host: acquire timeout after 60000ms (in_flight=4/4 queued=2)',
    },
  })

  it('labels a post-semaphore refusal as capacity, not a provider failure', () => {
    const decoded = bridgeUpstreamError(saturatedBody, 'bridgeExecutor', 429)
    expect(decoded).toMatchObject({
      status: 429,
      upstreamCode: 'executor_saturated',
      providerDispatch: 'not_started',
      capacity: true,
    })
    expect(decoded.message).toContain('bridge executor at capacity')
    expect(decoded.message).toContain('acquire timeout after 60000ms')
  })

  it('leaves ordinary upstream errors unlabeled', () => {
    const decoded = bridgeUpstreamError(
      JSON.stringify({ error: { type: 'not_configured', message: 'backend missing' } }),
      'bridgeExecutor',
      500,
    )
    expect(decoded.capacity).toBeUndefined()
    expect(decoded.message).not.toContain('capacity')
  })
})

it('exposes fixed identities without a new public snapshot kind and rejects a model-less date', () => {
  expect(canonicalObservedModelParts('anthropic/claude-sonnet-4-6')).toEqual({
    base: 'claude-sonnet-4-6',
    snapshot: 'claude-sonnet-4-6',
    fixed: true,
    canonical: 'claude-sonnet-4-6',
  })
  expect(observedModelHasSnapshot('openai/-2024-08-06')).toBe(false)
  expect(canonicalObservedModelParts('openai/-2024-08-06')).toBeUndefined()
})

/** One attempt whose stream named the model that served it. */
const reportedBy = (model: string) => ({
  observations: [model],
  providerReportedModels: [model],
})

describe.skipIf(!bridgeEntry)(
  'provider served-model evidence through an installed real Bridge server',
  () => {
    it.each([
      ['dated snapshot', 'fixture-model-20261028', 'fixture-model-20261028', 'known'],
      ['fixed Sonnet', 'claude-sonnet-4-6', 'claude-sonnet-4-6', 'known'],
      ['fixed Opus', 'claude-opus-4-6', 'claude-opus-4-6', 'known'],
      ['different family', 'claude-sonnet-4-6', 'claude-opus-4-6', 'conflict'],
      ['different fixed version', 'claude-sonnet-4-6', 'claude-sonnet-4-7', 'conflict'],
      ['appended date', 'claude-sonnet-4-6', 'claude-sonnet-4-6-20261112', 'conflict'],
      [
        'appended opaque token',
        'claude-sonnet-4-6',
        'claude-sonnet-4-6@claude-sonnet-4-6',
        'conflict',
      ],
      ['no native observation', 'claude-sonnet-4-6', undefined, 'missing'],
      ['moving pre-4.6 alias', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'missing'],
      ['opaque snapshot', 'fixture-model@releaseA', 'fixture-model@releaseA', 'known'],
      ['opaque case mismatch', 'fixture-model@releaseA', 'fixture-model@releasea', 'conflict'],
    ] as const)(
      'projects the native served identity through the provider and journal: %s',
      async (_label, requested, served, verdict) => {
        const fixture = await paired('served', { model: served })
        const servedProfile = { ...profile, model: { provider: 'anthropic', default: requested } }
        // Tap the real HTTP reads to distinguish native evidence from the request's route metadata.
        const reads: Promise<unknown>[] = []
        const bodies: string[] = []
        const tap: typeof fetch = async (input, init) => {
          const response = await fetch(input, init)
          if (!response.body) return response
          const [own, copy] = response.body.tee()
          const read = new Response(copy).text().catch(() => '')
          reads.push(read.then((text) => bodies.push(text)))
          return new Response(own, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          })
        }
        const worker = providerIdentityWorker(fixture, requested, tap)
        const root: Agent<unknown, unknown> = {
          name: 'served-owner',
          act: async (_task, scope) => {
            const child = scope.spawn(worker, 'Return the protocol fixture result.', {
              key: 'only',
              label: 'native-worker',
              budget: { maxIterations: 2, maxTokens: 1000 },
            })
            if (!child.ok) throw new Error('native worker was not admitted')
            const settled = await scope.next()
            if (settled?.kind !== 'done') throw new Error('native worker did not settle')
            return settled.out
          },
        }
        const runId = 'provider-served-model'
        const context = createFileRunContext(join(fixture.directory, 'served-run'))
        try {
          const result = await createSupervisor<unknown, unknown>().run(root, 'served-task', {
            ...context,
            runId,
            budget,
            rootIdentity: {
              profileDigest: canonicalCandidateDigest({ name: root.name }),
              taskDigest: canonicalCandidateDigest('served-task'),
            },
          })
          expect(result.kind).toBe('winner')
          const events = (await context.journal.loadTree(runId)) ?? []
          const leaf = events.find((event) => event.kind === 'settled' && event.id !== runId)
          if (leaf?.kind !== 'settled') throw new Error('native child has no Scope settlement')
          const forest = await loadSpawnForest(context.journal, runId)
          const aggregate = aggregateProviderModelEvidence(forest)
          const expectedSnapshot =
            served && observedModelHasSnapshot(served) ? served : 'gpt-4o-2024-08-06'
          const roster = aggregateProviderModelRosterEvidence(forest, [expectedSnapshot])
          const dispatchIdentity = supervisedTreeModelForDispatch(
            { ...result, providerModel: aggregate },
            servedProfile,
          )
          if (verdict === 'known') {
            expect(leaf.providerModel).toEqual({
              status: 'known',
              attempts: [reportedBy(served!)],
              models: [served],
            })
            expect(aggregate).toMatchObject({ status: 'known', models: [served] })
            expect(roster).toMatchObject({
              status: 'known',
              attempts: [{ treeRoot: runId, nodeId: leaf.id, observations: [served] }],
            })
            expect(dispatchIdentity).toEqual({ kind: 'known', model: served })
            expect(modelHasSnapshot(served!)).toBe(true)
            if (served === 'claude-sonnet-4-6' || served === 'claude-opus-4-6') {
              expect(canonicalObservedModelParts(`anthropic/${served}`)).toEqual({
                base: served,
                snapshot: served,
                fixed: true,
                canonical: served,
              })
              expect(mergeObservedModelIdentity(served, `${served}@${served}`)).toBeUndefined()
              expect(mergeObservedModelIdentity(served, `${served}-20261112`)).toBeUndefined()
            }
          } else {
            const expected = { status: 'unknown', reason: `provider-model-${verdict}` }
            expect(leaf.providerModel).toMatchObject(expected)
            expect(aggregate).toMatchObject(expected)
            expect(roster).toMatchObject(expected)
            expect(dispatchIdentity).toEqual({ kind: 'unknown' })
          }
          await Promise.race([Promise.allSettled(reads), sleep(2000)])
          const frames = bodies.flatMap((body) =>
            body
              .split('\n')
              .filter((line) => line.startsWith('data: {'))
              .map((line) => JSON.parse(line.slice(6))),
          )
          expect(frames.length).toBeGreaterThan(0)
          expect([...new Set(servedModelsIn(frames))]).toEqual(served === undefined ? [] : [served])
        } finally {
          await fixture.close()
        }
      },
      60000,
    )

    it.each([
      [
        'equivalent numeric dates',
        ['gpt-4o-2024-08-06', 'gpt-4o-20240806'],
        ['gpt-4o', 'gpt-4o'],
        'known',
      ],
      [
        'a date and an opaque token',
        ['gpt-4o-2024-08-06', 'gpt-4o@2024-08-06'],
        ['gpt-4o', 'gpt-4o'],
        'conflict',
      ],
      [
        'different authored worker models',
        ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'],
        ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'],
        'conflict',
      ],
    ] as const)(
      'preserves %s across independently known children and cold journal reduction',
      async (_label, models, requested, verdict) => {
        const fixtures: Awaited<ReturnType<typeof paired>>[] = []
        try {
          for (const model of models) fixtures.push(await paired('served', { model }))
          const runId = 'provider-served-model-replay'
          const runDir = join(fixtures[0]!.directory, 'served-run')
          const context = createFileRunContext(runDir)
          const root: Agent<unknown, unknown> = {
            name: 'served-replay-owner',
            act: async (_task, scope) => {
              for (const [index, fixture] of fixtures.entries()) {
                const child = scope.spawn(
                  providerIdentityWorker(fixture, requested[index]!),
                  'Return the protocol fixture result.',
                  { key: `child-${index}`, budget: { maxIterations: 2, maxTokens: 1000 } },
                )
                if (!child.ok) throw new Error('native worker was not admitted')
                const settled = await scope.next()
                if (settled?.kind !== 'done') throw new Error('native worker did not settle')
              }
              return true
            },
          }
          const result = await createSupervisor<unknown, unknown>().run(root, 'served-task', {
            ...context,
            runId,
            budget,
            rootIdentity: {
              profileDigest: canonicalCandidateDigest({ name: root.name }),
              taskDigest: canonicalCandidateDigest('served-task'),
            },
          })
          expect(result.kind).toBe('winner')
          const retained = await context.journal.loadTree(runId)
          const children = retained?.filter(
            (event) => event.kind === 'settled' && event.id !== runId,
          )
          expect(children?.map((event) => event.providerModel)).toEqual(
            models.map((model) => ({
              status: 'known',
              attempts: [reportedBy(model)],
              models: [model],
            })),
          )
          const cold = createFileRunContext(runDir)
          const forest = await loadSpawnForest(cold.journal, runId)
          const aggregate = aggregateProviderModelEvidence(forest)
          expect(aggregate).toEqual({
            status: verdict === 'known' ? 'known' : 'unknown',
            ...(verdict === 'conflict' ? { reason: 'provider-model-conflict' } : {}),
            attempts: models.map(reportedBy),
            models,
          })
          expect(
            supervisedTreeModelForDispatch({ ...result, providerModel: aggregate }, profile),
          ).toEqual(
            verdict === 'known'
              ? { kind: 'known', model: models[0] }
              : {
                  kind: 'mixed',
                  models: models
                    .map((model) => canonicalObservedModelParts(model)!.canonical)
                    .sort(),
                },
          )
          expect(aggregateProviderModelRosterEvidence(forest, models)).toEqual({
            status: 'known',
            attempts: children?.map(({ id }, index) => ({
              treeRoot: runId,
              nodeId: id,
              ...reportedBy(models[index]!),
            })),
            models,
          })
          expect(aggregateProviderModelRosterEvidence(forest, [models[0]])).toMatchObject(
            verdict === 'known'
              ? { status: 'known' }
              : { status: 'unknown', reason: 'provider-model-conflict' },
          )
          expect(await cold.journal.loadTree(runId)).toEqual(retained)
        } finally {
          await Promise.all(fixtures.map((fixture) => fixture.close()))
        }
      },
      60000,
    )
  },
)
