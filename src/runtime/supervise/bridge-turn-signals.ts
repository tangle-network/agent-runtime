import { runtimeLimitMs } from '../runtime-limits'
import { OpenWork } from '../turn-silence'
import type { ResolvedBridgeSeam } from './bridge-config'
import type { BridgeStreamChunk } from './bridge-protocol'
import { armDeadlineTimer } from './deadline'

/**
 * Why one cli-bridge turn's request is aborted: external teardown or abort, a forceful interrupt
 * steer, the turn's own deadline, or silence. Each turn owns one, and `cleanup` detaches it.
 */
export class BridgeTurnSignals {
  readonly controller = new AbortController()
  timedOut = false
  /** Why the turn was cut for its silence, once it was. */
  silence: string | undefined
  private readonly open = new OpenWork()
  private silenceTimer: ReturnType<typeof setTimeout> | undefined
  private readonly clearTimer: (() => void) | undefined
  private modelMs: number
  /** Unbounded until the route has answered. */
  private toolMs = Number.POSITIVE_INFINITY
  private showsStarts = true

  constructor(
    private readonly external: AbortSignal,
    /** A forceful interrupt steer for this turn. */
    readonly interrupt: AbortSignal,
    private readonly seam: Pick<ResolvedBridgeSeam, 'timeoutMs' | 'modelSilenceMs'>,
  ) {
    if (external.aborted) this.controller.abort()
    else external.addEventListener('abort', this.abortTurn)
    interrupt.addEventListener('abort', this.abortTurn, { once: true })
    this.clearTimer =
      seam.timeoutMs !== undefined
        ? armDeadlineTimer(
            seam.timeoutMs,
            () => {
              this.timedOut = true
              this.abortTurn()
            },
            true,
          )
        : undefined
    this.modelMs = seam.modelSilenceMs ?? Number.POSITIVE_INFINITY
    this.listen()
  }

  /** The run's bounds, once the route has said whether its stream reports a call when it starts. The
   *  caller's own bound on a silent model stands. */
  boundSilence(showsStarts: boolean): void {
    this.showsStarts = showsStarts
    this.modelMs = this.seam.modelSilenceMs ?? runtimeLimitMs('model-silence-seconds')
    this.toolMs = runtimeLimitMs('open-tool-silence-seconds')
    this.listen()
  }

  readonly abortTurn = (): void => this.controller.abort()

  // Silence is no stream event. A call the bridge reported and has not answered gives the turn the
  // longer bound of its tool, or none. So does a route that does not report a call when it starts.
  private listen(): void {
    if (this.silenceTimer !== undefined) clearTimeout(this.silenceTimer)
    this.silenceTimer = undefined
    const { ms, cause } = this.open.silence(this.modelMs, this.toolMs, this.showsStarts)
    if (!Number.isFinite(ms)) return
    this.silenceTimer = setTimeout(() => {
      this.silence = cause
      this.abortTurn()
    }, ms)
    this.silenceTimer.unref?.()
  }

  /** A stream event arrived: track the tool calls it opened and closed, and restart the clock. */
  noteChunk(chunk: BridgeStreamChunk): void {
    for (const call of chunk.toolCalls ?? []) this.open.start(call.toolName, call.callId)
    for (const result of chunk.toolResults ?? []) this.open.end(result.name, result.id)
    this.listen()
  }

  cleanup(): void {
    this.external.removeEventListener('abort', this.abortTurn)
    this.interrupt.removeEventListener('abort', this.abortTurn)
    this.clearTimer?.()
    if (this.silenceTimer !== undefined) clearTimeout(this.silenceTimer)
  }
}
