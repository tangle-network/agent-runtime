/** What the worker-notes test reads from its Sandbox service process. */
export type NoteScenario =
  | 'ends'
  | 'retry'
  | 'unknown'
  | 'forty'
  | 'silent'
  | 'interrupting'
  | 'restart'
  | 'parked'
  | 'silent-worker'
  | 'silent-lead'
  | 'silent-start'

export interface CloudState {
  /** The input of each turn the lead was given. */
  readonly prompts: string[]
  /** Every note sent to the lead's running turn, and how its harness answered. */
  readonly steers: Array<{
    readonly operationId: string
    readonly message: string
    readonly interrupt: boolean
    readonly answer: 'queued' | 'not_live' | 'unsupported' | 'unknown'
    readonly at: number
  }>
  /** The notes the lead read, each at the model call that started with it. */
  readonly heard: Array<{
    readonly turn: number
    readonly step: number
    readonly message: string
    readonly at: number
  }>
  readonly endedAt: Record<string, number>
  /** When the coordinator first asked for a box to be deleted, in the scenario that holds it. */
  closingAt?: number
  /** What the lead itself saw, for the scenario's own check. */
  seen: Record<string, unknown>
  /** How often a coordinator process announced its address. */
  coordinatorStarts: number
  /** The lead's turn runs on, and the test ends the coordinator's process now. */
  awaitingRestart: boolean
  /** The lead's turn is accepted and does not take a steer yet: the test sends one now. */
  awaitingSteer: boolean
  /** The executions the coordinator stopped. */
  readonly cancels: string[]
  /** Each execution's box and session, in dispatch order. */
  readonly runs: Array<{ readonly name: string; readonly box: string; readonly session: string }>
  readonly failures: string[]
}

/** The coordinator process's input. */
export interface CoordinatorInput {
  readonly runId: string
  readonly runDir: string
  readonly cloud: string
  readonly harness: string
  readonly debounceMs?: number
  readonly heartbeatMs?: number
  readonly stallAfterMs?: number
  readonly modelSilenceSeconds?: number
  readonly openToolSilenceSeconds?: number
}
