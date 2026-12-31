/**
 *
 * Stdio JSON-RPC MCP server for sandbox coding-harness agents (claude-code,
 * codex, opencode, ...): the generic `delegate` verb, the `events_*` tools
 * over a run's journal, and any extra tools the caller passes.
 *
 * The server serves only what the caller wires at construction time. The
 * `agent-runtime-mcp` bin serves the generic `delegate` verb over a real
 * sandbox client when `MCP_ENABLE_DELEGATE=1`.
 *
 * Wire protocol: line-delimited JSON-RPC 2.0 over stdio. Each line is
 * one request; each response is one line. `tools/list` and `tools/call`
 * mirror the MCP 2024-11-05 spec. The production server does not depend on
 * `@modelcontextprotocol/sdk`; integration tests validate this wire with the official client.
 *
 * @experimental
 */

import { Readable, Writable } from 'node:stream'
import { ValidationError } from '../errors'
import type { JsonRpcMessage, JsonRpcResponse, McpToolDescriptor, McpTransport } from './protocol'
import { createStdioToolServer } from './tool-server'
import {
  createDelegateHandler,
  DELEGATE_DESCRIPTION,
  DELEGATE_INPUT_SCHEMA,
  DELEGATE_TOOL_NAME,
  type DelegateHandlerOptions,
} from './tools/delegate'
import { createEventsTools, type EventSubscriptionStore, type McpEventSource } from './tools/events'

export type { JsonRpcResponse, McpToolDescriptor } from './protocol'

/** @experimental */
export interface McpServerOptions {
  /**
   * Required to enable `delegate` — the ONE generic delegation verb. Inject the supervisor
   * substrate: its brain `router`, the worker `backend`, and the completion `deliverable`. The
   * supervisor AUTHORS its own worker from the agent's intent, so there is no worker profile to
   * wire here.
   */
  delegateSupervisor?: DelegateHandlerOptions
  /**
   * Required to enable the `events_*` subscription tools — the runtime-owned
   * piece of the agent-inbox event track: expose the native event journal with
   * an idempotent subscribe / at-least-once fetch / forward-only ack lifecycle.
   * No scheduler is wired here; recurrence stays with its native owners.
   */
  eventSource?: McpEventSource
  /** Optional durable subscription store for the `events_*` tools. Default in-memory. */
  eventSubscriptionStore?: EventSubscriptionStore
  /**
   * Extra tools to serve alongside the built-ins, for example
   * `createCoordinationTools(...).tools`. Registered after the built-ins; a
   * duplicate name throws so a built-in cannot be shadowed silently.
   */
  extraTools?: McpToolDescriptor[]
  /** Server display name surfaced via `initialize`. Default `'agent-runtime-mcp'`. */
  serverName?: string
  /** Server version surfaced via `initialize`. Default = the package version baked at build time. */
  serverVersion?: string
}

/** @experimental */
export interface McpServer {
  /** Tools currently registered (depend on what the options wired). */
  readonly tools: ReadonlyMap<string, McpToolDescriptor>
  /** Handle a single parsed JSON-RPC message. Returns the response object (or `null` for notifications). */
  handle(message: JsonRpcMessage): Promise<JsonRpcResponse | null>
  /** Drive the server on a stdio-shaped transport until `stop()` is called. */
  serve(transport?: McpTransport): Promise<void>
  /** Stop a `serve` call. Subsequent requests are rejected. */
  stop(): void
}

const DEFAULT_SERVER_NAME = 'agent-runtime-mcp'
const DEFAULT_SERVER_VERSION = '0.22.0'

/**
 * Stdio JSON-RPC MCP server exposing the generic `delegate` verb, the `events_*` tools and the caller's extra tools to sandbox coding-harness agents.
 *
 * @experimental
 */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const serverName = options.serverName ?? DEFAULT_SERVER_NAME
  const serverVersion = options.serverVersion ?? DEFAULT_SERVER_VERSION

  const tools = new Map<string, McpToolDescriptor>()

  if (options.delegateSupervisor) {
    tools.set(DELEGATE_TOOL_NAME, {
      name: DELEGATE_TOOL_NAME,
      description: DELEGATE_DESCRIPTION,
      inputSchema: DELEGATE_INPUT_SCHEMA as unknown as Record<string, unknown>,
      handler: createDelegateHandler(options.delegateSupervisor),
    })
  }
  if (options.eventSource) {
    const events = createEventsTools({
      eventSource: options.eventSource,
      ...(options.eventSubscriptionStore !== undefined
        ? { subscriptionStore: options.eventSubscriptionStore }
        : {}),
    })
    tools.set(events.subscribeTool.name, events.subscribeTool)
    tools.set(events.fetchTool.name, events.fetchTool)
    tools.set(events.ackTool.name, events.ackTool)
    tools.set(events.unsubscribeTool.name, events.unsubscribeTool)
  }
  for (const tool of options.extraTools ?? []) {
    if (tools.has(tool.name)) {
      throw new ValidationError(
        `createMcpServer: extra tool "${tool.name}" shadows a built-in tool`,
      )
    }
    tools.set(tool.name, tool)
  }

  const stdio = createStdioToolServer({
    serverName,
    serverVersion,
    tools: [...tools.values()],
  })

  return {
    tools: stdio.tools,
    handle: stdio.handle,
    serve: stdio.serve,
    stop: stdio.stop,
  }
}

/**
 * In-process pair of `Readable` + `Writable` streams suitable for driving
 * `server.serve(...)` from a test. Returns the agent-side stream (the
 * client writes to it) and the server-side stream (the test reads from it).
 *
 * @experimental
 */
export function createInProcessTransport(): {
  transport: McpTransport
  clientWrite(line: string): void
  clientClose(): void
  readServer(): Promise<JsonRpcResponse[]>
} {
  const responses: JsonRpcResponse[] = []
  const input = new Readable({ read() {} })
  const output = new Writable({
    write(chunk, _enc, cb) {
      const text = chunk.toString('utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          responses.push(JSON.parse(trimmed) as JsonRpcResponse)
        } catch {
          // Non-JSON output should never appear; drop it silently in the
          // test transport rather than crashing.
        }
      }
      cb()
    },
  })
  return {
    transport: { input, output },
    clientWrite(line: string) {
      input.push(`${line}\n`)
    },
    clientClose() {
      input.push(null)
    },
    async readServer() {
      // Yield to the event loop a few times so async handlers drain.
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))
      return [...responses]
    },
  }
}
