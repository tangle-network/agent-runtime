/**
 * Same-host stdio MCP: the ONE persistent newline-delimited JSON-RPC 2.0
 * connection to a spawned MCP server child process: the handshake (`initialize`
 * → `notifications/initialized` → `tools/list`), then `tools/call` to a server
 * that a trusted same-host consumer keeps running.
 * This module does not isolate the child: callers must use a real sandbox for
 * user- or model-authored code.
 *
 * Two layers:
 *   - `connectStdioMcp`     — spawn ONE server at its cwd, run the real MCP
 *     handshake, return a live connection: the listed tools, `callTool`, `close`.
 *   - `materializeLocalMcp` — spawn EVERY enabled stdio server in
 *     `profile.mcp`, namespace each server's tools as `<server>__<tool>` so
 *     they can share a worker's tool list with a domain surface's tools, and
 *     expose one route/close facade over the set. Fail-CLOSED: a declared
 *     server that cannot boot throws — silently scoring the profile as if it
 *     had no MCP surface would fake the with/without ablation.
 *
 * Failure taxonomy (mirrors `commandVerifier`): a missing
 * start binary or spawn fault is a SETUP bug (`McpSpawnFault` — candidate
 * graders must rethrow it, never score it); a server that crashes, errors the
 * handshake, or times out is an ordinary `Error` carrying the stderr tail; a
 * JSON-RPC error on `tools/call` is the AGENT's outcome — returned as an
 * `ERROR: …` string, never thrown (the `createMcpEnvironment` convention).
 *
 * Protocol matches the runtime's own stdio MCP server (src/mcp/server.ts):
 * newline-delimited JSON-RPC 2.0, protocol version 2024-11-05.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  type AgentProfile,
  type AgentProfileMcpServer,
  type AgentProfileSecurityPolicy,
  validateAgentProfileSecurity,
} from '@tangle-network/agent-interface'
import {
  redactProtectedReason,
  redactProtectedValue,
} from '../candidate-execution/protected-redaction'
import { ValidationError } from '../errors'
import { connectHttpMcp } from './http-mcp-client'
import { type KeyProvider, resolveMcpServerLaunch } from './key-provider'
import { longResults, READ_TOOL_RESULT } from './long-results'
import { sanitizeMcpToolSchema } from './mcp-environment'
import type { AgenticTool } from './strategy'
import { firstOf } from './supervise/cut-text'
import { armDeadlineTimer } from './supervise/deadline'

const PROTOCOL_VERSION = '2024-11-05'

/** Non-sensitive process settings a stdio child may inherit without receiving
 * credentials, agent settings, provider configuration, or tracing state. */
const SAFE_INHERITED_ENV_NAMES = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
] as const

function inheritedStdioEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of SAFE_INHERITED_ENV_NAMES) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/** How long a stdin write failure waits for the server's exit, which reports its stderr. A
 * dying server closes within milliseconds; a live server that dropped its stdin is failed after
 * it, well inside any handshake timeout. */
const STDIN_FAILURE_GRACE_MS = 250

export interface StdioMcpServerSpec {
  /** Command that starts the MCP server (stdio transport). */
  command: string
  args?: string[]
  /** Working directory the server starts in (a built candidate's worktree, typically). */
  cwd?: string
  /** Declared public env for the server process. Only a minimal non-sensitive
   * subset of the parent env is inherited. */
  env?: Record<string, string>
  /** Sensitive env for the server process. These values override `env` and are
   * redacted from child-supplied errors, tool metadata, and tool results. */
  protectedEnv?: Record<string, string>
  /** Handshake AND per-request timeout (ms). Default 30s. */
  timeoutMs?: number
}

/** A missing start binary / spawn fault: a SETUP bug, never a failed candidate.
 *  Graders (the serve verifier) must rethrow this instead of scoring it. */
export class McpSpawnFault extends Error {}

export interface McpListedTool {
  name: string
  description?: string
  inputSchema?: unknown
}

export interface StdioMcpConnection {
  /** The tools the server exposed at connect time (`tools/list`). */
  readonly tools: readonly McpListedTool[]
  /** `tools/call` → the result's text content. A JSON-RPC error / `isError`
   *  result becomes an `ERROR: …` string (the agent's outcome); a dead
   *  transport or timeout throws (an infra fault). */
  callTool(name: string, args: Record<string, unknown>): Promise<string>
  /** Kill the server child. Idempotent. */
  close(): Promise<void>
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code: number; message: string }
}

/** Spawn a trusted host command, complete the stdio MCP handshake, and return
 * the live connection. This low-level function provides no process isolation. */
