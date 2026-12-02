import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentProfile, canonicalAgentProfileDigest } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { createFileRunContext, supervise } from '../../src/runtime/index'
import { testContinuation } from '../helpers/continuation'

// The qualifier supplies the PUBLIC entry of the installed, exact cli-bridge artifact named in
// runtime-failure-bridge.md. Bridge routes a jailed native's coordination call only on Linux bwrap.
const bridgeEntry = process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY
const coordinationEnv = 'AGENT_RUNTIME_COORDINATION_TOKEN'
const { createCliBridgeProvider } = (await import(
  process.env.CLI_BRIDGE_PROVIDER_MODULE ?? '@tangle-network/agent-provider-cli-bridge'
)) as typeof import('@tangle-network/agent-provider-cli-bridge')
const bwrap =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true']).status === 0
interface JailedBridge {
  loadConfig(env: Record<string, string>): Record<string, unknown>
  startServer(options: {
    config: Record<string, unknown>
    handleSignals: false
    quiet: true
  }): Promise<{
    url: string
    close(): Promise<void>
    registerCoordinationEndpoint(input: {
      runId: string
      actorId: string
      url: string
      signal: AbortSignal
    }): () => void
  }>
}

// Disposable native protocol inside the jail, never a model client: it makes the one coordination
// call the materialized MCP config names, records the answer, then ends the turn.
const native = String.raw`
const fs=require('node:fs')
const {once}=require('node:events')
const {createInterface}=require('node:readline')
if(process.argv.includes('--version')){process.stdout.write('native-protocol-fixture 1\n');process.exit(0)}
const event=(value)=>process.stdout.write(JSON.stringify(value)+'\n')
;(async()=>{
 const schemaFlag=process.argv.indexOf('--json-schema')
 const schema=schemaFlag<0?null:JSON.parse(process.argv[schemaFlag+1])
 if (schema!==null) {
  // In the retained protocol Claude receives one JSON line while stdin stays open.
  const reader=createInterface({input:process.stdin})
  const [line]=await once(reader,'line')
  reader.close()
  const command=JSON.parse(line)
  event({type:'command_lifecycle',command_uuid:command.uuid,state:'started'})
 }
 const servers=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config')+1],'utf8')).mcpServers
 const server=servers['agent-runtime-coordination']
 const response=await fetch(server.url,{method:'POST',headers:{...server.headers,'content-type':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'submit_result',arguments:{result:{answer:42}}}})})
 const authorization=Object.keys(server.headers??{}).some((name)=>name.toLowerCase()==='authorization')
 fs.writeFileSync('coordination-call.json',JSON.stringify({url:server.url,authorization,status:response.status,reply:await response.text(),schema}))
 const output={answer:42}
 const text=JSON.stringify(output)
 event({type:'system',subtype:'init',session_id:'jailed-coordination',model:'protocol-fixture-model'})
 event({type:'assistant',message:{id:'answer',content:[{type:'text',text}]}})
 event({type:'result',subtype:'success',session_id:'jailed-coordination',result:text,
  ...(schema===null?{}:{structured_output:output}),is_error:false,usage:{input_tokens:0,output_tokens:0},total_cost_usd:0})
 if (schema!==null) process.stdin.resume()
})().catch((error)=>{process.stderr.write(String(error)+'\n');process.exitCode=1})
`

