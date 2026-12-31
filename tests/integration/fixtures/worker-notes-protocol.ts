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
  | 'two-workers'
  | 'long-turn'
  | 'model-lead-keys'
  | 'model-lead-no-keys'
  | 'model-lead-unmarked-price'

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
  /** What each coordinator process asked of a box. `fresh` is false where the service had already
   *  done it: the same create key, the same execution, a run that had ended, a deleted box. */
  readonly requests: Array<{
    readonly host: string
    readonly kind: 'create' | 'dispatch' | 'read' | 'steer' | 'cancel' | 'delete'
    readonly name: string
    readonly box: string
    readonly fresh: boolean
  }>
  /** The workers a create key asked for again after their box was deleted. */
  readonly createdAfterDelete: string[]
  /** The lead's turn waits for `/fixture/release`. */
  waiting: boolean
  /** Calls to the model of a lead that runs in the coordinator, and the answer it ended with. */
  modelCalls: number
  modelAnswer?: string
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
}