export async function connectStdioMcp(spec: StdioMcpServerSpec): Promise<StdioMcpConnection> {
  const timeoutMs = spec.timeoutMs ?? 30_000
  const protectedValues = Object.values(spec.protectedEnv ?? {})
  const redactReason = (value: string): string => redactProtectedReason(value, protectedValues)
  const child = spawn(spec.command, spec.args ?? [], {
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...inheritedStdioEnv(), ...spec.env, ...spec.protectedEnv },
  })

  const stderr: string[] = []
  child.stderr.on('data', (d) => stderr.push(String(d)))
  const stderrTail = () =>
    stderr.length > 0 ? `\nstderr:\n${redactReason(stderr.join('')).slice(-2000)}` : ''
  let nextId = 1
  let spawnFault: McpSpawnFault | undefined
  let closed = false
  const pending = new Map<
    number,
    { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void; clearTimer: () => void }
  >()

  const failAllPending = (err: Error) => {
    for (const p of pending.values()) {
      p.clearTimer()
      p.reject(err)
    }
    pending.clear()
  }

  child.on('error', (err) => {
    const code = (err as NodeJS.ErrnoException).code
    spawnFault =
      code === 'ENOENT'
        ? new McpSpawnFault(
            `'${spec.command}' not found in PATH (setup bug, not a failed candidate)`,
          )
        : new McpSpawnFault(`'${spec.command}' failed to spawn: ${err.message}`)
    failAllPending(spawnFault)
  })
  // Pipe failures normally arrive asynchronously, OUTSIDE send()'s try/catch —
  // a server that closes stdin mid-handshake (EPIPE) must fail the pending
  // request with the same wording as a synchronous write failure, not wait out
  // the handshake timeout. EPIPE usually means the server exited, and it can
  // arrive before the server's stderr is read: the 'close' handler below then
  // fails the request with the complete stderr. Only a server that stays alive
  // with its stdin closed is failed here, after that grace.
  child.stdin.on('error', (err) => {
    const fail = () =>
      failAllPending(
        new Error(
          redactReason(`writing to MCP server stdin failed: ${err.message}${stderrTail()}`),
        ),
      )
    setTimeout(fail, STDIN_FAILURE_GRACE_MS).unref()
  })
  // 'close' (not 'exit'): it fires after stdio flushes, so the stderr tail in
  // the failure message is complete. After our own SIGKILL in close(), pending
  // is already empty and this is a no-op.
  child.on('close', (code, signal) => {
    failAllPending(
      spawnFault ??
        new Error(
          redactReason(
            `MCP server exited (code ${code}, signal ${signal}) before serving${stderrTail()}`,
          ),
        ),
    )
  })

  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let msg: JsonRpcResponse | undefined
    try {
      msg = JSON.parse(line) as JsonRpcResponse
    } catch {
      return // servers log to stdout too; skip non-JSON lines
    }
    if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    p.clearTimer()
    p.resolve(msg)
  })

  const send = (msg: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  const request = (
    method: string,
    params?: Record<string, unknown>,
    // The handshake-phase timeout keeps the verifier's long-standing feedback
    // wording; live tools/call timeouts name the method instead.
    timeoutMessage = `MCP server did not answer '${method}' within ${timeoutMs}ms`,
  ): Promise<JsonRpcResponse> =>
    new Promise<JsonRpcResponse>((resolve, reject) => {
      if (spawnFault) return reject(spawnFault)
      if (closed) return reject(new Error('MCP connection closed'))
      const id = nextId++
      const clearTimer = armDeadlineTimer(
        timeoutMs,
        () => {
          pending.delete(id)
          reject(new Error(redactReason(`${timeoutMessage}${stderrTail()}`)))
        },
        true,
      )
      pending.set(id, { resolve, reject, clearTimer })
      try {
        send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
      } catch (err) {
        pending.delete(id)
        clearTimer()
        reject(
          new Error(
            redactReason(
              `writing to MCP server stdin failed: ${err instanceof Error ? err.message : String(err)}${stderrTail()}`,
            ),
          ),
        )
      }
    })

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    rl.close()
    failAllPending(new Error('MCP connection closed'))
    child.kill('SIGKILL')
  }

  const handshakeTimeout = `MCP server did not complete the handshake within ${timeoutMs}ms`
  try {
    const init = await request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'agent-runtime-local-mcp', version: '0' },
      },
      handshakeTimeout,
    )
    if (init.error)
      throw new Error(
        redactReason(`initialize errored: ${JSON.stringify(init.error)}${stderrTail()}`),
      )
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const list = await request('tools/list', undefined, handshakeTimeout)
    if (list.error)
      throw new Error(
        redactReason(`tools/list errored: ${JSON.stringify(list.error)}${stderrTail()}`),
      )
    const rawTools = (list.result as { tools?: McpListedTool[] } | undefined)?.tools
    if (!Array.isArray(rawTools))
      throw new Error(`tools/list result has no tools array${stderrTail()}`)
    const tools = redactProtectedValue(rawTools, protectedValues).value

    const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const res = await request('tools/call', { name, arguments: args })
      if (res.error) return `ERROR: ${firstOf(redactReason(JSON.stringify(res.error)), 300)}`
      const result = res.result as
        | { content?: Array<{ text?: string }>; isError?: boolean }
        | undefined
      const chunks = result?.content?.map((c) => c.text ?? '')
      const joined = chunks?.join('\n') ?? JSON.stringify(result ?? null)
      // MCP content blocks are joined with newlines for the worker. Also scan
      // their raw concatenation so a protected value split across two blocks
      // cannot evade exact-value redaction at the inserted newline.
      const collapsed = chunks?.join('')
      let text = joined
      if (collapsed !== undefined) {
        const collapsedRedacted = redactReason(collapsed)
        if (collapsedRedacted !== collapsed) text = collapsedRedacted
      }
      return redactReason(result?.isError ? `ERROR: ${text}` : text)
    }

    return { tools, callTool, close }
  } catch (err) {
    await close()
    throw err
  }
}

