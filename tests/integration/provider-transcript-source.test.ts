import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import {
  type AgentExactRunControlRef,
  type AgentRunCancellationRequest,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { readOpenCodeSessionExport } from '@tangle-network/harness-sessions'
import { expect, it } from 'vitest'
import { sha256 } from '../../src/content-digest'
import { createFileRunContext, createSupervisor } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  captureBoundHarnessTranscript,
  type HarnessTranscriptArtifact,
  type HarnessTranscriptEvidence,
  harnessTranscriptArtifact,
} from '../../src/runtime/harness-transcript'
import { readHarnessTranscriptSessions } from '../../src/runtime/harness-transcript-sessions'
import { serveTopWeb } from '../../src/tui/top-web'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const execute = promisify(execFile)

// The portable provider runs a real native process and reads its durable files. No model,
// remote allocation, mocked filesystem, or scripted executor stands in for execution.
// `family` is a Tangle box's own layout: the sidecar's session record and an `opencode` whose store
// holds the agent's session and its subagents'.
it.each([
  [0, false, false, false, 'none'],
  [7, false, false, false, 'none'],
  [0, true, false, false, 'none'],
  [0, false, true, false, 'none'],
  [0, false, false, true, 'none'],
  [0, false, false, false, 'whole'],
  [7, false, false, false, 'whole'],
  [0, false, false, false, 'subagent missing'],
  [0, false, false, false, 'subagent unrecorded'],
] as const)(
  'retains exact dispatch provenance after native exit %i (repair: %s, trusted capture: %s, keyless: %s, native family: %s)',
  async (exitCode, repairCapture, trustedCapture, keyless, family) => {
    const directory = await mkdtemp(join(tmpdir(), 'provider-transcript-source-'))
    try {
      const home = join(directory, 'home')
      const bin = join(directory, 'bin')
      await mkdir(home)
      await mkdir(bin)
      const path = `${bin}:${process.env.PATH}`
      const worker = join(directory, 'worker.cjs')
      await writeFile(
        worker,
        `const fs = require('node:fs');
const path = require('node:path');
const ref = JSON.parse(process.argv[2]);
const code = Number(process.argv[3]);
const root = path.join(process.env.HOME, '.opencode/sessions');
fs.mkdirSync(root, {recursive:true});
fs.writeFileSync(path.join(root, 'native.json'), JSON.stringify({id:'native-proof', text:'stored native work'}));
const family = process.argv[4];
if (family !== 'none') {
  const runtimeHome = path.join(process.env.HOME, '.sidecar/homes/abc');
  const store = path.join(runtimeHome, '.local/share/opencode');
  fs.mkdirSync(store, {recursive:true});
  fs.writeFileSync(path.join(store, 'opencode.db'), 'sqlite');
  fs.writeFileSync(path.join(root, ref.sessionId+'.json'), JSON.stringify({id:ref.sessionId, providerSessionId:'ses_root', providerSessionHome:runtimeHome}, null, 2));
  const messages = path.join(process.env.HOME, '.opencode/messages', ref.sessionId);
  fs.mkdirSync(messages, {recursive:true});
  fs.writeFileSync(path.join(messages, 'm1.json'), JSON.stringify({error:'Subagent failed (task_id: ses_child)'}));
  const session = (id, parentID, part) => fs.writeFileSync(path.join(store, id+'.json'), JSON.stringify({info:{id, ...(parentID ? {parentID} : {}), directory:process.cwd(), time:{created:1, updated:2}}, messages:[{info:{id:'msg_'+id, sessionID:id, role:'assistant', providerID:'native', modelID:'native-model', time:{created:1, completed:2}}, parts:[{id:'prt_'+id, sessionID:id, messageID:'msg_'+id, ...part}]}]}));
  const recorded = family !== 'subagent unrecorded';
  session('ses_root', undefined, recorded
    ? {type:'tool', tool:'task', callID:'call_1', state:{status:'completed', input:{}, output:'delegated', title:'task', metadata:{sessionId:'ses_child'}, time:{start:1, end:2}}}
    : {type:'text', text:'root native work'});
  if (family !== 'subagent missing') session('ses_child', 'ses_root', {type:'text', text:'subagent native work'});
}
const event = {id:'native-result', type:'result', data:{...ref, sequence:1, occurredAt:new Date().toISOString(), success:code===0, finalText:'native work', ...(code ? {error:'native exit '+code, errorCode:'NATIVE_EXIT'} : {})}};
fs.writeFileSync('events.json', JSON.stringify([event]));
process.exitCode = code;
`,
      )
      await writeFile(
        join(bin, 'opencode'),
        '#!/bin/sh\n[ "$1" = export ] && exec cat "$XDG_DATA_HOME/opencode/$2.json"\nexit 2\n',
        { mode: 0o755 },
      )
      let controlRef: AgentExactRunControlRef | undefined
      let nativeExit: number | undefined
      let events: AgentEnvironmentEvent[] = []
      let repairing = false
      let dispatches = 0
      const profile = testAgentProfile(
        'native-proof',
        keyless
          ? {
              model: {
                provider: 'opencode',
                default: 'hy4-flash-free',
                metadata: { credentialSource: 'free' },
              },
            }
          : undefined,
      )
      const provider: AgentEnvironmentProvider = {
        name: 'native-process',
        capabilities: durableRetainedProvider(join(directory, 'unused.json')).capabilities,
        async create() {
          return environment
        },
        async get(id) {
          // A lookup has the same control coordinates, but did not start the native process.
          return id === environment.id ? { ...environment } : null
        },
      }
      const environment: AgentEnvironment = {
        id: 'native-environment',
        provider: provider.name,
        status: async () => 'running',
        async *stream() {
          yield* []
          throw new Error('retained dispatch must own execution')
        },
        async dispatch(input) {
          dispatches += 1
          if (keyless) expect(input.profile).toEqual(profile)
          if (!input.sessionId || !input.executionId || !input.turnId)
            throw new Error('Runtime omitted retained coordinates')
          controlRef = {
            provider: provider.name,
            environmentId: environment.id,
            sessionId: input.sessionId,
            executionId: input.executionId,
            runId: input.turnId,
            requestDigest: canonicalCandidateDigest({ prompt: input.prompt, turnId: input.turnId }),
          }
          try {
            await execute(
              process.execPath,
              [worker, JSON.stringify(controlRef), String(exitCode), family],
              {
                cwd: directory,
                env: { PATH: path, HOME: home },
              },
            )
            nativeExit = 0
          } catch (error) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== exitCode)
              throw error
            nativeExit = exitCode
          }
          events = JSON.parse(await readFile(join(directory, 'events.json'), 'utf8'))
          return { id: controlRef.sessionId, provider: provider.name, controlRef }
        },
        session(id) {
          if (!controlRef || id !== controlRef.sessionId) throw new Error('unknown native session')
          const ref = controlRef
          const result = async () => ({
            text: String(events[0]?.data.finalText),
            success: nativeExit === 0,
            sessionId: id,
            metadata: { ...ref },
          })
          return {
            id,
            controlRef: ref,
            status: async () => 'completed',
            async *events() {
              yield* events
            },
            result,
            prompt: result,
            async cancelRun(request: AgentRunCancellationRequest) {
              expect(request.run).toEqual(ref)
              if (nativeExit === undefined) throw new Error('native process has not exited')
              return {
                operationId: request.operationId,
                requestDigest: request.requestDigest,
                run: ref,
                status: 'accepted',
                effect: 'not_live',
              }
            },
            async cancel() {
              throw new Error('completed native execution must not be cancelled')
            },
          }
        },
        async read(path) {
          if (repairCapture && !repairing) throw new Error('temporary transcript read failure')
          return readFile(path, 'utf8')
        },
        async exec(command) {
          const { stdout, stderr } = await execute('/bin/sh', ['-c', command], {
            cwd: directory,
            env: { PATH: path, HOME: home },
          })
          return { stdout, stderr, exitCode: 0 }
        },
        async destroy() {
          if (this !== environment) return
          if (repairCapture) {
            const journal = (await context.journal.loadTree(runId))!
            const last = journal.filter((event) => event.kind === 'execution-evidence').at(-1)
            if (last?.kind !== 'execution-evidence') throw new Error('repair evidence missing')
            expect(await context.blobs.get(last.outRef)).toMatchObject({
              harnessTranscript: { status: 'available' },
            })
          }
          await rm(home, { recursive: true })
        },
      }
      const context = createFileRunContext(join(directory, 'run'))
      const runId = `native-source-${exitCode}${trustedCapture ? '-captured' : ''}`
      const createExecutor = providerAsExecutor(provider, {
        ...(trustedCapture
          ? {
              defaults: { workspace: { cwd: { base: 'host' as const, path: directory } } },
              harnessTranscript: (request) =>
                captureBoundHarnessTranscript({
                  harness: request.harness,
                  nativeSessionId: 'native-proof',
                  binding: {
                    kind: 'provider',
                    controlRef: request.controlRef,
                    sessionId: request.sessionId,
                    nativeSessionId: 'native-proof',
                    profileDigest: request.profileDigest,
                    node: request.node,
                    runs: request.runs,
                  },
                  files: [{ path: 'native.json', nativeSessionId: 'native-proof' }],
                  read: () => readFile(join(home, '.opencode/sessions/native.json')),
                  parse: (text) => ({
                    nativeSessionId: JSON.parse(text).id,
                    children: [],
                    integrity: { truncated: false, unparsedRecords: 0, gaps: [] },
                  }),
                  signal: request.signal,
                }),
            }
          : {}),
        ...(repairCapture
          ? {
              validator: {
                async validate() {
                  throw new Error('validation transport failed')
                },
              },
            }
          : {}),
      })
      let executor: ReturnType<typeof createExecutor> | undefined
      await createSupervisor().run(
        {
          name: 'root',
          async act(_task, scope) {
            const spawn = scope.spawn(
              {
                name: 'native-proof',
                async act() {
                  throw new Error('the provider owns execution')
                },
                executorSpec: {
                  profile,
                  harness: null,
                  executorFactory: (spec, ctx) => {
                    executor = createExecutor(spec, ctx)
                    return executor
                  },
                },
              },
              'perform native work',
              { budget: { maxIterations: 1, maxTokens: 100 } },
            )
            expect(spawn.ok).toBe(true)
            await scope.next()
            return 'observed'
          },
        },
        null,
        {
          ...context,
          runId,
          rootIdentity: {
            profileDigest: canonicalCandidateDigest({ name: 'root' }),
            taskDigest: canonicalCandidateDigest(null),
          },
          workerSlots: 1,
          retainedAtSettlement: 'keep',
          budget: { maxIterations: 2, maxTokens: 200 },
        },
      )
      const journal = (await context.journal.loadTree(runId))!
      expect(nativeExit, JSON.stringify(journal)).toBe(exitCode)
      const dispatch = journal.find(
        (event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
      )
      if (dispatch?.kind !== 'execution-admitted' || dispatch.admission.phase !== 'dispatched')
        throw new Error(`native dispatch missing: ${JSON.stringify(journal)}`)
      expect(dispatch.admission.controlRef).toEqual(controlRef)
      const terminal = journal.find(
        (event) =>
          (event.kind === 'settled' || event.kind === 'reconciled') && event.id === `${runId}:s0`,
      )
      if (
        (terminal?.kind !== 'settled' && terminal?.kind !== 'reconciled') ||
        !terminal.harnessTranscript
      )
        throw new Error(`native settlement missing: ${JSON.stringify(journal)}`)
      if (keyless) {
        expect(terminal.spent).toMatchObject({ usd: 0, usdKnown: false })
        expect(terminal.spent).not.toHaveProperty('usdEstimated')
      }
      let receipt = terminal.harnessTranscript
      if (repairCapture) {
        expect(receipt.status).toBe('unavailable')
        repairing = true
        await expect(executor!.releaseRetained!(new AbortController().signal)).resolves.toEqual([
          expect.objectContaining({ destroyed: true }),
        ])
        const repaired = (await context.journal.loadTree(runId))!
        const captures = (await Promise.all(
          repaired
            .filter((event) => event.kind === 'execution-evidence')
            .map((event) => context.blobs.get(event.outRef)),
        )) as Array<{ harnessTranscript: HarnessTranscriptEvidence; outRef?: string }>
        expect(captures.map((capture) => capture.harnessTranscript.status)).toEqual([
          'unavailable',
          'available',
        ])
        expect(captures.every((capture) => !Object.hasOwn(capture, 'outRef'))).toBe(true)
        receipt = captures.at(-1)!.harnessTranscript
      }
      expect(dispatches).toBe(1)
      await expect(access(home)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(receipt.status).toBe('available')
      if (trustedCapture) {
        // `tangle top` must read the provider-bound capture, not refuse it as a Bridge binding.
        expect((await harnessTranscriptArtifact(receipt, context.blobs))?.binding).toMatchObject({
          kind: 'provider',
          controlRef,
        })
        const assets = join(directory, 'assets')
        await mkdir(assets)
        await writeFile(join(assets, 'workspace-viewer.js'), 'export {};')
        await writeFile(join(assets, 'styles.css'), 'body { color: black; }')
        const content = await readFile(join(directory, 'events.json'), 'utf8')
        await rm(join(directory, 'events.json'))
        const entry = {
          path: 'events.json',
          byteLength: Buffer.byteLength(content),
          sha256: `sha256:${sha256(content)}`,
        }
        const web = await serveTopWeb({
          roots: [join(directory, 'run')],
          assets,
          readWorkspace: async ({ workerId, filePath }) => {
            if (workerId !== `${runId}:s0`) return
            return filePath
              ? { file: { ...entry, content } }
              : { files: { scope: 'workspace', complete: true, entries: [entry] } }
          },
          readSessions: async (artifact) =>
            artifact.files.map((file) => {
              const native = JSON.parse(file.content)
              return {
                nativeSessionId: native.id,
                messages: [
                  {
                    id: 'native-text',
                    at: '2026-01-01T00:00:00.000Z',
                    role: 'assistant',
                    parts: [{ type: 'text', text: native.text }],
                  },
                ],
                toolCalls: [],
              }
            }),
        })
        try {
          const agent = `${web.url}api/top/agents/0/${runId}/${encodeURIComponent(`${runId}:s0`)}`
          const { coverage, files } = await (await fetch(agent)).json()
          expect(coverage.status, JSON.stringify(coverage)).not.toBe('missing')
          expect(coverage.code).not.toBe('source-mismatch')
          expect(String(coverage.reason)).not.toMatch(/malformed|execution does not match/)
          expect(await (await fetch(`${agent}/stream`)).text()).toContain('stored native work')
          expect(files.entries).toEqual([entry])
          expect(await (await fetch(`${agent}/file?path=events.json`)).json()).toEqual({
            file: { ...entry, content },
          })
        } finally {
          await web.close()
        }
        return
      }
      if (family === 'whole') {
        // The journal's dispatch and the artifact name the same node, session and execution, so a
        // reader needs only the artifact, and another node's reader is refused.
        const attempt = journal.flatMap((event) =>
          event.kind === 'execution-bound' && event.id === terminal.id
            ? [event.binding.attemptId]
            : event.kind === 'spawned' && event.id === terminal.id
              ? [event.attemptId]
              : [],
        )
        const node = { rootId: runId, nodeId: `${runId}:s0`, attemptId: String(attempt.at(-1)) }
        const expected = {
          node,
          controlRef,
          profileDigest: canonicalAgentProfileDigest(profile),
          readSessions: async (artifact: HarnessTranscriptArtifact) =>
            artifact.files
              .filter((file) => file.path.includes('/opencode/export/'))
              .map((file) =>
                readOpenCodeSessionExport(file.content, {
                  nativeSessionId: basename(file.path, '.json'),
                }),
              ),
        }
        const read = await readHarnessTranscriptSessions(receipt, context.blobs, expected)
        if (!read.succeeded) throw new Error(read.error)
        expect(read.value.sessions.map((session) => session.nativeSessionId)).toEqual([
          'ses_root',
          'ses_child',
        ])
        expect(JSON.stringify(read.value.sessions)).toContain('subagent native work')
        // Named on `source`, where every released reader already looks for a whole capture. A
        // `binding` would claim that a trusted capture port named the session.
        const whole = await harnessTranscriptArtifact(receipt, context.blobs)
        expect(whole?.binding).toBeUndefined()
        expect(whole?.source).toMatchObject({
          controlRef,
          node,
          environmentId: environment.id,
          providerSessionId: controlRef!.sessionId,
          nativeSessionId: 'ses_root',
          coverageComplete: true,
        })
        // The sidecar's records of this session stay beside the exports; another session's do not.
        expect(whole?.files.map((file) => basename(file.path)).sort()).toEqual(
          ['m1.json', `${controlRef!.sessionId}.json`, 'ses_child.json', 'ses_root.json'].sort(),
        )
        for (const other of [
          { node: { ...node, nodeId: `${runId}:s1` } },
          { controlRef: { ...controlRef!, executionId: 'another-execution' } },
        ])
          expect(
            await readHarnessTranscriptSessions(receipt, context.blobs, { ...expected, ...other }),
          ).toMatchObject({ succeeded: false })
        return
      }
      expect(receipt).not.toMatchObject({ coverageComplete: true })
      // Readers have only the durable blob and journal; the original native files are gone.
      const artifact = await harnessTranscriptArtifact(receipt, context.blobs)
      expect(artifact?.source).toMatchObject({
        controlRef,
        node: { rootId: runId, parentId: runId, nodeId: `${runId}:s0` },
        environmentId: environment.id,
        profileDigest: canonicalAgentProfileDigest(profile),
        providerSessionId: controlRef!.sessionId,
        nativeSessionId: null,
        coverageComplete: false,
      })
      const bound = journal.find(
        (event) => event.kind === 'execution-bound' && event.id === terminal.id,
      )
      const spawned = journal.find((event) => event.kind === 'spawned' && event.id === terminal.id)
      const attemptId =
        bound?.kind === 'execution-bound'
          ? bound.binding.attemptId
          : spawned?.kind === 'spawned'
            ? spawned.attemptId
            : undefined
      expect(attemptId).toBeTypeOf('string')
      expect(artifact?.source?.node?.attemptId).toBe(attemptId)
      expect(
        artifact?.files.some(
          (file) => 'content' in file && file.content.includes('stored native work'),
        ),
      ).toBe(true)
      expect(artifact?.binding).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)