describe.skipIf(!bridgeEntry || !bwrap)('Runtime coordination through a jailed real Bridge', () => {
  it.each(['bridge', 'provider'] as const)(
    'runs a %s-backed driver with its jailed coordination attachment',
    async (backendKind) => {
      const bridge = (await import(/* @vite-ignore */ bridgeEntry!)) as JailedBridge
      const directory = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bridge-jail-')))
      const workspace = join(directory, 'workspace')
      await mkdir(workspace)
      const executable = join(workspace, 'native.cjs')
      await writeFile(executable, `#!${process.execPath}\n${native}`, { mode: 0o700 })
      const bearer = 'disposable-jailed-bridge-token'
      const server = await bridge.startServer({
        config: {
          ...bridge.loadConfig({
            BRIDGE_HOST: '127.0.0.1',
            BRIDGE_DATA_DIR: join(directory, 'bridge'),
            BRIDGE_BACKENDS: 'claude',
            BRIDGE_BEARER: bearer,
            BRIDGE_RAW_CAPTURE_DIR: join(directory, 'capture'),
            BRIDGE_TRACE: 'off',
            CLAUDE_BIN: executable,
            BRIDGE_JAIL_MODE: 'fs-jail',
            BRIDGE_JAIL_FALLBACK: 'deny',
            BRIDGE_JAIL_NETWORK: 'none',
          }),
          port: 0,
        },
        handleSignals: false,
        quiet: true,
      })
      let listener: string | undefined
      const runId = 'jailed-coordination-root'
      const runDir = join(directory, 'run')
      const outputSchema = {
        type: 'object' as const,
        required: ['answer'],
        properties: { answer: { type: 'number' } },
        additionalProperties: false,
      }
      const profile: AgentProfile = {
        name: 'jailed-root',
        harness: 'claude-code',
        model: { provider: 'anthropic', default: 'protocol-fixture-model' },
        prompt: { systemPrompt: 'Run the disposable native protocol fixture.' },
        tools: { agent_runtime_coordination_submit_result: true },
        ...(backendKind === 'provider' ? { outputSchema } : {}),
      }
      let sessionPath = ''
      let sessionSchema: unknown
      let sessionContainsBearer = false
      let coordinationBearer = ''
      let providerRunId = ''
      const backend =
        backendKind === 'provider'
          ? {
              backend: 'provider' as const,
              provider: createCliBridgeProvider({
                baseUrl: server.url,
                bearerToken: bearer,
                defaultModel: 'claude-code/anthropic/protocol-fixture-model',
                fetch: async (input, init) => {
                  if (init?.method === 'POST' && typeof init.body === 'string') {
                    const path = new URL(String(input)).pathname
                    const body = JSON.parse(init.body)
                    if (path === '/v1/sessions') {
                      sessionSchema = body.provider_options?.outputSchema
                      sessionContainsBearer ||= Object.hasOwn(body.env ?? {}, coordinationEnv)
                    } else if (/^\/v1\/sessions\/[^/]+\/turns$/.test(path)) {
                      sessionPath = path.slice(0, -'/turns'.length)
                      coordinationBearer = body.env?.[coordinationEnv] ?? ''
                      providerRunId = body.run_id
                    }
                  }
                  return fetch(input, init)
                },
              }),
              defaults: { workspace: { cwd: { base: 'host' as const, path: workspace } } },
            }
          : {
              backend: 'bridge' as const,
              bridgeUrl: server.url,
              bridgeBearer: bearer,
              cwd: workspace,
              outputFormat: 'json' as const,
            }
      try {
        const result = await supervise(profile, 'Submit the protocol result.', {
          runDir,
          backend,
          budget: { maxIterations: 2, maxTokens: 10_000, deadlineMs: 30_000 },
          deliverable: {
            describe: 'an object whose answer is 42',
            check: (value) => (value as { answer?: unknown }).answer === 42,
          },
          continuation: testContinuation({ deadline: Date.now() + 30_000 }),
          driverRetry: { enabled: false },
          inheritSpawnRights: false,
          runId,
          // The host owns the listener and registers it with its Bridge before dispatch.
          coordination: {
            authentication: true,
            publicUrl: ({ port, runId, actorId, signal }) => {
              listener = `http://127.0.0.1:${port}/mcp`
              server.registerCoordinationEndpoint({ runId, actorId, url: listener, signal })
              return listener
            },
          },
        })
        expect(result, JSON.stringify(result)).toMatchObject({
          kind: 'winner',
          out: { answer: 42 },
        })
        const call = JSON.parse(await readFile(join(workspace, 'coordination-call.json'), 'utf8'))
        // The native saw only the jail relay and no credential; Bridge injected the bearer upstream.
        expect(call).toMatchObject({ status: 200, authorization: false })
        expect(call.url).not.toBe(listener)
        if (backendKind === 'provider') {
          const { outputSchema: _schema, tools: _tools, ...createProfile } = profile
          const events = await createFileRunContext(runDir).journal.loadTree(runId)
          expect(
            events?.find((event) => event.id === runId && event.kind === 'materialized'),
          ).toMatchObject({
            receipt: {
              status: 'known',
              materializer: 'environment-provider-create',
              authoredProfileDigest: canonicalAgentProfileDigest(profile),
              effectiveProfileDigest: canonicalAgentProfileDigest(createProfile),
            },
          })
          expect(sessionSchema).toEqual(outputSchema)
          expect(sessionContainsBearer).toBe(false)
          expect(coordinationBearer.length > 0).toBe(true)
          const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }
          const persisted = await fetch(`${server.url}${sessionPath}`, { headers })
          expect(persisted.status).toBe(200)
          expect((await persisted.text()).includes(coordinationBearer)).toBe(false)
          const receipt = await fetch(`${server.url}/v1/runs/${providerRunId}`, { headers })
          expect(receipt.status).toBe(200)
          expect((await receipt.text()).includes(coordinationBearer)).toBe(false)
          expect(JSON.stringify({ result, events, call }).includes(coordinationBearer)).toBe(false)

          const refusalValue = 'disposable-credential-that-must-be-rejected'
          const unauthorized = await fetch(`${server.url}${sessionPath}/turns`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              message: 'Do not start an unauthenticated turn.',
              run_id: 'rejected-unauthenticated-turn',
              env: { [coordinationEnv]: refusalValue },
            }),
          })
          expect(unauthorized.status).toBe(401)
          expect((await unauthorized.text()).includes(refusalValue)).toBe(false)

          const refusedCreate = await fetch(`${server.url}/v1/sessions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              id: 'rejected-credential-session',
              model: 'claude-code/anthropic/protocol-fixture-model',
              env: { [coordinationEnv]: refusalValue },
            }),
          })
          expect(refusedCreate.status).toBe(400)
          const createRejection = await refusedCreate.text()
          expect(createRejection).toContain('credential-bearing')
          expect(createRejection.includes(refusalValue)).toBe(false)

          const rejected = await fetch(`${server.url}${sessionPath}/turns`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              message: 'Do not start a second turn.',
              run_id: 'rejected-credential-turn',
              env: { ANTHROPIC_API_KEY: refusalValue },
            }),
          })
          expect(rejected.status).toBe(409)
          const rejection = await rejected.text()
          expect(rejection).toContain('credential-bearing')
          expect(rejection.includes(refusalValue)).toBe(false)

          const files = await readdir(directory, { recursive: true, withFileTypes: true })
          expect(files.some((file) => file.name === 'sessions.sqlite')).toBe(true)
          for (const file of files) {
            if (!file.isFile()) continue
            const bytes = await readFile(join(file.parentPath, file.name))
            expect(bytes.includes(coordinationBearer)).toBe(false)
          }
        }
        expect(call.schema).toEqual(backendKind === 'provider' ? outputSchema : null)
      } finally {
        await server.close()
        await rm(directory, { recursive: true, force: true })
      }
    },
    60_000,
  )
})