export interface MaterializeLocalMcpOptions {
  /** Handshake / per-request timeout per server (ms). Default 30s. */
  timeoutMs?: number
  /** The most text of one tool result a worker sees at once; it reads the rest with
   *  `read_tool_result`. Default 2000 chars. */
  maxResultChars?: number
  /** Resolves a server's DECLARED secrets at spawn time — env entries of kind
   *  `secret-ref`. The resolved values reach ONLY the child process env —
   *  never the profile, the logs, or an error message.
   *  Fail-closed: a server declaring secrets without a provider (or with a
   *  missing key) throws instead of booting keyless. */
  keys?: KeyProvider
  /** Required trust decision for profiles that declare local MCP processes.
   * Omit to refuse all profile-controlled host execution. Passing
   * `allowLocalMcp: true` is only safe for an author-controlled profile: the
   * process receives this Runtime's filesystem and network privileges. */
  profileSecurityPolicy?: AgentProfileSecurityPolicy
}

/** The live same-host materialization of a profile's `mcp` surface. */
export interface LocalMcpMaterialization {
  /** Worker-facing tool specs: namespaced `<server>__<tool>`, provider-safe schemas, and
   *  `read_tool_result` for what a long result leaves out. */
  tools: AgenticTool[]
  /** Whether `name` is one of this materialization's tools. */
  owns(name: string): boolean
  /** Route a namespaced call to its server's live stdio child. */
  call(name: string, args: Record<string, unknown>): Promise<string>
  /** Kill every spawned server. Idempotent. */
  close(): Promise<void>
}

/**
 * Spawn every explicitly trusted stdio server in `profile.mcp` as a same-host
 * child and expose its tools under `<server>__<tool>` names. The default policy
 * refuses local processes. A profile with no MCP surface returns zero tools.
 */
/** Resolve a remote server's `url` + `headers` profile config values into the
 *  plain strings + protected headers an HTTP connection needs. Same fail-closed
 *  contract as `resolveMcpServerLaunch`: no KeyProvider for a declared secret, or
 *  a missing key, aborts the materialization naming the KEY only. */
async function resolveRemoteMcpHeaders(
  server: AgentProfileMcpServer & { url?: unknown; headers?: unknown },
  keys: KeyProvider | undefined,
  label: string,
): Promise<{
  url: string
  headers?: Record<string, string>
  protectedHeaders?: Record<string, string>
}> {
  if (typeof server.url !== 'string' || server.url.trim().length === 0) {
    throw new ValidationError(`${label}: a remote (http/sse) server requires url`)
  }
  const headers: Record<string, string> = {}
  const protectedHeaders: Record<string, string> = {}
  for (const [name, value] of Object.entries(
    (server.headers ?? {}) as Record<
      string,
      { kind: 'public' | 'secret-ref'; value?: string; key?: string; format?: 'bearer' }
    >,
  )) {
    if (value.kind === 'public') {
      headers[name] = value.value ?? ''
    } else {
      if (!keys) {
        throw new ValidationError(
          `${label}: header ${name} is a secret-ref but no KeyProvider was supplied — refusing to connect a remote server with unresolvable auth`,
        )
      }
      const secret = await keys.get(value.key ?? '')
      if (secret === undefined) {
        throw new ValidationError(
          `${label}: the KeyProvider holds no value for '${value.key}' (wanted for header ${name}) — provision the key or drop the header`,
        )
      }
      protectedHeaders[name] = value.format === 'bearer' ? `Bearer ${secret}` : secret
    }
  }
  return {
    url: server.url,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(protectedHeaders).length > 0 ? { protectedHeaders } : {}),
  }
}

/**
 * Spawn every enabled stdio server in `profile.mcp` and expose their tools as
 * `<server>__<tool>` behind one route and close facade.
 *
 * Fails closed: a declared server that cannot boot throws, so a profile is never
 * scored as if it had no MCP surface.
 */
