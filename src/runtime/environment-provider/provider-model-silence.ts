import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import type { RetainedNativeStop } from '../retained-native-stop'
import { runtimeLimitMs } from '../runtime-limits'
import { armDeadlineTimer } from '../supervise/deadline'
import type { ExecutorProgressEvent } from '../supervise/types'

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
 * A quiet tool is not a silent model. The bound runs only once this worker's streams have shown
 * that they report a tool call when the call starts, and while no call, subagent or question is
 * open. A stream that reports a call only once it has ended, as OpenCode's does in a Sandbox, is
 * never cut.
 */
export class ProviderModelSilence {
  private readonly silenceMs = runtimeLimitMs('model-silence-seconds')
  /** Calls and subagents that have started and not ended. */
  private readonly open = new Set<string>()
  /** Whether this turn's model said something or called a tool. */
  worked = false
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
        // The Sandbox says that the process runs, not that its model does. It says so in silence.
        if (!('awaitingResultSince' in item) && !isLivenessPing(item)) this.heardAt = Date.now()
        this.listen()
      }
    } finally {
      this.clear()
      this.ended = true
    }
  }

  observe(progress: ReadonlyArray<ExecutorProgressEvent>): void {
    const ends = new Set(
      progress.flatMap((event) => (event.kind === 'tool_result' ? [callKey(event)] : [])),
    )
    for (const event of progress) {
      this.worked ||= event.kind === 'text_delta' || event.kind === 'tool_call'
      if (event.kind === 'interaction') this.asked = true
      else if (event.kind === 'text_delta' || event.kind === 'reasoning_delta') this.asked = false
      else if (event.kind === 'tool_result') this.open.delete(callKey(event))
      else if (event.kind === 'child_task') {
        const { childId, status } = event.event
        if (status === 'started' || status === 'running') this.open.add(`child:${childId}`)
        else this.open.delete(`child:${childId}`)
      } else if (event.kind === 'tool_call') {
        this.asked = false
        if (ends.has(callKey(event))) this.reports.endsOnly.add(event.toolName)
        else {
          this.reports.starts = true
          this.reports.endsOnly.delete(event.toolName)
          this.open.add(callKey(event))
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
    if (
      this.stop === undefined ||
      this.stopping !== undefined ||
      this.ended ||
      !Number.isFinite(this.silenceMs) ||
      !this.reports.starts ||
      this.asked ||
      this.open.size > 0 ||
      this.reports.endsOnly.size > 0
    )
      return
    this.clear = armDeadlineTimer(Math.max(0, this.heardAt + this.silenceMs - Date.now()), () => {
      this.stopping = this.end()
    })
  }

  private async end(): Promise<void> {
    const { effect } = await this.stop!()
    // It had ended by itself. Its result is due, and the observation settles the turn with it.
    if (effect === 'not_live') return
    if (effect === 'cancelled') {
      // The limit, not the measured time: the retry loop counts one cause by its text.
      this.cut = `the model sent nothing for ${this.silenceMs} ms with no tool call open; its execution was stopped`
      return
    }
    // It may still run. A second turn beside it would do its work twice, so wait and ask again.
    this.stopping = undefined
    this.heardAt = Date.now()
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

function isLivenessPing(item: object): boolean {
  const { type, normalized } = item as AgentEnvironmentEvent
  return (normalized?.type ?? type) === 'model-processing'
}
