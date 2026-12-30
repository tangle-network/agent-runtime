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
 * and the turn ends as a lost connection, which continues in the same session.
 *
 * A quiet tool is not a silent model. The bound runs only while this stream has shown that it reports
 * a tool call when the call starts, and while no call, subagent or question is open. A stream that
 * reports a call only once it has ended, as OpenCode's does in a Sandbox, is never cut.
 */
export class ProviderModelSilence {
  private readonly silenceMs = runtimeLimitMs('model-silence-seconds')
  /** Calls and subagents that have started and not ended. */
  private readonly open = new Set<string>()
  /** Tools whose last call was reported only at its end: silence may be one of them. */
  private readonly endsOnly = new Set<string>()
  private reportsStarts = false
  private asked = false
  private ended = false
  private heardAt = Date.now()
  private clear = (): void => {}
  private stopping: Promise<void> | undefined
  private cut: string | undefined

  constructor(private readonly stop: (() => Promise<RetainedNativeStop>) | undefined) {}

  /** Pass a stream through. The clock stands while its consumer works on an event. */
  async *watch<Item extends object>(events: AsyncIterable<Item>): AsyncGenerator<Item> {
    try {
      this.listen()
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
      if (event.kind === 'interaction') this.asked = true
      else if (event.kind === 'text_delta' || event.kind === 'reasoning_delta') this.asked = false
      else if (event.kind === 'tool_result') this.open.delete(callKey(event))
      else if (event.kind === 'child_task') {
        const { childId, status } = event.event
        if (status === 'started' || status === 'running') this.open.add(`child:${childId}`)
        else this.open.delete(`child:${childId}`)
      } else if (event.kind === 'tool_call') {
        this.asked = false
        if (ends.has(callKey(event))) this.endsOnly.add(event.toolName)
        else {
          this.reportsStarts = true
          this.endsOnly.delete(event.toolName)
          this.open.add(callKey(event))
        }
      }
    }
  }

  /** Why this turn was cut, once the provider confirmed that its execution ended. */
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
      !this.reportsStarts ||
      this.asked ||
      this.open.size > 0 ||
      this.endsOnly.size > 0
    )
      return
    this.clear = armDeadlineTimer(Math.max(0, this.heardAt + this.silenceMs - Date.now()), () => {
      this.stopping = this.end()
    })
  }

  private async end(): Promise<void> {
    const { effect } = await this.stop!()
    if (effect === 'cancelled' || effect === 'not_live') {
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

function callKey(event: { readonly toolName: string; readonly toolCallId?: string }): string {
  return event.toolCallId ?? event.toolName
}

function isLivenessPing(item: object): boolean {
  const { type, normalized } = item as AgentEnvironmentEvent
  return (normalized?.type ?? type) === 'model-processing'
}
