import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import type { RetainedNativeStop } from '../retained-native-stop'
import { runtimeLimitMs } from '../runtime-limits'
import { armDeadlineTimer } from '../supervise/deadline'
import type { ExecutorProgressEvent } from '../supervise/types'
import { OpenWork } from '../turn-silence'

/**
 * Ends a turn whose model stopped answering.
 *
 * A model stream can stay open and send nothing. The provider still reports the execution running, so
 * nothing else ends it: one root waited 127 minutes in the middle of its reasoning
 * (agent-runtime#3241). After `model-silence-seconds` without output the exact execution is stopped,
 * and once the provider confirms that stop the turn ends as a lost connection, which continues in
 * the same session. An execution that had already ended by itself is not a silent turn: its result
 * decides, and nothing it did is asked for again.
 *
 * A quiet tool is not a silent model. While a call is open, `open-tool-silence-seconds` bounds the
 * turn instead, and only where the call ends by its own work ({@link OpenWork}): such a tool can hang
 * inside a living harness, and nothing else ends the turn. That longer bound also holds until this
 * worker's streams have shown that they report a call when it starts, because the silence may be a
 * tool: before the first call of a worker, and for a stream that reports a call only once it has
 * ended, as OpenCode's does in an older Sandbox.
 */
export class ProviderModelSilence {
  private readonly modelMs = runtimeLimitMs('model-silence-seconds')
  private readonly toolMs = runtimeLimitMs('open-tool-silence-seconds')
  /** Calls and subagents that have started and not ended. */
  private readonly open = new OpenWork()
  /** Whether this turn's model said something or called a tool. */
  worked = false
  /** Whether anything at all came from this turn's model: also reasoning or a question. */
  ran = false
  private asked = false
  private ended = false
  private heardAt = Date.now()
  private clear = (): void => {}
  private stopping: Promise<void> | undefined
  private cut: string | undefined

  constructor(
    private readonly stop: (() => Promise<RetainedNativeStop>) | undefined,
    /** What the turns of this worker have shown so far, this one included. */
    private readonly reports: ToolCallReports,
  ) {}

  /** Pass a stream through. The clock starts at its first event and stands while its consumer works
   *  on one. */
  async *watch<Item extends object>(events: AsyncIterable<Item>): AsyncGenerator<Item> {
    try {
      for await (const item of events) {
        this.clear()
        yield item
        // The Sandbox says that the process runs, not that its model or tool does. It says so in
        // silence.
        if (!('awaitingResultSince' in item) && !isLivenessPing(item)) this.heardAt = Date.now()
        this.listen()
      }
    } finally {
      this.clear()
      this.ended = true
    }
  }

  observe(progress: ReadonlyArray<ExecutorProgressEvent>): void {
    this.ran ||= progress.length > 0
    const ends = new Set(
      progress.flatMap((event) => (event.kind === 'tool_result' ? [callKey(event)] : [])),
    )
    for (const event of progress) {
      this.worked ||= event.kind === 'text_delta' || event.kind === 'tool_call'
      if (event.kind === 'interaction') {
        this.asked = true
        this.open.ask()
      } else if (event.kind === 'text_delta' || event.kind === 'reasoning_delta') this.asked = false
      else if (event.kind === 'tool_result') this.open.end(event.toolName, event.toolCallId)
      else if (event.kind === 'child_task') {
        const { childId, status } = event.event
        if (status === 'started' || status === 'running')
          this.open.start(undefined, `child:${childId}`)
        else this.open.end(undefined, `child:${childId}`)
      } else if (event.kind === 'tool_call') {
        this.asked = false
        if (ends.has(callKey(event))) this.reports.endsOnly.add(event.toolName)
        else {
          this.reports.starts = true
          this.reports.endsOnly.delete(event.toolName)
          // A subagent's own call runs inside a call that may take days.
          const tool = event.childId === undefined ? event.toolName : undefined
          this.open.start(tool, event.toolCallId)
        }
      }
    }
  }

  /** Why this turn was cut, once the provider confirmed that it stopped the execution. */
  async settled(): Promise<string | undefined> {
    await this.stopping
    return this.cut
  }

  private listen(): void {
    this.clear()
    const showsStarts = this.reports.starts && this.reports.endsOnly.size === 0
    const { ms, cause } = this.open.silence(this.modelMs, this.toolMs, showsStarts)
    if (
      this.stop === undefined ||
      this.stopping !== undefined ||
      this.ended ||
      !Number.isFinite(ms) ||
      this.asked
    )
      return
    this.clear = armDeadlineTimer(Math.max(0, this.heardAt + ms - Date.now()), () => {
      this.stopping = this.end(ms, cause)
    })
  }

  private async end(ms: number, cause: string): Promise<void> {
    const { effect } = await this.stop!()
    // It had ended by itself. Its result is due, and the observation settles the turn with it.
    if (effect === 'not_live') return
    if (effect === 'cancelled') {
      this.cut = `${cause}; its execution was stopped`
      return
    }
    // It may still run. A second turn beside it would do its work twice, so wait and ask again, not
    // later than for a silent model.
    this.stopping = undefined
    this.heardAt = Date.now() - Math.max(0, ms - this.modelMs)
    this.listen()
  }
}

/** How a worker's harness reports its tool calls, learned across its turns. */
export interface ToolCallReports {
  /** It has reported a call when the call started. */
  starts: boolean
  /** Tools whose last call was reported only at its end: silence may be one of them. */
  readonly endsOnly: Set<string>
}

function callKey(event: { readonly toolName: string; readonly toolCallId?: string }): string {
  return event.toolCallId ?? event.toolName
}

/** The Sandbox sends these on a timer while nothing happens, whatever became of the tool. */
const PINGS: ReadonlySet<string> = new Set(['model-processing', 'tool-heartbeat', 'tool-slow'])

function isLivenessPing(item: object): boolean {
  const { type, normalized } = item as AgentEnvironmentEvent
  return PINGS.has(normalized?.type ?? type)
}