export async function materializeLocalMcp(
  profile: AgentProfile,
  opts: MaterializeLocalMcpOptions = {},
): Promise<LocalMcpMaterialization> {
  const security = validateAgentProfileSecurity(profile, opts.profileSecurityPolicy)
  if (!security.ok) {
    const reasons = security.issues
      .filter((issue) => issue.level === 'error')
      .map((issue) => issue.message)
      .join('; ')
    throw new ValidationError(`materializeLocalMcp: profile host execution refused: ${reasons}`)
  }
  const results = longResults(opts.maxResultChars ?? 2000)
  const connections: StdioMcpConnection[] = []
  const routes = new Map<string, { conn: StdioMcpConnection; tool: string }>()
  const tools: AgenticTool[] = []

  const close = async (): Promise<void> => {
    await Promise.all(connections.map((c) => c.close()))
  }

  try {
    for (const [key, server] of Object.entries(profile.mcp ?? {})) {
      if (server.enabled === false) continue
      const transport = server.transport ?? 'stdio'
      if (transport === 'http' || transport === 'sse') {
        // The remote path: no child process — the connection is HTTP, which is
        // the MCP surface for environments that cannot spawn stdio servers
        // (Workers, browser-context agents) and for endpoint-only servers.
        // Headers resolve through the same fail-closed KeyProvider channel the
        // stdio env does: a declared secret with no provider aborts the whole
        // materialization, and resolved values are sent but never surfaced.
        const { url, headers, protectedHeaders } = await resolveRemoteMcpHeaders(
          server,
          opts.keys,
          `materializeLocalMcp: profile.mcp['${key}']`,
        )
        const conn = await connectHttpMcp({
          url,
          ...(headers !== undefined ? { headers } : {}),
          ...(protectedHeaders !== undefined ? { protectedHeaders } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        })
        connections.push(conn)
        const prefix = key.replace(/[^a-zA-Z0-9_-]/g, '_')
        for (const t of conn.tools) {
          const name = `${prefix}__${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`
          if (routes.has(name)) {
            throw new ValidationError(
              `materializeLocalMcp: namespaced tool '${name}' collides across servers — rename the profile.mcp keys`,
            )
          }
          routes.set(name, { conn, tool: t.name })
          tools.push({
            type: 'function',
            function: {
              name,
              description: firstOf(t.description ?? '', 1000),
              parameters: sanitizeMcpToolSchema(t.inputSchema),
            },
          })
        }
        continue
      }
      if (transport !== 'stdio') {
        throw new ValidationError(
          `materializeLocalMcp: profile.mcp['${key}'] has unsupported transport '${transport}'`,
        )
      }
      if (!server.command || server.command.trim().length === 0) {
        throw new ValidationError(
          `materializeLocalMcp: profile.mcp['${key}'] declares a stdio server with no command`,
        )
      }
      // Resolve profile config values (public args/env, env secret-refs)
      // into spawn strings NOW. The
      // resolved secret values live in this local and the child env — nowhere
      // else — and every resolution failure aborts the whole materialization.
      const launch = await resolveMcpServerLaunch(
        server,
        opts.keys,
        `materializeLocalMcp: profile.mcp['${key}']`,
      )
      const conn = await connectStdioMcp({
        command: server.command,
        ...(launch.args ? { args: launch.args } : {}),
        ...(server.cwd ? { cwd: server.cwd } : {}),
        ...(launch.env ? { env: launch.env } : {}),
        ...(launch.protectedEnv ? { protectedEnv: launch.protectedEnv } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      })
      connections.push(conn)
      const prefix = key.replace(/[^a-zA-Z0-9_-]/g, '_')
      for (const t of conn.tools) {
        const name = `${prefix}__${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        if (routes.has(name)) {
          throw new ValidationError(
            `materializeLocalMcp: namespaced tool '${name}' collides across servers — rename the profile.mcp keys`,
          )
        }
        routes.set(name, { conn, tool: t.name })
        tools.push({
          type: 'function',
          function: {
            name,
            description: firstOf(t.description ?? '', 1000),
            parameters: sanitizeMcpToolSchema(t.inputSchema),
          },
        })
      }
    }
  } catch (err) {
    // Fail CLOSED: never hand back a partial materialization of a profile
    // whose declared server could not boot — that would fake the ablation.
    await close()
    throw err
  }

  return {
    tools: results.withReader(tools),
    owns: (name) => routes.has(name) || (name === READ_TOOL_RESULT && routes.size > 0),
    call: async (name, args) => {
      const route = routes.get(name)
      if (route) return results.show(await route.conn.callTool(route.tool, args))
      if (name === READ_TOOL_RESULT) return results.read(args)
      throw new Error(`materializeLocalMcp: unknown tool '${name}'`)
    },
    close,
  }
}
