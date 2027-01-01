/**
 * Tools a harness runs itself, in lower case: commands, files, search and web. Each ends by its own
 * work. Any other call can be healthy and quiet for days, so it is never cut: a subagent, a
 * question, a tool of the coordinator or of another MCP server, and any name that is not here.
 */
const SELF_ENDING_TOOLS: ReadonlySet<string> = new Set([
  ...['bash', 'shell', 'command_execution', 'exec_command', 'local_shell', 'run_shell_command'],
  ...['read', 'write', 'edit', 'multiedit', 'notebookedit', 'patch', 'apply_patch', 'file_change'],
  ...['glob', 'grep', 'find', 'list', 'ls', 'webfetch', 'websearch', 'web_search'],
])

/** How long a turn may send nothing now, and what to say when it did. */
export interface TurnSilence {
  /** `Infinity` when nothing bounds it. */
  readonly ms: number
  /** Holds the limit and no measured time: the retry loop counts one cause by its text. */
  readonly cause: string
}

interface OpenEntry {
  readonly id: string | undefined
  /** The tool, or undefined for work that no tool name describes, such as a subagent. */
  readonly tool: string | undefined
}

/** What one turn has started and not ended. It decides how long the turn may send nothing. */
export class OpenWork {
  private entries: readonly OpenEntry[] = []
  /** A question came while work was open. Until all of it ends, nothing says it was answered. */
  private asked = false

  /** A start that repeats an open id is the same work. */
  start(tool: string | undefined, id: string | undefined): void {
    if (id !== undefined && this.entries.some((entry) => entry.id === id)) return
    this.entries = [...this.entries, { id, tool }]
  }

  /** Without an id on both sides, the oldest call of that tool ends. */
  end(tool: string | undefined, id: string | undefined): void {
    const ended =
      this.entries.find((entry) => id !== undefined && entry.id === id) ??
      this.entries.find(
        (entry) => entry.tool === tool && (id === undefined || entry.id === undefined),
      )
    this.entries = this.entries.filter((entry) => entry !== ended)
    if (this.entries.length === 0) this.asked = false
  }

  /** The turn asked a question. One of the open calls may wait for its answer. */
  ask(): void {
    this.asked = this.entries.length > 0
  }

  /**
   * `modelMs` bounds a turn with nothing open, `toolMs` one with only self-ending calls open. Until
   * the stream shows a call when it starts, nothing open can still be a tool at work, so the turn
   * gets the time of a tool.
   */
  silence(modelMs: number, toolMs: number, showsStarts: boolean): TurnSilence {
    if (this.entries.length === 0) {
      const cause = showsStarts
        ? `the model sent nothing for ${modelMs} ms with no tool call open`
        : `the turn sent nothing for ${spokenTime(toolMs)}, and its stream has not shown whether a tool runs`
      return { ms: showsStarts ? modelMs : toolMs, cause }
    }
    const tools = [...new Set(this.entries.map(({ tool }) => tool ?? ''))]
    const endsItself =
      !this.asked && tools.every((tool) => SELF_ENDING_TOOLS.has(tool.toLowerCase()))
    const ms = endsItself ? toolMs : Number.POSITIVE_INFINITY
    const cause = `the turn sent nothing for ${spokenTime(ms)} with tool call ${tools.join(', ')} open`
    return { ms, cause }
  }
}

function spokenTime(ms: number): string {
  return ms < 3_600_000 ? `${ms} ms` : `${Number((ms / 3_600_000).toFixed(2))} h`
}
